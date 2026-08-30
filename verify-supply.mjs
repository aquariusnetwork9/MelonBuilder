/**
 * Offline proof of the resupply decisions.
 *
 * The bots have to feed themselves — 52,554 blocks is not a thing anyone stands over — and the way
 * self-resupply fails is not dramatic. It walks to the chest, takes the wrong box, walks back, opens
 * it, finds hoppers, and reports "no chests available" while carrying 1,728 of them. That failure is
 * pure decision-making, so it is settled here rather than on the server.
 *
 * Every coordinate and every item count below is invented.
 */
import {
  RESERVED_SLOTS,
  availableFrom,
  planWithdrawals,
  shulkerContents,
} from './dist/plan/supply.js';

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

/** A shulker box item's NBT as prismarine-nbt's `simplify` hands it over. */
const boxOf = (entries) => ({
  BlockEntityTag: {
    Items: entries.map(([id, Count], Slot) => ({ Slot, id: `minecraft:${id}`, Count })),
  },
});

const slot = (index, name, count, contains = new Map()) => ({ slot: index, name, count, contains });
const kit = (index, name, entries) => slot(index, name, 1, shulkerContents(boxOf(entries)));

console.log('\n[1. reading what is inside a box]');
{
  const chestKit = shulkerContents(boxOf([['chest', 64], ['chest', 64], ['chest', 32]]));
  eq('stacks of the same item are summed', chestKit.get('chest'), 160);
  eq('...and nothing else is invented', chestKit.size, 1);

  const mixed = shulkerContents(boxOf([['hopper', 64], ['chest', 12]]));
  eq('a mixed box reports both', mixed.get('hopper'), 64);
  eq('...and both counts', mixed.get('chest'), 12);

  eq('the minecraft: prefix is stripped', [...chestKit.keys()][0], 'chest');

  // A tag one level up — the shape a version-translating proxy could plausibly hand back.
  const bare = shulkerContents({ Items: [{ Slot: 0, id: 'minecraft:quartz_block', Count: 5 }] });
  eq('a bare Items list is still read', bare.get('quartz_block'), 5);
}

console.log('\n[2. NBT we cannot read is never guessed at]');
{
  /**
   * An empty map means "nothing known", and the caller treats that as "do not choose this box".
   * Throwing here instead would take down a build over one malformed stack; inventing a count would
   * send the bot home with a box of the wrong thing.
   */
  eq('null', shulkerContents(null).size, 0);
  eq('undefined', shulkerContents(undefined).size, 0);
  eq('a number', shulkerContents(7).size, 0);
  eq('no tag at all', shulkerContents({}).size, 0);
  eq('a tag with no Items', shulkerContents({ BlockEntityTag: {} }).size, 0);
  eq('Items that is not a list', shulkerContents({ BlockEntityTag: { Items: 'nope' } }).size, 0);
  eq('an entry with no id', shulkerContents({ Items: [{ Slot: 0, Count: 4 }] }).size, 0);
  eq('an entry with no count', shulkerContents({ Items: [{ Slot: 0, id: 'minecraft:chest' }] }).size, 0);
  eq('a zero count', shulkerContents({ Items: [{ Slot: 0, id: 'minecraft:chest', Count: 0 }] }).size, 0);
  eq('a negative count', shulkerContents({ Items: [{ Slot: 0, id: 'minecraft:chest', Count: -5 }] }).size, 0);
  eq('a null entry in the list', shulkerContents({ Items: [null] }).size, 0);
}

console.log('\n[3. choosing which stacks to take]');
{
  /**
   * THE FAILURE THIS EXISTS TO PREVENT. Four identical white shulker boxes: one holds chests, three
   * hold hoppers. Choosing by NAME picks arbitrarily and, when the first is wrong, concludes the bag
   * has no chests. Choosing by CONTENTS cannot.
   */
  const chest = [
    kit(0, 'white_shulker_box', [['hopper', 1728]]),
    kit(1, 'white_shulker_box', [['chest', 1728]]),
    kit(2, 'white_shulker_box', [['hopper', 1728]]),
    kit(3, 'white_shulker_box', [['hopper', 1728]]),
  ];
  const plan = planWithdrawals(chest, 'chest', 500, 36);
  eq('exactly one box is taken', plan.take.length, 1);
  eq('...and it is the one holding chests', plan.take[0].slot, 1);
  eq('...recognised as a box, not loose material', plan.take[0].kind, 'shulker');
  eq('nothing is left wanting', plan.shortfall, 0);

  const forHoppers = planWithdrawals(chest, 'hopper', 500, 36);
  eq('asking for hoppers takes a hopper box', forHoppers.take.length, 1);
  ok('...and not the chest box', forHoppers.take[0].slot !== 1);
}

console.log('\n[4. cheapest source first]');
{
  /**
   * Loose material needs no placement, no break and no pick-up — and it is the pick-up that can lose
   * a whole kit on the floor. So a chest holding both is drained of loose stacks before any box is
   * carried anywhere.
   */
  const mixed = [
    kit(0, 'white_shulker_box', [['chest', 1728]]),
    slot(1, 'chest', 64),
    slot(2, 'chest', 64),
  ];
  const plan = planWithdrawals(mixed, 'chest', 128, 36);
  eq('two loose stacks cover it', plan.take.length, 2);
  ok('...and no box is touched', plan.take.every((t) => t.kind === 'loose'));

  const bigger = planWithdrawals(mixed, 'chest', 500, 36);
  eq('a bigger ask still takes the loose stacks first', bigger.take[0].kind, 'loose');
  eq('...then reaches for a box', bigger.take[bigger.take.length - 1].kind, 'shulker');
}

console.log('\n[5. the fullest box first]');
{
  const boxes = [
    kit(0, 'white_shulker_box', [['chest', 64]]),
    kit(1, 'white_shulker_box', [['chest', 1728]]),
    kit(2, 'white_shulker_box', [['chest', 320]]),
  ];
  const plan = planWithdrawals(boxes, 'chest', 1000, 36);
  eq('one trip, one box', plan.take.length, 1);
  eq('...the fullest one', plan.take[0].slot, 1);
}

console.log('\n[6. inventory space is a real limit]');
{
  /**
   * A bot that fills its last slot with shulkers cannot open any of them. From the outside that is
   * indistinguishable from an empty supply chest, so slots are reserved for the unpacking itself.
   */
  const many = Array.from({ length: 20 }, (_, i) => kit(i, 'white_shulker_box', [['chest', 100]]));

  const roomy = planWithdrawals(many, 'chest', 2000, 36);
  ok('a roomy bag takes what it needs', roomy.take.length <= 20 && roomy.take.length > 0);

  const tight = planWithdrawals(many, 'chest', 2000, 6);
  eq('a tight bag keeps slots back for unpacking', tight.take.length, 6 - RESERVED_SLOTS);
  ok('...and says space was the limit, not supply', tight.limitedBySpace);
  ok('...and reports the shortfall honestly', tight.shortfall > 0);

  const full = planWithdrawals(many, 'chest', 2000, RESERVED_SLOTS);
  eq('a full bag takes nothing at all', full.take.length, 0);
  ok('...rather than pretending it succeeded', full.shortfall === 2000 && full.limitedBySpace);
}

console.log('\n[7. a chest that cannot help says so]');
{
  const hoppersOnly = [
    kit(0, 'white_shulker_box', [['hopper', 1728]]),
    slot(1, 'quartz_block', 64),
  ];
  const plan = planWithdrawals(hoppersOnly, 'chest', 500, 36);
  eq('nothing is taken', plan.take.length, 0);
  eq('...and the whole ask is reported short', plan.shortfall, 500);
  ok('...and space is not blamed for it', !plan.limitedBySpace);

  const empty = planWithdrawals([], 'chest', 500, 36);
  eq('an empty chest takes nothing', empty.take.length, 0);
  eq('...and is honest about it', empty.shortfall, 500);
}

console.log('\n[8. asking for less than a box still takes the box]');
{
  const boxes = [kit(0, 'white_shulker_box', [['chest', 1728]])];
  const plan = planWithdrawals(boxes, 'chest', 31, 36);
  eq('a 31-chest repair takes the one box available', plan.take.length, 1);
  eq('...and is not reported short', plan.shortfall, 0);
}

console.log('\n[9. what the chest can supply, all in]');
{
  const stock = [
    kit(0, 'white_shulker_box', [['chest', 1728]]),
    kit(1, 'white_shulker_box', [['chest', 864], ['hopper', 864]]),
    slot(2, 'chest', 64),
    slot(3, 'oak_sign', 16),
  ];
  const totals = availableFrom(stock);
  eq('loose and boxed chests are added together', totals.get('chest'), 1728 + 864 + 64);
  eq('...and so is everything else', totals.get('hopper'), 864);
  eq('...including plain items', totals.get('oak_sign'), 16);
  ok('the boxes themselves are not counted as material', !totals.has('white_shulker_box'));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
