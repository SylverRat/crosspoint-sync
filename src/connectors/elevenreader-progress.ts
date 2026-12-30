import type { DB } from '../db/db.js';
import { compareXPointers } from '../models/xpointer.js';
import type { ProgressUpsert } from '../routes/kosync.js';
import { mappedAhead } from './elevenreader-map.js';

type Place = { percentage: number; progress: string; device_id: string; updated_at: number };

/** A paired reader may intentionally rewind; an old or repeated write may not. */
export function readerRewindDecision(db: DB, record: ProgressUpsert, current: Place): 'default' | 'reject' | 'rewind' {
  const paired = db.prepare(`SELECT 1 FROM connector_matches m
    JOIN connector_accounts a USING(user_id,connector_id) WHERE m.user_id=? AND m.document=?
    AND m.connector_id='elevenreader' AND m.external_id IS NOT NULL
    AND json_valid(m.snapshot) AND json_type(m.snapshot,'$.device')='text'
    AND a.enabled=1 AND a.status='ok'`).get(record.userId, record.document);
  if (!paired) return 'default';
  if (record.updatedAt < current.updated_at && current.device_id === record.deviceId) return 'reject';
  const previous = current.device_id === 'elevenreader' && db.prepare(`SELECT percentage, progress FROM progress
    WHERE user_id=? AND document=? AND device_id=?`).get(record.userId, record.document, record.deviceId);
  if (previous && previous.percentage === record.percentage && String(previous.progress).replace(/\[1\]/g, '') === record.progress.replace(/\[1\]/g, '') &&
      (current.percentage !== record.percentage || current.progress !== record.progress)) return 'reject';
  const rewind = record.updatedAt >= current.updated_at &&
    (current.device_id === record.deviceId || (previous && record.percentage < current.percentage &&
      (compareXPointers(record.progress, current.progress) ?? (record.progress === previous.progress ? 0 : 1)) <= 0));
  return rewind ? 'rewind' : 'default';
}

/** After a listening import, a lower page fraction needs proof of a later paragraph. */
export function acceptsLowerReaderFraction(db: DB, record: ProgressUpsert, current: Place): boolean {
  if (record.percentage >= current.percentage) return true;
  const listening = current.device_id === 'elevenreader';
  // Arrival order can also break a tie between two readers in a second with a listening import.
  const tied = !listening && record.updatedAt === current.updated_at && current.device_id !== record.deviceId &&
    db.prepare("SELECT 1 FROM progress WHERE user_id = ? AND document = ? AND device_id = 'elevenreader' AND updated_at = ?")
      .get(record.userId, record.document, record.updatedAt);
  if (!listening && !tied) return true;
  if (record.percentage === 0) return false;
  return listening
    ? mappedAhead({ db, userId: record.userId, document: record.document }, current, record.progress)
    : (compareXPointers(record.progress, current.progress) ?? 0) > 0;
}
