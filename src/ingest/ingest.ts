import { createHash } from 'node:crypto';
import { createReadStream, statSync, readFileSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Db } from '../db/open.js';
import { parseArchive, isFollowGraphFile } from '../parse/parseArchive.js';
import { createDbSink, accountId } from './dbSink.js';
import { parseCapture, CAPTURE_KIND_MAP } from '../parse/capture.js';

export async function hashFile(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/**
 * Idempotency key for an export. A zip is hashed by content; an unzipped folder
 * has no single file to hash, so it is hashed over its sorted manifest of
 * relative paths and sizes — deterministic, and it never reads file contents
 * (these trees live on a network-backed Drive mount).
 */
/**
 * How many files an unzipped export actually contains on disk.
 *
 * A Google Drive transfer creates the whole folder tree before it downloads
 * anything into it, so a sweep can arrive to find real directories and zero
 * files. Ingesting that records a snapshot with no followers, which then
 * becomes the baseline every later export is diffed against.
 */
export function countExportFiles(path: string): number {
  let isDir = false;
  try { isDir = statSync(path).isDirectory(); } catch { return 1; }
  if (!isDir) return 1;
  let n = 0;
  const walk = (dir: string) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      if (e.isDirectory()) walk(join(dir, e.name));
      else if (e.isFile()) n++;
    }
  };
  walk(path);
  return n;
}

export async function fingerprintExport(path: string): Promise<string> {
  let isDir = false;
  try { isDir = statSync(path).isDirectory(); } catch { isDir = false; }
  if (!isDir) return hashFile(path);

  const lines: string[] = [];
  const walk = (dir: string, prefix: string) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.name.startsWith('.')) continue;
      const full = join(dir, e.name);
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) walk(full, rel);
      else if (e.isFile()) {
        try { lines.push(`${rel}\0${statSync(full).size}`); } catch { /* skip */ }
      }
    }
  };
  walk(path, '');

  return createHash('sha256').update(lines.join('\n')).digest('hex');
}

/**
 * Instagram names archives `instagram-<user>-YYYY-MM-DD-<hash>.zip`. That date is
 * far more trustworthy than the file mtime, which changes whenever the file is
 * copied or synced. Only the basename is searched, so a dated parent directory
 * cannot spoof it.
 */
const MONTHS: Record<string, string> = {
  jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
  jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12',
};

/**
 * The account owner, read from the export folder name
 * (instagram-<username>-2026-09-08-<hash>). Comments on your own posts list you
 * as the Media Owner, so without this you appear in your own People table as
 * the person you comment at most.
 */
export function ownerFromPath(path: string): string | null {
  for (const seg of path.split('/')) {
    const m = /^instagram-([A-Za-z0-9._]+)-\d{4}-\d{2}-\d{2}/.exec(seg);
    if (m) return m[1].toLowerCase();
  }
  return null;
}

export function takenAtFromPath(path: string, mtimeSeconds: number): number {
  // Two shapes in the wild: instagram-user-2026-09-08-hash.zip (device
  // download) and meta-2026-Sep-08-18-57-05 (cloud transfer folder).
  const m = /(\d{4})-(\d{2}|[A-Za-z]{3})-(\d{2})/.exec(basename(path));
  if (!m) return mtimeSeconds;

  const month = /^\d{2}$/.test(m[2]) ? m[2] : MONTHS[m[2].toLowerCase()];
  if (!month) return mtimeSeconds;

  const ms = Date.parse(`${m[1]}-${month}-${m[3]}T00:00:00Z`);
  return Number.isNaN(ms) ? mtimeSeconds : Math.floor(ms / 1000);
}

/** Snapshots this process is writing right now, which must not be swept away. */
const inFlight = new Set<number>();

/**
 * Remove export snapshots whose ingest never finished.
 *
 * An export snapshot is complete once its manifest is written, which happens
 * last and in the same transaction as the collapse check. A row without one was
 * left by a process that died mid-parse, and it is worse than nothing: it holds
 * no followers, it charts as a zero, and because it carries the export's owner
 * and date, every later sweep skipped the real export as already ingested.
 */
export function purgeUnfinishedSnapshots(db: Db): number {
  const rows = db.prepare(
    `SELECT id FROM snapshot WHERE source = 'export' AND manifest_json IS NULL`,
  ).all() as { id: number }[];
  const del = db.prepare('DELETE FROM snapshot WHERE id = ?');
  let n = 0;
  for (const { id } of rows) if (!inFlight.has(id)) n += del.run(id).changes;
  return n;
}

export async function ingestArchive(
  db: Db,
  zipPath: string,
  /**
   * Runs after parsing, in the same transaction that marks the snapshot
   * finished. It may delete the snapshot (a collapsed follower list), and no
   * crash can leave a snapshot that skipped this check but looks complete.
   */
  finish: (snapshotId: number) => void = () => {},
): Promise<{ snapshotId: number; skipped: boolean; notReady?: boolean; refused?: boolean }> {
  // Still syncing: come back on the next sweep rather than recording an empty
  // snapshot that would poison every future diff.
  if (countExportFiles(zipPath) === 0) {
    return { snapshotId: -1, skipped: true, notReady: true };
  }

  purgeUnfinishedSnapshots(db);

  const sha = await fingerprintExport(zipPath);

  const existing = db.prepare('SELECT id FROM snapshot WHERE sha256 = ?').get(sha) as
    | { id: number } | undefined;
  if (existing) return { snapshotId: existing.id, skipped: true };

  // Refused before. Its contents cannot change without its fingerprint changing.
  if (db.prepare('SELECT 1 FROM refused_export WHERE sha256 = ?').get(sha)) {
    return { snapshotId: -1, skipped: true, refused: true };
  }

  const now = Math.floor(Date.now() / 1000);
  const takenAt = takenAtFromPath(zipPath, Math.floor(statSync(zipPath).mtimeMs / 1000));

  // The content hash covers relative paths, so the same export ingested once as
  // a wrapper and once as the inner folder hashes differently and would land
  // twice. An export's real identity is who it belongs to and when it was
  // taken, so check that too.
  const pathOwner = ownerFromPath(zipPath);
  if (pathOwner) {
    const sameExport = db.prepare(
      'SELECT id FROM snapshot WHERE taken_at = ? AND owner = ?',
    ).get(takenAt, pathOwner) as { id: number } | undefined;
    if (sameExport) return { snapshotId: sameExport.id, skipped: true };
  }

  const snapshotId = Number(
    db.prepare(
      `INSERT INTO snapshot (taken_at, ingested_at, source, sha256, archive_path, owner)
       VALUES (?, ?, 'export', ?, ?, ?)`,
    ).run(takenAt, now, sha, zipPath, ownerFromPath(zipPath)).lastInsertRowid,
  );

  inFlight.add(snapshotId);
  try {
    const sink = createDbSink(db, snapshotId);
    await parseArchive(zipPath, sink);
    sink.flush();

    // The follower list could not be read — a Drive placeholder that has not
    // downloaded, most likely. Recording it would chart zero followers and
    // become the baseline the next snapshot is diffed against. Come back later.
    if (sink.files.some((f) => f.unreadable && isFollowGraphFile(f.path))) {
      db.prepare('DELETE FROM snapshot WHERE id = ?').run(snapshotId);
      return { snapshotId: -1, skipped: true, notReady: true };
    }

    // A cloud transfer nests the real export inside a meta-<date> wrapper, so the
    // owner is not in the path we were handed — it is in the paths inside it.
    const owner = ownerFromPath(zipPath)
      ?? sink.files.map((f) => ownerFromPath(f.path)).find((o) => o) ?? null;

    const refused = db.transaction(() => {
      finish(snapshotId);
      const kept = db.prepare('UPDATE snapshot SET manifest_json = ?, owner = COALESCE(owner, ?) WHERE id = ?')
        .run(JSON.stringify(sink.files), owner, snapshotId).changes > 0;
      // finish() deleted it: remember that, so the next sweep does not spend a
      // full read on the same export only to refuse it again.
      if (!kept) {
        db.prepare('INSERT OR IGNORE INTO refused_export (sha256, archive_path, refused_at) VALUES (?, ?, ?)')
          .run(sha, zipPath, Math.floor(Date.now() / 1000));
      }
      return !kept;
    })();

    return { snapshotId, skipped: false, refused };
  } catch (err) {
    // Unreadable archive: remove the row now rather than leave it for the
    // next ingest's purge.
    db.prepare('DELETE FROM snapshot WHERE id = ?').run(snapshotId);
    throw err;
  } finally {
    inFlight.delete(snapshotId);
  }
}

/**
 * Ingest a bookmarklet capture. The DOM carries no per-like timestamp, so the
 * dedupe key is kind|username|permalink: re-capturing one post is a no-op, but
 * the same person liking two different posts counts twice.
 */
export async function ingestCapture(
  db: Db,
  filePath: string,
): Promise<{ captureId: number; rows: number; skipped: boolean }> {
  let parsed = null;
  try {
    parsed = parseCapture(JSON.parse(readFileSync(filePath, 'utf8')));
  } catch {
    parsed = null;
  }
  if (!parsed) return { captureId: -1, rows: 0, skipped: true };

  const captureId = Number(
    db.prepare(
      `INSERT INTO inbound_capture (captured_at, kind, permalink, complete, expected, raw_json)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(parsed.capturedAt, parsed.kind, parsed.permalink,
          parsed.complete ? 1 : 0, parsed.expected,
          readFileSync(filePath, 'utf8')).lastInsertRowid,
  );

  const kind = CAPTURE_KIND_MAP[parsed.kind];
  // Display names are the point of a profile_list capture and a free bonus on
  // every other kind: Instagram shows both in these lists, the export shows
  // neither, and DM threads are named after the display name.
  const setName = db.prepare(
    `UPDATE account SET display_name = COALESCE(?, display_name) WHERE id = ?`);
  const ins = db.prepare(
    `INSERT OR IGNORE INTO interaction
       (account_id, kind, direction, occurred_at, permalink, text, dedupe_key)
     VALUES (?, ?, 'in', ?, ?, ?, ?)`);

  let rows = 0;
  db.transaction(() => {
    for (const it of parsed!.items) {
      const id = accountId(db, it.username);
      if (it.name) setName.run(it.name, id);
      // A profile list is an inventory, not an interaction — recording it as
      // engagement would make everyone who follows you look like a superfan.
      if (parsed!.kind === 'profile_list') { rows += 1; continue; }
      const r = ins.run(id, kind, parsed!.capturedAt, parsed!.permalink, it.text,
        `${kind}|${it.username}|${parsed!.permalink ?? ''}`);
      rows += r.changes;
    }
  })();

  return { captureId, rows, skipped: false };
}
