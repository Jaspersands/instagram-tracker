import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Db } from '../db/open.js';
import { FINISHED } from '../db/snapshots.js';
import { parseCsv } from '../parse/csv.js';
import { accountId } from './dbSink.js';
import { deriveSnapshot } from './pipeline.js';
import { ownerUsernames } from '../report/queries.js';

/**
 * Expected columns, from instagrapi's user_followers() / user_following():
 *   direction,username,full_name,user_id
 *
 * This is the only pull that produces a *snapshot*. It exists because Meta's
 * scheduled transfers are incremental — October's followers file held 5 new
 * followers for an account with 1,115 — so a scheduled export can never be
 * diffed. The private API returns the complete list, which is what unfollower
 * detection actually requires.
 */
const REQUIRED = ['direction', 'username'];

export function isFollowersCsv(text: string): boolean {
  const first = text.slice(0, 400).split('\n')[0] ?? '';
  return REQUIRED.every((c) => first.includes(c))
    && !first.includes('thread_id') && !first.includes('post_shortcode');
}

export interface FollowersImport {
  snapshotId: number;
  skipped: boolean;
  followers: number;
  following: number;
  gained: string[];
  lost: string[];
  vanished: string[];
  suspicious: boolean;
  displayNames: number;
}

export function importFollowersCsv(db: Db, filePath: string, now = Math.floor(Date.now() / 1000)): FollowersImport {
  const raw = readFileSync(filePath, 'utf8');
  const rows = parseCsv(raw);

  const stats: FollowersImport = {
    snapshotId: -1, skipped: false, followers: 0, following: 0,
    gained: [], lost: [], vanished: [], suspicious: false, displayNames: 0,
  };

  const edges: { username: string; direction: 'follows_me' | 'i_follow'; name: string | null; igId: string | null }[] = [];
  for (const r of rows) {
    const username = (r.username ?? '').trim().toLowerCase();
    const direction = (r.direction ?? '').trim();
    if (!username) continue;
    if (direction !== 'follows_me' && direction !== 'i_follow') continue;
    edges.push({
      username, direction,
      name: r.full_name?.trim() || null,
      igId: r.user_id?.trim() || null,
    });
    if (direction === 'follows_me') stats.followers++; else stats.following++;
  }
  if (!edges.length) return { ...stats, skipped: true };

  // An unchanged list is a no-op rather than a second identical snapshot.
  const sha = createHash('sha256').update(
    edges.map((e) => `${e.direction}|${e.username}`).sort().join('\n'),
  ).digest('hex');
  const dup = db.prepare('SELECT id FROM snapshot WHERE sha256 = ?').get(sha) as { id: number } | undefined;
  if (dup) return { ...stats, snapshotId: dup.id, skipped: true };

  // Keep the owner consistent with whatever the exports established, so
  // snapshots from both sources line up.
  const owner = (db.prepare(
    'SELECT owner FROM snapshot WHERE owner IS NOT NULL ORDER BY id DESC LIMIT 1',
  ).get() as { owner: string } | undefined)?.owner
    ?? [...ownerUsernames(db)][0] ?? null;

  // The API does not say when someone followed, but the previous snapshot may
  // already know. Carrying it forward keeps "following you since" intact
  // rather than blanking it for everyone the moment a pull replaces an export.
  //
  // The most recent date known for each person, from any snapshot, not just
  // the newest one: an API pull carries no dates of its own, so reading only
  // the newest snapshot meant one pull taken after an empty or dateless
  // snapshot lost every date, and each pull after it inherited the loss.
  const prior = new Map<string, number>();
  for (const r of db.prepare(
    `SELECT a.username AS username, e.direction AS direction, e.since AS since
       FROM follow_edge e
       JOIN account a ON a.id = e.account_id
       JOIN snapshot s ON s.id = e.snapshot_id
      WHERE e.since IS NOT NULL AND ${FINISHED}
      ORDER BY e.snapshot_id`,
  ).all() as { username: string; direction: string; since: number }[]) {
    prior.set(`${r.direction}|${r.username}`, r.since); // later snapshots overwrite earlier
  }

  const insSnap = db.prepare(
    `INSERT INTO snapshot (taken_at, ingested_at, source, sha256, archive_path, owner)
     VALUES (?, ?, 'api', ?, ?, ?)`);
  const insEdge = db.prepare(
    `INSERT OR IGNORE INTO follow_edge (snapshot_id, account_id, direction, since)
     VALUES (?, ?, ?, ?)`);
  const setMeta = db.prepare(
    `UPDATE account SET display_name = COALESCE(?, display_name),
                        instagram_id = COALESCE(?, instagram_id)
      WHERE id = ?`);

  db.transaction(() => {
    stats.snapshotId = Number(insSnap.run(now, now, sha, filePath, owner).lastInsertRowid);
    const cache = new Map<string, number>();
    for (const e of edges) {
      let id = cache.get(e.username);
      if (id === undefined) { id = accountId(db, e.username); cache.set(e.username, id); }
      if (e.name || e.igId) {
        setMeta.run(e.name, e.igId, id);
        if (e.name) stats.displayNames++;
      }
      insEdge.run(stats.snapshotId, id, e.direction, prior.get(`${e.direction}|${e.username}`) ?? null);
    }
  })();

  // Same diff, rename detection and collapse guard an export gets. An
  // interrupted pull returns a short list and must be rejected, not believed.
  const d = deriveSnapshot(db, stats.snapshotId);
  stats.lost = d.lost;
  stats.vanished = d.vanished;
  stats.gained = d.gained;
  stats.suspicious = d.suspicious;
  return stats;
}
