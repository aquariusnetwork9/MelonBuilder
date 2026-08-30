/**
 * The persistent-session loop, driven directly.
 *
 * runPasses is pure policy — no bot, no network, no world — which is the entire reason it was pulled
 * out of the three drivers. So it can be tested by calling it with a fake `pass` function and a fake
 * session context, and every branch that decides "go round again" or "stop" is reachable from here.
 *
 * That matters more than usual for this change: the fleet is shut down and the operator cannot try it
 * live, so the loop's behaviour has to be established offline or not at all. The failure this file is
 * really guarding against is the quiet one — a loop that thinks it is finished when it is not, logs
 * off, and leaves a layer half-built with every log line reading healthy.
 */
import { attach, continuesLoop, runPasses, NO_COUNTS } from './dist/passloop.js';

let failures = 0;
const ok = (label, cond, detail = '') => {
  if (cond) console.log(`  ok   ${label}`);
  else { failures += 1; console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`); }
};

const lines = [];
const log = { info: (m) => lines.push(m), warn: (m) => lines.push(m), error: (m) => lines.push(m), debug() {}, fail() {}, child: () => log };

const counts = (o = {}) => ({ placed: 0, broken: 0, todo: 0, unseen: 0, bandLeft: -1, ...o });

const ctxWith = (overrides = {}) => ({
  session: {}, bot: {},
  alive: () => true,
  fatal: () => null,
  reportFatal() {},
  progressClock: { at: 0 },
  ...overrides,
});

const opts = (o = {}) => ({
  log, phase: 'test', slot: '1/1', band: '4-4',
  budgetMs: 60_000, maxPasses: 50, gapMs: 0, stuckPasses: 3, unseenRetries: 3, heapCeilingMb: 0,
  beforePass: async () => {}, resettle: async () => {},
  ...o,
});

console.log('pass loop — the exit-code table');
ok('0 and 5 continue the loop; nothing else does',
  continuesLoop(0) && continuesLoop(5) && ![1, 2, 3, 4, 6, 7, 8, 9].some(continuesLoop));

console.log('pass loop — stopping for the right reasons');

{
  let n = 0;
  const code = await runPasses(ctxWith(), opts(), async () => { n += 1; return { code: 0, counts: counts({ placed: 4, todo: 0, unseen: 0 }) }; });
  ok('a clear slice finishes after exactly one pass', code === 0 && n === 1, `code=${code} passes=${n}`);
}

{
  let n = 0;
  const code = await runPasses(ctxWith(), opts(), async () => {
    n += 1;
    return { code: 0, counts: counts({ placed: 5, todo: n < 4 ? 10 : 0, unseen: 0 }) };
  });
  ok('it keeps going while there is work, and stops when there is not', code === 0 && n === 4, `passes=${n}`);
}

/**
 * THE ONE THAT MATTERS MOST. A slice that reads clear while part of it was never loaded is not
 * finished — it is a bot that cannot see. Calling that "done" is how a layer gets abandoned silently.
 */
{
  let resettles = 0;
  let n = 0;
  const code = await runPasses(
    ctxWith(),
    opts({ unseenRetries: 3, resettle: async () => { resettles += 1; } }),
    async () => { n += 1; return { code: 0, counts: counts({ todo: 0, unseen: 7 }) }; },
  );
  ok('todo=0 with unseen>0 re-settles instead of declaring victory', resettles === 3, `resettles=${resettles}`);
  ok('and gives up after unseenRetries rather than looping forever', code === 0 && n === 4, `code=${code} passes=${n}`);
  ok('and says so in the log', lines.some((l) => /never became visible/.test(l)));
}

{
  let resettles = 0;
  const code = await runPasses(
    ctxWith(),
    opts({ resettle: async () => { resettles += 1; } }),
    async (n) => ({ code: 0, counts: counts({ placed: 1, todo: n < 2 ? 5 : 0, unseen: n < 2 ? 4 : 0 }) }),
  );
  ok('a re-settle that works lets the loop finish normally', code === 0 && resettles === 0);
}

/**
 * AN UNKNOWN COUNT IS NOT A FINISHED ONE.
 *
 * NO_COUNTS carries todo = -1 to mean "the driver did not say", and the completion test is written
 * `todo === 0` precisely so that -1 does not satisfy it. Adversarial review pointed out that relaxing
 * it to `todo <= 0` — the kind of edit that looks like tidying — passed the entire suite while turning
 * every unknown count into "this slice is clear, log off". These pin it.
 */
{
  let n = 0;
  // Scoped to THIS block. `lines` accumulates across the whole file, and an earlier check legitimately
  // logs "slice is clear" — reading the global buffer made this assertion fail on someone else's line.
  const mark = lines.length;
  const code = await runPasses(ctxWith(), opts({ stuckPasses: 2 }), async () => {
    n += 1;
    return { code: 0, counts: counts({ placed: 0, todo: -1, unseen: 0 }) };
  });
  ok('todo=-1 (unknown) is NOT treated as a clear slice', n === 2 && code === 0, `passes=${n} — it stopped on the stuck rule, not on "finished"`);
  ok('and it does not claim the slice is clear',
    !lines.slice(mark).some((l) => /slice is clear/.test(l)),
    lines.slice(mark).find((l) => /slice is clear/.test(l)));
}

{
  let n = 0;
  await runPasses(ctxWith(), opts({ stuckPasses: 2 }), async () => {
    n += 1;
    return { code: 0, counts: counts({ placed: 0, todo: Number.NaN, unseen: 0 }) };
  });
  ok('a NaN count does not read as finished either', n === 2, `passes=${n}`);
}

{
  let n = 0;
  await runPasses(ctxWith(), opts({ stuckPasses: 2 }), async () => {
    n += 1;
    return { code: 0, counts: { placed: 0, broken: 0, unseen: 0, bandLeft: -1 } };  // todo omitted
  });
  ok('a driver that forgets to report todo does not get a free "finished"', n === 2, `passes=${n}`);
}

{
  let n = 0;
  const code = await runPasses(ctxWith(), opts({ stuckPasses: 3 }), async () => { n += 1; return { code: 0, counts: counts({ placed: 0, todo: 12 }) }; });
  ok('placing nothing repeatedly stops after exactly stuckPasses', code === 0 && n === 3, `passes=${n}`);
  ok('and reports it as unfixable-by-retrying', lines.some((l) => /cannot fix that by retrying/.test(l)));
}

{
  // todo falling is NOT proof this bot did anything — another bot's placements shrink the slice too.
  let n = 0;
  await runPasses(ctxWith(), opts({ stuckPasses: 3 }), async () => { n += 1; return { code: 0, counts: counts({ placed: 0, todo: 40 - n }) }; });
  ok('a shrinking todo does not excuse a bot that placed nothing', n === 3, `passes=${n}`);
}

{
  let n = 0;
  const code = await runPasses(ctxWith(), opts(), async () => { n += 1; return { code: 6, counts: counts({ todo: 9 }) }; });
  ok('a fatal exit code ends the session immediately', code === 6 && n === 1, `code=${code} passes=${n}`);
}

{
  let n = 0;
  const code = await runPasses(ctxWith(), opts(), async () => { n += 1; return { code: 5, counts: counts({ placed: 0, todo: 3 }) }; });
  ok('code 5 (site read as unloaded) is absorbed, not fatal', code === 0 && n === 3, `code=${code} passes=${n}`);
}

console.log('pass loop — the session dying underneath it');

{
  let n = 0;
  let live = true;
  const code = await runPasses(ctxWith({ alive: () => live }), opts(), async () => {
    n += 1;
    live = false;                     // the socket dies during this pass
    return { code: 0, counts: counts({ placed: 2, todo: 8 }) };
  });
  ok('a dead session stops the loop instead of grinding on a frozen world', code === 9 && n === 1, `code=${code} passes=${n}`);
}

{
  let fatal = null;
  let n = 0;
  const ctx = ctxWith({ fatal: () => fatal });
  const code = await runPasses(ctx, opts(), async () => { n += 1; fatal = 7; return { code: 0, counts: counts({ placed: 1, todo: 5 }) }; });
  ok('a watcher reporting fatal ends the loop with its code', code === 7 && n === 1, `code=${code}`);
}

{
  const ctx = attach({ closed: Promise.resolve(), bot: {} });
  await new Promise((r) => setTimeout(r, 10));
  ok('attach() flips alive() when session.closed settles', ctx.alive() === false);
  ctx.reportFatal(8);
  ctx.reportFatal(6);
  ok('reportFatal keeps the FIRST code, not the last', ctx.fatal() === 8);
}

console.log('pass loop — bounds');

{
  let n = 0;
  const code = await runPasses(ctxWith(), opts({ maxPasses: 5 }), async () => { n += 1; return { code: 0, counts: counts({ placed: 1, todo: 99 }) }; });
  ok('maxPasses bounds the loop', code === 0 && n === 5, `passes=${n}`);
}

{
  let n = 0;
  const code = await runPasses(ctxWith(), opts({ budgetMs: 40, gapMs: 20 }), async () => { n += 1; return { code: 0, counts: counts({ placed: 1, todo: 99 }) }; });
  ok('the wall-clock budget bounds the loop', code === 0 && n < 20, `passes=${n}`);
}

{
  const code = await runPasses(ctxWith(), opts({ heapCeilingMb: 1 }), async () => ({ code: 0, counts: counts({ placed: 1, todo: 99 }) }));
  ok('a heap ceiling stops cleanly rather than waiting to be OOM-killed', code === 0 && lines.some((l) => /over the 1MB ceiling/.test(l)));
}

console.log('pass loop — reporting');

{
  const before = lines.length;
  let threw = false;
  try {
    await runPasses(ctxWith(), opts(), async () => { throw new Error('boom'); });
  } catch { threw = true; }
  const emitted = lines.slice(before).filter((l) => l.startsWith('PASS '));
  ok('a pass that throws still leaves exactly one PASS line behind', threw && emitted.length === 1, `threw=${threw} lines=${emitted.length}`);
}

{
  const before = lines.length;
  await runPasses(ctxWith(), opts(), async () => ({ code: 0, counts: counts({ placed: 12, broken: 1, todo: 0, unseen: 0, bandLeft: 441 }) }));
  const line = lines.slice(before).find((l) => l.startsWith('PASS '));
  ok('the PASS line carries every field the supervisor needs to read progress',
    /placed=12/.test(line) && /broken=1/.test(line) && /todo=0/.test(line) && /unseen=0/.test(line) && /bandleft=441/.test(line),
    line);
  ok('exactly one PASS line per pass, not two', lines.slice(before).filter((l) => l.startsWith('PASS ')).length === 1);
}

{
  let seen = [];
  await runPasses(ctxWith(), opts({ beforePass: async (n) => { seen.push(n); } }),
    async (n) => ({ code: 0, counts: counts({ placed: 1, todo: n < 3 ? 4 : 0 }) }));
  ok('beforePass runs before EVERY pass including the first', String(seen) === '1,2,3', String(seen));
}

{
  const ctx = ctxWith();
  ctx.progressClock.at = 0;
  await runPasses(ctx, opts(), async () => ({ code: 0, counts: counts({ todo: 0 }) }));
  ok('the progress clock is stamped before the pass, so a long classify is not read as a stall', ctx.progressClock.at > 0);
}

ok('NO_COUNTS marks todo as unknown (-1), never as zero', NO_COUNTS.todo === -1);

console.log(`\n${failures === 0 ? 'pass loop: all checks passed' : `pass loop: ${failures} FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
