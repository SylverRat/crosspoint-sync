import { createHash } from 'node:crypto';
import type { Node, Element } from '@xmldom/xmldom';
import { parseHTML } from 'linkedom';
import { epubBodies, loadEpubMap } from './bookfusion-epub.js';
import { compareXPointers } from '../models/xpointer.js';
import { getMatch, latestProgress } from './store.js';
import type { ConnectorContext } from './types.js';

// Each row is an EPUB text node, then pairs of codepoint and ElevenReader
// character offsets. No words, HTML, paths on disk or book metadata are saved.
type Row = [string, number[]];
export type ReadingMap = { document: string; length: number; rows: Row[] };
const canon = (path: string) => path.replace(/\[1\]/g, '');
const letters = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const windowSize = 36;

// Compare the next 36 letters at a word boundary. Ignore whitespace, inline
// markup, punctuation and ambiguous phrases such as repeated chapter headers.
function indexWords(html: string, length: number) {
  const { document } = parseHTML('<html><body>' + html + '</body></html>');
  const words: [number, number][] = [];
  let stream = '', previous = -1;
  for (const span of document.querySelectorAll('span[c]')) {
    const raw = span.getAttribute('c')!;
    const c = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(c) || c <= previous || c >= length) {
      throw Error('Invalid ElevenReader word offsets.');
    }
    previous = c;
    const token = letters(span.textContent ?? '');
    if (!token) continue;
    words.push([stream.length, c]);
    stream += token;
  }
  const index = new Map<string, number>();
  for (const [at, c] of words) {
    const key = stream.slice(at, at + windowSize);
    if (key.length === windowSize) index.set(key, index.has(key) ? -1 : c);
  }
  return { index, count: words.length };
}

// A short private import code can travel from a machine that has the EPUB
// to the Sync host. Only direct, numbered chapter openings are represented.
const prefix = (key: string) => createHash('sha256').update(key).digest().subarray(0, 6);
const basePath = (chapter: number) => canon('/body/DocFragment[' + (chapter + 1) + ']/body');

function opening(body: Element) {
  const ps = Array.from(body.childNodes).filter(p => p.nodeType === 1 && p.localName === 'p');
  if (!/^\d{1,4}\.?$/.test(ps[0]?.textContent?.trim() ?? '')) return;
  const i = ps.findIndex((p, i) => i > 0 && letters(p.textContent ?? '').length > 0);
  if (i < 1 || i >= 16) return;
  const key = letters(ps.slice(i, i + 4).map(p => p.textContent).join('')).slice(0, windowSize);
  if (key.length === windowSize) return { p: i + 1, key };
}

export async function chapterCode(epub: Buffer) {
  const parts: Buffer[] = [];
  for await (const { body, index } of epubBodies(epub)) {
    const start = opening(body);
    if (!start) continue;
    const entry = Buffer.alloc(9);
    entry.writeUInt16BE(index);
    entry[2] = start.p;
    prefix(start.key).copy(entry, 3);
    parts.push(entry);
  }
  if (parts.length < 3) throw Error('Too few numbered chapters. Import the original EPUB instead.');
  return 'chapters:' + Buffer.concat(parts).toString('base64url');
}

export function buildChapterMap(code: string, html: string, length: number, document: string): ReadingMap {
  // Each nine-byte entry encodes to exactly twelve base64url characters.
  if (!/^chapters:(?:[A-Za-z0-9_-]{12}){3,}$/.test(code)) throw Error('Invalid chapter code.');
  const data = Buffer.from(code.slice('chapters:'.length), 'base64url');
  const hits = new Map<string, number | undefined>();
  for (let i = 0; i < data.length; i += 9) {
    if (data[i + 2] < 2 || data[i + 2] > 16 || (i && data.readUInt16BE(i) <= data.readUInt16BE(i - 9))) {
      throw Error('Invalid chapter code.');
    }
    // A repeated opening on either side cannot identify a unique chapter.
    const id = data.toString('hex', i + 3, i + 9);
    hits.set(id, hits.has(id) ? -1 : undefined);
  }
  const { index } = indexWords(html, length);
  for (const [key, c] of index) {
    const id = prefix(key).toString('hex');
    if (hits.has(id)) hits.set(id, hits.get(id) === undefined ? c : -1);
  }
  const rows: Row[] = [];
  let previous = -1;
  for (let i = 0; i < data.length; i += 9) {
    const c = hits.get(data.toString('hex', i + 3, i + 9));
    if (c === undefined || c <= previous) continue;
    const path = basePath(data.readUInt16BE(i)) + '/p';
    rows.push([path, [0, c]], [path + '[' + data[i + 2] + ']', [0, c]]);
    previous = c;
  }
  if (rows.length / 2 < Math.max(3, data.length / 9 * 0.75)) throw Error('Chapter code does not match this upload.');
  return { document, length, rows };
}

export async function buildReadingMap(epub: Buffer, html: string, length: number, document: string): Promise<ReadingMap> {
  const { index, count } = indexWords(html, length);
  const candidates = new Map<number, [string, number, string?] | null>();
  let total = 0;
  for await (const { body, index: chapter } of epubBodies(epub)) {
    const base = basePath(chapter);
    const starts: [string, number, number][] = [];
    let stream = '';
    function visit(parent: Node, path: string, depth: number) {
      if (depth > 64) throw Error('EPUB nesting too deep.');
      const siblings = new Map<string, number>();
      for (let node = parent.firstChild; node; node = node.nextSibling) {
        const name = node.nodeType === 1 ? node.localName : [3, 4].includes(node.nodeType) ? 'text()' : null;
        if (!name || name === 'script' || name === 'style') continue;
        const n = (siblings.get(name) ?? 0) + 1;
        siblings.set(name, n);
        const here = path + '/' + name + (n === 1 ? '' : '[' + n + ']');
        if (name !== 'text()') { visit(node, here, depth + 1); continue; }
        // Soft hyphens count toward the XPointer but do not split a spoken word.
        let offset = 0;
        for (const part of (node.nodeValue ?? '').matchAll(/[\p{L}\p{M}\p{N}\u00ad\u200b]+|[^\p{L}\p{M}\p{N}\u00ad\u200b]+/gu)) {
          const token = letters(part[0]);
          if (token) starts.push([here, offset, stream.length]);
          offset += Array.from(part[0]).length;
          stream += token;
        }
      }
    }
    visit(body, base, 0);
    // ElevenReader may omit the number and images that precede the prose.
    const start = opening(body);
    const first = start && index.get(start.key);
    const p = base + '/p';
    total += starts.length;
    for (const [path, offset, at] of starts) {
      const c = index.get(stream.slice(at, at + windowSize));
      if (c === undefined || c < 0) continue;
      const openingPath = start && path.startsWith(p + '[' + start.p + ']/') && c === first ? p : undefined;
      candidates.set(c, candidates.has(c) ? null : [path, offset, openingPath]);
    }
  }
  // An extract in the local front matter can repeat later prose, even if the
  // service omitted the extract. Discard both occurrences before ordering.
  const rows: Row[] = [];
  let last = -1, matched = 0;
  for (const [c, candidate] of candidates) {
    if (!candidate || c <= last) continue;
    const [path, offset, openingPath] = candidate;
    if (openingPath && !rows.at(-1)?.[0].startsWith(openingPath + '/')) {
      rows.push([openingPath, [0, c]]);
    }
    if (rows.at(-1)?.[0] !== path) rows.push([path, []]);
    rows.at(-1)![1].push(offset, c);
    matched++;
    last = c;
  }
  if (matched < 8 || matched < Math.max(count, total) * 0.6) {
    throw Error('Too little matching text. Check that the EPUB and ElevenReader upload are the same edition.');
  }
  return { document, length, rows };
}

function storedMap(ctx: ConnectorContext, id: string): ReadingMap | undefined {
  const bytes = loadEpubMap(ctx, 'elevenreader', id)?.get('words-v1');
  return bytes ? JSON.parse(bytes.toString()) : undefined;
}

// The cache is shared by all documents matched to the same ElevenReader upload.
export function hasWordMap(ctx: ConnectorContext, id: string) {
  return storedMap(ctx, id)?.rows.some(([path]) => path.includes('/text()')) ?? false;
}

export function readingMap(ctx: ConnectorContext | undefined, id: string, length?: number) {
  if (!ctx?.document) return;
  const map = storedMap(ctx, id);
  if (map?.document === ctx.document && (length === undefined || map.length === length)) return map;
}

export function wordOffset(map: ReadingMap, progress: string | undefined) {
  if (!progress?.startsWith('/body')) return;
  const path = canon(progress);
  const point = /^(.*\/text\(\)(?:\[\d+\])?)\.(\d+)$/.exec(path);
  const at = point ? Number(point[2]) : 0;
  const row = map.rows.find(([p]) => point ? p === point[1] : p === path || p === path + '/text()');
  if (!row) return;
  const pairs = row[1];
  let i = 0;
  while (i + 2 < pairs.length && pairs[i + 2] <= at) i += 2;
  if (Math.abs(pairs[i] - at) <= (point ? 60 : 4)) return pairs[i + 1];
}

// Rows are ordered by character offset. Choose the last equal row so that
// a chapter alias resolves to its first prose paragraph, not the heading.
export function wordAt(map: ReadingMap, offset: number) {
  let lo = 0, hi = map.rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (map.rows[mid][1][1] <= offset) lo = mid + 1;
    else hi = mid;
  }
  if (!lo) return;
  const [path, pairs] = map.rows[lo - 1];
  let i = pairs.length - 2;
  while (i > 0 && pairs[i + 1] > offset) i -= 2;
  const at = pairs[i + 1];
  if (offset - at > 60) return;
  return { offset: at, path: path.includes('/text()') ? path + '.' + pairs[i] : path };
}

// A known word outranks a page fraction. Leave the decision to the normal
// percentage comparison when the map cannot locate both positions.
export function mappedProgress(ctx: ConnectorContext, id: string, offset: number, length: number) {
  const map = readingMap(ctx, id, length);
  if (!map) return;
  const word = wordAt(map, offset);
  const progress = word?.path;
  const local = latestProgress(ctx.db, ctx.userId, map.document);
  if (!local || local.percentage === 1) return { progress };
  if (local.device_id === 'elevenreader') {
    // Upgrade a borrowed page after import without moving the audio.
    const upgrade = progress && progress !== local.progress && offset / length === local.percentage;
    return { progress, further: upgrade ? true : undefined };
  }
  const at = wordOffset(map, local.progress);
  if (at !== undefined && word) return { progress, further: word.offset > at };
  if (at !== undefined && offset <= at) return { further: false };
  if (progress && (compareXPointers(progress, local.progress) ?? 1) <= 0) return { further: false };
  return { progress };
}

export function mappedAhead(ctx: ConnectorContext & { document: string }, current: { percentage: number; progress: string }, path: string) {
  const id = getMatch(ctx.db, ctx.userId, 'elevenreader', ctx.document)?.external_id;
  const map = id && readingMap(ctx, id);
  // A percentage-only import may have borrowed an unrelated nearby page.
  if (!map) return (compareXPointers(path, current.progress) ?? 0) > 0;
  if (wordAt(map, Math.round(current.percentage * map.length))?.path !== current.progress) return false;
  const at = wordOffset(map, path);
  return at !== undefined && at / map.length > current.percentage;
}
