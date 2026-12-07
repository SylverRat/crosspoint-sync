import { createHash } from 'node:crypto';
import { ConnectorOperationError, SAVE_CREDENTIAL, type Connector, type ConnectorContext, type Credential, type ExternalBook, type HttpTransport, type InboundChange, type Match, type OutboundEvent, type PushResult, type SavableCredential, type ValidateResult } from './types.js';
import { decideMatch, extractTitleAuthor, normalizeText, type Candidate } from './matching.js';
import { getMatchSnapshot, latestProgress, setMatchSnapshot } from './store.js';

/**
 * ElevenReader connector (Tier 3, beta). Reader has no documented public API;
 * these endpoints and the Firebase web key were observed in the unofficial
 * mcp-elevenreader project. Keep the scope to reading position only.
 */
const BASE = 'https://api.elevenlabs.io';
// Firebase's public web app key, not a user secret. It can change with the app.
const FIREBASE_API_KEY = 'AIzaSyDSJy4Xs8dz8NNlAImw1CKWbWl23JTf-F0';
const READER_TIMEOUT_MS = 15_000;
const LIBRARY_TTL_MS = 60_000;
const MAX_LIBRARY_PAGES = 200;
const MATCH_THRESHOLD = 0.85;
const SAME_PROGRESS = 0.0005;

interface ElevenReaderCred extends Credential { token: string }
interface FirebaseTokenResponse { id_token?: unknown; refresh_token?: unknown; expires_in?: unknown }
interface ReaderRecord {
  read_id?: unknown;
  id?: unknown;
  title?: unknown;
  author?: unknown;
  char_count?: unknown;
  last_listened_char_offset?: unknown;
  completed_at_unix?: unknown;
  last_listened_at_unix?: unknown;
  updated_at_unix?: unknown;
  last_updated_at_unix?: unknown;
  updated_at?: unknown;
  read?: ReaderRecord;
}
interface AccessToken { value: string; expiresAt: number }
interface ProgressSnapshot { progress?: number; at?: number; calibration?: PercentAnchor[]; lastWrite?: PercentWrite }
interface PercentAnchor { reader: number; crosspoint: number; at: number }
interface PercentWrite { reader: number; crosspoint: number; at: number }
interface PercentMapping { scale: number; offset: number }

const accessTokens = new Map<string, AccessToken>();
const refreshes = new Map<string, Promise<string>>();
const libraries = new Map<string, { expiresAt: number; pending: Promise<Candidate[]> }>();

function tokenOf(cred: Credential): string {
  const token = (cred as ElevenReaderCred).token;
  if (typeof token !== 'string' || !token.trim()) throw new ConnectorOperationError('ElevenReader refresh token is required', false, true);
  return token.trim();
}

function keyOf(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function remember<K, V>(map: Map<K, V>, key: K, value: V, max = 100): void {
  map.delete(key);
  if (map.size >= max) map.delete(map.keys().next().value!);
  map.set(key, value);
}

function numberValue(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
}

function timestampMs(read: ReaderRecord): number | null {
  for (const value of [read.last_listened_at_unix, read.updated_at_unix, read.last_updated_at_unix]) {
    const n = numberValue(value);
    if (n != null && n > 0) return n > 1e12 ? n : n * 1000;
  }
  if (typeof read.updated_at === 'string') {
    const parsed = Date.parse(read.updated_at);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

async function freshAccessToken(cred: Credential, http: HttpTransport): Promise<string> {
  const refreshToken = tokenOf(cred);
  const oldKey = keyOf(refreshToken);
  const cached = accessTokens.get(oldKey);
  if (cached && cached.expiresAt > Date.now() + 60_000) return cached.value;
  const pending = refreshes.get(oldKey);
  if (pending) return pending;

  const job = (async () => {
    const body = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken });
    let response: Awaited<ReturnType<HttpTransport>>;
    try {
      response = await http(`https://securetoken.googleapis.com/v1/token?key=${FIREBASE_API_KEY}`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: body.toString(),
        signal: AbortSignal.timeout(READER_TIMEOUT_MS),
      });
    } catch (error) {
      throw new ConnectorOperationError(`ElevenReader token refresh failed: ${error instanceof Error ? error.message : String(error)}`, true);
    }
    if (response.status === 429 || response.status >= 500) {
      throw new ConnectorOperationError(`ElevenReader token refresh failed (${response.status})`, true);
    }
    if (response.status < 200 || response.status >= 300) {
      throw new ConnectorOperationError('ElevenReader refresh token was rejected; link the service again', false, true);
    }
    let data: FirebaseTokenResponse;
    try { data = await response.json() as FirebaseTokenResponse; }
    catch { throw new ConnectorOperationError('ElevenReader token response was invalid', true); }
    if (typeof data.id_token !== 'string' || !data.id_token) {
      throw new ConnectorOperationError('ElevenReader token response was invalid', true);
    }
    const expiresIn = numberValue(data.expires_in) ?? 3600;
    const rotated = typeof data.refresh_token === 'string' && data.refresh_token ? data.refresh_token : refreshToken;
    if (rotated !== refreshToken) {
      (cred as ElevenReaderCred).token = rotated;
      (cred as SavableCredential)[SAVE_CREDENTIAL]?.();
      accessTokens.delete(oldKey);
    }
    remember(accessTokens, keyOf(rotated), { value: data.id_token, expiresAt: Date.now() + expiresIn * 1000 });
    return data.id_token;
  })();
  refreshes.set(oldKey, job);
  try { return await job; }
  finally { if (refreshes.get(oldKey) === job) refreshes.delete(oldKey); }
}

function authHeaders(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}`, accept: 'application/json', 'content-type': 'application/json' };
}

function apiError(action: string, status: number): ConnectorOperationError {
  const reauth = status === 401 || status === 403;
  return new ConnectorOperationError(
    reauth ? 'ElevenReader authorization expired or was rejected; link the service again' : `ElevenReader ${action} failed (${status})`,
    status === 429 || status >= 500,
    reauth,
  );
}

async function readerRequest(
  cred: Credential,
  path: string,
  http: HttpTransport,
  method = 'GET',
  body?: string,
): Promise<Awaited<ReturnType<HttpTransport>>> {
  const token = await freshAccessToken(cred, http);
  try {
    return await http(`${BASE}${path}`, {
      method,
      headers: authHeaders(token),
      ...(body === undefined ? {} : { body }),
      signal: AbortSignal.timeout(READER_TIMEOUT_MS),
    });
  } catch (error) {
    throw new ConnectorOperationError(`ElevenReader request failed: ${error instanceof Error ? error.message : String(error)}`, true);
  }
}

function recordFrom(raw: unknown): ReaderRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as ReaderRecord;
  return value.read && typeof value.read === 'object' ? value.read : value;
}

function candidateFrom(raw: unknown): Candidate | null {
  const read = recordFrom(raw);
  const id = read?.read_id ?? read?.id;
  if ((typeof id !== 'string' && typeof id !== 'number') || typeof read?.title !== 'string' || !read.title.trim()) return null;
  const author = typeof read.author === 'string' ? read.author : undefined;
  return { externalId: String(id), title: read.title.trim(), author };
}

function candidatesFrom(body: unknown): Candidate[] {
  if (!body || typeof body !== 'object') return [];
  const items = (body as { items?: unknown }).items;
  if (!Array.isArray(items)) return [];
  return items.map(candidateFrom).filter((item): item is Candidate => item !== null);
}

async function loadLibrary(cred: Credential, http: HttpTransport): Promise<Candidate[]> {
  const token = await freshAccessToken(cred, http);
  const cacheKey = keyOf(tokenOf(cred));
  const cached = libraries.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.pending;
  const pending = (async () => {
    const all = new Map<string, Candidate>();
    const seen = new Set<string>();
    let cursor: string | null = null;
    for (let page = 0; page < MAX_LIBRARY_PAGES; page++) {
      const params = new URLSearchParams({ page_size: '500' });
      if (cursor) params.set('next_cursor', cursor);
      const response = await readerRequest(cred, `/v1/reader/collections/books?${params}`, http);
      if (response.status < 200 || response.status >= 300) throw apiError('library request', response.status);
      let body: unknown;
      try { body = await response.json(); }
      catch { throw new ConnectorOperationError('ElevenReader library response was invalid', true); }
      for (const item of candidatesFrom(body)) all.set(item.externalId, item);
      const pageBody = body as { has_more?: unknown; next_cursor?: unknown };
      const next = typeof pageBody.next_cursor === 'string' && pageBody.next_cursor ? pageBody.next_cursor : null;
      if (pageBody.has_more !== true || !next) return [...all.values()];
      if (seen.has(next)) throw new ConnectorOperationError('ElevenReader repeated a library page; try again later', true);
      seen.add(next);
      cursor = next;
    }
    throw new ConnectorOperationError('ElevenReader library exceeded the page limit', true);
  })();
  const entry = { expiresAt: Date.now() + LIBRARY_TTL_MS, pending };
  remember(libraries, cacheKey, entry);
  pending.catch(() => { if (libraries.get(cacheKey) === entry) libraries.delete(cacheKey); });
  return pending;
}

async function validate(cred: Credential, http: HttpTransport): Promise<ValidateResult> {
  try {
    const response = await readerRequest(cred, '/v1/reader/collections/books?page_size=1', http);
    if (response.status >= 200 && response.status < 300) return { ok: true };
    if (response.status === 401 || response.status === 403) return { ok: false, error: 'refresh token rejected' };
    return { ok: false, error: `ElevenReader returned ${response.status}` };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function search(cred: Credential, query: string, http: HttpTransport): Promise<ExternalBook[]> {
  const words = normalizeText(query).split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const pool = await loadLibrary(cred, http);
  return pool.filter(book => {
    const fields = normalizeText(`${book.title} ${book.author ?? ''}`);
    return words.every(word => fields.includes(word));
  }).map(book => ({ externalId: book.externalId, title: book.title, author: book.author ?? null }));
}

async function listCurrentlyReading(cred: Credential, http: HttpTransport): Promise<ExternalBook[]> {
  return (await loadLibrary(cred, http)).map(book => ({ externalId: book.externalId, title: book.title, author: book.author ?? null }));
}

async function refreshLibrary(cred: Credential, http: HttpTransport): Promise<{ count: number }> {
  libraries.delete(keyOf(tokenOf(cred)));
  return { count: (await loadLibrary(cred, http)).length };
}

async function match(cred: Credential, doc: Parameters<Connector['match']>[1], http: HttpTransport): Promise<Match | null> {
  const titleAuthor = extractTitleAuthor(doc);
  if (!titleAuthor) return null;
  const decision = decideMatch(titleAuthor.title, titleAuthor.author, await loadLibrary(cred, http), { threshold: MATCH_THRESHOLD });
  if (!decision.accepted || !decision.best) return null;
  return {
    externalId: decision.best.externalId,
    confidence: decision.best.score,
    queryUsed: titleAuthor.title,
    title: decision.best.title,
    author: decision.best.author ?? null,
  };
}

async function getRead(cred: Credential, match: Match, http: HttpTransport): Promise<ReaderRecord | null> {
  const response = await readerRequest(cred, `/v1/reader/reads/${encodeURIComponent(match.externalId)}`, http);
  if (response.status === 404) return null;
  if (response.status < 200 || response.status >= 300) throw apiError('book lookup', response.status);
  let body: unknown;
  try { body = await response.json(); }
  catch { throw new ConnectorOperationError('ElevenReader book response was invalid', true); }
  return recordFrom(body);
}

function readProgress(read: ReaderRecord): { percentage: number; offset: number; charCount: number; updatedAtMs: number | null; finished: boolean } | null {
  const charCount = numberValue(read.char_count);
  const rawOffset = numberValue(read.last_listened_char_offset);
  if (charCount == null || charCount <= 0 || rawOffset == null || rawOffset < 0) return null;
  const offset = Math.min(charCount, Math.round(rawOffset));
  const completedAt = numberValue(read.completed_at_unix);
  const finished = (completedAt != null && completedAt > 0) || offset >= charCount;
  return {
    percentage: finished ? 1 : offset / charCount,
    offset,
    charCount,
    updatedAtMs: timestampMs(read),
    finished,
  };
}

function knownProgress(ctx: ConnectorContext | undefined, match: Match): ProgressSnapshot | null {
  const snapshot = ctx ? getMatchSnapshot<ProgressSnapshot>(ctx.db, ctx.userId, 'elevenreader', match.externalId) : null;
  return typeof snapshot?.progress === 'number' ? snapshot : null;
}

function isWriteEcho(readerPercentage: number, snapshot: ProgressSnapshot | null): boolean {
  const write = snapshot?.lastWrite;
  return Boolean(write && Math.abs(readerPercentage - write.reader) < SAME_PROGRESS);
}

/**
 * ElevenReader counts its extracted speech text while readers report an EPUB
 * position. Learn a small per-book linear mapping from close-in-time pairs of
 * real reader samples and ElevenReader updates. These pairs are only used when
 * both the timestamps are within five minutes and the fractions within 1.5%.
 */
function fitPercentMapping(points: PercentAnchor[]): PercentMapping {
  if (!points.length) return { scale: 1, offset: 0 };
  const deltas = points.map((p) => p.crosspoint - p.reader).sort((a, b) => a - b);
  const medianOffset = deltas[Math.floor(deltas.length / 2)];
  if (points.length < 2) return { scale: 1, offset: medianOffset };

  const meanReader = points.reduce((sum, p) => sum + p.reader, 0) / points.length;
  const meanCrosspoint = points.reduce((sum, p) => sum + p.crosspoint, 0) / points.length;
  const variance = points.reduce((sum, p) => sum + (p.reader - meanReader) ** 2, 0);
  if (variance < 0.0004) return { scale: 1, offset: medianOffset };
  const covariance = points.reduce((sum, p) => sum + (p.reader - meanReader) * (p.crosspoint - meanCrosspoint), 0);
  const scale = covariance / variance;
  const offset = meanCrosspoint - scale * meanReader;
  if (!Number.isFinite(scale) || scale < 0.95 || scale > 1.05 || !Number.isFinite(offset) || Math.abs(offset) > 0.02) {
    return { scale: 1, offset: medianOffset };
  }
  return { scale, offset };
}

function pairPercentEvents(
  ctx: ConnectorContext,
  events: { percentage: number; at: number }[]
): PercentAnchor[] {
  if (!ctx.document) return [];
  const document = ctx.document;
  const samples = ctx.db.prepare(
    `SELECT percentage, updated_at FROM progress_samples
       WHERE user_id = ? AND document = ? ORDER BY updated_at DESC LIMIT 200`
  ).all(ctx.userId, document) as { percentage: number; updated_at: number }[];
  const anchors: PercentAnchor[] = [];
  const usedSamples = new Set<number>();
  for (const event of events) {
    let bestIndex = -1;
    let bestScore = Infinity;
    for (let index = 0; index < samples.length; index++) {
      if (usedSamples.has(index)) continue;
      const sample = samples[index];
      const timeGap = Math.abs(sample.updated_at - event.at);
      const pctGap = Math.abs(sample.percentage - event.percentage);
      if (timeGap > 5 * 60 || pctGap > 0.015) continue;
      const score = timeGap / 300 + pctGap / 0.015 * 0.25;
      if (score < bestScore) { bestScore = score; bestIndex = index; }
    }
    if (bestIndex < 0) continue;
    usedSamples.add(bestIndex);
    anchors.push({ reader: event.percentage, crosspoint: samples[bestIndex].percentage, at: event.at });
  }
  return anchors;
}

/** Learn or extend a book-specific correction from nearby real reader syncs. */
function percentMapping(
  ctx: ConnectorContext | undefined,
  match: Match,
  remote?: { percentage: number; updatedAtMs: number }
): PercentMapping {
  if (!ctx?.document) return { scale: 1, offset: 0 };
  const snapshot = getMatchSnapshot<ProgressSnapshot>(ctx.db, ctx.userId, 'elevenreader', match.externalId);
  let anchors = snapshot?.calibration?.filter((p) =>
    Number.isFinite(p.reader) && Number.isFinite(p.crosspoint) && Number.isFinite(p.at)
  ) ?? [];

  // A PATCH response is an echo of the position we just sent, not an
  // independent observation of where the two books align. Older snapshots may
  // already contain that echo; remove it when its timestamp matches our write.
  const lastWrite = snapshot?.lastWrite;
  if (lastWrite) {
    anchors = anchors.filter((p) => !(
      Math.abs(p.reader - lastWrite.reader) < SAME_PROGRESS &&
      Math.abs(p.crosspoint - lastWrite.crosspoint) < SAME_PROGRESS &&
      Math.abs(p.at * 1000 - lastWrite.at) <= 5 * 60_000
    ));
  }

  if (!anchors.length) {
    const history = (ctx.db.prepare(
      `SELECT percentage, at FROM progress_log
         WHERE user_id = ? AND document = ? AND device_id = 'elevenreader'
         ORDER BY at DESC LIMIT 40`
    ).all(ctx.userId, ctx.document) as { percentage: number; at: number }[])
      .filter((e) => !isWriteEcho(e.percentage, snapshot));
    if (remote?.updatedAtMs && !isWriteEcho(remote.percentage, snapshot)) {
      const at = Math.floor(remote.updatedAtMs / 1000);
      if (!history.some((e) => e.at === at && Math.abs(e.percentage - remote.percentage) < 0.000001)) {
        history.unshift({ percentage: remote.percentage, at });
      }
    }
    anchors = pairPercentEvents(ctx, history);
  } else if (remote?.updatedAtMs && !isWriteEcho(remote.percentage, snapshot) &&
      !anchors.some((p) => Math.abs(p.reader - remote.percentage) < 0.005)) {
    // Future listening positions become new anchors when a real reader synced
    // the same book nearby in time and percentage.
    const at = Math.floor(remote.updatedAtMs / 1000);
    anchors.push(...pairPercentEvents(ctx, [{ percentage: remote.percentage, at }]));
  }

  // Retain two distinct, most recent positions. A single position corrects the
  // offset; two positions also correct a small scale difference across a book.
  const points: PercentAnchor[] = [];
  for (const anchor of anchors.sort((a, b) => b.at - a.at)) {
    if (points.some((p) => Math.abs(p.reader - anchor.reader) < 0.005)) continue;
    points.push(anchor);
    if (points.length === 2) break;
  }
  if (points.length && (!snapshot?.calibration || JSON.stringify(points) !== JSON.stringify(snapshot.calibration))) {
    setMatchSnapshot(ctx.db, ctx.userId, 'elevenreader', match.externalId, { ...(snapshot ?? {}), calibration: points });
  }
  return fitPercentMapping(points);
}

function toCrossPointPercentage(readerPercentage: number, mapping: PercentMapping): number {
  return Math.max(0, Math.min(1, readerPercentage * mapping.scale + mapping.offset));
}

function toElevenReaderPercentage(crossPointPercentage: number, mapping: PercentMapping): number {
  if (crossPointPercentage >= 0.999) return 1;
  return Math.max(0, Math.min(1, (crossPointPercentage - mapping.offset) / mapping.scale));
}

function rememberProgress(
  ctx: ConnectorContext | undefined,
  match: Match,
  progress: number,
  at: number,
  patch: Partial<ProgressSnapshot> = {},
): void {
  if (!ctx) return;
  const snapshot = getMatchSnapshot<ProgressSnapshot>(ctx.db, ctx.userId, 'elevenreader', match.externalId);
  setMatchSnapshot(ctx.db, ctx.userId, 'elevenreader', match.externalId, { ...(snapshot ?? {}), progress, at, ...patch } satisfies ProgressSnapshot);
}

function unchanged(known: ProgressSnapshot | null, progress: number): boolean {
  return typeof known?.progress === 'number' && Math.abs(known.progress - progress) < SAME_PROGRESS;
}

async function pullProgress(
  cred: Credential, match: Match, http: HttpTransport, sinceMs: number, ctx?: ConnectorContext
): Promise<InboundChange | null> {
  const read = await getRead(cred, match, http);
  if (!read) return null;
  const remote = readProgress(read);
  const updatedAtMs = remote?.updatedAtMs;
  if (!remote || updatedAtMs == null) return null;
  const mapping = percentMapping(ctx, match, { percentage: remote.percentage, updatedAtMs });
  const percentage = toCrossPointPercentage(remote.percentage, mapping);
  const known = knownProgress(ctx, match);
  const unchangedRemote = unchanged(known, remote.percentage);
  const current = ctx?.document ? latestProgress(ctx.db, ctx.userId, ctx.document) : null;
  const rowMatchesRemote = ctx?.document && !known ? Boolean(ctx.db.prepare(
    `SELECT 1 FROM progress WHERE user_id = ? AND document = ? AND device_id = 'elevenreader' AND ABS(percentage - ?) < ?`
  ).get(ctx.userId, ctx.document, remote.percentage, SAME_PROGRESS)) : false;
  const reconciled = (unchangedRemote || rowMatchesRemote) && current?.device_id === 'elevenreader' &&
    Math.abs(current.percentage - percentage) >= SAME_PROGRESS;
  if (unchangedRemote && !reconciled) return null;
  if (!reconciled && sinceMs > 0 && updatedAtMs <= sinceMs) return null;
  return {
    externalId: match.externalId,
    percentage,
    sourcePercentage: remote.percentage,
    finished: remote.finished,
    updatedAtMs,
  };
}

async function push(
  cred: Credential, match: Match, ev: OutboundEvent, http: HttpTransport, ctx?: ConnectorContext
): Promise<PushResult> {
  if (ev.kind !== 'progress' && ev.kind !== 'finished') return { ok: true };
  const percentage = ev.kind === 'finished' ? 1 : ev.percentage;
  if (typeof percentage !== 'number' || !Number.isFinite(percentage) || percentage < 0 || percentage > 1) {
    return { ok: false, retryable: false, error: 'invalid reading percentage' };
  }
  const readerPercentage = toElevenReaderPercentage(percentage, percentMapping(ctx, match));
  const read = await getRead(cred, match, http);
  if (!read) return { ok: false, retryable: false, error: 'Matched ElevenReader book no longer exists' };
  const remote = readProgress(read);
  if (!remote) return { ok: false, retryable: false, error: 'ElevenReader book has no character count or reading position' };
  const known = knownProgress(ctx, match);
  const eventAtMs = Number.isFinite(ev.timestamp) ? ev.timestamp * 1000 : 0;
  const remoteWasChanged = known ? !unchanged(known, remote.percentage) : remote.percentage > SAME_PROGRESS;
  if (remoteWasChanged && (remote.updatedAtMs == null || (eventAtMs > 0 && remote.updatedAtMs > eventAtMs))) {
    return { ok: true, note: 'Newer ElevenReader progress kept; sync this book to pull it.' };
  }
  if (known?.at && known.at > eventAtMs && unchanged(known, remote.percentage)) {
    return { ok: true, note: 'Newer ElevenReader progress kept; sync this book to pull it.' };
  }
  const offset = Math.round(readerPercentage * remote.charCount);
  if (offset === remote.offset) {
    rememberProgress(ctx, match, remote.percentage, Math.max(eventAtMs, remote.updatedAtMs ?? 0));
    return { ok: true };
  }
  const response = await readerRequest(
    cred,
    `/v1/reader/reads/${encodeURIComponent(match.externalId)}`,
    http,
    'PATCH',
    JSON.stringify({ last_listened_char_offset: offset }),
  );
  if (response.status === 401 || response.status === 403) return { ok: false, retryable: false, needsReauth: true, error: 'unauthorized' };
  if (response.status === 429 || response.status >= 500) return { ok: false, retryable: true, error: `ElevenReader returned ${response.status}` };
  if (response.status < 200 || response.status >= 300) return { ok: false, retryable: false, error: `ElevenReader rejected the position (${response.status})` };
  let saved: ReaderRecord | null = null;
  try { saved = recordFrom(await response.json()); } catch { /* Some Reader endpoints return an empty success body. */ }
  const savedProgress = saved ? readProgress(saved) : null;
  const savedPercentage = savedProgress?.percentage ?? readerPercentage;
  const savedAt = savedProgress?.updatedAtMs ?? Date.now();
  rememberProgress(ctx, match, savedPercentage, Math.max(eventAtMs, savedAt), {
    lastWrite: { reader: savedPercentage, crosspoint: percentage, at: savedAt },
  });
  return { ok: true };
}

function progressStored(match: Match, change: InboundChange, ctx: ConnectorContext): void {
  rememberProgress(ctx, match, change.sourcePercentage ?? change.percentage, change.updatedAtMs);
}

export function clearElevenReaderCache(): void {
  accessTokens.clear();
  refreshes.clear();
  libraries.clear();
}

export const elevenReaderConnector: Connector = {
  id: 'elevenreader',
  displayName: 'ElevenReader',
  tier: 3,
  capabilities: { read: true, write: true },
  carries: ['progress', 'finished'],
  credentialKind: 'token',
  beta: true,
  validate,
  match,
  search,
  listCurrentlyReading,
  refreshLibrary,
  push,
  pullProgress,
  progressStored,
};
