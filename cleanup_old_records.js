/**
 * cleanup_old_records.js
 *
 * Deletes date-stamped records older than RETENTION_DAYS (default 30),
 * measured in Malaysia time. Git history still holds everything deleted
 * here, so any file can be recovered later from an older commit.
 *
 * PRUNED (by the date in the file name / JSON key):
 *   advance_queue/order_details_DD_Mon_YYYY_slotN.json
 *   order_consolidation/orders_YYYY-MM-DD_HH-MM-SS.json
 *   orders/orders_YYYY-MM-DD_HH-MM-SS.json
 *   pickup_codes/.plan_sent_DD_Mon_YYYY
 *   pickup_codes/instant_capacity.json          (date keys)
 *   pickup_codes/instant_eligible_lockers.json  (date keys)
 *   pickup_codes/instant_lockers_used.json      (date keys)
 *
 * NEVER TOUCHED:
 *   advance_queue/needs_manual_attention/  (needs a human to review)
 *   pickup_codes/Reset/
 *   pickup_codes/processed_order_ids.json, claimed_order_ids.json
 *     (duplicate-order protection — tiny, kept forever on purpose)
 *   pickup_codes/active_lockers.json, latest.json, shopify_sync_cursor.json
 *   any file whose date can't be parsed (left alone, reported)
 *   any future-dated bucket (cutoff is in the past, so it can't match)
 *   the newest order_consolidation file, always (manual runs of
 *     generate_pickup_code.yml fall back to it)
 *
 * Usage:
 *   node cleanup_old_records.js            # dry run, prints what would go
 *   node cleanup_old_records.js --apply    # actually delete / rewrite
 *   RETENTION_DAYS=45 node cleanup_old_records.js --apply
 */

const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const APPLY = process.argv.includes('--apply');
const RETENTION_DAYS = parseInt(process.env.RETENTION_DAYS || '30', 10);
// Guard: a typo like "3" or "abc" must never wipe recent/live records.
if (!Number.isInteger(RETENTION_DAYS) || RETENTION_DAYS < 7) {
  console.error(`❌ RETENTION_DAYS must be a whole number >= 7 (got "${process.env.RETENTION_DAYS}"). Nothing changed.`);
  process.exit(1);
}

const MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };

// Today's date in Malaysia (UTC+8, no DST) as a UTC-midnight timestamp.
function myToday() {
  const now = new Date(Date.now() + 8 * 3600 * 1000);
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
}
const CUTOFF = myToday() - RETENTION_DAYS * 86400 * 1000;

// "11_Dec_2026" -> timestamp, or null
function parseDmy(s) {
  const m = /(\d{2})_([A-Z][a-z]{2})_(\d{4})/.exec(s);
  if (!m || !(m[2] in MONTHS)) return null;
  return Date.UTC(+m[3], MONTHS[m[2]], +m[1]);
}
// "orders_2026-12-10_02-13-39.json" -> timestamp, or null
function parseIso(s) {
  const m = /(\d{4})-(\d{2})-(\d{2})/.exec(s);
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : null;
}

const fmt = (t) => new Date(t).toISOString().slice(0, 10);
const summary = { filesDeleted: 0, keysRemoved: 0, skippedUnparsed: [] };

function pruneFiles(relDir, pattern, parseDate, { keepNewest = false } = {}) {
  const dir = path.join(ROOT, relDir);
  if (!fs.existsSync(dir)) return;
  let files = fs.readdirSync(dir).filter((f) => pattern.test(f) && fs.statSync(path.join(dir, f)).isFile());
  if (keepNewest && files.length) {
    const newest = [...files].sort().pop();
    files = files.filter((f) => f !== newest);
  }
  const old = [];
  for (const f of files) {
    const t = parseDate(f);
    if (t === null) { summary.skippedUnparsed.push(`${relDir}/${f}`); continue; }
    if (t < CUTOFF) old.push(f);
  }
  console.log(`\n${relDir}/  — ${old.length} of ${files.length} older than ${fmt(CUTOFF)}`);
  for (const f of old.sort()) {
    console.log(`  - ${f}`);
    if (APPLY) fs.unlinkSync(path.join(dir, f));
  }
  summary.filesDeleted += old.length;
}

function pruneDateKeys(relFile) {
  const file = path.join(ROOT, relFile);
  if (!fs.existsSync(file)) return;
  let data;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    console.log(`\n${relFile} — unreadable JSON, left alone (${e.message})`);
    return;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return;
  const removed = [];
  for (const k of Object.keys(data)) {
    const t = parseDmy(k);
    if (t !== null && t < CUTOFF) { removed.push(k); delete data[k]; }
  }
  console.log(`\n${relFile}  — ${removed.length} old date key(s)` + (removed.length ? `: ${removed[0]} … ${removed[removed.length - 1]}` : ''));
  if (APPLY && removed.length) fs.writeFileSync(file, JSON.stringify(data, null, 2));
  summary.keysRemoved += removed.length;
}

console.log(`${APPLY ? 'APPLYING' : 'DRY RUN'} — keeping the last ${RETENTION_DAYS} days (cutoff ${fmt(CUTOFF)}, MYT)`);

pruneFiles('advance_queue', /^order_details_\d{2}_[A-Z][a-z]{2}_\d{4}_slot\d+\.json$/, parseDmy);
pruneFiles('order_consolidation', /^orders_\d{4}-\d{2}-\d{2}_.*\.json$/, parseIso, { keepNewest: true });
pruneFiles('orders', /^orders_\d{4}-\d{2}-\d{2}_.*\.json$/, parseIso);
pruneFiles('pickup_codes', /^\.plan_sent_\d{2}_[A-Z][a-z]{2}_\d{4}$/, parseDmy);

pruneDateKeys('pickup_codes/instant_capacity.json');
pruneDateKeys('pickup_codes/instant_eligible_lockers.json');
pruneDateKeys('pickup_codes/instant_lockers_used.json');

console.log(`\nTotal: ${summary.filesDeleted} file(s), ${summary.keysRemoved} JSON date key(s)` + (APPLY ? ' removed.' : ' would be removed. Re-run with --apply to do it.'));
if (summary.skippedUnparsed.length) {
  console.log(`Left alone (date not recognised): ${summary.skippedUnparsed.join(', ')}`);
}
