// Sends alerts when something breaks, reminders while it stays broken, and an "all clear" when it recovers.
//
// Usage:  node scripts/notify.mjs speed   (after the hourly speed check)
//         node scripts/notify.mjs forms   (after the 4-hourly form check)
//         node scripts/notify.mjs test    (sends a test message through every channel that is set up)
//
// Channels (each one is used only if it is set up; nothing fails if one is missing):
//   1. GitHub Issue   - free, no setup. Opened on a problem, commented on reminders, closed on recovery.
//                       Anyone who "Watches" the repo (All activity) or is listed in notify.githubMentions
//                       gets an email + GitHub mobile app push.
//   2. Email (SMTP)   - secrets SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, NOTIFY_EMAIL_TO (comma-separated),
//                       optional NOTIFY_EMAIL_FROM. Recipients stay in secrets, not in this public repo.
//   3. Chat webhook   - secret NOTIFY_WEBHOOK_URL: Microsoft Teams (Workflows webhook), Slack, Google Chat
//                       or Discord. The format is picked from the URL.
//
// State is kept in docs/data/notify-state.json so each problem is announced once, not every hour.

import { loadConfig, readJson, writeJson, summary } from './lib.mjs';

const MODE = process.argv[2] || 'speed';
const cfg = loadConfig();
const N = {
  enabled: true,
  productPagesThreshold: 3,
  slowHomepage: true,
  slowConsecutiveChecks: 2,
  formWarnings: false,
  reminderHours: 6,
  recoveryNotice: true,
  githubIssues: true,
  githubMentions: [],
  dashboardUrl: '',
  ...(cfg.notify || {}),
};
const TZ = cfg.displayTimezone || 'Asia/Kolkata';
const SITE = cfg.siteName || 'Website';
const DRY = process.env.NOTIFY_DRY_RUN === '1';
const RUN_URL = process.env.GITHUB_RUN_ID && process.env.GITHUB_REPOSITORY
  ? `${process.env.GITHUB_SERVER_URL || 'https://github.com'}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` : '';

const fmtTime = (iso) => new Date(iso).toLocaleString('en-IN', { timeZone: TZ, day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: true }) + ' IST';
const fmtDur = (ms) => {
  const m = Math.max(1, Math.round(ms / 60000));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60), r = m % 60;
  return r ? `${h} h ${r} min` : `${h} h`;
};

// ---------- What is broken right now ----------

function hintFor(issue = '', detail = '') {
  const s = `${issue} ${detail}`.toLowerCase();
  if (s.includes('database')) return 'WordPress cannot reach its database. Check the MySQL/MariaDB service, disk space and server load in SPanel.';
  if (s.includes('timeout')) return 'The server is overloaded or hung. Check server load, PHP-FPM processes and the old site (iwavesystems.com) bot traffic.';
  if (s.includes('502') || s.includes('503') || s.includes('504')) return 'The server or firewall (Sucuri) could not get a reply from WordPress. Usually server overload or PHP-FPM down.';
  if (s.includes('500')) return 'WordPress/PHP error. Check the PHP error log and any plugin/theme update made recently.';
  if (s.includes('403')) return 'Access blocked (403). Usually the Sucuri firewall or a security plugin blocking requests.';
  if (s.includes('dns') || s.includes('resolve')) return 'Domain/DNS problem. Check the domain and DNS records.';
  if (s.includes('ssl') || s.includes('certificate')) return 'SSL certificate problem. Check the certificate has not expired.';
  if (s.includes('content check')) return 'The page loaded but looks blank or broken.';
  return '';
}

function speedProblems() {
  const problems = [];
  const incidents = readJson('incidents.json', []);
  const open = incidents.filter((i) => !i.end);

  for (const i of open.filter((x) => x.type === 'down')) {
    problems.push({
      key: `down|${i.url}`, since: i.start, level: 'DOWN',
      title: `${i.name} - ${i.issue}`,
      lines: [`Page: ${i.url}`, `Problem: ${i.issue}${i.status ? ` (HTTP ${i.status})` : ''}`, i.detail ? `Details: ${i.detail}` : '', hintFor(i.issue, i.detail) ? `Likely cause: ${hintFor(i.issue, i.detail)}` : ''],
    });
  }

  const prod = open.filter((x) => x.type === 'product');
  if (prod.length >= N.productPagesThreshold) {
    const byIssue = {};
    for (const p of prod) byIssue[p.issue] = (byIssue[p.issue] || 0) + 1;
    const top = Object.entries(byIssue).sort((a, b) => b[1] - a[1]);
    const dbError = prod.some((p) => /database error/i.test(p.name || ''));
    const since = prod.map((p) => p.start).sort()[0];
    problems.push({
      key: 'products', since, level: 'ERROR',
      title: dbError ? `Product pages showing "Database Error" (${prod.length} pages)` : `${prod.length} product pages failing: ${top[0][0]}`,
      lines: [
        `Failing product pages: ${prod.length}`,
        `Errors: ${top.map(([k, v]) => `${k} x${v}`).join(', ')}`,
        dbError ? 'Pages are returning the WordPress "Error establishing a database connection" page.' : '',
        `Likely cause: ${hintFor(dbError ? 'database' : top[0][0], prod[0].detail)}`,
        'Examples:',
        ...prod.slice(0, 5).map((p) => `  - ${p.url} (${p.issue})`),
      ],
    });
  }

  if (N.slowHomepage) {
    const runs = readJson('speed.json', []).slice(-N.slowConsecutiveChecks);
    const limit = cfg.speed?.slowThresholdSec ?? 3;
    if (runs.length === N.slowConsecutiveChecks) {
      for (const page of cfg.speed?.pages || []) {
        const checks = runs.map((r) => (r.checks || []).find((c) => c.url === page.url));
        if (checks.every((c) => c && c.ok && c.ttfb != null && c.ttfb > limit)) {
          const last = checks[checks.length - 1];
          problems.push({
            key: `slow|${page.url}`, since: runs[0].t, level: 'SLOW',
            title: `${page.name || page.url} - ${last.ttfb.toFixed(1)} s server response`,
            lines: [`Page: ${page.url}`, `Server response (TTFB): ${checks.map((c) => c.ttfb.toFixed(1) + ' s').join(', ')} on the last ${checks.length} checks (limit ${limit} s)`, `Cache: ${last.cache || 'unknown'}`, 'Likely cause: page not cached (LiteSpeed cache purged/missed) or server overloaded.'],
          });
        }
      }
    }
  }
  return problems;
}

function formProblems() {
  const runs = readJson('forms.json', []);
  const last = runs[runs.length - 1];
  if (!last) return [];
  const bad = (last.results || []).filter((r) => r.status === 'fail' || (N.formWarnings && r.status === 'warn'));
  return bad.map((r) => ({
    key: `form|${r.name}`, since: last.t, level: r.status === 'fail' ? 'FORM BROKEN' : 'FORM WARNING',
    title: r.name,
    lines: [`Page: ${r.url}`, `Problem: ${(r.issues || [])[0] || r.status}`, ...(r.issues || []).slice(1, 3).map((x) => `Also: ${x}`), 'Enquiries from this form may not be reaching the sales inbox.'],
  }));
}

// ---------- Channels ----------

function compose(kind, p, extra = '') {
  const icon = kind === 'recovered' ? '✅' : kind === 'reminder' ? '⏰' : kind === 'test' ? '🔔' : '🔴';
  const label = kind === 'recovered' ? 'RECOVERED' : kind === 'reminder' ? 'STILL FAILING' : kind === 'test' ? 'TEST' : p.level;
  const subject = `${icon} [${SITE}] ${label}: ${p.title}`;
  const body = [
    subject.replace(/^\S+ /, ''),
    '',
    kind === 'recovered' ? `Back to normal at ${fmtTime(new Date().toISOString())}. It was down for about ${extra}.` : '',
    kind === 'reminder' ? `Still failing. Started ${fmtTime(p.since)} (${extra} ago).` : '',
    kind === 'new' ? `Detected: ${fmtTime(p.since)}` : '',
    ...(kind === 'recovered' ? [] : p.lines),
    '',
    N.dashboardUrl ? `Dashboard: ${N.dashboardUrl}` : '',
    RUN_URL ? `Check run: ${RUN_URL}` : '',
  ].filter((l, i, a) => l !== '' || (i > 0 && a[i - 1] !== '')).join('\n').trim();
  return { subject, body, icon, label };
}

async function sendEmail(msg) {
  const { SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, NOTIFY_EMAIL_TO, NOTIFY_EMAIL_FROM } = process.env;
  if (!SMTP_HOST || !NOTIFY_EMAIL_TO) return 'email: not set up';
  if (DRY) return `email (dry run) -> ${NOTIFY_EMAIL_TO}`;
  const nodemailer = (await import('nodemailer')).default;
  const port = Number(SMTP_PORT || 587);
  const t = nodemailer.createTransport({ host: SMTP_HOST, port, secure: port === 465, auth: SMTP_USER ? { user: SMTP_USER, pass: SMTP_PASS } : undefined });
  await t.sendMail({ from: NOTIFY_EMAIL_FROM || SMTP_USER, to: NOTIFY_EMAIL_TO, subject: msg.subject, text: msg.body });
  return 'email: sent';
}

async function sendWebhook(msg) {
  const url = process.env.NOTIFY_WEBHOOK_URL;
  if (!url) return 'webhook: not set up';
  let payload;
  if (/hooks\.slack\.com/.test(url)) payload = { text: `*${msg.subject}*\n${msg.body}` };
  else if (/chat\.googleapis\.com/.test(url)) payload = { text: `*${msg.subject}*\n${msg.body}` };
  else if (/discord(app)?\.com/.test(url)) payload = { content: `**${msg.subject}**\n${msg.body}`.slice(0, 1990) };
  else payload = { // Microsoft Teams "Workflows" webhook (Adaptive Card); other services usually accept "text" too
    type: 'message', text: `${msg.subject}\n\n${msg.body}`,
    attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', content: {
      $schema: 'http://adaptivecards.io/schemas/adaptive-card.json', type: 'AdaptiveCard', version: '1.4',
      body: [
        { type: 'TextBlock', text: msg.subject, weight: 'Bolder', size: 'Medium', wrap: true },
        { type: 'TextBlock', text: msg.body.split('\n').slice(1).join('\n\n'), wrap: true },
      ],
    } }],
  };
  if (DRY) return 'webhook (dry run)';
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  if (!r.ok) throw new Error(`webhook HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return 'webhook: sent';
}

async function gh(method, path, body) {
  const r = await fetch(`https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}${path}`, {
    method, headers: { Authorization: `Bearer ${process.env.GITHUB_TOKEN}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'site-monitor' },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!r.ok && r.status !== 422) throw new Error(`GitHub ${method} ${path} HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.status === 204 ? null : r.json();
}

async function githubIssue(kind, msg, entry) {
  if (!N.githubIssues) return 'issue: off';
  if (!process.env.GITHUB_TOKEN || !process.env.GITHUB_REPOSITORY) return 'issue: no token';
  if (DRY) return 'issue (dry run)';
  if (kind === 'recovered' && !entry.issue) return 'issue: none to close';
  const mentions = (N.githubMentions || []).filter(Boolean).map((u) => '@' + String(u).replace(/^@/, '')).join(' ');
  const text = '```\n' + msg.body + '\n```' + (mentions ? `\n\n${mentions}` : '');
  if (kind === 'recovered' && !entry.issue) return 'issue: none to close';
  if (kind === 'new' || kind === 'test' || !entry.issue) {
    await gh('POST', '/labels', { name: 'alert', color: 'd73a4a', description: 'Opened automatically by the site monitor' });
    const created = await gh('POST', '/issues', { title: msg.subject, body: text, labels: ['alert'] });
    if (created?.number) entry.issue = created.number;
    if (kind === 'test' && created?.number) await gh('PATCH', `/issues/${created.number}`, { state: 'closed' });
    return `issue: opened #${created?.number}`;
  }
  await gh('POST', `/issues/${entry.issue}/comments`, { body: text });
  if (kind === 'recovered') await gh('PATCH', `/issues/${entry.issue}`, { state: 'closed', state_reason: 'completed' });
  return `issue: ${kind === 'recovered' ? 'closed' : 'commented'} #${entry.issue}`;
}

async function deliver(kind, p, entry, extra) {
  const msg = compose(kind, p, extra);
  const out = [];
  for (const fn of [() => githubIssue(kind, msg, entry), () => sendEmail(msg), () => sendWebhook(msg)]) {
    try { out.push(await fn()); } catch (e) { out.push(`FAILED ${e.message}`); console.error(e); }
  }
  console.log(`${msg.subject}\n  -> ${out.join(' | ')}`);
  if (DRY) console.log('----\n' + msg.body + '\n----');
  summary(`- Notification **${msg.label}**: ${p.title} → ${out.join(', ')}`);
  return out;
}

// ---------- Main ----------

async function main() {
  if (MODE === 'test') {
    const p = { key: 'test', since: new Date().toISOString(), level: 'TEST', title: 'Test notification from the site monitor', lines: ['If you can read this, alerts will reach you here.', 'Nothing is wrong with the website.'] };
    const out = await deliver('test', p, {}, '');
    if (out.every((o) => /not set up|off|no token/.test(o))) console.log('No notification channel is set up yet. See README > Notifications.');
    return;
  }
  if (!N.enabled) { console.log('Notifications are turned off (config notify.enabled).'); return; }

  const owned = MODE === 'forms' ? (k) => k.startsWith('form|') : (k) => !k.startsWith('form|');
  const problems = MODE === 'forms' ? formProblems() : speedProblems();
  const state = readJson('notify-state.json', { active: {} });
  const now = Date.now();
  const current = new Set(problems.map((p) => p.key));

  for (const p of problems) {
    const entry = state.active[p.key];
    if (!entry) {
      const e = { since: p.since, title: p.title, lastNotified: new Date().toISOString() };
      state.active[p.key] = e;
      await deliver('new', p, e);
    } else if (N.reminderHours > 0 && now - Date.parse(entry.lastNotified) >= N.reminderHours * 3600e3) {
      entry.lastNotified = new Date().toISOString();
      await deliver('reminder', { ...p, since: entry.since }, entry, fmtDur(now - Date.parse(entry.since)));
    }
  }

  for (const [key, entry] of Object.entries(state.active)) {
    if (!owned(key) || current.has(key)) continue;
    if (N.recoveryNotice) await deliver('recovered', { title: entry.title, since: entry.since, lines: [] }, entry, fmtDur(now - Date.parse(entry.since)));
    delete state.active[key];
  }

  state.updated = new Date().toISOString();
  writeJson('notify-state.json', state);
  if (!problems.length) console.log('No problems - nothing to notify.');
}

main().catch((e) => { console.error('Notification step failed (the check itself is unaffected):', e); process.exit(0); });
