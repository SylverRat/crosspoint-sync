import { beforeEach, describe, expect, it } from 'vitest';
import { SAVE_CREDENTIAL, type HttpTransport, type SavableCredential } from '../src/connectors/types.js';
import { elevenReaderConnector, clearElevenReaderCache } from '../src/connectors/elevenreader.js';

const CRED = { token: 'firebase-refresh-token' };
const DOC = { document: 'a'.repeat(32), title: 'Piranesi', author: 'Susanna Clarke', filename: 'piranesi.epub' };
const MATCH = { externalId: 'read:123', confidence: 1 };

function fakeReader(options: {
  read?: Record<string, unknown>;
  library?: Record<string, unknown>[];
  refreshStatus?: number;
  readerStatus?: number;
  rotatedToken?: string;
} = {}) {
  const read: Record<string, unknown> = {
    read_id: MATCH.externalId,
    title: 'Piranesi',
    author: 'Susanna Clarke',
    char_count: 1000,
    last_listened_char_offset: 250,
    updated_at_unix: 1_800_000_000,
    ...options.read,
  };
  const library = options.library ?? [read];
  const calls: { url: string; method: string; headers?: Record<string, string>; body?: string }[] = [];
  const http: HttpTransport = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body });
    const path = new URL(url).pathname;
    if (path === '/v1/token') {
      const status = options.refreshStatus ?? 200;
      return {
        status,
        json: async () => ({ id_token: 'fresh-bearer', expires_in: 3600, ...(options.rotatedToken ? { refresh_token: options.rotatedToken } : {}) }),
        text: async () => '{}',
      };
    }
    if (path.endsWith('/collections/books')) {
      const status = options.readerStatus ?? 200;
      return { status, json: async () => ({ items: library, has_more: false, next_cursor: null }), text: async () => '{}' };
    }
    if (path === `/v1/reader/reads/${encodeURIComponent(MATCH.externalId)}`) {
      const status = options.readerStatus ?? 200;
      if (init.method === 'PATCH') Object.assign(read, JSON.parse(init.body ?? '{}'));
      return { status, json: async () => read, text: async () => JSON.stringify(read) };
    }
    throw new Error(`Unexpected request: ${init.method} ${url}`);
  };
  return { http, calls, read, credential: { ...CRED } };
}

beforeEach(() => clearElevenReaderCache());

describe('ElevenReader connector', () => {
  it('refreshes Firebase credentials before validating the Reader API', async () => {
    const fake = fakeReader();
    expect(await elevenReaderConnector.validate(fake.credential, fake.http)).toEqual({ ok: true });
    const refresh = fake.calls.find(call => call.url.includes('securetoken.googleapis.com'))!;
    expect(refresh.method).toBe('POST');
    expect(refresh.url).not.toContain('firebase-refresh-token');
    expect(refresh.body).toContain('refresh_token=firebase-refresh-token');
    const api = fake.calls.find(call => call.url.includes('/collections/books'))!;
    expect(api.headers?.authorization).toBe('Bearer fresh-bearer');
  });

  it('persists a rotated Firebase refresh token', async () => {
    const fake = fakeReader({ rotatedToken: 'rotated-refresh-token' });
    let saved = 0;
    const credential = { token: CRED.token } as SavableCredential & typeof CRED;
    credential[SAVE_CREDENTIAL] = () => { saved++; };
    expect((await elevenReaderConnector.validate(credential, fake.http)).ok).toBe(true);
    expect(credential.token).toBe('rotated-refresh-token');
    expect(saved).toBe(1);
  });

  it('lists and matches books by title and author', async () => {
    const fake = fakeReader({ library: [
      { read_id: 'read:123', title: 'Piranesi', author: 'Susanna Clarke' },
      { read_id: 'read:456', title: 'Other book', author: 'Someone else' },
    ] });
    const match = await elevenReaderConnector.match(CRED, DOC, fake.http);
    expect(match).toMatchObject({ externalId: MATCH.externalId, title: 'Piranesi', author: 'Susanna Clarke' });
    expect(await elevenReaderConnector.search!(CRED, 'piranesi', fake.http)).toEqual([
      { externalId: MATCH.externalId, title: 'Piranesi', author: 'Susanna Clarke' },
    ]);
  });

  it('imports the character offset as a percentage and skips stale or unchanged positions', async () => {
    const fake = fakeReader();
    const pull = elevenReaderConnector.pullProgress!;
    expect(await pull(CRED, MATCH, fake.http, 1_799_999_000_000)).toEqual({
      externalId: MATCH.externalId,
      percentage: 0.25,
      finished: false,
      updatedAtMs: 1_800_000_000_000,
    });
    expect(await pull(CRED, MATCH, fake.http, 1_800_000_000_000)).toBeNull();
    const noTimestamp = fakeReader({ read: { updated_at_unix: undefined } });
    expect(await pull(CRED, MATCH, noTimestamp.http, 0)).toBeNull();
  });

  it('writes CrossPoint progress as a character offset and marks completion at the end', async () => {
    const fake = fakeReader({ read: { last_listened_char_offset: 0, updated_at_unix: 1_700_000_000 } });
    expect(await elevenReaderConnector.push(CRED, MATCH, {
      kind: 'progress', document: DOC.document, percentage: 0.4, timestamp: 1_800_000_100,
    }, fake.http)).toEqual({ ok: true });
    expect(JSON.parse(fake.calls.find(call => call.method === 'PATCH')!.body!)).toEqual({ last_listened_char_offset: 400 });

    const finished = fakeReader({ read: { last_listened_char_offset: 0, updated_at_unix: 1_700_000_000 } });
    expect(await elevenReaderConnector.push(CRED, MATCH, {
      kind: 'finished', document: DOC.document, percentage: 0.99, timestamp: 1_800_000_100,
    }, finished.http)).toEqual({ ok: true });
    expect(JSON.parse(finished.calls.find(call => call.method === 'PATCH')!.body!)).toEqual({ last_listened_char_offset: 1000 });
  });

  it('keeps a changed ElevenReader position when a queued device update is older', async () => {
    const fake = fakeReader({ read: { last_listened_char_offset: 600, updated_at_unix: 1_800_000_200 } });
    const result = await elevenReaderConnector.push(CRED, MATCH, {
      kind: 'progress', document: DOC.document, percentage: 0.5, timestamp: 1_800_000_100,
    }, fake.http);
    expect(result).toMatchObject({ ok: true, note: expect.stringMatching(/Newer ElevenReader progress/) });
    expect(fake.calls.some(call => call.method === 'PATCH')).toBe(false);
  });

  it('classifies refresh-token rejection as a relink requirement', async () => {
    const fake = fakeReader({ refreshStatus: 400 });
    expect(await elevenReaderConnector.validate(fake.credential, fake.http)).toMatchObject({ ok: false });
  });
});
