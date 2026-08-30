/**
 * Comparing the schematic against the world. PURE — no mineflayer, no vec3.
 *
 * This answers two questions with one piece of code, which is the reason it exists rather than being
 * folded into the builder:
 *
 *   BEFORE a build — what is already here, and therefore what material do I actually need to carry?
 *   AFTER  a build — did every block land, and is every double chest actually a double?
 *
 * They are the same question asked at different times, and keeping them the same code means the
 * check that signs off a finished stash is the one that has been exercised on every survey since.
 *
 * The site is partly built already, so "carry 65 shulkers" is an upper bound that would have a fleet
 * hauling material it does not need across millions of blocks.
 */

export type CellVerdict =
  | 'correct'
  /** The schematic wants a block here and the world has air. This is the work still to do. */
  | 'missing'
  /** Something else is here entirely. Needs breaking before the right block can go in. */
  | 'wrong-block'
  /** Right block, wrong orientation or pairing. For a double chest this is a real defect. */
  | 'wrong-state'
  /** The chunk is not loaded, so nothing can be said. NOT the same as air, and never counted as done. */
  | 'unloaded'
  /** The schematic cell is air, or something the bot never places (flowing water). Nothing to do. */
  | 'nothing-to-do';

export interface BlockState {
  readonly name: string;
  readonly properties: Readonly<Record<string, string>>;
}

/** Names that mean "there is nothing here". */
const AIR = new Set(['air', 'cave_air', 'void_air']);

/**
 * Properties worth comparing.
 *
 * Deliberately a SHORT ALLOW-LIST rather than "compare everything except…". Most block properties
 * are computed by the server from the surroundings — a hopper's `enabled` follows redstone, a
 * fence's `north`/`south` follow its neighbours, `waterlogged` follows the fluid — and comparing
 * those reports differences that are not defects and cannot be fixed by placing anything. Every
 * property here is one a placement actually controls:
 *
 *   facing   — chests, hoppers, signs. A hopper facing the wrong way drains the stash sideways.
 *   type     — single/left/right. THE property that says whether a double chest is actually double.
 *   axis     — pillars and logs.
 *   rotation — standing signs.
 *   half     — doors and slabs, if the schematic ever grows them.
 */
export const SIGNIFICANT_PROPERTIES: ReadonlySet<string> = new Set([
  'facing',
  'type',
  'axis',
  'rotation',
  'half',
]);

export function significantDifferences(
  expected: BlockState,
  observed: BlockState,
): { property: string; want: string; got: string }[] {
  const out: { property: string; want: string; got: string }[] = [];
  for (const [property, want] of Object.entries(expected.properties)) {
    if (!SIGNIFICANT_PROPERTIES.has(property)) continue;
    const got = observed.properties[property];
    // Absent on the observed side is not a mismatch: the world block simply may not carry it.
    if (got !== undefined && got !== want) {
      out.push({ property, want, got });
    }
  }
  return out;
}

/**
 * Judge one cell.
 *
 * `observed === null` means the chunk is not loaded. That is reported as its own verdict and never
 * folded into "missing", because the difference decides whether the number at the bottom of a
 * survey is a work list or a lie — a bot that cannot see half the build would otherwise report half
 * the build as needing placement, and a finished-build check would pass on chunks it never read.
 */
export function compareCell(expected: BlockState | null, observed: BlockState | null): CellVerdict {
  if (expected === null || AIR.has(expected.name)) return 'nothing-to-do';
  if (observed === null) return 'unloaded';
  if (AIR.has(observed.name)) return 'missing';
  if (observed.name !== expected.name) return 'wrong-block';
  return significantDifferences(expected, observed).length === 0 ? 'correct' : 'wrong-state';
}

/* ------------------------------------------------------------------------------------------------
 * Aggregation.
 * ---------------------------------------------------------------------------------------------- */

export interface SurveyTally {
  readonly counts: Readonly<Record<CellVerdict, number>>;
  /** Item name to how many are still needed, counting only cells that are not already correct. */
  readonly remaining: ReadonlyMap<string, number>;
  /** Blocks that must be BROKEN first — a wrong block cannot simply be placed over. */
  readonly toBreak: number;
}

export class SurveyAccumulator {
  private readonly counts: Record<CellVerdict, number> = {
    correct: 0,
    missing: 0,
    'wrong-block': 0,
    'wrong-state': 0,
    unloaded: 0,
    'nothing-to-do': 0,
  };
  private readonly remaining = new Map<string, number>();
  private toBreak = 0;

  /**
   * `itemName` is what the bot would have to carry to fix this cell, or null when nothing can fix it
   * (air, or a block the world produces rather than one we place).
   *
   * A 'wrong-state' cell counts toward the material bill: a chest facing the wrong way, or a pair
   * that came out as two singles, is fixed by breaking and re-placing, and the replacement costs an
   * item just like a missing one. Not counting it is how a fleet arrives one shulker short.
   */
  add(verdict: CellVerdict, itemName: string | null): void {
    this.counts[verdict] += 1;
    if (verdict === 'wrong-block') this.toBreak += 1;
    if (itemName && (verdict === 'missing' || verdict === 'wrong-block' || verdict === 'wrong-state')) {
      this.remaining.set(itemName, (this.remaining.get(itemName) ?? 0) + 1);
    }
  }

  tally(): SurveyTally {
    return { counts: { ...this.counts }, remaining: new Map(this.remaining), toBreak: this.toBreak };
  }
}

/**
 * Is this survey trustworthy enough to act on?
 *
 * A survey with unloaded cells is not a work list, it is a partial one, and quietly treating it as
 * complete produces a build that reports success with holes in it. The threshold is zero on purpose:
 * anything else is a judgement call that would have to be made correctly every single time.
 */
export function isComplete(tally: SurveyTally): boolean {
  return tally.counts.unloaded === 0;
}

/** How much of the build is already done, over the cells we could actually see. */
export function completion(tally: SurveyTally): number {
  const seen =
    tally.counts.correct + tally.counts.missing + tally.counts['wrong-block'] + tally.counts['wrong-state'];
  return seen === 0 ? 0 : tally.counts.correct / seen;
}
