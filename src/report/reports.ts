import type { Db } from '../db/open.js';
import { FINISHED } from '../db/snapshots.js';
import { decayedScore } from '../derive/score.js';

/**
 * Why someone is no longer in your follower list.
 *
 * - `unfollowed`: their profile still exists (checked), or nothing suggests otherwise.
 * - `gone`: their profile was looked up and does not exist: deactivated or deleted.
 * - `likely_gone`: not looked up yet, but they vanished from your following list
 *   in the same snapshot. An unfollow only removes them from your followers;
 *   you would still be following them. An account that disappears takes both.
 * - `came_back`: they follow you again, so they were away, not gone.
 */
export type DepartureWhy = 'unfollowed' | 'gone' | 'likely_gone' | 'came_back';

export interface UnfollowerRow {
  username: string;
  detectedAt: number;
  followedSince: number | null;
  daysLasted: number | null;
  myScore: number;
  iStillFollow: boolean;
  why: DepartureWhy;
  /** True when `why` comes from looking the profile up, not from the snapshots. */
  checked: boolean;
  checkedAt: number | null;
  /** Their username now, when the lookup found the account under a new one. */
  nowUsername: string | null;
}

/** Only real unfollows. A deactivated account or one that came back is not someone who left you. */
export const isRealUnfollow = (r: Pick<UnfollowerRow, 'why'>) => r.why === 'unfollowed';

export function unfollowers(db: Db, now: number): UnfollowerRow[] {
  const events = db.prepare(
    `SELECT a.username AS username, e.occurred_at AS detectedAt, e.snapshot_id AS snapshotId,
            a.id AS accountId
       FROM graph_event e JOIN account a ON a.id = e.account_id
      WHERE e.kind = 'lost_follower'
      ORDER BY e.occurred_at DESC`,
  ).all() as { username: string; detectedAt: number; snapshotId: number; accountId: number }[];

  const latest = db.prepare(`SELECT MAX(id) AS id FROM snapshot WHERE ${FINISHED}`).get() as { id: number };

  return events.map((e) => {
    const since = (db.prepare(
      `SELECT since FROM follow_edge
        WHERE account_id = ? AND direction = 'follows_me'
        ORDER BY snapshot_id DESC LIMIT 1`,
    ).get(e.accountId) as { since: number | null } | undefined)?.since ?? null;

    const rows = db.prepare(
      `SELECT kind, occurred_at AS occurredAt FROM interaction
        WHERE account_id = ? AND direction = 'out'`,
    ).all(e.accountId) as { kind: string; occurredAt: number | null }[];

    const stillFollow = db.prepare(
      `SELECT 1 FROM follow_edge
        WHERE account_id = ? AND direction = 'i_follow' AND snapshot_id = ?`,
    ).get(e.accountId, latest.id);

    const followsMeNow = latest.id > e.snapshotId && Boolean(db.prepare(
      `SELECT 1 FROM follow_edge
        WHERE account_id = ? AND direction = 'follows_me' AND snapshot_id = ?`,
    ).get(e.accountId, latest.id));

    const check = db.prepare(
      'SELECT status, current_username AS now, checked_at AS at FROM account_check WHERE account_id = ?',
    ).get(e.accountId) as { status: 'exists' | 'gone'; now: string | null; at: number } | undefined;

    const vanishedBoth = Boolean(db.prepare(
      `SELECT 1 FROM graph_event
        WHERE account_id = ? AND snapshot_id = ? AND kind = 'i_unfollowed'`,
    ).get(e.accountId, e.snapshotId));

    const why: DepartureWhy = followsMeNow ? 'came_back'
      : check ? (check.status === 'gone' ? 'gone' : 'unfollowed')
      : vanishedBoth ? 'likely_gone' : 'unfollowed';

    return {
      username: e.username,
      detectedAt: e.detectedAt,
      followedSince: since,
      daysLasted: since === null ? null : Math.round((e.detectedAt - since) / 86400),
      myScore: decayedScore(rows, now),
      iStillFollow: Boolean(stillFollow),
      why,
      checked: Boolean(check) && !followsMeNow,
      checkedAt: check?.at ?? null,
      nowUsername: check?.now && check.now !== e.username ? check.now : null,
    };
  });
}

export function lurkGap(db: Db, limit: number) {
  return db.prepare(
    `SELECT a.username AS username,
            COUNT(DISTINCT m.id) AS views,
            (SELECT COUNT(*) FROM interaction i
              WHERE i.account_id = a.id AND i.direction = 'out') AS engagements
       FROM impression m JOIN account a ON a.id = m.account_id
      GROUP BY a.id
      ORDER BY views DESC, engagements ASC
      LIMIT ?`,
  ).all(limit) as { username: string; views: number; engagements: number }[];
}
