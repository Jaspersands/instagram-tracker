import chokidar from 'chokidar';
import type { Db } from '../db/open.js';
import { ingestAndDerive } from '../ingest/pipeline.js';
import { backupDb } from '../backup/backup.js';
import { ingestCapture } from '../ingest/ingest.js';
import { isCaptureFile } from '../parse/capture.js';
import { isExportArchive, isExportDir, nestedExports } from '../auto/discover.js';
import { resolveIdentities, applyIdentities } from '../derive/identity.js';
import { localCopyOf } from '../auto/staging.js';

/**
 * chokidar 4 removed glob support, so this watches the directory itself and
 * filters for .zip in the handler. Passing `dir/**\/*.zip` would silently
 * match nothing.
 */
export function watchFolder(
  db: Db,
  dirs: string | string[],
  onIngest: (r: { zipPath: string; lost: string[]; vanished?: string[]; captured?: number; linked?: number }) => void,
): Promise<void> {
  const watcher = chokidar.watch(Array.isArray(dirs) ? dirs : [dirs], {
    ignoreInitial: false,
    // Downloads folders are large and deep. Exports land at the top level, or one
    // level down inside a dated folder for a scheduled cloud transfer — watching
    // an 11GB tree recursively would burn file handles for nothing.
    // Deep enough to reach a nested export: the Drive mount puts one at
    // <root>/My Drive/meta-<date>/instagram-<user>-<date>-<id>.
    depth: 3,
    // Skip dotfiles and the package trees that dominate a Downloads folder.
    ignored: (p: string) => /(^|\/)\.[^/]|\/node_modules\//.test(p),
    awaitWriteFinish: { stabilityThreshold: 2000, pollInterval: 200 },
  });

  // An FSWatcher with no 'error' listener throws, and that kills the daemon —
  // dashboard included. Two everyday causes did exactly that on a loop: a Drive
  // folder still downloading (errno -11 on scandir) and a file in Downloads the
  // process may not watch (EPERM). Neither is fatal: the periodic sweep retries.
  watcher.on('error', (err) => {
    console.error('watch error (continuing):', err instanceof Error ? err.message : err);
  });

  // A Drive transfer arrives as a directory, and chokidar only fires 'add' for
  // files — so the export-folder branch below was unreachable for exactly the
  // case this exists to handle. Directories come through 'addDir'.
  watcher.on('addDir', async (dirPath: string) => {
    const name = dirPath.split('/').pop() ?? '';
    if (!isExportDir(name)) return;
    // A wrapper fires before its children; let findInputs/refresh handle those.
    if (nestedExports(dirPath).length) return;
    try {
      // Read from a local copy, as a sweep does. Reading a Drive folder in place
      // hits files that have not downloaded, and every one of them fails.
      const r = await ingestAndDerive(db, localCopyOf(dirPath));
      if (!r.skipped) {
        onIngest({ zipPath: dirPath, lost: r.lost, vanished: r.vanished });
        const b = backupDb(db);
        console.log(b.path ? `  backed up to ${b.path}` : `  backup failed: ${b.reason}`);
      }
    } catch (err) {
      console.error(`failed to ingest ${dirPath}:`, err);
    }
  });

  watcher.on('add', async (zipPath: string) => {
    if (isCaptureFile(zipPath)) {
      try {
        const c = await ingestCapture(db, zipPath);
        // Display names just captured may resolve threads ingested long ago —
        // the whole point of a profile_list capture.
        const linked = applyIdentities(db, resolveIdentities(db));
        if (!c.skipped) {
          onIngest({ zipPath, lost: [], captured: c.rows, linked });
        }
      } catch (err) {
        console.error(`failed to ingest capture ${zipPath}:`, err);
      }
      return;
    }
    // Must be an Instagram export, not merely a zip. A watched Downloads folder
    // is full of unrelated archives, and ingesting one reports every follower
    // as having unfollowed you.
    const name = zipPath.split('/').pop() ?? '';
    if (!isExportArchive(name) && !isExportDir(name)) return;
    try {
      const r = await ingestAndDerive(db, localCopyOf(zipPath));
      if (!r.skipped) {
        onIngest({ zipPath, lost: r.lost, vanished: r.vanished });
        // An export is a point-in-time picture; once ingested, the accumulated
        // history is only in this database. Snapshot it while it is fresh.
        const b = backupDb(db);
        console.log(b.path ? `  backed up to ${b.path}` : `  backup failed: ${b.reason}`);
      }
    } catch (err) {
      console.error(`failed to ingest ${zipPath}:`, err);
    }
  });

  return new Promise(() => {});   // runs until interrupted
}
