/**
 * The verification-gate retry policy, tested by RUNNING IT.
 *
 * This drives the real scripts/gatestate.sh in a real shell against a throwaway state directory, and
 * it extracts active_roster() out of the real scripts/build-supervisor.sh text and runs THAT too. No
 * model of the policy is reimplemented here — a test that reimplements the thing it checks passes
 * whenever the author's idea of the design is self-consistent, which is how this project shipped
 * three passing assertions against an empty string.
 *
 * The policy (operator, 2026-08-14): first retry after 5 minutes, then each further failed login adds
 * a random 3-5 minutes CUMULATIVELY, up to a 4th attempt, then the account is sidelined until a human
 * clears it.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let failures = 0;
const ok = (label, cond, detail = '') => {
  if (cond) {
    console.log(`  ok   ${label}`);
  } else {
    failures += 1;
    console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`);
  }
};

const root = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'gatepolicy-'));

/** Run a snippet with gatestate.sh sourced and GATE_DIR pointed at the scratch dir. */
const sh = (body) => {
  const script = join(dir, 'run.sh');
  writeFileSync(script, `set -u\ncd '${root.replace(/\\/g, '/')}'\nGATE_DIR='${dir.replace(/\\/g, '/')}/gates'\nexport GATE_DIR\n. ./scripts/gatestate.sh\n${body}\n`);
  return execFileSync('sh', [script], { encoding: 'utf8' });
};

/** The three numbers the policy is actually made of. */
const state = (acct) => {
  const raw = sh(`cat "$(gate_file ${acct})" 2>/dev/null || echo "none"`).trim();
  if (raw === 'none') return null;
  const [attempts, wait, after] = raw.split(' ');
  return { attempts: Number(attempts), wait: Number(wait), after: Number(after) };
};

try {
  console.log('gate policy — the schedule');

  ok('an account with no history is active', sh('gate_status bot1').trim() === 'active');

  sh('gate_record bot1 https://example/1 >/dev/null');
  const s1 = state('bot1');
  ok('the first gate schedules a 5 minute retry', s1.attempts === 1 && s1.wait === 300, JSON.stringify(s1));
  ok('and the account reads as cooling, not sidelined', sh('gate_status bot1').trim().startsWith('cooling'));

  sh('gate_record bot1 https://example/2 >/dev/null');
  const s2 = state('bot1');
  ok('the second wait ADDS 3-5 minutes to the first', s2.wait >= 480 && s2.wait <= 600, `w2=${s2.wait}`);
  ok('and it is cumulative, not a fresh 3-5 minutes', s2.wait > s1.wait, `${s1.wait} -> ${s2.wait}`);

  sh('gate_record bot1 https://example/3 >/dev/null');
  const s3 = state('bot1');
  ok('the third wait adds again on top of the second', s3.wait - s2.wait >= 180 && s3.wait - s2.wait <= 300, `+${s3.wait - s2.wait}`);
  ok('waits grow strictly', s3.wait > s2.wait && s2.wait > s1.wait, `${s1.wait}/${s2.wait}/${s3.wait}`);
  ok('still only cooling at three strikes', sh('gate_status bot1').trim().startsWith('cooling'));

  sh('gate_record bot1 https://example/4 >/dev/null');
  ok('the FOURTH gate sidelines the account', sh('gate_status bot1').trim().startsWith('sidelined'));
  ok('a sidelined account never becomes active by waiting', state('bot1').after === 0);
  ok('and it keeps the URL a human needs', sh('gate_status bot1').includes('https://example/4'));

  ok('a successful login clears the record', (() => {
    sh('gate_clear bot1 >/dev/null');
    return sh('gate_status bot1').trim() === 'active';
  })());

  /**
   * The randomness has to actually be random. A seed taken from the clock at 1-second resolution
   * gives two shells gating in the same second the same "random" number, and the whole point of
   * jitter is that a fleet does not retry in lockstep.
   */
  const jitters = new Set();
  for (let i = 0; i < 12; i += 1) jitters.add(Number(sh('gate_jitter').trim()));
  ok('jitter stays inside the operator\'s 3-5 minute band', [...jitters].every((j) => j >= 180 && j <= 300), [...jitters].join(','));
  ok('jitter is not constant across shells', jitters.size > 1, `only saw ${[...jitters].join(',')}`);

  /**
   * CORRUPT RECORDS MUST NOT ANSWER CONFIDENTLY.
   *
   * Every one of these was found by adversarial review making gate_status answer WRONGLY rather than
   * fail — which is worse, because a wrong answer is acted on. A phase shell SIGTERMed at the cap
   * mid-write is a routine way to produce the first of them.
   */
  console.log('gate policy — corrupt records');

  const withFile = (contents, name = 'wrecked') => {
    sh(`mkdir -p "$GATE_DIR"; printf '%s' ${JSON.stringify(contents)} > "$(gate_file ${name})"`);
    return sh(`gate_status ${name}`).trim();
  };

  ok('a ZERO-BYTE record reads as active, not sidelined forever',
    withFile('') === 'active',
    `got "${withFile('')}" — an unreadable file is not evidence an account is banned`);

  ok('an absurdly large number does not make it answer "active" for a gated bot',
    withFile('2 300 99999999999999999999 https://x/1').startsWith('sidelined'),
    withFile('2 300 99999999999999999999 https://x/1'));

  /**
   * The spaceless-record damage shows up in the ARITHMETIC, not in the status.
   *
   * A first attempt at this asserted gate_status came back 'active', and that passed with OR without
   * the fix — both routes reach 'active' by different reasoning, so the assertion could not see the
   * bug at all. What actually breaks is gate_record: `cut` without -s echoes the whole line when the
   * delimiter is absent, so a file containing just "1" makes _prev_w = 1, and the first wait becomes
   * 1 + jitter ≈ 181s instead of the 300s the operator specified.
   */
  ok('a record with no spaces does not corrupt the next backoff', (() => {
    sh(`mkdir -p "$GATE_DIR"; printf '%s' '1' > "$(gate_file smeared)"; gate_record smeared https://x/3 >/dev/null`);
    const w = Number(sh(`cut -d' ' -f2 "$(gate_file smeared)"`).trim());
    return w === 300;
  })(), 'the first wait after an unreadable record must be a clean 300s, not 1+jitter');

  ok('a name with no usable characters refuses instead of announcing a schedule it did not set',
    /CANNOT RECORD/.test(sh('gate_record "..." https://x/2 || true')),
    sh('gate_record "..." https://x/2 || true').trim());

  console.log('gate policy — the roster the supervisor builds');

  /**
   * active_roster() is extracted from the SHIPPED supervisor and RUN as-is, so what follows is real
   * behaviour, not a model of it.
   *
   * Its limit, stated because an earlier version of this comment overstated the opposite: running
   * active_roster proves what $ACTIVE and $n contain, and NOTHING about what the launch loop then
   * does with them. Adversarial review mutated the loop to `for account in $BOTS` and to a hardcoded
   * shard denominator `"$i/7"`, and both passed clean here. The loop is checked separately below, by
   * reading the shipped text — weaker than execution, and labelled as such.
   */
  const sup = readFileSync(join(root, 'scripts', 'build-supervisor.sh'), 'utf8');
  const fn = sup.match(/^active_roster\(\)\s*\{[\s\S]*?^\}/m);
  ok('active_roster() was found in build-supervisor.sh', fn !== null);
  if (fn === null) throw new Error('cannot test what cannot be found — refusing to pass vacuously');

  // Each scenario starts from no gate state at all. Without the wipe, the bot cooling from the
  // previous scenario is still cooling in the next one, and the roster it asserts on is not the one
  // it set up — which is exactly how this test first reported a code failure that was its own.
  const roster = (setup) => {
    const body = `rm -rf "$GATE_DIR"\nBOTS="a b c d"\nGATE_MAX_ATTEMPTS=4\n${setup}\n${fn[0]}\nactive_roster\necho "ACTIVE=[$ACTIVE] n=$n"`;
    return sh(body);
  };

  const clean = roster('');
  ok('with nobody gated, everyone is in', /ACTIVE=\[ a b c d\] n=4/.test(clean), clean.trim());

  const oneCooling = roster('gate_record b https://example/x >/dev/null');
  ok('a cooling bot is dropped from the roster', /ACTIVE=\[ a c d\] n=3/.test(oneCooling), oneCooling.trim());
  ok('and the supervisor says so rather than silently shrinking', /b: gated/.test(oneCooling), oneCooling.trim());

  const sidelined = roster('for k in 1 2 3 4; do gate_record c https://example/y >/dev/null; done');
  ok('a sidelined bot is dropped too', /ACTIVE=\[ a b d\] n=3/.test(sidelined), sidelined.trim());
  ok('with the command to put it back', /sh scripts\/ungate\.sh c/.test(sidelined), sidelined.trim());

  /**
   * THE ONE THAT MATTERS. n is the shard DENOMINATOR. If it is left at the full roster size while a
   * bot sits out, shard 2/4 is handed to nobody and those cells are never built by anyone — the layer
   * reports INCOMPLETE forever with no bot able to say which cells or why.
   */
  ok('n follows the active count, so shards cover the whole layer', /n=3/.test(oneCooling) && /n=3/.test(sidelined));

  const allGone = roster('for x in a b c d; do for k in 1 2 3 4; do gate_record $x https://example/z >/dev/null; done; done');
  ok('everyone gated yields an empty roster, not a phantom fleet', /ACTIVE=\[\] n=0/.test(allGone), allGone.trim());

  /**
   * The launch loop, checked by READING the shipped text rather than running it. Weaker than the
   * assertions above and deliberately marked so: it is here because active_roster can be perfectly
   * correct while the loop hands its results to nobody. Both of these mutations survived the whole
   * suite until adversarial review found them.
   *
   * The self-check first. A locator that silently matches nothing is how this project once reported
   * three passing assertions against an empty string.
   */
  const launch = sup.match(/for account in \$\w+; do[\s\S]{0,400}?build-phase\.sh/);
  ok('the fleet launch loop was located in the supervisor', launch !== null);
  if (launch === null) throw new Error('cannot check a loop that cannot be found — refusing to pass vacuously');
  ok('it iterates the ACTIVE roster, not the full one', /for account in \$ACTIVE; do/.test(launch[0]), launch[0].slice(0, 120));
  ok('and the shard denominator is $n, not a hardcoded fleet size', /"\$i\/\$n"/.test(sup), 'a literal denominator strands a shard when a bot sits out');

  console.log(`\n${failures === 0 ? 'gate policy: all checks passed' : `gate policy: ${failures} FAILED`}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

process.exit(failures === 0 ? 0 : 1);
