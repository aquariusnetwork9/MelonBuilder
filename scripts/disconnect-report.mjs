/**
 * WHY THE BOTS GO OFFLINE — one command, whole fleet, with blame attached.
 *
 * Operator, 2026-08-13: "log every disconnect for every bot and its exact reason... If your code is
 * the cause, I want to know right the fuck now." The reasons were always being logged; they were just
 * spread over ~200 per-bot files, so nobody could see that 113 of them were the same thing.
 *
 * Reads the structured log written by src/session.ts, and ALSO backfills from the legacy per-bot
 * text logs so the history is not lost. Every reason is bucketed into one of three causes, because
 * that is the only question that matters when deciding what to fix:
 *
 *   OURS      a bug on this side — two sessions for one account, a session we killed, our own stall
 *             watchdog firing. Fix the code.
 *   NETWORK   the route to the server failed. No code change helps; use a different IP or wait.
 *   SERVER    6b6t deliberately ended it — verification gate, VPN detection, proxy restart, full.
 *             Fix the account or the exit IP, not the bot.
 *
 * A reason that does not match anything is reported as UNCLASSIFIED rather than silently folded into
 * a bucket — an unknown cause hiding inside "network" is how you spend a week fixing the wrong thing.
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const JSONL = process.env.DISCONNECT_LOG ?? 'logs/disconnects.jsonl';
const LOGDIR = 'logs';
const SINCE_HOURS = Number(process.argv[2] ?? 24);

/** [regex, bucket, short label]. Order matters — first match wins. */
const RULES = [
  [/already online/i, 'OURS', 'two sessions for one account'],
  [/stale connection/i, 'OURS', 'our stall watchdog gave up on a silent socket'],
  [/pass complete|errand complete/i, 'CLEAN', 'pass finished normally'],
  [/ETIMEDOUT/i, 'NETWORK', 'TCP connect timed out'],
  [/ECONNRESET/i, 'NETWORK', 'connection reset'],
  [/ECONNREFUSED/i, 'NETWORK', 'connection refused'],
  [/ENOTFOUND|EAI_AGAIN/i, 'NETWORK', 'DNS failed'],
  [/client timed out after|keepAliveError/i, 'NETWORK', 'server went silent (keepalive)'],
  [/could not reach the world/i, 'NETWORK', 'never reached the world'],
  [/verify\.enderdash|further verification|verifying your account/i, 'SERVER', 'account verification gate'],
  [/VPN\/Proxy|Unregistered/i, 'SERVER', 'VPN/proxy detection'],
  [/proxy is restarting|Proxy shutting down/i, 'SERVER', 'proxy restart'],
  [/Server unreachable/i, 'SERVER', 'server said unreachable'],
  [/internal error occurred/i, 'SERVER', 'server internal error'],
  [/banned|blacklist/i, 'SERVER', 'banned'],
  /* 6b6t caps concurrent accounts per exit IP. With bots forced onto this machine's IP to clear
     verification gates, the fleet can exceed it and the newest joins get kicked — which reads as a
     random disconnect and is actually a hard capacity limit on how many bots one IP can run. */
  [/connected account limit/i, 'SERVER', 'per-IP concurrent account limit'],
  [/full|queue/i, 'SERVER', 'server full / queued'],
  [/socketClosed/i, 'NETWORK', 'socket closed with no more specific error'],
];

const classify = (reason) => {
  for (const [re, bucket, label] of RULES) if (re.test(reason)) return { bucket, label };
  return { bucket: 'UNCLASSIFIED', label: reason.slice(0, 60) };
};

const events = [];

/* 1. The structured log, if session.ts has written any yet. */
if (existsSync(JSONL)) {
  for (const line of readFileSync(JSONL, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      events.push({ at: new Date(e.at), account: e.account ?? '?', reason: e.reason ?? '', src: 'jsonl',
        upSeconds: e.upSeconds, spawned: e.spawned });
    } catch { /* a torn last line during a crash — skip it */ }
  }
}

/* 2. Backfill from the legacy per-bot text logs. */
const LINE = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)\s+\[[A-Z]+\]\s+\S*?:?(\S*)\s+session ended: (.*)$/;
for (const f of readdirSync(LOGDIR)) {
  if (!f.endsWith('.log')) continue;
  let text;
  try { text = readFileSync(join(LOGDIR, f), 'utf8'); } catch { continue; }
  for (const line of text.split('\n')) {
    const m = LINE.exec(line.trim());
    if (!m) continue;
    events.push({ at: new Date(m[1]), account: m[2] || '?', reason: m[3], src: 'log' });
  }
}

const cutoff = Date.now() - SINCE_HOURS * 3600_000;
const recent = events.filter((e) => e.at.getTime() >= cutoff && !Number.isNaN(e.at.getTime()));

if (recent.length === 0) {
  console.log(`no session-end events in the last ${SINCE_HOURS}h`);
  process.exit(0);
}

const byBucket = new Map();
const byLabel = new Map();
const byAccount = new Map();
for (const e of recent) {
  const { bucket, label } = classify(e.reason);
  byBucket.set(bucket, (byBucket.get(bucket) ?? 0) + 1);
  const k = `${bucket}|${label}`;
  byLabel.set(k, (byLabel.get(k) ?? 0) + 1);
  if (bucket !== 'CLEAN') {
    if (!byAccount.has(e.account)) byAccount.set(e.account, new Map());
    const m = byAccount.get(e.account);
    m.set(bucket, (m.get(bucket) ?? 0) + 1);
  }
}

const total = recent.length;
const bad = total - (byBucket.get('CLEAN') ?? 0);
console.log(`\nSESSION ENDS, last ${SINCE_HOURS}h — ${total} total, ${bad} were disconnects\n`);

const ORDER = ['OURS', 'NETWORK', 'SERVER', 'UNCLASSIFIED', 'CLEAN'];
for (const bucket of ORDER) {
  const n = byBucket.get(bucket);
  if (!n) continue;
  const pct = bad > 0 && bucket !== 'CLEAN' ? ` (${((n / bad) * 100).toFixed(0)}% of disconnects)` : '';
  console.log(`${bucket.padEnd(13)} ${String(n).padStart(5)}${pct}`);
  for (const [k, c] of [...byLabel].filter(([k]) => k.startsWith(`${bucket}|`)).sort((a, b) => b[1] - a[1])) {
    console.log(`  ${String(c).padStart(5)}  ${k.split('|')[1]}`);
  }
}

console.log('\nPER ACCOUNT (disconnects only)');
const accs = [...byAccount].sort((a, b) =>
  [...b[1].values()].reduce((x, y) => x + y, 0) - [...a[1].values()].reduce((x, y) => x + y, 0));
console.log(`  ${'account'.padEnd(20)} ${'ours'.padStart(5)} ${'net'.padStart(5)} ${'server'.padStart(6)}`);
for (const [acc, m] of accs.slice(0, 12)) {
  console.log(`  ${acc.padEnd(20)} ${String(m.get('OURS') ?? 0).padStart(5)} ` +
    `${String(m.get('NETWORK') ?? 0).padStart(5)} ${String(m.get('SERVER') ?? 0).padStart(6)}`);
}

const ours = byBucket.get('OURS') ?? 0;
console.log(`\nVERDICT: ${ours} of ${bad} disconnects (${bad ? ((ours / bad) * 100).toFixed(0) : 0}%) are ours to fix.`);
if ((byBucket.get('UNCLASSIFIED') ?? 0) > 0) {
  console.log(`         ${byBucket.get('UNCLASSIFIED')} unclassified — add a rule rather than guessing.`);
}
