/**
 * A HANDOFF SHEET FOR CLEARING VERIFICATION GATES BY HAND.
 *
 * 6b6t's verification page must be opened from the same IP the account connects through. Every bot
 * now has its own residential egress, so the operator's browser cannot clear them from the house —
 * it has to go out through that bot's proxy.
 *
 * Fetching the link programmatically does not reliably work either: the code ROTATES on every join
 * attempt, so a code scraped from the log is usually stale by the time it is used. Winning that race
 * from outside the process is not something to rely on.
 *
 * So this writes a sheet the operator can work through: per bot, its proxy settings and the newest
 * code seen. Written to a FILE, not printed, because it contains proxy credentials — and the file
 * lands in the gitignored tree next to the other secrets.
 *
 * The durable fix is to do this inside the session, where the code is fresh: see the note at the end
 * of the generated file.
 */
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';

const OUT = 'logs/verify-handoff.txt';

const fleet = JSON.parse(readFileSync('fleet.json', 'utf8'));
const proxies = JSON.parse(readFileSync('proxies.json', 'utf8'));

/** Newest verification code per account, from the logs. */
const codes = new Map();
const RE = /(https:\/\/verify\.[a-z.]+\/c\/([A-Z0-9]+))/;
for (const f of readdirSync('logs')) {
  if (!f.endsWith('.log')) continue;
  let text;
  try { text = readFileSync(`logs/${f}`, 'utf8'); } catch { continue; }
  for (const line of text.split('\n')) {
    const m = RE.exec(line);
    if (!m) continue;
    const who = /(\S+) must be verified/.exec(line) ?? /Username: (\S+)/.exec(line);
    if (!who) continue;
    const at = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)/.exec(line.trim());
    const stamp = at ? Date.parse(at[1]) : 0;
    const prev = codes.get(who[1]);
    if (!prev || stamp >= prev.at) codes.set(who[1], { url: m[1], code: m[2], at: stamp });
  }
}

const lines = [];
lines.push('VERIFICATION HANDOFF — 6b6t account gates');
lines.push('');
lines.push('Each bot leaves from its own residential IP, so its verification page must be opened');
lines.push('THROUGH THAT BOT\'S PROXY. Point your browser/SOCKS client at the proxy below, then open');
lines.push('the URL. The code rotates on every join attempt, so if the page rejects it, take the');
lines.push('newest code from logs/ph-*.log (grep "must be verified") and use that instead.');
lines.push('');

for (const acc of fleet.accounts ?? []) {
  const c = codes.get(acc.username);
  lines.push(`--- ${acc.username} ---`);
  if (acc.egress === 'direct') {
    lines.push('  egress : direct (this machine) — just open the link in a browser here');
  } else {
    const p = proxies[acc.egress];
    if (!p) {
      lines.push(`  egress : ${acc.egress} — MISSING from proxies.json`);
    } else {
      lines.push(`  egress : ${acc.egress}`);
      lines.push(`  socks5 : ${p.host}:${p.port}`);
      lines.push(`  user   : ${p.username}`);
      lines.push(`  pass   : ${p.password}`);
    }
  }
  lines.push(c ? `  link   : ${c.url}   (code ${c.code}, seen ${c.at ? new Date(c.at).toISOString() : 'unknown'})`
               : '  link   : no code seen in the logs yet — start the bot once to make it issue one');
  lines.push('');
}

lines.push('NOTE — the durable fix:');
lines.push('  The code is fresh only inside the session that was just kicked. Clearing these by hand');
lines.push('  works but does not scale, and a new IP re-triggers the gate. Handling the kick in');
lines.push('  src/session.ts — catch the verification kick, fetch the URL through this account\'s own');
lines.push('  proxy immediately, then reconnect — closes the race properly.');

writeFileSync(OUT, `${lines.join('\n')}\n`);
console.log(`wrote ${OUT} — ${codes.size} account(s) with a code, ${(fleet.accounts ?? []).length} bots listed`);
console.log('(contains proxy credentials: it is in logs/, which is gitignored — do not paste it around)');
