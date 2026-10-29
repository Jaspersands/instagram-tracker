import { describe, it, expect } from 'vitest';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../../src/db/open.js';
import { ingestAndDerive } from '../../src/ingest/pipeline.js';
import { importFollowersCsv, isFollowersCsv } from '../../src/ingest/followers.js';
import { classifyApiCsv } from '../../src/ingest/apiCsv.js';
import { unfollowers } from '../../src/report/reports.js';
import { people } from '../../src/report/queries.js';
import { makeDir } from '../helpers/makeZip.js';

const NOW = 1_800_000_000;
const HEAD = 'direction,username,full_name,user_id';
const f = (v: string, ts: number) =>
  ({ title: '', string_list_data: [{ href: 'h', value: v, timestamp: ts }] });

const csv = (rows: string[]) => {
  const p = join(mkdtempSync(join(tmpdir(), 'foll-')), 'followers.csv');
  writeFileSync(p, [HEAD, ...rows].join('\n') + '\n');
  return p;
};
const followers = (names: string[], following: string[] = []) =>
  csv([...names.map((n) => `follows_me,${n},${n} R,${n.length}00`),
       ...following.map((n) => `i_follow,${n},${n} R,${n.length}00`)]);

/** An export first, so there is a baseline to diff against. */
async function withExport(names: string[]) {
  const db = openDb(':memory:');
  await ingestAndDerive(db, makeDir({
    'connections/followers_and_following/followers_1.json':
      { relationships_followers: names.map((n, i) => f(n, 100 + i)) },
  }, 'instagram-jasper_sands-2026-09-08-aaaaaaaa'));
  return db;
}

describe('recognising the file', () => {
  it('tells a followers pull apart from the other CSVs', () => {
    expect(isFollowersCsv(HEAD)).toBe(true);
    expect(isFollowersCsv('thread_id,thread_title,is_group,username,full_name,user_id')).toBe(false);
    expect(isFollowersCsv('post_shortcode,post_url,post_date,comment_id,created_at,username,full_name,user_id,text')).toBe(false);
    expect(classifyApiCsv(followers(['a']))).toBe('followers');
  });
});

describe('a pulled follower list becomes a real snapshot', () => {
  it('detects unfollowers the way an export would', async () => {
    const names = Array.from({ length: 200 }, (_, i) => `user${i}`);
    const db = await withExport(names);
    // Same list minus two, plus one new.
    const next = names.slice(0, 198).concat('brand_new');
    const r = importFollowersCsv(db, followers(next), NOW);

    expect(r.suspicious).toBe(false);
    expect(r.followers).toBe(199);
    expect(r.lost.sort()).toEqual(['user198', 'user199']);
    expect(r.gained).toEqual(['brand_new']);
    expect(unfollowers(db, NOW).map((u) => u.username).sort()).toEqual(['user198', 'user199']);
    expect((db.prepare('SELECT COUNT(*) c FROM snapshot').get() as any).c).toBe(2);
  });

  it('records which way each edge points', async () => {
    const db = await withExport(['alice', 'bob']);
    importFollowersCsv(db, followers(['alice', 'bob'], ['alice', 'carol']), NOW);
    const rows = people(db, NOW);
    const alice = rows.find((p) => p.username === 'alice');
    const carol = rows.find((p) => p.username === 'carol');
    expect(alice).toMatchObject({ followsMe: true, iFollow: true });
    expect(carol).toMatchObject({ followsMe: false, iFollow: true });
  });

  it('throws away a pull that was cut short, rather than believing it', async () => {
    const names = Array.from({ length: 200 }, (_, i) => `user${i}`);
    const db = await withExport(names);
    // A rate-limited or interrupted pull returns a fraction of the list.
    const r = importFollowersCsv(db, followers(names.slice(0, 5)), NOW);
    expect(r.suspicious).toBe(true);
    expect(r.lost).toEqual([]);
    expect((db.prepare('SELECT COUNT(*) c FROM snapshot').get() as any).c).toBe(1);
  });

  it('is a no-op when nothing has changed', async () => {
    const db = await withExport(['alice', 'bob']);
    const file = followers(['alice', 'bob']);
    const first = importFollowersCsv(db, file, NOW);
    expect(first.skipped).toBe(false);
    const again = importFollowersCsv(db, file, NOW + 86_400);
    expect(again.skipped).toBe(true);
    expect((db.prepare('SELECT COUNT(*) c FROM snapshot').get() as any).c).toBe(2);
  });

  it('carries "following you since" forward, which the API does not provide', async () => {
    const db = await withExport(['alice', 'bob']);
    const before = people(db, NOW).find((p) => p.username === 'alice')!.followedSince;
    expect(before).not.toBeNull();
    importFollowersCsv(db, followers(['alice', 'bob']), NOW);
    const after = people(db, NOW).find((p) => p.username === 'alice')!.followedSince;
    expect(after).toBe(before);
  });
});
