import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, type Db } from '../../src/db/open.js';
import { importFollowersCsv } from '../../src/ingest/followers.js';
import { importApiCsv, classifyApiCsv } from '../../src/ingest/apiCsv.js';
import { checkTargets } from '../../src/ingest/accounts.js';
import { unfollowers } from '../../src/report/reports.js';
import { status } from '../../src/report/status.js';
import { unfollowerMessage } from '../../src/notify/notify.js';

/**
 * Someone missing from your follower list either unfollowed you or their
 * account went away (deactivated, deleted). The list alone cannot tell them
 * apart; these are the ways the tracker does.
 */

const dir = () => mkdtempSync(join(tmpdir(), 'dep-'));
let t = 1_000;

/** One follower pull: `followers` follow you, `following` you follow. Ids are stable per name. */
function pull(db: Db, followers: string[], following: string[]) {
  const path = join(dir(), 'followers.csv');
  const id = (u: string) => String(1000 + [...u].reduce((a, c) => a * 31 + c.charCodeAt(0), 7) % 100000);
  writeFileSync(path, ['direction,username,full_name,user_id',
    ...followers.map((u) => `follows_me,${u},,${id(u)}`),
    ...following.map((u) => `i_follow,${u},,${id(u)}`)].join('\n'));
  return importFollowersCsv(db, path, t += 86_400);
}

function checks(db: Db, rows: [string, 'exists' | 'gone', string?][]) {
  const path = join(dir(), 'accounts.csv');
  writeFileSync(path, ['username,user_id,status,current_username,checked_at',
    ...rows.map(([u, s, now]) => `${u},,${s},${now ?? (s === 'exists' ? u : '')},${t + 10}`)].join('\n'));
  return path;
}

const base = Array.from({ length: 40 }, (_, i) => `keep${i}`);
const why = (db: Db) => Object.fromEntries(unfollowers(db, t).map((r) => [r.username, r.why]));

describe('from the snapshots alone', () => {
  it('calls it an unfollow when you still follow them', () => {
    const db = openDb(':memory:');
    pull(db, [...base, 'ann'], [...base, 'ann']);
    const r = pull(db, base, [...base, 'ann']);

    expect(r.lost).toEqual(['ann']);
    expect(r.vanished).toEqual([]);
    expect(why(db)).toEqual({ ann: 'unfollowed' });
  });

  it('calls it likely deactivated when they leave both of your lists at once', () => {
    // An unfollow only takes them out of your followers. An account that is
    // deactivated or deleted disappears from both lists in the same snapshot.
    const db = openDb(':memory:');
    pull(db, [...base, 'bea'], [...base, 'bea']);
    const r = pull(db, base, base);

    expect(r.lost).toEqual([]);
    expect(r.vanished).toEqual(['bea']);
    const row = unfollowers(db, t)[0];
    expect(row.why).toBe('likely_gone');
    expect(row.checked).toBe(false);
  });

  it('calls it came back when they follow you again later', () => {
    const db = openDb(':memory:');
    pull(db, [...base, 'cat'], [...base, 'cat']);
    pull(db, base, base);
    pull(db, [...base, 'cat', 'newcomer'], [...base, 'cat']);

    expect(why(db)).toEqual({ cat: 'came_back' });
  });
});

describe('after looking the profile up', () => {
  it('a profile that is not found is deactivated or deleted, whatever the snapshots suggested', () => {
    const db = openDb(':memory:');
    pull(db, [...base, 'dan'], [...base, 'dan']);
    pull(db, base, [...base, 'dan']);

    const r = importApiCsv(db, checks(db, [['dan', 'gone']]));

    expect(r.kind).toBe('accounts');
    expect(r.summary).toContain('1 deactivated or deleted');
    const row = unfollowers(db, t)[0];
    expect(row.why).toBe('gone');
    expect(row.checked).toBe(true);
  });

  it('a profile that is still up is an unfollow, even if they left both lists', () => {
    const db = openDb(':memory:');
    pull(db, [...base, 'eve'], [...base, 'eve']);
    pull(db, base, base);

    importApiCsv(db, checks(db, [['eve', 'exists']]));

    expect(why(db)).toEqual({ eve: 'unfollowed' });
  });

  it('reports a new username when the account was found under one', () => {
    const db = openDb(':memory:');
    pull(db, [...base, 'fay'], [...base, 'fay']);
    pull(db, base, [...base, 'fay']);

    importApiCsv(db, checks(db, [['fay', 'exists', 'fay.new']]));

    expect(unfollowers(db, t)[0].nowUsername).toBe('fay.new');
  });

  it('is told apart from a follower list by its header', () => {
    const db = openDb(':memory:');
    expect(classifyApiCsv(checks(db, [['x', 'gone']]))).toBe('accounts');
  });
});

describe('counting', () => {
  it('counts only real unfollows as unfollowers', () => {
    const db = openDb(':memory:');
    pull(db, [...base, 'ann', 'bea', 'cat'], [...base, 'ann', 'bea', 'cat']);
    pull(db, base, [...base, 'ann']);              // ann unfollowed; bea and cat vanished
    importApiCsv(db, checks(db, [['cat', 'gone']]));

    expect(why(db)).toEqual({ ann: 'unfollowed', bea: 'likely_gone', cat: 'gone' });
    expect(status(db, t).unfollowers).toBe(1);
  });
});

describe('who the follower pull looks up', () => {
  it('passes the last followers, and everyone who left and is not back', () => {
    const db = openDb(':memory:');
    pull(db, [...base, 'ann', 'cat'], base);
    pull(db, base, base);
    pull(db, [...base, 'cat', 'newcomer'], base);  // cat came back

    const c = checkTargets(db);
    expect(c.previous.map((p) => p.username).sort()).toEqual([...base, 'cat', 'newcomer'].sort());
    expect(c.previous.every((p) => p.id)).toBe(true);
    expect(c.recheck.map((p) => p.username)).toEqual(['ann']);
  });
});

describe('the notification', () => {
  it('does not announce a vanished account as an unfollow', () => {
    expect(unfollowerMessage([], ['bea'])).toBe('bea is gone — likely deactivated, not unfollowed');
    expect(unfollowerMessage(['ann'], ['bea', 'cat']))
      .toBe('ann unfollowed you. bea and cat are gone — likely deactivated, not unfollowed');
  });
});


describe('"following you since" across pulls', () => {
  it('survives a snapshot that had no dates', () => {
    // An API pull carries no dates; each one inherits them from what came
    // before. Inheriting only from the newest snapshot lost them all for good
    // once one dateless snapshot came between.
    const db = openDb(':memory:');
    pull(db, [...base, 'ann'], base);
    db.prepare("UPDATE follow_edge SET since = 12345 WHERE direction = 'follows_me'").run();
    const second = pull(db, [...base, 'ann', 'new1'], base);
    db.prepare('UPDATE follow_edge SET since = NULL WHERE snapshot_id = ?').run(second.snapshotId);

    const third = pull(db, [...base, 'ann', 'new1', 'new2'], base);

    const since = db.prepare(
      `SELECT e.since FROM follow_edge e JOIN account a ON a.id = e.account_id
        WHERE e.snapshot_id = ? AND a.username = 'ann' AND e.direction = 'follows_me'`,
    ).get(third.snapshotId) as { since: number | null };
    expect(since.since).toBe(12345);
  });
});
