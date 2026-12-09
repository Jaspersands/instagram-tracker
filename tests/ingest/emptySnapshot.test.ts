import { describe, it, expect, afterEach } from 'vitest';
import { chmodSync } from 'node:fs';
import { join } from 'node:path';
import { openDb } from '../../src/db/open.js';
import { ingestAndDerive } from '../../src/ingest/pipeline.js';
import { previousSnapshotId } from '../../src/derive/diff.js';
import { makeDir } from '../helpers/makeZip.js';

/**
 * Three ways a snapshot with no followers ended up in a real database, each
 * charted as a zero-follower point and each becoming the baseline the next
 * snapshot was diffed against (which then "gained" all 1,164 followers).
 */

const f = (v: string, ts: number) =>
  ({ title: '', string_list_data: [{ href: 'h', value: v, timestamp: ts }] });
const many = (n: number, prefix = 'user') =>
  Array.from({ length: n }, (_, i) => f(`${prefix}${i}`, 100 + i));

const FOLLOWERS = 'connections/followers_and_following/followers_1.json';
const FOLLOWING = 'connections/followers_and_following/following.json';

const count = (db: ReturnType<typeof openDb>, sql: string, ...p: unknown[]) =>
  (db.prepare(sql).get(...p) as { c: number }).c;

const locked: string[] = [];
afterEach(() => { for (const p of locked.splice(0)) chmodSync(p, 0o644); });

describe('an export whose follower files cannot be read', () => {
  it('is not ready, and leaves no snapshot behind', async () => {
    // A Drive file that has not downloaded yet fails every read (errno -11).
    // The parser used to swallow that and record the file as holding zero rows.
    const db = openDb(':memory:');
    const dir = makeDir({
      [FOLLOWERS]: { relationships_followers: many(50) },
      [FOLLOWING]: { relationships_following: many(40, 'f') },
    });
    const p = join(dir, FOLLOWERS);
    chmodSync(p, 0o000);
    locked.push(p);

    const r = await ingestAndDerive(db, dir);

    expect(r.skipped).toBe(true);
    expect(count(db, 'SELECT COUNT(*) c FROM snapshot')).toBe(0);
    expect(count(db, 'SELECT COUNT(*) c FROM follow_edge')).toBe(0);
  });

  it('is ingested normally once the files become readable', async () => {
    const db = openDb(':memory:');
    const dir = makeDir({ [FOLLOWERS]: { relationships_followers: many(50) } });
    const p = join(dir, FOLLOWERS);
    chmodSync(p, 0o000);
    locked.push(p);
    await ingestAndDerive(db, dir);

    chmodSync(p, 0o644);
    const r = await ingestAndDerive(db, dir);

    expect(r.skipped).toBe(false);
    expect(count(db, "SELECT COUNT(*) c FROM follow_edge WHERE direction = 'follows_me'")).toBe(50);
  });
});

describe('an ingest that died partway through', () => {
  it('is cleared and redone, instead of pinning an empty snapshot forever', async () => {
    // The process was killed after the snapshot row was written but before the
    // export was parsed. Its owner and date then matched on every later sweep,
    // so the real export was skipped as "already ingested".
    const db = openDb(':memory:');
    const dir = makeDir({ [FOLLOWERS]: { relationships_followers: many(30) } },
      'instagram-jasper_sands-2026-10-08-aaaaaaaa');
    db.prepare(
      `INSERT INTO snapshot (taken_at, ingested_at, source, sha256, archive_path, owner)
       VALUES (?, 0, 'export', 'stale', ?, 'jasper_sands')`,
    ).run(Date.parse('2026-10-08T00:00:00Z') / 1000, dir);

    const r = await ingestAndDerive(db, dir);

    expect(r.skipped).toBe(false);
    expect(count(db, 'SELECT COUNT(*) c FROM snapshot')).toBe(1);
    expect(count(db, "SELECT COUNT(*) c FROM snapshot WHERE sha256 = 'stale'")).toBe(0);
    expect(count(db, 'SELECT COUNT(*) c FROM follow_edge')).toBe(30);
  });

  it('a finished export is never mistaken for an unfinished one', async () => {
    const db = openDb(':memory:');
    const dir = makeDir({ [FOLLOWERS]: { relationships_followers: many(30) } });
    await ingestAndDerive(db, dir);
    expect(count(db, 'SELECT COUNT(*) c FROM snapshot WHERE manifest_json IS NOT NULL')).toBe(1);

    const again = await ingestAndDerive(db, dir);
    expect(again.skipped).toBe(true);
    expect(count(db, 'SELECT COUNT(*) c FROM follow_edge')).toBe(30);
  });
});

describe('choosing the snapshot to diff against', () => {
  it('skips a snapshot with no follow edges, so nobody is "gained" en masse', async () => {
    const db = openDb(':memory:');
    await ingestAndDerive(db, makeDir({ [FOLLOWERS]: { relationships_followers: many(100) } },
      'instagram-jasper_sands-2026-09-08-aaaaaaaa'));

    // An empty snapshot already in the history (written by an older version).
    const emptyId = Number(db.prepare(
      `INSERT INTO snapshot (taken_at, ingested_at, source, sha256, owner, manifest_json)
       VALUES (1, 0, 'export', 'empty', 'jasper_sands', '[]')`,
    ).run().lastInsertRowid);

    const r = await ingestAndDerive(db, makeDir({
      [FOLLOWERS]: { relationships_followers: [...many(99), f('brand_new_follower', 999)] },
    }, 'instagram-jasper_sands-2026-11-08-bbbbbbbb'));

    const newest = Number((db.prepare('SELECT MAX(id) id FROM snapshot').get() as any).id);
    expect(previousSnapshotId(db, newest)).not.toBe(emptyId);
    expect(r.gained).toEqual(['brand_new_follower']);
    expect(r.lost).toEqual(['user99']);
  });
});
