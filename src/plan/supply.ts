/**
 * Deciding what to take out of the supply chest. PURE — no mineflayer, no bot, no world.
 *
 * The supply chest does not hold chests, it holds SHULKERS of chests. A bot that walks up and asks
 * "is there a chest in here" sees a box of hoppers and a box of chests as the same thing: two shulker
 * boxes. Picking the wrong one costs a round trip, a placement, an open, a break and a pick-up — and
 * on a build this size, doing that by trial and error is hours.
 *
 * So the contents are read from the item's own NBT before anything is carried anywhere. A shulker box
 * item stores what is inside it under `BlockEntityTag.Items`, which arrives with the container
 * contents packet, so the choice is made from the chest window without placing a single box.
 *
 * The two functions here are the parts worth proving offline: what is inside a box, and which boxes
 * to take. Everything that touches the server lives in src/supply.ts.
 */

/** Item name -> how many, for one container's worth of stacks. */
export type Contents = ReadonlyMap<string, number>;

const MINECRAFT_PREFIX = /^minecraft:/;

interface RawStack {
  readonly id?: unknown;
  readonly Count?: unknown;
  readonly count?: unknown;
}

/**
 * What is inside a shulker box, read from its simplified NBT.
 *
 * Accepts the 1.20.1 shape (`BlockEntityTag.Items`) and a bare `Items` list, because a proxy that
 * rewrites item NBT between versions is exactly the kind of thing that moves a tag one level. An
 * unreadable or absent tag returns an EMPTY map rather than throwing: a box we cannot see into is
 * simply not a box we choose, and the caller falls back to opening one.
 */
export function shulkerContents(simplified: unknown): Contents {
  const out = new Map<string, number>();
  if (typeof simplified !== 'object' || simplified === null) return out;

  const record = simplified as Record<string, unknown>;
  const tag = record['BlockEntityTag'];
  const container =
    typeof tag === 'object' && tag !== null ? (tag as Record<string, unknown>)['Items'] : record['Items'];
  if (!Array.isArray(container)) return out;

  for (const entry of container as RawStack[]) {
    if (typeof entry !== 'object' || entry === null) continue;
    const id = entry.id;
    if (typeof id !== 'string') continue;
    const rawCount = entry.Count ?? entry.count;
    const count = typeof rawCount === 'number' ? rawCount : Number(rawCount);
    if (!Number.isFinite(count) || count <= 0) continue;
    const name = id.replace(MINECRAFT_PREFIX, '');
    out.set(name, (out.get(name) ?? 0) + count);
  }
  return out;
}

/* ------------------------------------------------------------------------------------------------
 * Choosing what to take.
 * ---------------------------------------------------------------------------------------------- */

export interface SupplySlot {
  /** Index within the open container window. */
  readonly slot: number;
  readonly name: string;
  readonly count: number;
  /** What is inside, if this is a shulker box. Empty for everything else. */
  readonly contains: Contents;
}

export interface Withdrawal {
  readonly slot: number;
  readonly name: string;
  /** Loose items are usable immediately; a shulker has to be placed, emptied and picked back up. */
  readonly kind: 'loose' | 'shulker';
  /** How many of the wanted item this slot is expected to yield. */
  readonly yields: number;
}

export interface WithdrawalPlan {
  readonly take: readonly Withdrawal[];
  /** How many of the wanted item this plan still does not account for. */
  readonly shortfall: number;
  /** Set when the plan was cut short by inventory space rather than by the chest running out. */
  readonly limitedBySpace: boolean;
}

/**
 * Slots the bot must keep free.
 *
 * Unpacking needs somewhere to put the items coming out of a box, and the box itself has to come
 * back into the inventory when it is broken. A bot that fills its last slot with shulkers cannot
 * open any of them, which looks exactly like "the supply chest is empty" from the outside.
 */
export const RESERVED_SLOTS = 4;

/**
 * Pick which slots to pull, cheapest first.
 *
 * Loose items before shulkers: they need no placement, no break and no pick-up, so they cannot lose
 * a box. Among shulkers, the fullest first, so a resupply trip costs as few boxes as possible.
 *
 * `need` is counted in ITEMS, and `freeSlots` in inventory slots. Both bind: a plan that ignores
 * space fails at the fifth box with a full inventory and no way to open any of them.
 */
export function planWithdrawals(
  slots: readonly SupplySlot[],
  itemName: string,
  need: number,
  freeSlots: number,
): WithdrawalPlan {
  const loose: Withdrawal[] = [];
  const boxes: Withdrawal[] = [];

  for (const slot of slots) {
    if (slot.name === itemName) {
      loose.push({ slot: slot.slot, name: slot.name, kind: 'loose', yields: slot.count });
      continue;
    }
    const inside = slot.contains.get(itemName);
    if (inside !== undefined && inside > 0) {
      boxes.push({ slot: slot.slot, name: slot.name, kind: 'shulker', yields: inside });
    }
  }

  // Fullest first within each group; loose always ahead of boxes.
  loose.sort((a, b) => b.yields - a.yields);
  boxes.sort((a, b) => b.yields - a.yields);

  const budget = Math.max(0, freeSlots - RESERVED_SLOTS);
  const take: Withdrawal[] = [];
  let got = 0;
  let limitedBySpace = false;

  for (const candidate of [...loose, ...boxes]) {
    if (got >= need) break;
    if (take.length >= budget) {
      limitedBySpace = true;
      break;
    }
    take.push(candidate);
    got += candidate.yields;
  }

  return { take, shortfall: Math.max(0, need - got), limitedBySpace };
}

/** Everything the chest can supply, for a report the operator can act on. */
export function availableFrom(slots: readonly SupplySlot[]): Map<string, number> {
  const totals = new Map<string, number>();
  const add = (name: string, count: number): void => {
    totals.set(name, (totals.get(name) ?? 0) + count);
  };
  for (const slot of slots) {
    if (slot.contains.size === 0) {
      add(slot.name, slot.count);
      continue;
    }
    for (const [name, count] of slot.contains) add(name, count);
  }
  return totals;
}
