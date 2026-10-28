import type { Db } from '../db/open.js';
import { ingestArchive } from './ingest.js';
import { diffFollowState, loadFollowState, previousSnapshotId } from '../derive/diff.js';
import { detectRenames, applyRenames } from '../derive/rename.js';
import { recordEvents } from '../derive/events.js';
import { resolveIdentities, applyIdentities } from '../derive/identity.js';
import { looksIncomplete } from '../derive/sanity.js';
import { backfillThreads, needsThreadBackfill } from './backfill.js';

export async function ingestAndDerive(db: Db, zipPath: string) {
  const { snapshotId, skipped } = await ingestArchive(db, zipPath);
  if (skipped) {
    // An export seen before a table existed never populates it. Catch up here,
    // where every refresh passes, so the fix needs no command from anyone.
    if (needsThreadBackfill(db)) await backfillThreads(db, zipPath);
    return { snapshotId, skipped, lost: [] as string[], gained: [] as string[], linked: 0, suspicious: false };
  }

  // New DM threads may match display names captured earlier.
  const linked = applyIdentities(db, resolveIdentities(db));

  const prevId = previousSnapshotId(db, snapshotId);
  if (prevId === null) return { snapshotId, skipped, lost: [] as string[], gained: [] as string[], linked, suspicious: false };

  const prev = loadFollowState(db, prevId);
  const next = loadFollowState(db, snapshotId);

  const raw = diffFollowState(prev, next);
  const renames = detectRenames(raw, prev, next);
  const diff = applyRenames(raw, renames);

  // A collapse means the export is partial or not an export at all — the
  // followers are absent, not departed. Recording it would name a thousand
  // people who never left.
  const suspicious = looksIncomplete(prev.followsMe.size, next.followsMe.size);
  if (suspicious) {
    // Meta's scheduled transfers can deliver only what changed since the last
    // one: October's followers_1.json held 5 new followers, not the 1,115 the
    // account has. Suppressing the diff is not enough — leaving the partial
    // follow graph in place makes it the baseline for the *next* export, which
    // would then report a thousand people as newly gained. Drop the follow
    // graph and keep the snapshot's interactions, which are genuinely additive.
    db.prepare('DELETE FROM follow_edge WHERE snapshot_id = ?').run(snapshotId);
    db.prepare('DELETE FROM snapshot WHERE id = ?').run(snapshotId);
    return { snapshotId, skipped, lost: [] as string[], gained: [] as string[], linked, suspicious };
  }

  recordEvents(db, snapshotId, diff, renames);

  return {
    snapshotId, skipped, lost: diff.lostFollowers,
    gained: diff.gainedFollowers, linked, suspicious,
  };
}
