/**
 * SQL condition for a snapshot whose ingest has finished. Use it wherever a
 * snapshot is read as part of your history or as the current state.
 *
 * An export's follower rows are written while the archive is still being read,
 * and only then is the whole list checked; the manifest is written last, in
 * the same transaction as that check. Until then the snapshot may yet be
 * refused. The dashboard is served from the same process as the sweep, so
 * without this filter a half-read or about-to-be-refused export was briefly
 * the newest snapshot: a zero on the chart and the wrong "who you follow".
 *
 * Unqualified on purpose: put it in a WHERE whose only `source` column is the
 * snapshot's.
 */
export const FINISHED = `NOT (source = 'export' AND manifest_json IS NULL)`;
