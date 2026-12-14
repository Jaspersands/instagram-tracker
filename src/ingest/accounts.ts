import { readFileSync, writeFileSync } from 'node:fs';
import type { Db } from '../db/open.js';
import { FINISHED } from '../db/snapshots.js';
import { parseCsv } from '../parse/csv.js';
import { accountId } from './dbSink.js';

/**
 * Telling an unfollow from an account that went away.
 *
 * Both look identical in a follower list: the person is simply not in it any
 * more. The difference is whether their profile still exists, which is what
 * instagram.com/<username> shows ("Sorry, this page isn't available" when it
 * does not). The follower pull looks each departed person up with your own
 * session and writes accounts.csv:
 *
 *   username,user_id,status,current_username,checked_at
 *
 * status is `exists` or `gone`. A failed lookup is left out rather than
 * recorded as either.
 */

export interface CheckTarget { username: string; id: string | null }

export function isAccountsCsv(text: string): boolean {
  const first = text.slice(0, 400).split('\n')[0] ?? '';
  return first.includes('status') && first.includes('current_username') && first.includes('checked_at');
}

/**
 * Who the follower pull should look up: the last snapshot's followers (the
 * script works out which of them are missing from the new list), and everyone
 * already recorded as having left who is not back, newest first.
 */
export function checkTargets(db: Db): { previous: CheckTarget[]; recheck: CheckTarget[] } {
  const latest = (db.prepare(`SELECT MAX(id) AS id FROM snapshot WHERE ${FINISHED}`).get() as
    { id: number | null }).id;
  const previous = latest === null ? [] : db.prepare(
    `SELECT a.username AS username, a.instagram_id AS id
       FROM follow_edge e JOIN account a ON a.id = e.account_id
      WHERE e.snapshot_id = ? AND e.direction = 'follows_me'`,
  ).all(latest) as CheckTarget[];

  const recheck = db.prepare(
    `SELECT a.username AS username, a.instagram_id AS id
       FROM graph_event g JOIN account a ON a.id = g.account_id
      WHERE g.kind = 'lost_follower'
        AND NOT EXISTS (SELECT 1 FROM follow_edge e
                         WHERE e.account_id = a.id AND e.direction = 'follows_me' AND e.snapshot_id = ?)
      GROUP BY a.id
      ORDER BY MAX(g.occurred_at) DESC`,
  ).all(latest ?? -1) as CheckTarget[];

  return { previous, recheck };
}

export function writeCheckFile(db: Db, path: string): void {
  writeFileSync(path, JSON.stringify(checkTargets(db)));
}

export function importAccountsCsv(db: Db, filePath: string): { checked: number; exists: number; gone: number; renamed: number } {
  const rows = parseCsv(readFileSync(filePath, 'utf8'));
  const up = db.prepare(
    `INSERT INTO account_check (account_id, status, current_username, checked_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(account_id) DO UPDATE SET
       status = excluded.status, current_username = excluded.current_username,
       checked_at = excluded.checked_at`);
  const out = { checked: 0, exists: 0, gone: 0, renamed: 0 };
  db.transaction(() => {
    for (const r of rows) {
      const username = (r.username ?? '').trim().toLowerCase();
      const status = (r.status ?? '').trim();
      if (!username || (status !== 'exists' && status !== 'gone')) continue;
      const now = (r.current_username ?? '').trim().toLowerCase() || null;
      const at = Number(r.checked_at) || Math.floor(Date.now() / 1000);
      up.run(accountId(db, username), status, status === 'exists' ? now : null, at);
      out.checked++;
      if (status === 'gone') out.gone++;
      else { out.exists++; if (now && now !== username) out.renamed++; }
    }
  })();
  return out;
}
