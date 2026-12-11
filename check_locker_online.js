/**
 * check_locker_online.js
 *
 * Checks whether each CovaMarket locker machine is online (connected to the
 * XZY server) using the read-only public API (getFunByDept, signed with
 * XZY_APP_ID / XZY_SECRET_KEY — the same call report_expired_pickups.js uses).
 *
 * XZY field used:  lineStatus  0 = Online, 1 = Offline
 * (funStatus and updateTime are logged too, for troubleshooting.)
 *
 * Alerts by email (ADMIN_ALERT_EMAIL, comma-separated for several people):
 *   - when a machine goes OFFLINE
 *   - again every REMIND_HOURS (default 2) while it stays offline
 *   - when it comes back ONLINE (with how long it was down)
 * No email while everything stays online.
 *
 * State is kept in pickup_codes/device_status.json. The file only changes
 * when an alert is sent, so the workflow commits only on those runs.
 *
 * If the XZY API call itself fails, nothing is changed and the script exits
 * non-zero (the run shows red) — an API hiccup is never reported as
 * "locker offline".
 *
 *   node check_locker_online.js            # check + alert
 *   DRY_RUN=1 node check_locker_online.js  # check + print only, no email/state
 */

const fs = require('fs');
const path = require('path');
const { getFunByDept } = require('./xzyvend');

const LOCATIONS = { 715: 'LRT Sentul Timur', 716: 'LRT Lembah Subang' };
const STATE_FILE = path.join(__dirname, 'pickup_codes', 'device_status.json');
const REMIND_HOURS = Number(process.env.REMIND_HOURS || 2);
const DRY_RUN = !!process.env.DRY_RUN;

const myt = (ms) =>
  new Date(ms).toLocaleString('en-GB', { timeZone: 'Asia/Kuala_Lumpur', hour12: false });

function duration(ms) {
  const m = Math.round(ms / 60000);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return `${h} h ${m % 60} min`;
}

async function fetchDevices() {
  const devices = [];
  for (let page = 1; page <= 5; page++) {
    const res = await getFunByDept(page, 100);
    const list = res?.data?.records || res?.data?.list || res?.data || [];
    if (!Array.isArray(list)) throw new Error(`Unexpected getFunByDept response: ${JSON.stringify(res).slice(0, 300)}`);
    devices.push(...list);
    if (list.length < 100) break;
  }
  return devices;
}

// ── Gmail SMTP (port 465), one command at a time, waits for each reply ──
function sendEmail(subject, body) {
  const user = process.env.GMAIL_USER || 'covamarketplace@gmail.com';
  const pass = process.env.GMAIL_PASSWORD || '';
  const to = (process.env.ADMIN_ALERT_EMAIL || user).split(',').map((s) => s.trim()).filter(Boolean);
  if (!pass) {
    console.error('⚠️  GMAIL_PASSWORD not set — cannot email. Alert was:\n' + subject + '\n' + body);
    return Promise.resolve(false);
  }

  const encSubject = `=?UTF-8?B?${Buffer.from(subject).toString('base64')}?=`;
  const mime = [
    `From: CovaMarket Alerts <${user}>`,
    `To: ${to.join(', ')}`,
    `Subject: ${encSubject}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    '',
    body.replace(/^\./gm, '..'),
  ].join('\r\n');

  const b64 = (s) => Buffer.from(s).toString('base64');
  const steps = [
    null, // server greeting
    'EHLO gmail.com',
    'AUTH LOGIN',
    b64(user),
    b64(pass),
    `MAIL FROM:<${user}>`,
    ...to.map((t) => `RCPT TO:<${t}>`),
    'DATA',
    mime + '\r\n.',
    'QUIT',
  ];

  return new Promise((resolve) => {
    const socket = require('tls').connect({ host: process.env.SMTP_HOST || 'smtp.gmail.com', port: Number(process.env.SMTP_PORT || 465), servername: 'smtp.gmail.com' });
    let i = 0;
    let buf = '';
    const done = (ok, msg) => { if (msg) console.error(msg); socket.end(); resolve(ok); };
    socket.setTimeout(20000, () => done(false, 'SMTP timeout'));
    socket.on('error', (e) => done(false, 'SMTP error: ' + e.message));
    socket.on('data', (d) => {
      buf += d.toString();
      // wait for a complete final reply line ("250 ..." not "250-...")
      const lines = buf.split('\r\n').filter(Boolean);
      const last = lines[lines.length - 1] || '';
      if (!/^\d{3} /.test(last) || !buf.endsWith('\r\n')) return;
      buf = '';
      if (/^[45]\d\d /.test(last)) return done(false, `SMTP rejected at step ${i}: ${last}`);
      i++;
      if (i >= steps.length) return done(true);
      socket.write(steps[i] + '\r\n');
      if (steps[i] === 'QUIT') { socket.end(); resolve(true); }
    });
  });
}

async function main() {
  const now = Date.now();
  let devices;
  try {
    devices = await fetchDevices();
  } catch (e) {
    console.error('❌ Could not read device list from XZY — no status change recorded.', e.message);
    process.exit(1);
  }

  let state = {};
  try { state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { state = {}; }

  const alerts = [];
  const summary = [];
  let missing = 0;

  for (const [funId, name] of Object.entries(LOCATIONS)) {
    const d = devices.find((x) => String(x.funId) === funId);
    const prev = state[funId] || {};

    if (!d) {
      summary.push(`⚠️ ${name} (${funId}): NOT FOUND in XZY device list`);
      missing++;
      continue;
    }

    const online = Number(d.lineStatus) === 0;
    const status = online ? 'online' : 'offline';
    const lastSeen = d.updateTime ? myt(Number(d.updateTime)) : 'unknown';
    summary.push(
      `${online ? '🟢' : '🔴'} ${name} (${funId}): ${status.toUpperCase()}  ` +
        `[lineStatus=${d.lineStatus}, funStatus=${d.funStatus}, updateTime=${lastSeen}]`
    );

    const next = { ...prev, status };

    if (!online) {
      if (prev.status !== 'offline') {
        next.offlineSince = now;
        next.lastAlertAt = now;
        alerts.push({
          subject: `🔴 CovaMarket: ${name} locker is OFFLINE`,
          text:
            `${name} locker (machine ${funId}) is OFFLINE as of ${myt(now)} MYT.\n` +
            `XZY record last updated: ${lastSeen}.\n\n` +
            `Customers cannot redeem pickup codes while it is offline.\n` +
            `Please check on site: power plug / plug point, WiFi router, and that nobody has unplugged it.`,
        });
      } else if (now - (prev.lastAlertAt || 0) >= REMIND_HOURS * 3600 * 1000) {
        next.lastAlertAt = now;
        alerts.push({
          subject: `🔴 Reminder: ${name} locker still OFFLINE (${duration(now - prev.offlineSince)})`,
          text:
            `${name} locker (machine ${funId}) has been OFFLINE since ${myt(prev.offlineSince)} MYT ` +
            `(${duration(now - prev.offlineSince)}).\nXZY record last updated: ${lastSeen}.`,
        });
      }
    } else if (prev.status === 'offline') {
      alerts.push({
        subject: `🟢 CovaMarket: ${name} locker back ONLINE`,
        text:
          `${name} locker (machine ${funId}) is back ONLINE as of ${myt(now)} MYT.\n` +
          `It was offline for about ${duration(now - (prev.offlineSince || now))}.`,
      });
      delete next.offlineSince;
      delete next.lastAlertAt;
    }

    state[funId] = next;
  }

  console.log(`Locker status check — ${myt(now)} MYT`);
  summary.forEach((s) => console.log('  ' + s));

  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Locker status — ${myt(now)} MYT\n\n` + summary.map((s) => `- ${s}`).join('\n') + '\n');
  }

  if (missing) {
    console.error(`\n❌ ${missing} machine(s) missing from the XZY response — treating as an API problem, no status change recorded.`);
    process.exit(1);
  }

  if (DRY_RUN) {
    console.log(`\nDRY RUN — ${alerts.length} alert(s) would be sent, state not saved.`);
    alerts.forEach((a) => console.log(`  • ${a.subject}`));
    return;
  }

  if (!alerts.length) {
    console.log('\nNo change — no email sent.');
    return;
  }

  let failed = 0;
  for (const a of alerts) {
    const ok = await sendEmail(a.subject, a.text);
    if (!ok) failed++;
    console.log(`${ok ? '📧 Sent' : '⚠️  Email FAILED'}: ${a.subject}`);
  }
  if (failed) {
    console.error(`\n❌ ${failed} alert email(s) failed — status NOT saved, so the next run will try again.`);
    process.exit(1);
  }
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + '\n');
}

main();
