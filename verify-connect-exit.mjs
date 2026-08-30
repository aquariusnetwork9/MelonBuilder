/**
 * A FAILED CONNECT MUST LET THE PROCESS DIE.
 *
 * This is the 44-minute bug, tested end to end: a child process calls the real connect() against a
 * server that rejects it before spawn, catches the rejection like every driver does, and then simply
 * returns. If node exits, the transport was cleaned up. If node is still alive on a deadline, it was
 * not — and that is precisely what happened in the field.
 *
 * Measured 2026-08-14: bot_4 was kicked by a verification gate at 06:07:08 and logged its
 * fatal error the same second. The process was still running at 06:53. build-phase.sh reads a pass
 * through a pipe, so the shell was blocked on a process that would never finish and could not reach
 * its own gate branch; the supervisor waits for every shell before re-probing. Layer 5's chests were
 * done at 06:13 and seven bots sat idle until 06:51.
 *
 * Nothing here is mocked. The only stand-in is the SERVER, which accepts a TCP connection and hangs
 * up without speaking — the cheapest way to make a real client fail before spawn. The bug is in what
 * our code does after that failure, so a real failure is all the test needs.
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

let failures = 0;
const ok = (label, cond, detail = '') => {
  if (cond) console.log(`  ok   ${label}`);
  else { failures += 1; console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`); }
};

const dir = mkdtempSync(join(tmpdir(), 'connect-exit-'));
const root = process.cwd().replace(/\\/g, '/');

/**
 * A server that accepts the connection AND THEN HOLDS IT OPEN, saying nothing.
 *
 * This detail is the whole test. The first version hung up on the client instead, and with the socket
 * already dead the process exited fine even with every cleanup removed — it "passed" against code
 * carrying the exact bug it was written for. What strands a real bot is a LIVE socket with no session
 * on it, which is what a gate kick leaves behind: 6b6t writes its disconnect and the TCP connection
 * (through a SOCKS tunnel, at that) is still a handle on our event loop with nothing to close it.
 *
 * So: accept, stay quiet, keep the socket. awaitFirstSpawn gives up on its own budget, and whether
 * the process can then exit is entirely down to whether we cleaned up.
 *
 * The mirror case — the server HANGS UP — leaks differently and has to be checked too: there the
 * socket dies on its own, but bot.quit() arms minecraft-protocol's own 30s closeTimer (client.js:205,
 * not unref'd) and THAT holds the loop instead. Two failure modes, opposite causes, identical
 * symptom. Each stub catches the bug the other one hides, which is why both run.
 */
const rejectingServer = (mode) =>
  new Promise((resolve) => {
    const held = [];
    let sawConnection = false;
    const srv = createServer((sock) => {
      sawConnection = true;
      sock.on('error', () => {});
      if (mode === 'hangup') sock.destroy();
      else held.push(sock);
    });
    srv.listen(0, '127.0.0.1', () =>
      resolve({
        port: srv.address().port,
        /**
         * WITHOUT THIS, THE WHOLE FILE PASSES AGAINST NOTHING.
         *
         * The child reports REJECTED_AS_EXPECTED from a bare `catch`, so ANY throw satisfies it —
         * including ECONNREFUSED when no server is listening at all. Adversarial review closed the
         * stub immediately after listen() and got 8/8 ok, exit 0. That is the exact failure this
         * file's own header describes having already suffered once and believed fixed: a stub that
         * does not reproduce the condition, and assertions too loose to notice.
         */
        sawConnection: () => sawConnection,
        close: () => { for (const s of held) s.destroy(); srv.close(); },
      }));
  });

const child = join(dir, 'child.mjs');

/** Run the child against a rejecting server; resolve with how it ended. */
const attempt = (deadlineMs, mode) =>
  new Promise(async (resolve) => {
    const srv = await rejectingServer(mode);
    writeFileSync(child, `
import { connect } from '${pathToFileURL(join(process.cwd(), 'dist', 'session.js')).href}';
// Not a Proxy: a get-trap returning () => {} makes log.child() yield UNDEFINED, and anything that
// then logs through the child throws. It happens not to fire here because a raw TCP stub never sends
// a chat message, but that is luck, not a design.
const mkLog = () => { const l = { info(){}, warn(){}, error(){}, debug(){}, fail(){}, child: () => l }; return l; };
const log = mkLog();
const config = {
  host: '127.0.0.1', port: ${srv.port}, username: 'ExitProbe', auth: 'offline', version: '1.20.1',
  socks: null, staleConnectionMs: 60000, chunkKeepRadius: 4, spawnSettleTicks: 5,
  inventoryWaitMs: 5000, joinBudgetMs: 8000, escapeMode: 'none', walkDirection: 'forward',
  walkMs: 0, lobbySkipCommand: '', commandAllowlist: [], menuLabel: '', npcName: '',
};
try {
  await connect(config, log, { requireWorld: true });
  console.log('UNEXPECTED_SUCCESS');
} catch {
  console.log('REJECTED_AS_EXPECTED');
}
// Nothing else. If the process lives past here, a handle was leaked.
console.log('CHILD_REACHED_END');
`);
    /**
     * DISCONNECT_LOG is redirected. Without it the child appends to logs/disconnects.jsonl — the live
     * fleet's ledger, the file that exists to answer "why do the bots keep dropping". `npm test` was
     * writing synthetic `ExitProbe` rows with reasons like `error (write ECONNABORTED)` straight into
     * the evidence; 41 of them had already accumulated and skewed a real analysis.
     */
    const proc = spawn('node', [child], {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, DISCONNECT_LOG: join(dir, 'disconnects.jsonl') },
    });
    let out = '';
    proc.stdout.on('data', (d) => { out += d; });
    proc.stderr.on('data', (d) => { out += d; });

    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      const connected = srv.sawConnection();
      srv.close();
      resolve({ exited: false, code: null, out, connected });
    }, deadlineMs);

    // The exit CODE matters, not just the fact of exiting. Read only "did it exit" and any death
    // scores as a pass — an uncaught exception, an unhandled rejection, a bad import. One of those
    // was live: the SOCKS path throws "write after end" from this very sequence.
    proc.on('exit', (code, signal) => {
      clearTimeout(timer);
      const connected = srv.sawConnection();
      srv.close();
      resolve({ exited: true, code, signal, out, connected });
    });
  });

try {
  console.log('a rejected connect must not strand the process');
  // 20s: the join budget below is 8s and the teardown gives the polite close 2s, so a clean run ends
  // around 10-12s. Both broken versions blow past this by a wide margin — the leaked socket never
  // exits at all, the leaked closeTimer takes 30s — so the margin is a bound, not a race.
  for (const [mode, blurb] of [
    ['hold', 'server accepts and holds the socket open (what a gate kick leaves behind)'],
    ['hangup', 'server hangs up during login (leaves quit()\'s own 30s closeTimer)'],
  ]) {
    const r = await attempt(20_000, mode);
    ok(`${blurb}: the stub was actually reached`, r.connected,
      'no TCP connection ever arrived, so the child failed before the transport and nothing below is testing anything');
    ok(`${blurb}: the connect actually failed`, /REJECTED_AS_EXPECTED/.test(r.out), r.out.slice(0, 300));
    ok(`${blurb}: the child ran to the end of its script`, /CHILD_REACHED_END/.test(r.out), r.out.slice(-300));
    ok(`${blurb}: and the process exited on its own`, r.exited, 'still alive at the deadline — a handle is leaking, exactly as in the field');
    ok(`${blurb}: cleanly, not by crashing`, r.code === 0, `exit code ${r.code}, signal ${r.signal ?? 'none'} — a crash is not a clean teardown`);
  }
  console.log(`\n${failures === 0 ? 'connect exit: all checks passed' : `connect exit: ${failures} FAILED`}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

process.exit(failures === 0 ? 0 : 1);
