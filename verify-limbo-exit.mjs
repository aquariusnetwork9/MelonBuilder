/**
 * A BOT TRANSFERRED OUT OF THE WORLD MID-JOIN MUST NOT STRAND THE PROCESS.
 *
 * This closes the last hole adversarial review found. connect() had a third reject path — the
 * waitForTicks / pruneDistantChunks block — sitting OUTSIDE both try/catch blocks, so a rejection there
 * escaped with the client, the stale-connection watchdog, the join tap, mineflayer's 50ms physics
 * interval and minecraft-protocol's 90s keepalive all still attached. Strictly worse than the pre-spawn
 * leak beside it, because nothing bounds it: measured unguarded, rejected at 5.3s and still alive at 40s.
 *
 * THREE THINGS HAD TO BE RIGHT BEFORE THIS TEST COULD FAIL ON THE BROKEN CODE. Each was wrong first.
 *
 * 1. The trigger. The obvious theory — "6b6t drops the bot in chunkless limbo" — cannot reach this code
 *    at all: worldstate.ts:335 returns verdict 'limbo' with no chunk under the bot, ensureInWorld throws,
 *    and THAT path has always had a teardown. The real trigger is a transfer AFTER the assessment has
 *    passed: the bot lands in a genuine world (measured: verdict 'world', confidence high, at 1155ms)
 *    and is only then moved somewhere with no chunk, so tickPhysics early-returns and the waitForTicks
 *    that runs straight after the join times out while the socket is still healthy.
 *
 * 2. The timing. Gating the teleport on the client's own position packets fired at ~40s, because a
 *    STATIONARY mineflayer bot sends a position update only about once a second. By then waitForTicks
 *    had long resolved and connect() returned happily.
 *
 * 3. The topology, which is why this file is shaped the way it is. With the stub server inside the
 *    child, the child's own server.close() tore the socket down for us — so the process exited whether
 *    or not connect() cleaned up, and removing the fix still passed. THE SERVER MUST LIVE IN THE PARENT
 *    and must keep the connection OPEN after the failure, exactly as a real server has no reason to hang
 *    up on a bot that merely failed to tick. Only then is our own teardown the sole thing that can let
 *    the child exit.
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const require = createRequire(join(process.cwd(), 'x.js'));
const mc = require('minecraft-protocol');
const mcData = require('minecraft-data')('1.20.1');
const Chunk = require('prismarine-chunk')('1.20.1');
const { Vec3 } = require('vec3');

let failures = 0;
const ok = (label, cond, detail = '') => {
  if (cond) console.log(`  ok   ${label}`);
  else { failures += 1; console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`); }
};

const dir = mkdtempSync(join(tmpdir(), 'limbo-exit-'));
const root = process.cwd();
const child = join(dir, 'child.mjs');

// The child does nothing but call the real connect() and fall off the end of the script.
writeFileSync(child, `
const { connect } = await import(${JSON.stringify(pathToFileURL(join(root, 'dist', 'session.js')).href)});
const mkLog = () => { const l = { info(){}, warn(){}, error(){}, debug(){}, fail(){}, child: () => l }; return l; };
try {
  const s = await connect({
    host: '127.0.0.1', port: Number(process.argv[2]), username: 'LimboProbe', auth: 'offline',
    version: '1.20.1', socks: null, staleConnectionMs: 600000, chunkKeepRadius: 4,
    spawnSettleTicks: 100, inventoryWaitMs: 2000, joinBudgetMs: 20000, escapeMode: 'none',
    walkDirection: 'forward', walkMs: 0, lobbySkipCommand: '', commandAllowlist: [],
    menuLabel: '', npcName: '',
  }, mkLog(), { requireWorld: true });
  console.log('UNEXPECTED_SUCCESS verdict=' + s.join.verdict);
  s.stop('test over');
} catch (e) {
  console.log('REJECTED: ' + String(e && e.message ? e.message : e));
}
// Nothing else. If the process lives past here, connect() leaked a handle on this path.
console.log('CHILD_REACHED_END');
`);

const col = new Chunk({ minY: -64, worldHeight: 384 });
for (let x = 0; x < 16; x += 1) {
  for (let z = 0; z < 16; z += 1) col.setBlockStateId(new Vec3(x, 63, z), mcData.blocksByName.stone.defaultState);
}

/** Serves one real chunk, announces arrival, then teleports into the void — and never hangs up. */
const startServer = () =>
  new Promise((resolve) => {
    const server = mc.createServer({ 'online-mode': false, port: 0, version: '1.20.1' });
    const held = [];
    server.on('login', (client) => {
      held.push(client);
      client.on('error', () => {});
      client.write('login', { ...mcData.loginPacket, entityId: client.id, enforcesSecureChat: false });
      client.write('map_chunk', {
        x: 0, z: 0,
        heightmaps: { type: 'compound', name: '', value: {} },
        chunkData: col.dump(),
        blockEntities: [],
        trustEdges: true,
        skyLightMask: [], blockLightMask: [], emptySkyLightMask: [], emptyBlockLightMask: [],
        skyLight: [], blockLight: [],
      });
      // The arrival marker (worldstate.ts ARRIVAL_MARKERS). Without it the verdict never reaches
      // 'world' and connect() skips the very block under test.
      client.write('system_chat', { content: JSON.stringify({ text: 'You are now playing on worker-0' }), isActionBar: false });
      client.write('position', { x: 8, y: 64, z: 8, yaw: 0, pitch: 0, flags: 0, teleportId: 1 });
      setTimeout(() => client.write('update_health', { health: 20, food: 20, foodSaturation: 5 }), 150);
      /**
       * Land the teleport AFTER the ~1155ms assessment but BEFORE waitForTicks(100) finishes at ~5s of
       * ticking. If a slow machine pushes the join past this, the verdict comes back 'limbo' and
       * assertion 1 fails loudly — the right failure, and one that cannot pass for the wrong reason.
       */
      setTimeout(() => {
        client.write('position', { x: 8000000.5, y: 64, z: 8000000.5, yaw: 0, pitch: 0, flags: 0, teleportId: 2 });
      }, 2500);
      // And then nothing. The connection stays up. A real server would not hang up either.
    });
    server.once('listening', () =>
      resolve({
        port: server.socketServer.address().port,
        close: () => { for (const c of held) { try { c.end('done'); } catch { /* already gone */ } } server.close(); },
      }));
  });

const attempt = (deadlineMs) =>
  new Promise((resolve) => {
    startServer().then((srv) => {
      const proc = spawn('node', [child, String(srv.port)], {
        cwd: root,
        stdio: ['ignore', 'pipe', 'pipe'],
        // Never let a test write into the live fleet's disconnect ledger.
        env: { ...process.env, DISCONNECT_LOG: join(dir, 'disconnects.jsonl') },
      });
      let out = '';
      proc.stdout.on('data', (d) => { out += d; });
      proc.stderr.on('data', (d) => { out += d; });
      const timer = setTimeout(() => {
        proc.kill('SIGKILL');
        srv.close();
        resolve({ exited: false, code: null, signal: 'SIGKILL', out });
      }, deadlineMs);
      proc.on('exit', (code, signal) => {
        clearTimeout(timer);
        srv.close();
        resolve({ exited: true, code, signal, out });
      });
    });
  });

try {
  console.log('a bot transferred out of the world mid-join must not strand the process');
  const r = await attempt(45_000);

  ok('the join passed, then failed on TICKS (not on a limbo escape)',
    /REJECTED:.*[Tt]ick/.test(r.out),
    `expected a tick-timeout rejection — got: ${r.out.replace(/\s+/g, ' ').slice(0, 240)}`);
  ok('the child ran to the end of its script', /CHILD_REACHED_END/.test(r.out), r.out.slice(-240));
  ok('and the process exited on its own', r.exited,
    'still alive at the deadline — the post-join path is leaking, exactly as measured in review');
  ok('cleanly, not by crashing', r.code === 0, `exit code ${r.code}, signal ${r.signal ?? 'none'}`);

  console.log(`\n${failures === 0 ? 'limbo exit: all checks passed' : `limbo exit: ${failures} FAILED`}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

process.exit(failures === 0 ? 0 : 1);
