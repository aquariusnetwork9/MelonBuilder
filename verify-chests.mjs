/**
 * Offline proof of the double-chest geometry.
 *
 * The build is 18,816 double chests. If they come out as 37,632 singles the stash still stores
 * things, every block still reads back as "chest", and the build is wrong in a way no per-block
 * check notices — you find out afterwards, and the fix is breaking all of it. So the vanilla rule is
 * transcribed into pure functions and proved here, at every facing, before a single chest is placed.
 *
 * Every coordinate below is invented and local to a test.
 */
import {
  MAX_PAIR_STEPS,
  cellKey,
  clockwise,
  counterClockwise,
  describeOccupant,
  directionBetween,
  faceForPartnerPlacement,
  nextStep,
  pairChests,
  pairMatches,
  partnerDirection,
  predictedTypeAgainstPartner,
  typeFromForcePair,
} from './dist/plan/chests.js';

let passed = 0;
let failed = 0;
const ok = (label, condition) => {
  if (condition) {
    passed += 1;
    console.log(`  ok   ${label}`);
  } else {
    failed += 1;
    console.log(`  FAIL ${label}`);
  }
};
const eq = (label, actual, expected) =>
  ok(
    actual === expected ? label : `${label} (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`,
    actual === expected,
  );

const FACINGS = ['north', 'east', 'south', 'west'];

console.log('\n[1. rotation helpers]');
{
  eq('north turns clockwise to east', clockwise('north'), 'east');
  eq('west turns clockwise to north', clockwise('west'), 'north');
  eq('north turns counter-clockwise to west', counterClockwise('north'), 'west');
  ok('four clockwise turns return home', FACINGS.every((f) => clockwise(clockwise(clockwise(clockwise(f)))) === f));
  ok('clockwise and counter-clockwise are inverses', FACINGS.every((f) => counterClockwise(clockwise(f)) === f));
}

console.log('\n[2. which side the partner sits on]');
{
  // ChestBlock.getConnectedDirection: LEFT -> clockwise, RIGHT -> counter-clockwise.
  eq('a left half facing north partners to the east', partnerDirection('north', 'left'), 'east');
  eq('a right half facing north partners to the west', partnerDirection('north', 'right'), 'west');
  eq('a single has no partner', partnerDirection('north', 'single'), null);

  /**
   * THE INVARIANT THAT MAKES A PAIR A PAIR: stepping from one half to the other and back must
   * return to the start. If left/right were mixed up, this fails at every facing at once.
   */
  ok(
    'left and right always point at each other',
    FACINGS.every((f) => {
      const toRight = partnerDirection(f, 'left');
      const backToLeft = partnerDirection(f, 'right');
      return toRight !== null && backToLeft !== null && toRight !== backToLeft;
    }),
  );
}

console.log('\n[3. what a force-pair placement actually produces]');
{
  /**
   * Transcribed from vanilla: type = partnerFacing.counterClockWise() == clickedFace.opposite() ? RIGHT : LEFT
   *
   * Read it slowly, because the intuition runs the other way and these two assertions were written
   * backwards the first time. Click the EAST face of a north-facing chest and the new half lands to
   * its east. That half is the RIGHT one, because a right half's partner sits at
   * counterClockwise(north) = west — which is precisely where the chest we clicked is standing.
   *
   * The closed loop below caught this: it agreed with the code at all eight combinations while these
   * two hand-written lines disagreed, which is the whole reason to derive the expectation rather
   * than assert it.
   */
  eq('clicking east on a north-facing chest yields a right', typeFromForcePair('north', 'east'), 'right');
  eq('clicking west on a north-facing chest yields a left', typeFromForcePair('north', 'west'), 'left');

  /**
   * THE CLOSED LOOP, at every facing: take a chest of a known type, walk to where its partner must
   * be, then ask what placing there by clicking back toward the first half would produce. It must
   * be the OTHER type. This is the single check that would catch a clockwise/counter-clockwise slip
   * anywhere in the chain, and it is the one that decides whether 18,816 pairs come out right.
   */
  for (const facing of FACINGS) {
    for (const firstType of ['left', 'right']) {
      const toPartner = partnerDirection(facing, firstType);
      const produced = typeFromForcePair(facing, toPartner);
      const wanted = firstType === 'left' ? 'right' : 'left';
      eq(`a ${firstType} facing ${facing}: clicking ${toPartner} produces a ${wanted}`, produced, wanted);
    }
  }
}

console.log('\n[4. pairing a schematic]');
{
  const chest = (x, z, facing, type) => ({ x, y: 64, z, facing, type });

  {
    // A north-facing pair: left at x=0, its partner east at x=1.
    const result = pairChests([chest(0, 0, 'north', 'left'), chest(1, 0, 'north', 'right')]);
    eq('one pair is found', result.pairs.length, 1);
    eq('nothing is left over', result.singles.length + result.broken.length, 0);
    const pair = result.pairs[0];
    eq('the lower x is placed first', pair.first.x, 0);
    eq('...and the face clicked on it points at the partner', pair.clickedFace, 'east');
    // The predicted type must match what the schematic declared, or pairChests rejects the pair.
    eq('the second half is the right', pair.second.type, 'right');
  }

  {
    const result = pairChests([chest(0, 0, 'north', 'single')]);
    eq('a declared single stays a single', result.singles.length, 1);
    eq('...and is not a pair', result.pairs.length, 0);
  }

  console.log('\n[5. schematics that must NOT be built]');
  {
    // A half with no partner: silently placing this as a single is exactly the outcome to avoid.
    const orphan = pairChests([chest(0, 0, 'north', 'left')]);
    eq('an orphaned half is reported', orphan.broken.length, 1);
    eq('...and never becomes a single', orphan.singles.length, 0);
    ok('...with a reason naming the missing side', orphan.broken[0].reason.includes('east'));

    // Two halves that disagree about facing are not one container.
    const mismatch = pairChests([chest(0, 0, 'north', 'left'), chest(1, 0, 'south', 'right')]);
    eq('a facing disagreement is reported', mismatch.broken.length >= 1, true);
    eq('...and produces no pair', mismatch.pairs.length, 0);

    // Two lefts side by side each point away from the other.
    const twoLefts = pairChests([chest(0, 0, 'north', 'left'), chest(1, 0, 'north', 'left')]);
    eq('two same-type halves are reported', twoLefts.broken.length, 2);
    eq('...and produce no pair', twoLefts.pairs.length, 0);
  }

  console.log('\n[6. every facing pairs correctly end to end]');
  for (const facing of FACINGS) {
    const toPartner = partnerDirection(facing, 'left');
    const offsets = { north: [0, -1], south: [0, 1], west: [-1, 0], east: [1, 0] }[toPartner];
    const left = chest(10, 10, facing, 'left');
    const right = chest(10 + offsets[0], 10 + offsets[1], facing, 'right');
    const result = pairChests([left, right]);
    eq(`facing ${facing} pairs`, result.pairs.length, 1);
    eq(`facing ${facing} leaves nothing broken`, result.broken.length, 0);
    const pair = result.pairs[0];
    eq(
      `facing ${facing}: the clicked face points from first to second`,
      pair.clickedFace,
      directionBetween(pair.first, pair.second),
    );
  }
}

console.log('\n[7. reading back what the world produced]');
{
  const plan = pairChests([
    { x: 0, y: 64, z: 0, facing: 'north', type: 'left' },
    { x: 1, y: 64, z: 0, facing: 'north', type: 'right' },
  ]).pairs[0];

  ok(
    'a correctly formed double passes',
    pairMatches(plan, { first: { facing: 'north', type: 'left' }, second: { facing: 'north', type: 'right' } }).ok,
  );

  /**
   * THE FAILURE THE OLD VERIFIER MISSED. Both blocks are chests, both face the right way, and the
   * build is wrong: they never paired. Checking the block name alone reports success here.
   */
  const singles = pairMatches(plan, {
    first: { facing: 'north', type: 'single' },
    second: { facing: 'north', type: 'single' },
  });
  eq('two singles are NOT a double', singles.ok, false);
  ok('...and the reason says so plainly', singles.reason.includes('did not pair'));

  eq(
    'a half-placed pair fails',
    pairMatches(plan, { first: { facing: 'north', type: 'left' }, second: null }).ok,
    false,
  );
  eq(
    'a pair facing the wrong way fails',
    pairMatches(plan, { first: { facing: 'south', type: 'left' }, second: { facing: 'south', type: 'right' } }).ok,
    false,
  );
  eq(
    'a pair joined the wrong way round fails',
    pairMatches(plan, { first: { facing: 'north', type: 'right' }, second: { facing: 'north', type: 'left' } }).ok,
    false,
  );
}

console.log('\n[8. cell keys are unambiguous]');
{
  ok('negative coordinates round-trip', cellKey({ x: -1, y: 2, z: -3 }) === '-1,2,-3');
  ok(
    'no two distinct cells collide',
    new Set([
      cellKey({ x: 1, y: 2, z: 3 }),
      cellKey({ x: 12, y: 3, z: 3 }),
      cellKey({ x: 1, y: 23, z: 3 }),
    ]).size === 3,
  );
}

/* ==================================================================================================
 * The step machine.
 *
 * Everything above proves the GEOMETRY. What follows proves the PROCEDURE: that reading two cells and
 * asking for one step at a time actually converges on a correct double from any state the site can
 * present — bare air, half-built, built the wrong way round, or blocked by something else entirely —
 * and, just as importantly, that it never reports success when the pair is not a pair.
 *
 * The world model below is an INDEPENDENT transcription of ChestBlock.getStateForPlacement. It does
 * not call typeFromForcePair or partnerDirection, so a slip in the module cannot cancel itself out
 * against a matching slip in the test.
 * ================================================================================================ */

const CW = { north: 'east', east: 'south', south: 'west', west: 'north' };
const CCW = { north: 'west', west: 'south', south: 'east', east: 'north' };
const OPP = { north: 'south', south: 'north', east: 'west', west: 'east' };
const axisOf = (d) => (d === 'north' || d === 'south' ? 'z' : 'x');

const empty = () => ({ kind: 'empty' });
const chest = (facing, type) => ({ kind: 'chest', facing, type });
const foreign = (name) => ({ kind: 'foreign', name });

/**
 * All eight (facing, type) inputs, run through the real planner.
 *
 * They canonicalise to four distinct plans — north/left, east/left, south/right, west/right — because
 * `orderHalves` always puts the lower (y, z, x) half first, which forces the first half's type once
 * the facing is known. Feeding both types per facing anyway is deliberate: it also proves that
 * canonicalisation is stable, so a resumed build cannot disagree with an earlier one about which half
 * is "first" and go on to place the pair backwards.
 */
function everyPlan() {
  const out = [];
  for (const facing of FACINGS) {
    for (const firstType of ['left', 'right']) {
      const toPartner = partnerDirection(facing, firstType);
      const offset = { north: [0, -1], south: [0, 1], west: [-1, 0], east: [1, 0] }[toPartner];
      const result = pairChests([
        { x: 10, y: 64, z: 10, facing, type: firstType },
        { x: 10 + offset[0], y: 64, z: 10 + offset[1], facing, type: firstType === 'left' ? 'right' : 'left' },
      ]);
      if (result.pairs.length !== 1) throw new Error(`planner produced no pair for ${facing}/${firstType}`);
      out.push(result.pairs[0]);
    }
  }
  return out;
}

/**
 * Vanilla, transcribed here on its own terms:
 *
 *   if (clickedFace.isHorizontal() && sneaking) {
 *       partner = blockAt(newPos.relative(clickedFace.getOpposite()))
 *       if (partner is this block && partner.type == SINGLE && partner.facing.axis != clickedFace.axis) {
 *           facing = partner.facing
 *           type   = partner.facing.getCounterClockWise() == clickedFace.getOpposite() ? RIGHT : LEFT
 *       }
 *   }
 *
 * Plus the consequence the game applies to the block already standing there: a single that gets
 * force-paired against becomes the complementary half.
 */
function applyPlace(world, plan, step, world_opts) {
  const which = step.which;
  const other = which === 'first' ? 'second' : 'first';
  const asSingle = { ...world, [which]: chest(world_opts.yaw(), 'single') };

  if (step.against === 'reference') {
    return asSingle; // a vertical clicked face can never reach the force-pair branch
  }

  const clickedFace = which === 'second' ? plan.clickedFace : OPP[plan.clickedFace];
  const partner = world[other];
  if (!world_opts.sneaking()) return asSingle;
  if (partner.kind !== 'chest' || partner.type !== 'single') return asSingle;
  if (axisOf(partner.facing) === axisOf(clickedFace)) return asSingle;

  const type = CCW[partner.facing] === OPP[clickedFace] ? 'right' : 'left';
  return {
    ...world,
    [which]: chest(partner.facing, type),
    [other]: chest(partner.facing, type === 'left' ? 'right' : 'left'),
  };
}

/** Breaking a half removes it, and the survivor drops back to single — ChestBlock.updateShape. */
function applyBreak(world, step) {
  const other = step.which === 'first' ? 'second' : 'first';
  const survivor = world[other];
  return {
    ...world,
    [step.which]: empty(),
    [other]: survivor.kind === 'chest' ? chest(survivor.facing, 'single') : survivor,
  };
}

function drive(plan, start, options = {}) {
  const sneaking = options.sneaking ?? (() => true);
  const yaw = options.yaw ?? (() => plan.first.facing);
  let world = start;
  const trace = [];

  for (let step = 0; step <= MAX_PAIR_STEPS; step += 1) {
    const action = nextStep(plan, world);
    trace.push(action.kind === 'place' ? `place-${action.which}-vs-${action.against}` : `${action.kind}${action.which ? `-${action.which}` : ''}`);
    if (action.kind === 'done') return { world, trace, steps: step, finished: true };
    if (action.kind === 'impossible') return { world, trace, steps: step, finished: false };
    if (step === MAX_PAIR_STEPS) break;
    world = action.kind === 'break' ? applyBreak(world, action) : applyPlace(world, plan, action, { sneaking, yaw });
  }
  return { world, trace, steps: MAX_PAIR_STEPS, finished: false };
}

/** The pair is correct only if the independent verifier agrees, not just the machine that built it. */
function isCorrect(plan, world) {
  return (
    world.first.kind === 'chest' &&
    world.second.kind === 'chest' &&
    pairMatches(plan, { first: world.first, second: world.second }).ok
  );
}

console.log('\n[9. force-pairing works in BOTH directions]');
{
  /**
   * `pairChests` proves the forward direction at plan time: placing the second against the first
   * yields the second's declared type. The reverse matters just as much here, because the site holds
   * 200 half-built pairs and some of them have only the SECOND half standing. Being able to
   * force-pair the first onto it turns "break a good chest and start over" into a single placement.
   */
  for (const plan of everyPlan()) {
    const forward = predictedTypeAgainstPartner(plan, 'second');
    const reverse = predictedTypeAgainstPartner(plan, 'first');
    eq(`${plan.first.facing}/${plan.first.type}: placing the second against the first`, forward, plan.second.type);
    eq(`${plan.first.facing}/${plan.first.type}: placing the first against the second`, reverse, plan.first.type);
    eq(
      `${plan.first.facing}/${plan.first.type}: the two clicked faces are opposites`,
      OPP[faceForPartnerPlacement(plan, 'second')],
      faceForPartnerPlacement(plan, 'first'),
    );
  }
}

console.log('\n[10. one step at a time, from every state the site can present]');
{
  const wrong = (facing) => OPP[facing];

  for (const plan of everyPlan()) {
    const f = plan.first.facing;
    const tag = `${f}/${plan.first.type}`;
    const cases = [
      ['bare air', { first: empty(), second: empty() }],
      ['first half already a correct single', { first: chest(f, 'single'), second: empty() }],
      ['ONLY the second half standing', { first: empty(), second: chest(f, 'single') }],
      // The 18 the survey found: both chests, both facing correctly, and not one container.
      ['two separate singles', { first: chest(f, 'single'), second: chest(f, 'single') }],
      ['first half facing the wrong way', { first: chest(wrong(f), 'single'), second: empty() }],
      ['both halves facing the wrong way', { first: chest(wrong(f), 'left'), second: chest(wrong(f), 'right') }],
      ['a stray block in the first cell', { first: foreign('cobblestone'), second: empty() }],
      ['a stray block in the second cell', { first: chest(f, 'single'), second: foreign('hopper') }],
      ['stray blocks in both cells', { first: foreign('dirt'), second: foreign('dirt') }],
      ['already correct', { first: chest(f, plan.first.type), second: chest(f, plan.second.type) }],
    ];

    for (const [name, start] of cases) {
      const run = drive(plan, start);
      ok(`${tag}: ${name} -> finishes in ${run.steps} step(s)`, run.finished && isCorrect(plan, run.world));
      if (!run.finished || !isCorrect(plan, run.world)) {
        console.log(`       trace: ${run.trace.join(' -> ')}`);
        console.log(`       ended: ${describeOccupant(run.world.first)} | ${describeOccupant(run.world.second)}`);
      }
    }

    // Already correct must cost NOTHING. A machine that re-places a finished pair would spend the
    // whole build rewriting work it had already done.
    const noop = drive(plan, { first: chest(f, plan.first.type), second: chest(f, plan.second.type) });
    eq(`${tag}: a finished pair is left alone`, noop.steps, 0);
  }
}

console.log('\n[11. an unloaded chunk is never mistaken for empty]');
{
  const plan = everyPlan()[0];
  const step = nextStep(plan, { first: { kind: 'unknown' }, second: { kind: 'empty' } });
  eq('an unreadable cell stops the machine', step.kind, 'impossible');
  ok('...and says why', step.why.includes('not loaded'));

  const both = nextStep(plan, { first: { kind: 'unknown' }, second: { kind: 'unknown' } });
  eq('...on either side', both.kind, 'impossible');
}

console.log('\n[12. a lost sneak latch CANNOT be mistaken for success]');
{
  /**
   * THE SILENT FAILURE THIS SUBSYSTEM EXISTS FOR. Without the shift key the server sees, vanilla's
   * force-pair branch never runs: the placement succeeds, no packet errors, no exception, and the
   * result is two single chests. That is precisely what 18 cells of the existing build look like.
   *
   * The machine must burn its whole step budget rather than ever return 'done' here.
   */
  for (const plan of everyPlan()) {
    const run = drive(plan, { first: empty(), second: empty() }, { sneaking: () => false });
    const tag = `${plan.first.facing}/${plan.first.type}`;
    ok(`${tag}: never reports success while the server cannot see us sneak`, !run.finished);
    ok(`${tag}: ...and never leaves two singles called a double`, !isCorrect(plan, run.world));
  }

  // And once the latch is re-sent — which the executor does the moment a half comes back single —
  // the same machine recovers without any special-case repair path.
  for (const plan of everyPlan()) {
    let attempts = 0;
    const run = drive(plan, { first: empty(), second: empty() }, { sneaking: () => ++attempts > 2 });
    ok(`${plan.first.facing}/${plan.first.type}: recovers once the latch is re-sent`, run.finished && isCorrect(plan, run.world));
  }
}

console.log('\n[13. a yaw that lands late is corrected, not accepted]');
{
  /**
   * The first half takes its facing from the bot's rotation, so a look packet that has not landed
   * when the place packet arrives produces a chest facing the wrong way. It pairs happily with its
   * neighbour and stores things perfectly — and the schematic says otherwise. The machine must break
   * it rather than build the rest of the pair around it.
   */
  for (const plan of everyPlan()) {
    let placements = 0;
    const run = drive(plan, { first: empty(), second: empty() }, {
      yaw: () => (++placements === 1 ? OPP[plan.first.facing] : plan.first.facing),
    });
    ok(`${plan.first.facing}/${plan.first.type}: a mis-aimed first half is broken and re-placed`, run.finished && isCorrect(plan, run.world));
    ok(`${plan.first.facing}/${plan.first.type}: ...and it cost a break`, run.trace.includes('break-first'));
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
