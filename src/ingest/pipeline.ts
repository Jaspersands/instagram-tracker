import type { Db } from '../db/open.js';
import { ingestArchive } from './ingest.js';
import { diffFollowState, loadFollowState, previousSnapshotId } from '../derive/diff.js';
import { detectRenames, applyRenames } from '../derive/rename.js';
import { recordEvents } from '../derive/events.js';
import { resolveIdentities, applyIdentities } from '../derive/identity.js';
import { looksIncomplete } from '../derive/sanity.js';
import { backfillThreads, needsThreadBackfill } from './backfill.js';


export interface DeriveResult {
  /** Stopped following you while you still follow them: an unfollow. */
  lost: string[];
  /**
   * Gone from both of your lists at once. An unfollow only removes them from
   * your followers; an account that is deactivated, deleted, or blocks you
   * takes both. Recorded as a lost follower, but not announced as an unfollow.
   */
  vanished: string[];
  gained: string[];
  suspicious: boolean;
}

/**
 * Diff a newly-written snapshot against the one before it.
 *
 * Shared by export ingest and by an API follower pull, so both get the same
 * rename detection and the same refusal to accept a collapsed follower list.
 * An interrupted pull looks exactly like a partial export — a short list — and
 * must be rejected for the same reason: left in place it becomes the baseline
 * the next snapshot is measured against.
 */
export function deriveSnapshot(db: Db, snapshotId: number): DeriveResult {
  const prevId = previousSnapshotId(db, snapshotId);
  if (prevId === null) return { lost: [], vanished: [], gained: [], suspicious: false };

  const prev = loadFollowState(db, prevId);
  const next = loadFollowState(db, snapshotId);

  const raw = diffFollowState(prev, next);
  const renames = detectRenames(raw, prev, next);
  const diff = applyRenames(raw, renames);

  if (looksIncomplete(prev.followsMe.size, next.followsMe.size)) {
    db.prepare('DELETE FROM follow_edge WHERE snapshot_id = ?').run(snapshotId);
    db.prepare('DELETE FROM snapshot WHERE id = ?').run(snapshotId);
    return { lost: [], vanished: [], gained: [], suspicious: true };
  }

  recordEvents(db, snapshotId, diff, renames);
  const bothLists = new Set(diff.iUnfollowed);
  return {
    lost: diff.lostFollowers.filter((u) => !bothLists.has(u)),
    vanished: diff.lostFollowers.filter((u) => bothLists.has(u)),
    gained: diff.gainedFollowers,
    suspicious: false,
  };
}

export async function ingestAndDerive(db: Db, zipPath: string) {
  // A collapse means the export is partial or not an export at all — Meta's
  // scheduled transfers deliver only what changed since the last one, and
  // October's followers file held 5 new followers against 1,115 actual. The
  // followers are absent, not departed. The check runs inside the ingest's
  // final transaction, so a crash cannot leave a snapshot that skipped it.
  let d: DeriveResult = { lost: [], vanished: [], gained: [], suspicious: false };
  const { snapshotId, skipped, notReady, refused } = await ingestArchive(db, zipPath, (id) => {
    d = deriveSnapshot(db, id);
  });
  if (notReady) {
    return { snapshotId, skipped: true, notReady: true, lost: [] as string[], vanished: [] as string[], gained: [] as string[], linked: 0, suspicious: false };
  }
  if (skipped && refused) {
    // Refused on an earlier sweep; say so again rather than look up to date.
    return { snapshotId, skipped: true, notReady: false, lost: [] as string[], vanished: [] as string[], gained: [] as string[], linked: 0, suspicious: true };
  }
  if (skipped) {
    // An export seen before a table existed never populates it. Catch up here,
    // where every refresh passes, so the fix needs no command from anyone.
    if (needsThreadBackfill(db)) await backfillThreads(db, zipPath);
    return { snapshotId, skipped, notReady: false, lost: [] as string[], vanished: [] as string[], gained: [] as string[], linked: 0, suspicious: false };
  }

  // New DM threads may match display names captured earlier.
  const linked = applyIdentities(db, resolveIdentities(db));

  // A refused export left nothing behind, so it was not ingested: reporting it
  // as fresh logged "ingested" and took a backup on every sweep.
  return { snapshotId, skipped: d.suspicious, notReady: false, lost: d.lost, vanished: d.vanished, gained: d.gained, linked, suspicious: d.suspicious };
}
