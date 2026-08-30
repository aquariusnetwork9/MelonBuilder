/**
 * Is 6b6t actually serving? Exit 0 = up, 1 = down.
 *
 * WHY THIS IS NOT A TCP CONNECT. `play.6b6t.org` HAS NO A RECORD. It is an SRV-only name:
 *
 *     _minecraft._tcp.play.6b6t.org  ->  alt4.6b6t.org:25565
 *     play.6b6t.org                  ->  (SOA only — nothing to connect to)
 *
 * A raw `net.connect({host:'play.6b6t.org'})` therefore fails with ENOTFOUND *forever*, whether the
 * server is up or down. On 2026-08-13 the resume watcher did exactly that and sat for 45 minutes
 * reporting "waiting for the server" while 6b6t was up with 318 players online. The fleet was idle
 * the entire time for no reason.
 *
 * This is the same trap already documented in src/fleet/target.ts: minecraft-protocol does its SRV
 * lookup inside its own default `connect`, so anything that bypasses that — a custom connect for a
 * proxy, or a hand-rolled probe like the old one — must resolve SRV itself.
 *
 * So: use minecraft-protocol's own status ping. It resolves SRV exactly the way the bots do, and it
 * proves more than an open port does — a TCP accept only says something is listening, while a status
 * reply says the proxy is answering the protocol. It is anonymous: no account, no auth, no login
 * attempt, so it cannot burn a verification gate or count against the per-IP account limit.
 */
import mc from 'minecraft-protocol';

const HOST = process.env['MC_PROBE_HOST'] ?? process.env['MC_HOST'] ?? 'play.6b6t.org';
const PORT = Number(process.env['MC_PROBE_PORT'] ?? 25565);
const VERSION = process.env['MC_VERSION'] ?? '1.20.1';
const TIMEOUT_MS = Number(process.env['PROBE_TIMEOUT_MS'] ?? 15_000);

const started = Date.now();
const done = (code, msg) => {
  process.stdout.write(`${msg}\n`);
  process.exit(code);
};

/* mc.ping can hang without ever invoking its callback; never let the poll loop block on it.
 *
 * Deliberately NOT unref'd. An unref'd timer lets the event loop drain if mc.ping abandons its
 * socket without calling back, and a node process that runs out of work exits 0 — which this
 * script defines as "the server is up". The failure would be silent and in the dangerous
 * direction: the fleet logs in against a server that never answered. Holding the reference means
 * the only ways out are an explicit answer or an explicit timeout. */
const timer = setTimeout(
  () => done(1, `down: no status reply within ${TIMEOUT_MS}ms`),
  TIMEOUT_MS,
);

mc.ping({ host: HOST, port: PORT, version: VERSION }, (err, res) => {
  clearTimeout(timer);
  const ms = Date.now() - started;
  if (err || !res) {
    return done(1, `down: ${err?.code ?? err?.message ?? 'no response'} (${ms}ms)`);
  }
  /* Player count is reported, never gated on: a server that has just restarted is legitimately up
   * with nobody on it, and gating on players>0 would reproduce the never-returns bug in a new form. */
  const online = res.players?.online;
  const version = res.version?.name ?? 'unknown';
  done(0, `up: ${version}${online === undefined ? '' : ` ${online} online`} (${ms}ms)`);
});
