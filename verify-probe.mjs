/**
 * NOTHING MAY REACH THE GAME SERVER BY RAW TCP ON A NAME THAT HAS NO A RECORD.
 *
 * `play.6b6t.org` publishes an SRV record and NOTHING ELSE:
 *
 *     _minecraft._tcp.play.6b6t.org  ->  alt4.6b6t.org:25565
 *     play.6b6t.org                  ->  SOA only, no A
 *
 * A Minecraft client resolves the SRV first, so the bots connect fine. Anything that skips that step
 * — `net.connect({host:'play.6b6t.org'})` — fails with ENOTFOUND *unconditionally*. Not sometimes,
 * not when the server is down: always. That is a probe which can never return true.
 *
 * On 2026-08-13 the resume watcher shipped with exactly that probe. It polled every 30 seconds for
 * 45 minutes reporting "waiting for the server" while 6b6t was up with 318 players, and would have
 * kept the entire fleet offline indefinitely. The bug was invisible because the watcher only logged
 * successes, so "impossible question" and "server still down" produced identical output: silence.
 *
 * Two rules, and this file enforces both:
 *   1. Reaching the game server resolves SRV — via minecraft-protocol, or via resolveMinecraftTarget
 *      in src/fleet/target.ts, which exists for this very reason.
 *   2. A waiter that polls must log its failures, not just its successes.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { resolveSrv, resolve4 } from 'node:dns/promises';

let failed = 0;
const ok = (label, condition) => {
  if (condition) console.log(`  ok   ${label}`);
  else { console.log(`  FAIL ${label}`); failed += 1; }
};

/**
 * Scan CODE, not prose. The first version of this file flagged resume-when-up.sh because the comment
 * explaining the bug contains the words "net.connect()". A test that cannot tell an implementation
 * from a description of one is worse than no test: it trains you to ignore it, and the honest fix
 * would have been to delete the documentation.
 */
const stripComments = (name, src) => (name.endsWith('.sh')
  ? src.split('\n').map((l) => (/^\s*#/.test(l) ? '' : l)).join('\n')
  : src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1'));

const scriptFiles = readdirSync('scripts')
  .filter((f) => f.endsWith('.mjs') || f.endsWith('.sh') || f.endsWith('.js'))
  .map((f) => {
    const src = readFileSync(`scripts/${f}`, 'utf8');
    return { name: `scripts/${f}`, src, code: stripComments(f, src) };
  });

console.log('\n[no raw TCP probe of the game host]');
{
  /* net.connect / createConnection where the host is a Minecraft hostname or comes from MC_*.
   * A raw socket to a resolved IP literal is fine — it is the NAME that needs SRV. */
  const offenders = [];
  for (const { name, code } of scriptFiles) {
    const rawConnect = /net\s*\.\s*(connect|createConnection)\s*\(/.test(code);
    if (!rawConnect) continue;
    const touchesGameHost = /6b6t|MC_PROBE_HOST|MC_HOST|25565/.test(code);
    if (touchesGameHost) offenders.push(name);
  }
  ok(`no script opens a raw socket to the game host (${offenders.join(', ') || 'none'})`,
    offenders.length === 0);
}

console.log('\n[the probe resolves SRV the same way the bots do]');
{
  const probe = scriptFiles.find((f) => f.name === 'scripts/probe-server.mjs');
  ok('scripts/probe-server.mjs exists', Boolean(probe));
  if (probe) {
    ok('it uses minecraft-protocol (which resolves SRV internally)',
      /from ['"]minecraft-protocol['"]|require\(['"]minecraft-protocol['"]\)/.test(probe.code));
    ok('it pings rather than logging in (anonymous — cannot burn a verification gate)',
      /\bping\s*\(/.test(probe.code) && !/createBot|createClient/.test(probe.code));
    ok('its timeout is NOT unref\'d (an unref\'d timer lets node exit 0 = "up" on a hang)',
      !/unref/.test(probe.code));
  }
}

console.log('\n[the waiter logs failures, not just successes]');
{
  const waiter = scriptFiles.find((f) => f.name === 'scripts/resume-when-up.sh');
  ok('scripts/resume-when-up.sh exists', Boolean(waiter));
  if (waiter) {
    /* .code, not .src, for all three — the comment block in this very file mentions
     * "probe-server.mjs", so scanning raw text would let a gutted waiter pass on its own docs. */
    ok('it prints something on a failed poll', /still waiting/.test(waiter.code));
    ok('it calls the SRV-aware probe', /probe-server\.mjs/.test(waiter.code));
    ok('the quarantine is measured from the disconnect, not from script start',
      /last-disconnect-epoch|DISCONNECT_EPOCH/.test(waiter.code));
  }
}

/**
 * The live half. Skipped without failing when DNS is unavailable — a test that needs the internet
 * must not turn an offline laptop into a red suite. But when DNS *is* available, this is the check
 * that would have caught the bug on the day: if the configured host has no A record, then any raw
 * connect to it is guaranteed-dead code.
 */
console.log('\n[live: how the configured host actually resolves]');
{
  const envSrc = (() => { try { return readFileSync('.env', 'utf8'); } catch { return ''; } })();
  const host = (/^MC_HOST\s*=\s*(\S+)/m.exec(envSrc)?.[1] ?? 'play.6b6t.org').trim();
  let a = [];
  let srv = [];
  let dnsWorks = true;
  try { a = await resolve4(host); } catch (e) { if (e.code !== 'ENOTFOUND' && e.code !== 'ENODATA') dnsWorks = false; }
  try { srv = await resolveSrv(`_minecraft._tcp.${host}`); } catch { /* no SRV is normal elsewhere */ }

  if (!dnsWorks) {
    console.log(`  skip DNS unavailable — cannot check ${host} live`);
  } else {
    console.log(`  ${host}: ${a.length} A record(s), ${srv.length} SRV record(s)`);
    if (srv.length > 0) console.log(`  SRV -> ${srv[0].name}:${srv[0].port}`);
    ok(`${host} is reachable by SOME means (A or SRV)`, a.length > 0 || srv.length > 0);
    if (a.length === 0) {
      console.log('  note: SRV-only — a raw TCP connect to this name can NEVER succeed');
    }
  }
}

console.log(`\n${failed === 0 ? 'the server probe asks a question that can actually be answered' : `${failed} FAILED`}`);
process.exit(failed === 0 ? 0 : 1);
