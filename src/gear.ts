/**
 * Keeping a builder alive: armour, a totem, and something to eat.
 *
 * The bots were dying because they were naked and starving. No armour means a fall that should cost
 * three hearts costs eight; no food means nothing ever heals, so damage only accumulates until
 * something trivial finishes the job; and a death on an anarchy server does not cost a bot, it costs
 * whatever the bot was carrying — up to a shulker of chests lying on the floor with a five-minute
 * timer on it.
 *
 * All of it comes out of the same supply chest as the building material, so the operator stocks one
 * chest and the fleet arms itself. Nothing here is required: a bot with no gear available says so
 * once and gets on with the job.
 */
import type { Bot } from 'mineflayer';

import type { Logger } from './logger.js';
import type { Supplier } from './supply.js';

/** Best first. The bot takes the best thing the chest actually has. */
export const GEAR: Readonly<Record<string, readonly string[]>> = {
  head: ['netherite_helmet', 'diamond_helmet', 'iron_helmet', 'chainmail_helmet'],
  torso: ['netherite_chestplate', 'diamond_chestplate', 'iron_chestplate', 'chainmail_chestplate'],
  legs: ['netherite_leggings', 'diamond_leggings', 'iron_leggings', 'chainmail_leggings'],
  /**
   * Boots matter most of the three. Feather Falling is on boots, and falling into an aisle shaft is
   * the single thing most likely to kill a builder here.
   */
  feet: ['netherite_boots', 'diamond_boots', 'iron_boots', 'chainmail_boots'],
};

export const TOTEM = 'totem_of_undying';

/** Saturation first — a golden carrot is worth three bites of bread and the bots cannot cook. */
export const FOOD: readonly string[] = [
  'golden_carrot',
  'cooked_beef',
  'cooked_porkchop',
  'cooked_mutton',
  'cooked_chicken',
  'baked_potato',
  'bread',
  'golden_apple',
  /**
   * Last on purpose, and the only thing the kit chest actually holds. An enchanted golden apple is
   * an absurd way to top up four points of hunger, but it is the difference between a bot that heals
   * and a bot that does not — and the operator has thousands to burn. Anything cheaper is preferred
   * automatically the moment it appears in the chest.
   */
  'enchanted_golden_apple',
];

/**
 * Kept in the bag rather than worn. An axe takes a chest down in well under a second against about
 * four seconds by hand, and the repair path breaks a lot of chests.
 */
export const TOOLS: readonly string[] = [
  'netherite_axe',
  'diamond_axe',
  'iron_axe',
  'stone_axe',
];

/**
 * Eat below this. EIGHTEEN, not seventeen, and the difference is a bot that heals versus one that
 * bleeds out at food 17: natural regeneration requires food >= 18, and "eat when food < 17" leaves a
 * gap at exactly 17 where the bot is not hungry enough to eat and not fed enough to heal. A hurt bot
 * sat in that gap at 11 health, "ate" nothing, and logged out beside a chest of golden apples.
 */
const EAT_BELOW = 18;
/**
 * ONE STACK OF FOOD. Not two, not four — operator's instruction, and the reasoning is inventory
 * space: every slot spent on a fifth stack of golden apples is a slot not available for chests,
 * hoppers, or whatever the bot picks up off the floor.
 */
const FOOD_STOCK = 64;
/**
 * Top up the food bag when it dips below this, not when it empties. The pass that set this rule
 * bled out mid-air arranging a restock trip at health 8, having lived bite-to-bite on leftovers.
 */
const FOOD_LOW_WATER = 8;
/** Enough bites to climb from food 0 to 20 on gapples, plus slack for a desynced miss or two. */
const MAX_BITES = 8;

/**
 * Does the bot have one of these ANYWHERE — bag, hotbar, worn, or either hand?
 *
 * `bot.inventory.items()` deliberately excludes the armour and off-hand slots, so asking it whether
 * the bot has an elytra returns false for a bot that is wearing one. That is how a fleet ends up
 * hoarding six elytra apiece: each pass looks, sees none in the bag, and fetches another.
 */
export function hasAnywhere(bot: Bot, name: string): boolean {
  return bot.inventory.slots.some((slot) => slot?.name === name);
}

/** Total count of an item across every slot, worn and held included. */
export function countAnywhere(bot: Bot, name: string): number {
  return bot.inventory.slots.reduce((sum, slot) => sum + (slot?.name === name ? slot.count : 0), 0);
}

/**
 * An elytra the pilot would actually agree to fly.
 *
 * Presence is not the question — durability is. The pilot refuses an elytra under its threshold
 * (vanilla refuses fall-flying at 1 remaining, silently), so a bot wearing a SPENT elytra is a bot
 * with none: one pass "had" an elytra all the way through takeoff refusing, the fetch logic saw it
 * and never brought a fresh one, and the pass walked for its remaining 230 targets.
 */
export function hasUsableElytra(bot: Bot, minDurability = 40): boolean {
  return bot.inventory.slots.some((slot) => {
    if (slot?.name !== 'elytra') return false;
    const max = (slot as { maxDurability?: number }).maxDurability ?? 432;
    const used = (slot as { durabilityUsed?: number }).durabilityUsed ?? 0;
    return max - used > minDurability;
  });
}

/** Fraction of durability still left on a worn piece, 0..1. Unknown items read as fresh. */
function durabilityLeft(item: { maxDurability?: number; durabilityUsed?: number }): number {
  const max = item.maxDurability ?? 0;
  if (max <= 0) return 1;
  return Math.max(0, (max - (item.durabilityUsed ?? 0)) / max);
}

/**
 * Worth a trip to the chest. The default 15% is deliberately generous: a bot that notices at 5% has
 * to survive the walk home on what is left, and armour is the cheapest thing on the site.
 */
function nearlyBroken(item: { maxDurability?: number; durabilityUsed?: number }): boolean {
  const threshold = Number(process.env['GEAR_REPLACE_AT'] ?? 0.15);
  return durabilityLeft(item) < threshold;
}

export interface GearState {
  /** What the supply chest holds, read ONCE. Null until the first look. */
  stock: Map<string, number> | null;
  /** Things we have already reported missing, so the log says each one once. */
  warned: Set<string>;
}

export function newGearState(): GearState {
  return { stock: null, warned: new Set() };
}

function carried(bot: Bot, names: readonly string[]): string | null {
  for (const name of names) {
    if (bot.inventory.items().some((item) => item.name === name)) return name;
  }
  return null;
}

/**
 * Ask the supply chest for the best item from a preference list.
 *
 * The chest's contents are read once and remembered, so wanting four pieces of armour costs one look
 * rather than four walks — and asking for something the chest has never held costs nothing at all.
 */
async function fetchBest(
  bot: Bot,
  supplier: Supplier | null,
  state: GearState,
  names: readonly string[],
  want: number,
  log: Logger,
): Promise<string | null> {
  const already = carried(bot, names);
  if (already) return already;
  if (supplier === null) return null;

  if (state.stock === null) {
    state.stock = (await supplier.inventoryReport()) ?? new Map();
  }
  for (const name of names) {
    if ((state.stock.get(name) ?? 0) <= 0) continue;
    const result = await supplier.replenish(name, want);
    if (result.have > 0) return name;
  }
  return null;
}

function warnOnce(state: GearState, log: Logger, key: string, message: string): void {
  if (state.warned.has(key)) return;
  state.warned.add(key);
  log.warn(message);
}

/**
 * Is there anything to fetch? Answered from the bot's own inventory, with no container opened and no
 * walk across the site.
 *
 * Exists because `ensureGear` is cheap only when it finds nothing to do — and the CALLER's cost is
 * the problem. A flying bot has to land, hand the position back, walk, and take off again, and doing
 * that around a check that was always going to be a no-op is how the first flying pass lost its
 * glide: it landed to re-gear at pair zero, needed nothing, and could not get airborne afterwards.
 *
 * Deliberately conservative — it answers "definitely nothing needed", so a false "yes" costs one
 * wasted trip while a false "no" would leave a bot unarmoured. The elytra sitting in the torso slot
 * counts as torso armour on purpose: a flying bot is wearing what it needs to be wearing.
 */
export function gearNeeded(bot: Bot): boolean {
  if (bot.inventory.slots[45]?.name !== TOTEM) return true;
  for (const slot of Object.keys(GEAR)) {
    const worn = bot.inventory.slots[SLOT_INDEX[slot] as number];
    // Missing OR nearly spent — this gate is what sends the bot to the chest at all, so it has to
    // agree with ensureGear below or a worn-out piece is noticed and never replaced.
    if (!worn || nearlyBroken(worn)) return true;
  }
  if (!carried(bot, TOOLS)) return true;
  if (bot.food < EAT_BELOW) return true;
  return false;
}

/**
 * Bring the bot up to spec. Safe to call often — it does nothing when everything is already in place.
 */
export async function ensureGear(
  bot: Bot,
  supplier: Supplier | null,
  log: Logger,
  state: GearState,
): Promise<void> {
  /**
   * 1. ONE totem, in the off-hand. Worth more than the rest put together — it converts a death into
   * a scare — but exactly one: a second totem does nothing until the first is spent, and the operator
   * would rather the slot held building material. So this fetches only when the off-hand is empty of
   * one, and asks for a single totem rather than a stack.
   */
  if (bot.inventory.slots[45]?.name !== TOTEM) {
    const name = await fetchBest(bot, supplier, state, [TOTEM], 1, log);
    const item = name ? bot.inventory.items().find((i) => i.name === name) : undefined;
    if (item) {
      try {
        await bot.equip(item, 'off-hand');
        log.info('totem equipped in the off-hand');
      } catch (error) {
        log.fail('could not move a totem into the off-hand', error);
      }
    } else {
      warnOnce(state, log, TOTEM, `no ${TOTEM} carried or in the supply chest — working unprotected`);
    }
  }

  /**
   * 2. Armour, one slot at a time. A worse helmet than the chest holds is not worth a walk across
   *    the site — but a nearly-broken one is.
   *
   *    This used to act only on an EMPTY slot, which meant a bot wore its netherite down to the last
   *    point of durability, lost it mid-shift, and worked unarmoured until something happened to send
   *    it back to the chest. Operator, 2026-08-12: "armor on 6b is so cheap, I have dubs of just
   *    armor kits" — so replacing at a threshold costs nothing and the alternative is a dead bot and
   *    a scattered inventory. GEAR_REPLACE_AT is the fraction of durability left that triggers it.
   */
  for (const [slot, names] of Object.entries(GEAR)) {
    const worn = bot.inventory.slots[SLOT_INDEX[slot] as number];
    if (worn && !nearlyBroken(worn)) continue;
    if (worn) {
      log.info(`${worn.name} is ${Math.round(100 * durabilityLeft(worn))}% worn through — swapping it out`);
    }
    const name = await fetchBest(bot, supplier, state, names, 1, log);
    const item = name ? bot.inventory.items().find((i) => i.name === name) : undefined;
    if (!item) {
      warnOnce(state, log, slot, `nothing to wear on ${slot} — falls will hurt more than they need to`);
      continue;
    }
    try {
      await bot.equip(item, slot as 'head' | 'torso' | 'legs' | 'feet');
      log.info(`equipped ${name}`);
    } catch (error) {
      log.fail(`could not equip ${name}`, error);
    }
  }

  // 3. An axe, so breaking a mis-paired chest costs a moment instead of four seconds.
  if (!carried(bot, TOOLS)) {
    const axe = await fetchBest(bot, supplier, state, TOOLS, 1, log);
    if (axe) log.info(`picked up a ${axe}`);
    else warnOnce(state, log, 'axe', 'no axe available — chests will be broken by hand');
  }

  // 4. Eat. Health does not regenerate below 18 food, so a bot that never eats never heals, and
  //    every scrape it takes is permanent until it dies of one.
  if (bot.food < EAT_BELOW) {
    await eatToThreshold(bot, supplier, state, log);
  }
}

/** Total food carried, across every FOOD name. */
function foodCarried(bot: Bot): number {
  return FOOD.reduce((sum, name) => sum + countAnywhere(bot, name), 0);
}

/**
 * Get more food into the bag, ignoring both of `fetchBest`'s shortcuts — they are right for armour
 * and fatal for food. "Already carrying one" must not skip the fetch (a bot living bite-to-bite on
 * its last gapple is the failure, not a success), and the stock-map gate must not be final: the map
 * reads shulker NBT, so kit-box gapples are normally listed, but a report taken through a proxy
 * hiccup reads no NBT and lists nothing. The kit chest always holds enchanted golden apples, so
 * when the report claims there is no food anywhere, ask for those anyway — `replenish` looks inside
 * boxes itself and remembers a genuinely empty chest, so a wrong guess costs one trip, once.
 */
async function fetchFood(
  bot: Bot,
  supplier: Supplier,
  state: GearState,
  log: Logger,
): Promise<string | null> {
  if (state.stock === null) {
    state.stock = (await supplier.inventoryReport()) ?? new Map();
  }
  const stock = state.stock;
  const listed = FOOD.filter((name) => (stock.get(name) ?? 0) > 0);
  if (listed.length === 0) {
    log.info('the stock report lists no food — asking for enchanted golden apples anyway');
  }
  const candidates = listed.length > 0 ? listed : ['enchanted_golden_apple'];
  for (const name of candidates) {
    const result = await supplier.replenish(name, FOOD_STOCK);
    if (result.have > 0) return name;
  }
  return carried(bot, FOOD);
}

/**
 * Eat until food is genuinely at or over the regeneration threshold.
 *
 * Three past deaths shaped this loop. ONE BITE IS OFTEN ONE SHORT: a gapple restores 4, so a bot at
 * 14 eats to 17 and the health check logs it out as "eating failed" while it holds a stack of food —
 * keep biting until the threshold is crossed. THE BAR MOVES AFTER THE BITE: `consume()` resolving
 * does not mean the server has sent the new food level — two "successful" bites 77ms apart both
 * read 17, so wait for the bar to move before judging the bite, and retry a bite that never moves it
 * (a desynced consume resolves instantly, having eaten nothing). THE BAG RUNS DRY MID-LOOP: the
 * fetch used to happen once, before the first bite, short-circuited by the last gapple it was about
 * to eat — restock happens here, the moment the bag is empty, and BEFORE it is empty via the
 * low-water top-up, because the alternative is arranging the restock trip at health 8.
 */
async function eatToThreshold(
  bot: Bot,
  supplier: Supplier | null,
  state: GearState,
  log: Logger,
): Promise<void> {
  if (supplier !== null && foodCarried(bot) < FOOD_LOW_WATER) {
    await fetchFood(bot, supplier, state, log);
  }

  let name = carried(bot, FOOD);
  for (let bite = 1; bite <= MAX_BITES; bite += 1) {
    if (!name || !bot.inventory.items().some((i) => i.name === name)) {
      name = supplier === null ? null : await fetchFood(bot, supplier, state, log);
      if (!name || !bot.inventory.items().some((i) => i.name === name)) {
        warnOnce(state, log, 'food', 'no food carried or in the supply chest — the bot cannot heal');
        return;
      }
    }
    const item = bot.inventory.items().find((i) => i.name === name);
    if (!item) continue;
    try {
      const heldBefore = bot.heldItem?.name;
      const foodBefore = bot.food;
      await bot.equip(item, 'hand');
      await bot.consume();
      for (let waited = 0; waited < 5 && bot.food === foodBefore; waited += 1) {
        await bot.waitForTicks(4);
      }
      if (bot.food === foodBefore) continue;
      log.info(`ate a ${name} — food is now ${bot.food}`);
      if (bot.food < EAT_BELOW && bite < MAX_BITES) continue;
      // Put the chests back in hand so the next placement does not have to think about it.
      if (heldBefore && heldBefore !== name) {
        const previous = bot.inventory.items().find((i) => i.name === heldBefore);
        if (previous) await bot.equip(previous, 'hand');
      }
      return;
    } catch (error) {
      if (bite === MAX_BITES) {
        log.fail('could not eat', error);
      } else {
        await bot.waitForTicks(10);
      }
    }
  }
}

/** Player window slots for the worn-armour pieces. */
const SLOT_INDEX: Readonly<Record<string, number>> = { head: 5, torso: 6, legs: 7, feet: 8 };
