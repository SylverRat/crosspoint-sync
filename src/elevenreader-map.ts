// Local one-time import. No public upload endpoint or EPUB storage.
import { readFileSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fetchTransport } from './connectors/registry.js';
import { decryptCredential, getAccount, getMatch, stillLinkedAs } from './connectors/store.js';
import { mappingSource } from './connectors/elevenreader.js';
import { buildChapterMap, buildReadingMap, chapterCode, hasWordMap, type AlignmentReport } from './connectors/elevenreader-map.js';
import { MAX_ARCHIVE, saveEpubMap } from './connectors/bookfusion-epub.js';
import { withTransaction } from './db/db.js';

function reportAlignment(report: AlignmentReport) {
  const ratio = (matched: number, total: number) => total ? (100 * matched / total).toFixed(1) + '%' : 'n/a';
  const unit = report.kind === 'words' ? 'word starts' : 'chapter openings';
  console.log(`Matched ${unit}: ${report.matched}/${report.total} (${ratio(report.matched, report.total)})`);
  if (report.remoteWords !== undefined) {
    console.log(`ElevenReader word starts: ${report.matched}/${report.remoteWords} (${ratio(report.matched, report.remoteWords)})`);
  }
  for (const { spine, matched, total } of report.chapters) {
    console.log(`Spine ${spine + 1}: ${matched}/${total} (${ratio(matched, total)})`);
  }
}

async function main(db: DatabaseSync) {
  const [, , username, file, doc] = process.argv;
  if (!username || !file) throw Error('Usage: elevenreader-map.js USER EPUB_FILE_OR_CHAPTER_CODE [DOCUMENT]');
  const choices = db.prepare(`SELECT m.user_id AS userId, m.document, m.external_id AS externalId, d.title
    FROM connector_matches m JOIN users u ON u.id=m.user_id LEFT JOIN documents d USING(user_id,document)
    WHERE m.connector_id='elevenreader' AND m.external_id IS NOT NULL AND u.username=?`).all(username) as
    { userId: number; document: string; externalId: string; title: string | null }[];
  const choice = doc ? choices.find(m => m.document === doc) : choices.length === 1 ? choices[0] : null;
  if (!choice) {
    for (const m of choices) console.log(m.document, JSON.stringify(m.title));
    throw Error(choices.length ? 'Run again with the document ID as the last argument.' : 'Match the book in ElevenReader first.');
  }
  const { userId, document, externalId } = choice;
  const account = getAccount(db, userId, 'elevenreader');
  if (!account?.enabled || account.status !== 'ok') throw Error('Link ElevenReader first.');
  const epub = file.startsWith('chapters:') ? null : readBook(file);
  const { length, html } = await mappingSource(decryptCredential(account, db), fetchTransport, externalId);
  const map = epub ? await buildReadingMap(epub, html, length, document, reportAlignment)
    : buildChapterMap(file, html, length, document, reportAlignment);
  const bytes = Buffer.from(JSON.stringify(map));
  withTransaction(db, () => {
    if (!stillLinkedAs(db, account) || getMatch(db, userId, 'elevenreader', document)?.external_id !== externalId) {
      throw Error('The link or match changed. Try again.');
    }
    if (!epub && hasWordMap({ db, userId }, externalId)) {
      throw Error('A full word map already exists. Keeping it.');
    }
    saveEpubMap({ db, userId }, 'elevenreader', externalId, new Map([['words-v1', bytes]]));
  });
  console.log(epub ? 'Word map saved.' : 'Matched chapters: ' + map.rows.length / 2);
}

function readBook(file: string) {
  const stat = statSync(file);
  if (!stat.isFile() || stat.size > MAX_ARCHIVE) throw Error('Expected an EPUB file up to 200 MiB.');
  return readFileSync(file);
}

try {
  if (process.argv[2] === '--chapter-code') {
    if (!process.argv[3]) throw Error('Usage: elevenreader-map.js --chapter-code EPUB_FILE');
    console.log(await chapterCode(readBook(process.argv[3])));
  } else {
    if (!process.env.DATABASE_PATH || !statSync(process.env.DATABASE_PATH).isFile()) throw Error('Missing database.');
    const db = new DatabaseSync(process.env.DATABASE_PATH);
    try { db.exec('PRAGMA busy_timeout=5000'); await main(db); } finally { db.close(); }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Map import failed.');
  process.exitCode = 1;
}
