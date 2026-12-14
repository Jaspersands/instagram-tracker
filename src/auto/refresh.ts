import { basename } from 'node:path';
import type { Db } from '../db/open.js';
import { ingestAndDerive } from '../ingest/pipeline.js';
import { ingestCapture } from '../ingest/ingest.js';
import { importApiCsv } from '../ingest/apiCsv.js';
import { candidateDirs, findInputs } from './discover.js';
import { localCopyOf, needsStaging } from './staging.js';
import { resolveIdentities, applyIdentities } from '../derive/identity.js';

export interface RefreshResult {
  scanned: string[];
  found: number;
  archives: {
    name: string; skipped: boolean; staged: boolean; gained: number; lost: string[];
    /** Why a found export was not ingested, when it was not a repeat. */
    note?: string;
  }[];
  captures: { name: string; skipped: boolean; rows: number }[];
  likers: { name: string; kind: string; summary: string }[];
  newUnfollowers: string[];
  /** Gone from both lists: likely deactivated, so not announced as unfollowers. */
  newVanished: string[];
  linked: number;
}

/**
 * Scan the usual folders and ingest anything new. Shared by the `auto` command
 * and the dashboard's Refresh button so both behave identically.
 *
 * Archives go in oldest-first: a snapshot is only meaningful when diffed against
 * the one before it, so ingesting newest-first would report the wrong changes.
 */
export async function refreshAll(db: Db, dirs?: string[]): Promise<RefreshResult> {
  const scanned = dirs ?? candidateDirs();
  const { archives, captures, likers } = findInputs(scanned);

  const result: RefreshResult = {
    scanned, found: archives.length + captures.length + likers.length,
    archives: [], captures: [], likers: [], newUnfollowers: [], newVanished: [], linked: 0,
  };

  for (const a of [...archives].reverse()) {
    const base = { name: basename(a.path), staged: needsStaging(a.path) };
    // Each export on its own: one that cannot be read yet (a Drive folder still
    // downloading) used to throw out of the loop and end the sweep, so every
    // export after it waited as long as that one stayed unreadable.
    try {
      // Cloud mounts are on-demand filesystems; copy locally before reading.
      const r = await ingestAndDerive(db, localCopyOf(a.path));
      const note = r.notReady ? 'still downloading, will retry'
        : r.suspicious ? 'partial export (only recent changes), not used'
        : undefined;
      result.archives.push({
        ...base, skipped: r.skipped, gained: r.gained.length, lost: r.lost,
        ...(note && { note }),
      });
      result.newUnfollowers.push(...r.lost);
      result.newVanished.push(...r.vanished);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`could not ingest ${a.path}: ${msg}`);
      result.archives.push({
        ...base, skipped: true, gained: 0, lost: [], note: `could not be read, will retry: ${msg}`,
      });
    }
  }

  for (const c of [...captures].reverse()) {
    const r = await ingestCapture(db, localCopyOf(c.path));
    result.captures.push({ name: basename(c.path), skipped: r.skipped, rows: r.rows });
  }

  for (const l of likers) {
    try {
      const r = importApiCsv(db, localCopyOf(l.path));
      result.likers.push({ name: basename(l.path), kind: r.kind, summary: r.summary });
    } catch (err) {
      console.error(`failed to import ${l.path}:`, err);
    }
  }

  // Display names captured just now may resolve DM threads ingested long ago.
  result.linked = applyIdentities(db, resolveIdentities(db));

  return result;
}
