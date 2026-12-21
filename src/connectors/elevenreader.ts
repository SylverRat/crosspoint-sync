import { createHash } from 'node:crypto';
import { compareXPointers } from '../models/xpointer.js';
import { readCapped } from '../models/library.js';
import { readingMap, wordOffset, wordAt, mappedProgress } from './elevenreader-map.js';
import { decryptCredential, getAccount, getMatch, latestProgress } from './store.js';
import { extractTitleAuthor, normalizeAuthor, normalizeText } from './matching.js';
import {
  ConnectorOperationError, SAVE_CREDENTIAL, type Connector, type ConnectorContext, type InboundChange, type ExternalBook,
  type HttpTransport, type SavableCredential,
} from './types.js';

// Unofficial ElevenReader web API. See docs/API.md for protocol references.
// The public Firebase project identifier belongs to the web app, not the user.
const AUTH = 'https://securetoken.googleapis.com/v1/token?key=AIzaSyDSJy4Xs8dz8NNlAImw1CKWbWl23JTf-F0';
const READER = 'https://api.elevenlabs.io/v1/reader';
const RELINK = 'Link ElevenReader again with a fresh Firebase refresh token.';
type Json = Record<string, unknown>;
type Session = { bearer: string; expires: number; books?: { items: ExternalBook[]; expires: number } };

// Backfill and the search picker reuse metadata, never listening positions.
const sessions = new Map<string, Session>();
const refreshing = new Map<string, Promise<{ fresh: Session; next: string }>>();
const fingerprint = (value: string) => createHash('sha256').update(value).digest('hex');
const invalid = () => new ConnectorOperationError('Incomplete ElevenReader response. Try again later.', true);

async function send(http: HttpTransport, url: string, init: Parameters<HttpTransport>[1]) {
  try {
    return await http(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(12_000) });
  } catch {
    throw new ConnectorOperationError('Could not reach ElevenReader. Try again later.', true);
  }
}

async function object(res: Awaited<ReturnType<HttpTransport>>): Promise<Json> {
  const value = await res.json().catch(() => null);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  return value as Json;
}

async function session(cred: SavableCredential, http: HttpTransport, force = false): Promise<Session> {
  const token = typeof cred.token === 'string' ? cred.token.trim() : '';
  if (!token || token.length > 8192 || /\s/.test(token)) throw new ConnectorOperationError(RELINK, false, true);
  const key = fingerprint(token);
  const cached = sessions.get(key);
  if (!force && cached && cached.expires > Date.now()) return cached;
  sessions.delete(key);
  let pending = refreshing.get(key);
  if (!pending) {
    pending = exchange(token, http).finally(() => refreshing.delete(key));
    refreshing.set(key, pending);
  }
  const { fresh, next } = await pending;
  if (next !== cred.token) {
    cred.token = next;
    cred[SAVE_CREDENTIAL]?.();
  }
  return fresh;
}

async function exchange(token: string, http: HttpTransport) {
  const res = await send(http, AUTH, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: token }).toString(),
  });
  if ([400, 401, 403].includes(res.status)) throw new ConnectorOperationError(RELINK, false, true);
  if (res.status !== 200) throw new ConnectorOperationError(`ElevenReader sign-in failed (HTTP ${res.status}).`, true);
  const data = await object(res);
  const ttl = Number(data.expires_in);
  if (typeof data.id_token !== 'string' || !data.id_token || !Number.isFinite(ttl) || ttl <= 0) throw invalid();
  const next = typeof data.refresh_token === 'string' && data.refresh_token ? data.refresh_token : token;
  for (const [id, old] of sessions) if (old.expires <= Date.now()) sessions.delete(id);
  const fresh = { bearer: data.id_token, expires: Date.now() + (Math.min(ttl, 3600) - 60) * 1000 };
  if (sessions.size >= 64) sessions.delete(sessions.keys().next().value!);
  sessions.set(fingerprint(next), fresh);
  return { fresh, next };
}

async function request(cred: SavableCredential, http: HttpTransport, path: string, patch?: Json) {
  const run = (s: Session) => send(http, READER + path, {
    method: patch ? 'PATCH' : 'GET',
    headers: { Authorization: 'Bearer ' + s.bearer, ...(patch && { 'Content-Type': 'application/json' }) },
    body: patch && JSON.stringify(patch),
  });
  let res = await run(await session(cred, http));
  if (res.status === 401) {
    const renewed = await session(cred, http, true);
    // Retry a write through the queue so it reads the position and checks the match again.
    if (patch) throw new ConnectorOperationError('ElevenReader session renewed. Recheck position before sending.', true);
    res = await run(renewed);
  }
  if (res.status === 401) throw new ConnectorOperationError(RELINK, false, true);
  if (res.status === 403) throw new ConnectorOperationError('ElevenReader denied access to this resource.', false);
  if (res.status === 404) throw new ConnectorOperationError('ElevenReader book not found. Check the match.', false);
  if (res.status < 200 || res.status >= 300) {
    throw new ConnectorOperationError(`ElevenReader returned HTTP ${res.status}.`,
      res.status >= 500 || [408, 409, 425, 429].includes(res.status));
  }
  if (patch) await res.body?.cancel().catch(() => {});
  return res;
}

const validId = (id: unknown): id is string => typeof id === 'string' && /^[a-zA-Z0-9:_-]{1,128}$/.test(id);

async function library(cred: SavableCredential, http: HttpTransport): Promise<ExternalBook[]> {
  const s = await session(cred, http);
  if (s.books && s.books.expires > Date.now()) return s.books.items;
  const books = new Map<string, ExternalBook>();
  const seen = new Set<string>();
  const query = new URLSearchParams({ page_size: '500' });
  for (;;) {
    const page = await object(await request(cred, http, '/collections/books?' + query));
    if (!Array.isArray(page.items)) throw invalid();
    for (const item of page.items) {
      if (!validId(item?.read_id) || typeof item.title !== 'string' || !item.title.trim()) continue;
      books.set(item.read_id, { externalId: item.read_id, title: item.title.trim(),
        author: typeof item.author === 'string' ? item.author.trim() : null });
    }
    const cursor = page.next_cursor;
    if (page.has_more === false || (!page.has_more && !cursor)) break;
    if (typeof cursor !== 'string' || !cursor || seen.has(cursor) || seen.size >= 99) throw invalid();
    seen.add(cursor);
    query.set('next_cursor', cursor);
  }
  const items = [...books.values()];
  s.books = { items, expires: Date.now() + 30_000 };
  return items;
}

async function position(cred: SavableCredential, http: HttpTransport, id: string) {
  if (!validId(id)) throw new ConnectorOperationError('Invalid ElevenReader book ID.', false);
  const path = '/reads/' + encodeURIComponent(id);
  const read = await object(await request(cred, http, path));
  const length = read.char_count;
  if (read.read_id !== id || typeof length !== 'number' || !Number.isSafeInteger(length) || length <= 0) throw invalid();
  const finished = typeof read.completed_at_unix === 'number' && read.completed_at_unix > 0;
  const raw = read.last_listened_char_offset ?? undefined;
  if (raw !== undefined && (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0 || raw > length)) throw invalid();
  const offset = finished ? length : raw ?? (read.marked_as_unread === true ? 0 : undefined);
  if (offset === undefined) throw invalid();
  return { path, offset, length, reported: finished || raw !== undefined };
}

/** Only the local, explicit import command needs access to the book text. */
export async function mappingSource(cred: SavableCredential, http: HttpTransport, id: string) {
  const { path, length } = await position(cred, http, id);
  const res = await request(cred, http, path + '/simple-html?make_pageable=false');
  if (res.status !== 200) throw invalid();
  const bytes = await readCapped(res, 24 * 1024 * 1024);
  if (!bytes) throw new Error('ElevenReader HTML exceeds 24 MiB.');
  return { length, html: bytes.toString('utf8') };
}

type Place = NonNullable<ReturnType<typeof latestProgress>>;
type Listening = { offset: number; length: number };
type Checkpoint = Listening & { reader: string; progress: string; device: string };
const observed = new WeakMap<InboundChange, { remote: Listening; saved: string | null }>();
const readerKey = (p: { percentage: number; progress: string }) =>
  fingerprint(JSON.stringify([p.percentage, p.progress.replace(/\[1\]/g, '')]));

function snapshot(ctx: ConnectorContext | undefined, id: string) {
  if (!ctx?.document) return null;
  const row = getMatch(ctx.db, ctx.userId, 'elevenreader', ctx.document);
  return row?.external_id === id ? row.snapshot : null;
}

function checkpoint(saved: string | null, length: number): Checkpoint | null {
  try {
    const p = saved && JSON.parse(saved);
    return p?.length === length && Number.isSafeInteger(p.offset) && p.offset >= 0 &&
      p.offset <= length && typeof p.reader === 'string' && typeof p.progress === 'string' &&
      typeof p.device === 'string' ? p : null;
  } catch { return null; }
}

function remember(ctx: ConnectorContext | undefined, id: string, remote: Listening, local: Place, saved: string | null) {
  if (!ctx?.document) return;
  const value: Checkpoint = { offset: remote.offset, length: remote.length, reader: readerKey(local),
    progress: local.progress, device: local.device_id };
  ctx.db.prepare(`UPDATE connector_matches SET snapshot = ? WHERE user_id = ? AND document = ?
    AND connector_id = 'elevenreader' AND external_id = ? AND snapshot IS ?`)
    .run(JSON.stringify(value), ctx.userId, ctx.document, id, saved);
}

function targetOffset(ctx: ConnectorContext | undefined, id: string, remote: Listening, pct: number,
  progress: string | undefined, listening = false) {
  const map = !listening && pct > 0 && pct < 1 ? readingMap(ctx, id, remote.length) : undefined;
  return (map ? wordOffset(map, progress) : undefined) ??
    (pct === 1 ? remote.length : Math.min(remote.length - 1, Math.floor(pct * remote.length + 1e-8)));
}

export const elevenReaderConnector: Connector = {
  id: 'elevenreader', displayName: 'ElevenReader', tier: 2, beta: true,
  capabilities: { read: true, write: true }, carries: ['progress', 'finished'], credentialKind: 'token',

  async validate(cred, http) {
    try {
      await session(cred, http, true);
      const page = await object(await request(cred, http, '/collections/books?page_size=1'));
      if (!Array.isArray(page.items)) throw invalid();
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof ConnectorOperationError ? e.message : RELINK };
    }
  },

  async revoke(cred) {
    // Drop the local cache only. The session belongs to the user's web browser.
    if (typeof cred.token === 'string') sessions.delete(fingerprint(cred.token));
  },

  async search(cred, query, http) {
    const q = normalizeText(query);
    return (await library(cred, http)).filter(b => b.externalId === query ||
      (q && normalizeText(b.title + ' ' + (b.author ?? '')).includes(q)));
  },

  async match(cred, doc, http) {
    const wanted = extractTitleAuthor(doc);
    if (!wanted) return null;
    const title = normalizeText(wanted.title);
    const author = normalizeAuthor(wanted.author);
    if (!title) return null;
    const matches = (await library(cred, http)).filter(b => normalizeText(b.title) === title &&
      (!author || !b.author || normalizeAuthor(b.author) === author));
    // Two uploads of the same edition can have independent listening histories.
    if (matches.length !== 1) return null;
    const book = matches[0];
    return { ...book, confidence: author && book.author ? 1 : 0.85, queryUsed: wanted.title };
  },

  async pullProgress(cred, match, http, _since, ctx) {
    const id = match.externalId;
    const saved = snapshot(ctx, id);
    const remote = await position(cred, http, id);
    if (!remote.reported || snapshot(ctx, id) !== saved) return null;
    const { offset, length } = remote;
    const local = ctx?.document ? latestProgress(ctx.db, ctx.userId, ctx.document) : null;
    const prior = checkpoint(saved, length);
    const mapped = offset < length && ctx?.document ? mappedProgress(ctx, id, offset, length) : undefined;
    const readerMoved = local && prior && readerKey(local) !== prior.reader;
    const confirmed = !!(local && prior && !readerMoved && offset !== prior.offset);
    const target = local && targetOffset(ctx, id, remote, local.percentage, local.progress, local.device_id === 'elevenreader');
    const map = readingMap(ctx, id, length);
    const sameWord = local && map && local.device_id !== 'elevenreader' &&
      wordAt(map, offset)?.offset === wordOffset(map, local.progress) && wordOffset(map, local.progress) !== undefined;
    // Refuse to acknowledge a different account after an in-flight request.
    const account = ctx && getAccount(ctx.db, ctx.userId, 'elevenreader');
    if (ctx && (!account?.enabled || account.status !== 'ok' || decryptCredential(account).token !== cred.token)) return null;
    if (local && (offset === target || sameWord) && mapped?.further !== true) {
      remember(ctx, id, remote, local, saved);
      return null;
    }
    // A previous agreement permits a listening rewind, but a stale observation
    // of that agreement must not replace a reader's pending new position.
    if (prior && offset === prior.offset &&
        !(local?.device_id === 'elevenreader' && mapped?.further === true)) return null;
    if (!confirmed && (!offset || mapped?.further === false)) return null;
    const change: InboundChange = { externalId: id, percentage: offset / length, finished: offset === length,
      ...mapped, ...(confirmed && { further: true, observedMove: true }),
      precise: true, furthestReadOnly: !confirmed, updatedAtMs: Date.now() };
    observed.set(change, { remote, saved });
    return change;
  },

  progressStored(match, change, ctx) {
    const observation = observed.get(change);
    const local = ctx.document && latestProgress(ctx.db, ctx.userId, ctx.document);
    if (observation && local) remember(ctx, match.externalId, observation.remote, local, observation.saved);
  },

  async push(cred, match, ev, http, ctx) {
    if (ev.kind !== 'progress' && ev.kind !== 'finished') return { ok: true };
    // CrossPoint labels the last 2% "finished" even with pages left.
    const pct = ev.percentage ?? (ev.kind === 'finished' ? 1 : NaN);
    if (!Number.isFinite(pct) || pct < 0 || pct > 1) {
      return { ok: false, retryable: false, error: 'Invalid reading percentage.' };
    }
    const id = match.externalId;
    const context = ctx && { ...ctx, document: ev.document };
    const saved = snapshot(context, id);
    const remote = await position(cred, http, id);
    let current: Place | null = null;
    const manual = ev.kind === 'finished' && pct === 1 && ev.progress === undefined;
    // A user may unlink or select a different upload while the GET is in flight.
    if (ctx) {
      const account = getAccount(ctx.db, ctx.userId, 'elevenreader');
      const linked = getMatch(ctx.db, ctx.userId, 'elevenreader', ev.document);
      if (!account?.enabled || account.status !== 'ok' || decryptCredential(account).token !== cred.token ||
          linked?.external_id !== id) {
        throw new ConnectorOperationError('ElevenReader link or book changed. Retry sync.', true);
      }
      current = latestProgress(ctx.db, ctx.userId, ev.document);
      // A manual completion has no reader-position snapshot. Check that the
      // command is still current, rather than treating it as a stale page.
      if (manual) {
        const finished = ctx.db.prepare(`SELECT status, status_at, finished_date FROM documents
          WHERE user_id = ? AND document = ?`).get(ctx.userId, ev.document) as
          { status: string | null; status_at: number | null; finished_date: number | null } | undefined;
        if (finished?.status !== 'finished' || finished.status_at === null ||
            (finished.status_at !== ev.timestamp &&
              (finished.finished_date === null || finished.finished_date + 43200 !== ev.timestamp)) ||
            (current && current.updated_at > finished.status_at)) return { ok: true };
      } else if (!current || current.percentage !== pct || current.progress !== ev.progress) return { ok: true };
      if (snapshot(context, id) !== saved) throw new ConnectorOperationError('Position changed. Retry sync.', true);
    }
    const { length, offset } = remote;
    const target = targetOffset(context, id, remote, pct, ev.progress, current?.device_id === 'elevenreader');
    const prior = checkpoint(saved, length);
    const readerMoved = current && prior && readerKey(current) !== prior.reader;
    const order = current && prior ? compareXPointers(current.progress, prior.progress) : null;
    const mapped = readingMap(context, id, length);
    const exact = mapped && current && wordOffset(mapped, current.progress) !== undefined;
    // A mapped page can open a few characters before the actual listening word.
    if (!manual && current && exact && target === wordAt(mapped, offset)?.offset) {
      remember(context, id, remote, current, saved);
      return { ok: true };
    }
    // Only a changed reader position against the same remote offset permits
    // a backward write. A later unmapped XPath with a smaller fraction isn't a rewind.
    const rewind = remote.reported && prior && readerMoved && offset === prior.offset &&
      (exact || (order !== null ? order <= 0 : current!.device_id === prior.device ||
        (prior.device === 'elevenreader' && !mapped)));
    if (target < offset && !rewind) return { ok: true, note: 'ElevenReader is further ahead. Sync this book to update the reader.' };
    if (target !== offset) {
      await request(cred, http, remote.path, { last_listened_char_offset: target, marked_as_unread: false });
    }
    if (!manual && current && (remote.reported || target !== offset)) remember(context, id, { offset: target, length }, current, saved);
    return { ok: true };
  },
};
