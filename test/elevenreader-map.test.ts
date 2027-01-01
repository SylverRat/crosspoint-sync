import { expect, it } from 'vitest';
import { buildReadingMap, buildChapterMap, chapterCode, wordAt, wordOffset, type AlignmentReport } from '../src/connectors/elevenreader-map.js';
import { archive, DOC } from './helpers.js';

const tokens = (chapter: number, count = 240) => Array.from({ length: count }, (_, i) =>
  'árvíz' + (chapter * 1000 + i).toString(36).padStart(6, '0'));
const texts = [0, 1, 2].map(i => tokens(i));
const offset = (chapter: number, i: number) => 100 + chapter * 10000 + i * 19;
const length = 40000;
const span = (w: string, c: number) => '<span c="' + c + '">' + w + '</span>';
const html = (chapters = [0, 1, 2]) => chapters.map(c => texts[c].map((w, i) => span(w, offset(c, i))).join('')).join('');
const chapterPath = (chapter: number) => '/body/DocFragment' + (chapter ? '[' + (chapter + 1) + ']' : '') + '/body';

function book(bodies: string[], navigation?: 'nav' | 'ncx', labels?: string[], wrongFragment = false) {
  const entries = bodies.map((body, i) => [`c${i}.xhtml`, '<html><body>' + body + '</body></html>']);
  const extra = navigation === 'nav' ? '<item id="toc" href="toc.xhtml" properties="nav" media-type="application/xhtml+xml"/>'
    : navigation === 'ncx' ? '<item id="toc" href="toc.ncx" media-type="application/x-dtbncx+xml"/>' : '';
  return archive({
    'META-INF/container.xml': '<container><rootfiles><rootfile full-path="package.opf"/></rootfiles></container>',
    'package.opf': '<package><manifest>' + extra + entries.map(([path], i) => `<item id="c${i}" href="${path}"/>`).join('')
      + '</manifest><spine' + (navigation === 'ncx' ? ' toc="toc"' : '') + '>'
      + entries.map((_, i) => `<itemref idref="c${i}"/>`).join('') + '</spine></package>',
    ...Object.fromEntries(entries),
    ...(navigation === 'nav' ? { 'toc.xhtml': '<html xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc">'
      + labels!.map((title, i) => `<a href="c${i}.xhtml#${wrongFragment ? 'later' : 'heading'}">${title}</a>`).join('') + '</nav></body></html>' }
      : navigation === 'ncx' ? { 'toc.ncx': '<ncx><navMap>'
        + labels!.map((title, i) => `<navPoint><navLabel><text>${title}</text></navLabel><content src="c${i}.xhtml#${wrongFragment ? 'later' : 'heading'}"/></navPoint>`).join('') + '</navMap></ncx>' }
        : {}),
  });
}
const paragraphs = texts.map(words => '<p>' + words.join(' ') + '</p>');

it('round trips 600 deterministic word positions and Unicode codepoint offsets', async () => {
  const epub = book(texts.map(words => '<p>😀 ' + words.join(' ') + '</p>'));
  const map = await buildReadingMap(epub, html(), length, DOC);
  let seed = 17;
  for (let n = 0; n < 600; n++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const c = seed % 3;
    const i = (seed >>> 9) % 230; // leave enough following text for the 36-letter window
    const path = chapterPath(c) + '/p/text().' + (2 + i * (Array.from(texts[c][0]).length + 1));
    expect(wordAt(map, offset(c, i))).toEqual({ offset: offset(c, i), path });
    expect(wordOffset(map, path)).toBe(offset(c, i));
  }
});

it('reports accepted word starts per spine without changing the map or exposing text', async () => {
  const epub = book(paragraphs);
  const reports: AlignmentReport[] = [];
  const map = await buildReadingMap(epub, html([0, 2]), length, DOC, r => reports.push(r));
  expect(await buildReadingMap(epub, html([0, 2]), length, DOC)).toEqual(map);
  expect(Object.keys(map).sort()).toEqual(['document', 'length', 'rows']);
  const [report] = reports;
  expect(report).toMatchObject({ kind: 'words', total: 720, remoteWords: 480,
    chapters: [{ spine: 0, total: 240 }, { spine: 1, total: 240, matched: 0 }, { spine: 2, total: 240 }] });
  expect(report.matched).toBe(report.chapters.reduce((sum, c) => sum + c.matched, 0));
  expect(report.chapters[0].matched).toBeGreaterThan(230);
  expect(report.chapters[2].matched).toBeGreaterThan(230);
  expect(JSON.stringify(report)).not.toContain(texts[0][0]);
  expect(wordAt(map, offset(1, 50))).toBeUndefined();
});

it('reports a rejected alignment but still requires the existing coverage threshold', async () => {
  const reports: AlignmentReport[] = [];
  await expect(buildReadingMap(book(paragraphs), html([0]), length, DOC, r => reports.push(r))).rejects.toThrow('Too little');
  expect(reports[0].matched).toBeLessThan(720 * 0.6);
  expect(reports[0].total).toBe(720);
});

it.each([['IV', 'Chapter Twenty-One', 'Kapitel einundzwanzig'], ['One', 'Fejezet kettő', '3. fejezet']])(
  'supports numbered paragraph headings in multiple forms (%s, %s, %s)', async (...headings) => {
    const epub = book(paragraphs.map((p, i) => '<p>' + headings[i] + '</p><p/>' + p));
    const code = await chapterCode(epub);
    const report: AlignmentReport[] = [];
    const chapter = buildChapterMap(code, html(), length, DOC, r => report.push(r));
    const full = await buildReadingMap(epub, html(), length, DOC);
    for (let c = 0; c < 3; c++) {
      const prefix = chapterPath(c);
      expect(wordOffset(chapter, prefix + '/p')).toBe(offset(c, 0));
      expect(wordAt(chapter, offset(c, 0))?.path).toBe(prefix + '/p[3]');
      expect(wordOffset(full, prefix + '/p')).toBe(offset(c, 0));
      expect(wordAt(full, offset(c, 0))?.path).toBe(prefix + '/p[3]/text().0');
    }
    expect(report[0]).toMatchObject({ kind: 'chapters', matched: 3, total: 3 });
  });

it.each(['nav', 'ncx'] as const)('uses the %s label only when it refers to the opening', async navigation => {
  const labels = ['The Northern Gate', 'The Long Road', 'A New Start'];
  const bodies = paragraphs.map((p, i) => '<p id="heading">' + labels[i] + '</p>' + p);
  const epub = book(bodies, navigation, labels);
  const code = await chapterCode(epub);
  const map = buildChapterMap(code, html(), length, DOC);
  for (let c = 0; c < 3; c++) expect(wordOffset(map, chapterPath(c) + '/p')).toBe(offset(c, 0));
  const wrong = book(bodies, navigation, labels, true);
  await expect(chapterCode(wrong)).rejects.toThrow();
  const full = await buildReadingMap(wrong, html(), length, DOC);
  expect(wordOffset(full, chapterPath(0) + '/p')).toBeUndefined();
});

it('supports a semantic heading in the full map without changing the compact chapter format', async () => {
  const epub = book(paragraphs.map((p, i) => '<h2>Chapter ' + (i + 1) + '</h2>' + p));
  const map = await buildReadingMap(epub, html(), length, DOC);
  expect(wordOffset(map, chapterPath(0) + '/h2')).toBe(offset(0, 0));
  expect(wordAt(map, offset(0, 0))?.path).toBe(chapterPath(0) + '/p/text().0');
  await expect(chapterCode(epub)).rejects.toThrow();
});

it('does not jump over another meaningful heading before the first paragraph', async () => {
  const epub = book(paragraphs.map((p, i) => '<h2>Chapter ' + (i + 1) + '</h2><h3>Another heading</h3>' + p));
  const map = await buildReadingMap(epub, html(), length, DOC);
  expect(wordOffset(map, chapterPath(0) + '/h2')).toBeUndefined();
  expect(wordAt(map, offset(0, 0))?.path).toBe(chapterPath(0) + '/p/text().0');
});

it('rejects a repeated chapter opening rather than guessing', async () => {
  const headings = texts.map(() => '<p>Chapter IV</p><p>' + texts[0].join(' ') + '</p>');
  const code = await chapterCode(book(headings));
  await expect(buildReadingMap(book(headings), html([0]), length, DOC)).rejects.toThrow();
  expect(() => buildChapterMap(code, html([0]), length, DOC)).toThrow();
});

it('does not mistake an unprefixed ordinary word for a large Roman number', async () => {
  const epub = book(paragraphs.map(p => '<p>MIX</p>' + p));
  await expect(chapterCode(epub)).rejects.toThrow();
  const map = await buildReadingMap(epub, html(), length, DOC);
  expect(wordOffset(map, chapterPath(0) + '/p')).toBeUndefined();
});
