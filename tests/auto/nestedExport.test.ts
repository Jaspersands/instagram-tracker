import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../../src/db/open.js';
import { findInputs, nestedExports } from '../../src/auto/discover.js';
import { ingestAndDerive } from '../../src/ingest/pipeline.js';
import { unfollowers } from '../../src/report/reports.js';
import { makeDir } from '../helpers/makeZip.js';

const NOW = 1_800_000_000;
const f = (v: string, ts: number) =>
  ({ title: '', string_list_data: [{ href: 'h', value: v, timestamp: ts }] });

/**
 * Meta changed the shape of a scheduled transfer between months: September
 * created a new `meta-<date>` wrapper, October reused that wrapper and dropped
 * a second export inside it. Everything here is that exact shape.
 */
function driveWithBothMonths() {
  const watched = mkdtempSync(join(tmpdir(), 'drive-'));
  const wrapper = join(watched, 'My Drive', 'meta-2026-Sep-08-18-57-05');
  mkdirSync(wrapper, { recursive: true });

  const sept = makeDir({
    'connections/followers_and_following/followers_1.json':
      { relationships_followers: [f('alice', 100), f('bob', 200)] },
  }, 'instagram-jasper_sands-2026-09-08-jBKMGcaq');
  const oct = makeDir({
    'connections/followers_and_following/followers_1.json':
      { relationships_followers: [f('alice', 100)] },
  }, 'instagram-jasper_sands-2026-10-08-4MX99h05');

  cpSync(sept, join(wrapper, 'instagram-jasper_sands-2026-09-08-jBKMGcaq'), { recursive: true });
  cpSync(oct, join(wrapper, 'instagram-jasper_sands-2026-10-08-4MX99h05'), { recursive: true });
  return { watched, wrapper };
}

describe('an export nested inside an already-seen wrapper', () => {
  it('lists the inner exports, not the wrapper', () => {
    const { wrapper } = driveWithBothMonths();
    expect(nestedExports(wrapper).map((p) => p.split('/').pop())).toEqual([
      'instagram-jasper_sands-2026-09-08-jBKMGcaq',
      'instagram-jasper_sands-2026-10-08-4MX99h05',
    ]);
  });

  it('findInputs returns each month separately', () => {
    const { watched } = driveWithBothMonths();
    const names = findInputs([watched]).archives.map((a) => a.path.split('/').pop()).sort();
    // Ingesting the wrapper would merge both months' follower lists into one
    // snapshot, and a union shows nobody leaving.
    expect(names).toEqual([
      'instagram-jasper_sands-2026-09-08-jBKMGcaq',
      'instagram-jasper_sands-2026-10-08-4MX99h05',
    ]);
    expect(names.some((n) => n?.startsWith('meta-'))).toBe(false);
  });

  it('diffs the two months correctly instead of merging them', async () => {
    const { watched } = driveWithBothMonths();
    const db = openDb(':memory:');
    // oldest first, as refreshAll does
    const paths = findInputs([watched]).archives.map((a) => a.path).sort();
    for (const p of paths) await ingestAndDerive(db, p);

    expect((db.prepare('SELECT COUNT(*) c FROM snapshot').get() as any).c).toBe(2);
    expect(unfollowers(db, NOW).map((u) => u.username)).toEqual(['bob']);
  });

  it('does not re-ingest a month already stored under its wrapper path', async () => {
    const db = openDb(':memory:');
    const { watched, wrapper } = driveWithBothMonths();
    // Simulate history: September was ingested as the wrapper itself, before
    // October existed — which is how the real database got its first snapshot.
    const septOnly = mkdtempSync(join(tmpdir(), 'wrap-'));
    const w2 = join(septOnly, 'meta-2026-Sep-08-18-57-05');
    mkdirSync(w2, { recursive: true });
    cpSync(join(wrapper, 'instagram-jasper_sands-2026-09-08-jBKMGcaq'),
      join(w2, 'instagram-jasper_sands-2026-09-08-jBKMGcaq'), { recursive: true });
    await ingestAndDerive(db, w2);
    expect((db.prepare('SELECT COUNT(*) c FROM snapshot').get() as any).c).toBe(1);

    // Now the inner folders are offered. September must be recognised as the
    // same export despite a different path and therefore a different hash.
    for (const p of findInputs([watched]).archives.map((a) => a.path).sort()) {
      await ingestAndDerive(db, p);
    }
    expect((db.prepare('SELECT COUNT(*) c FROM snapshot').get() as any).c).toBe(2);
    expect(unfollowers(db, NOW).map((u) => u.username)).toEqual(['bob']);
  });
});
