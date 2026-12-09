import { describe, it, expect, afterEach } from 'vitest';
import { chmodSync } from 'node:fs';
import { join } from 'node:path';
import { openDb, type Db } from '../../src/db/open.js';
import { ingestAndDerive } from '../../src/ingest/pipeline.js';
import { overview, people } from '../../src/report/queries.js';
import { unfollowers } from '../../src/report/reports.js';
import { status } from '../../src/report/status.js';
import { makeDir } from '../helpers/makeZip.js';

/**
 * A scheduled export only lists who is new, so it is refused as a collapsed
 * follower list. Refusing it used to delete it and forget, so the hourly sweep
 * read it again every hour, and for as long as each read took its handful of
 * "followers" were the newest snapshot: the chart dropped to zero and the
 * header counted a snapshot that was about to vanish.
 */

const f = (v: string, ts: number) =>
  ({ title: '', string_list_data: [{ href: 'h', value: v, timestamp: ts }] });
const many = (n: number, prefix = 'user') =>
  Array.from({ length: n }, (_, i) => f(`${prefix}${i}`, 100 + i));

const FOLLOWERS = 'connections/followers_and_following/followers_1.json';
const FOLLOWING = 'connections/followers_and_following/following.json';

const count = (db: Db, sql: string, ...p: unknown[]) =>
  (db.prepare(sql).get(...p) as { c: number }).c;

const locked: string[] = [];
afterEach(() => { for (const p of locked.splice(0)) chmodSync(p, 0o644); });

async function baseline(db: Db) {
  await ingestAndDerive(db, makeDir({
    [FOLLOWERS]: { relationships_followers: many(100) },
    [FOLLOWING]: { relationships_following: many(80, 'f') },
  }, 'instagram-jasper_sands-2026-09-08-aaaaaaaa'));
}

/** What the sweep's own ingest looks like halfway: row written, edges landing, not yet checked. */
function halfWritten(db: Db, followers: number) {
  const id = Number(db.prepare(
    `INSERT INTO snapshot (taken_at, ingested_at, source, sha256, archive_path, owner)
     VALUES (?, 0, 'export', 'in-flight', 'x', 'jasper_sands')`,
  ).run(Date.parse('2026-10-08T00:00:00Z') / 1000).lastInsertRowid);
  const acct = db.prepare(
    `INSERT INTO account (username) VALUES (?)
     ON CONFLICT(username) DO UPDATE SET username = excluded.username RETURNING id`);
  const edge = db.prepare(
    `INSERT INTO follow_edge (snapshot_id, account_id, direction) VALUES (?, ?, 'follows_me')`);
  for (let i = 0; i < followers; i++) {
    edge.run(id, (acct.get(`newbie${i}`) as { id: number }).id);
  }
  return id;
}

describe('a snapshot that is still being ingested', () => {
  it('is not charted, counted, or treated as the current state', async () => {
    const db = openDb(':memory:');
    await baseline(db);
    halfWritten(db, 5);

    const ov = overview(db);
    expect(ov.snapshots.map((s) => s.followers)).toEqual([100]);

    const st = status(db, Date.parse('2026-10-09T00:00:00Z') / 1000);
    expect(st.snapshots).toBe(1);
    expect(st.followers).toBe(100);

    const ppl = people(db, 0);
    expect(ppl.filter((p) => p.followsMe)).toHaveLength(100);
    expect(ppl.some((p) => p.username.startsWith('newbie') && p.followsMe)).toBe(false);
  });

  it('does not decide who you still follow, for the unfollower list', async () => {
    const db = openDb(':memory:');
    await baseline(db);
    await ingestAndDerive(db, makeDir({
      [FOLLOWERS]: { relationships_followers: many(99) },
      [FOLLOWING]: { relationships_following: [...many(80, 'f'), f('user99', 5)] },
    }, 'instagram-jasper_sands-2026-11-08-bbbbbbbb'));
    halfWritten(db, 5);

    expect(unfollowers(db, 0).map((u) => [u.username, u.iStillFollow]))
      .toEqual([['user99', true]]);
  });
});

describe('an export refused as a partial list', () => {
  it('is remembered, so the sweep does not read it again every hour', async () => {
    const db = openDb(':memory:');
    await baseline(db);
    const delta = makeDir({
      [FOLLOWERS]: { relationships_followers: many(5, 'newbie') },
      [FOLLOWING]: { relationships_following: many(80, 'f') },
    }, 'instagram-jasper_sands-2026-10-08-cccccccc');

    const first = await ingestAndDerive(db, delta);
    expect(first.suspicious).toBe(true);
    expect(first.skipped).toBe(true);

    // Reading it again would now fail; the remembered refusal never gets that far.
    const p = join(delta, FOLLOWERS);
    chmodSync(p, 0o000);
    locked.push(p);

    const again = await ingestAndDerive(db, delta);
    expect(again.suspicious).toBe(true);
    expect(again.notReady).toBe(false);
    expect(count(db, 'SELECT COUNT(*) c FROM snapshot')).toBe(1);
  });

  it('does not stop a full export from being ingested', async () => {
    const db = openDb(':memory:');
    await baseline(db);
    await ingestAndDerive(db, makeDir({
      [FOLLOWERS]: { relationships_followers: many(5, 'newbie') },
    }, 'instagram-jasper_sands-2026-10-08-cccccccc'));

    const full = await ingestAndDerive(db, makeDir({
      [FOLLOWERS]: { relationships_followers: [...many(100), f('newbie0', 999)] },
    }, 'instagram-jasper_sands-2026-11-08-dddddddd'));

    expect(full.skipped).toBe(false);
    expect(full.gained).toEqual(['newbie0']);
  });
});
