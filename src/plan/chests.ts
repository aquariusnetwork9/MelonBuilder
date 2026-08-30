/**
 * Double-chest geometry. PURE — no mineflayer, no vec3, no world.
 *
 * THIS IS THE MODULE THE WHOLE BUILD TURNS ON. The schematic is 18,816 double chests and nothing
 * else about the stash matters if they come out as 37,632 singles: the storage works, the hoppers
 * feed, every block reads back as "chest" — and the build is wrong in a way no per-block check
 * notices. It is exactly the failure the operator asked to avoid, the kind you discover after a day
 * of building and fix by breaking it all again.
 *
 * VANILLA'S RULE, from ChestBlock.getStateForPlacement:
 *
 *   boolean sneaking = context.isSecondaryUseActive();
 *   if (clickedFace.getAxis().isHorizontal() && sneaking) {
 *       partnerFacing = candidatePartnerFacing(context, clickedFace.getOpposite());
 *       if (partnerFacing != null && partnerFacing.getAxis() != clickedFace.getAxis()) {
 *           facing = partnerFacing;
 *           type = partnerFacing.getCounterClockWise() == clickedFace.getOpposite() ? RIGHT : LEFT;
 *       }
 *   }
 *   if (type == SINGLE && !sneaking) { ...auto-pair with a same-facing neighbour... }
 *
 * Three consequences, each of which the previous solver got wrong:
 *
 *  1. FORCE-PAIRING REQUIRES A HORIZONTAL CLICKED FACE. The old solver preferred the block below the
 *     target, which is a vertical face, so the force-pair branch never ran.
 *  2. SNEAK IS REQUIRED, NOT HARMFUL. The bot must sneak anyway — right-clicking a chest without it
 *     opens the chest instead of placing. Sneak was blamed for the singles; the clicked face was the
 *     culprit, and sneak is what makes the correct path available at all.
 *  3. THE SECOND HALF TAKES ITS FACING FROM THE PARTNER, not from the player's rotation. So only the
 *     FIRST chest of a pair needs a yaw, and the second needs none — which removes an entire class
 *     of race between the look packet and the place packet.
 */

export type Horizontal = 'north' | 'east' | 'south' | 'west';
export type ChestType = 'single' | 'left' | 'right';

/** Minecraft's clockwise order viewed from above. */
const CLOCKWISE: Record<Horizontal, Horizontal> = {
  north: 'east',
  east: 'south',
  south: 'west',
  west: 'north',
};
const COUNTER_CLOCKWISE: Record<Horizontal, Horizontal> = {
  north: 'west',
  west: 'south',
  south: 'east',
  east: 'north',
};
export const OPPOSITE_H: Record<Horizontal, Horizontal> = {
  north: 'south',
  south: 'north',
  east: 'west',
  west: 'east',
};

export const OFFSETS: Record<Horizontal, { dx: number; dz: number }> = {
  north: { dx: 0, dz: -1 },
  south: { dx: 0, dz: 1 },
  west: { dx: -1, dz: 0 },
  east: { dx: 1, dz: 0 },
};

export function clockwise(facing: Horizontal): Horizontal {
  return CLOCKWISE[facing];
}
export function counterClockwise(facing: Horizontal): Horizontal {
  return COUNTER_CLOCKWISE[facing];
}

export interface Cell {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

const at = (cell: Cell, direction: Horizontal): Cell => ({
  x: cell.x + OFFSETS[direction].dx,
  y: cell.y,
  z: cell.z + OFFSETS[direction].dz,
});

export const cellKey = (cell: Cell): string => `${cell.x},${cell.y},${cell.z}`;

/**
 * Which way the partner of a chest lies, from ChestBlock.getConnectedDirection:
 *
 *   LEFT  -> facing.getClockWise()
 *   RIGHT -> facing.getCounterClockWise()
 *
 * Null for a single. Note this is the direction from THIS half to the OTHER half, so applying it
 * twice must come back to where it started — which `verifyPairing` checks rather than assumes.
 */
export function partnerDirection(facing: Horizontal, type: ChestType): Horizontal | null {
  if (type === 'left') return clockwise(facing);
  if (type === 'right') return counterClockwise(facing);
  return null;
}

/**
 * The type a chest WILL come out as, given the partner it is being placed against and the face
 * clicked on that partner. Vanilla's expression, transcribed.
 *
 * `clickedFace` runs from the partner toward the new chest.
 */
export function typeFromForcePair(partnerFacing: Horizontal, clickedFace: Horizontal): ChestType {
  const towardPartner = OPPOSITE_H[clickedFace];
  return counterClockwise(partnerFacing) === towardPartner ? 'right' : 'left';
}

/* ------------------------------------------------------------------------------------------------
 * Turning a schematic's chest cells into placement pairs.
 * ---------------------------------------------------------------------------------------------- */

export interface ChestCell extends Cell {
  readonly facing: Horizontal;
  readonly type: ChestType;
}

export interface ChestPair {
  /**
   * Placed FIRST, as a single, against a non-chest reference. Its facing comes from the bot's yaw,
   * so this is the only half that needs a rotation.
   */
  readonly first: ChestCell;
  /** Placed SECOND by clicking `first`'s horizontal face pointing at it. Inherits facing. */
  readonly second: ChestCell;
  /** The face to click on `first`. Equals the direction from first to second. */
  readonly clickedFace: Horizontal;
}

export interface PairingResult {
  readonly pairs: readonly ChestPair[];
  readonly singles: readonly ChestCell[];
  /**
   * Chests the schematic declares as half of a double but whose partner is absent, disagrees about
   * facing, or points somewhere else. Reported, NEVER silently placed as a single — a schematic that
   * does not describe a valid double chest is a data problem, and finding it at plan time costs a
   * command while finding it at build time costs the build.
   */
  readonly broken: readonly { readonly cell: ChestCell; readonly reason: string }[];
}

/**
 * Group chest cells into placeable pairs.
 *
 * Deterministic ordering: the half with the lower (y, z, x) is placed first, so two runs over the
 * same schematic produce the same plan and a resumed build does not disagree with itself about which
 * half already exists.
 */
export function pairChests(cells: readonly ChestCell[]): PairingResult {
  const byKey = new Map<string, ChestCell>();
  for (const cell of cells) {
    byKey.set(cellKey(cell), cell);
  }

  const pairs: ChestPair[] = [];
  const singles: ChestCell[] = [];
  const broken: { cell: ChestCell; reason: string }[] = [];
  const consumed = new Set<string>();

  for (const cell of cells) {
    const key = cellKey(cell);
    if (consumed.has(key)) continue;

    if (cell.type === 'single') {
      singles.push(cell);
      continue;
    }

    const direction = partnerDirection(cell.facing, cell.type);
    if (!direction) {
      singles.push(cell);
      continue;
    }

    const partnerKey = cellKey(at(cell, direction));
    const partner = byKey.get(partnerKey);
    if (!partner) {
      broken.push({ cell, reason: `declares itself the ${cell.type} half but there is no chest ${direction} of it` });
      continue;
    }
    if (partner.facing !== cell.facing) {
      broken.push({ cell, reason: `faces ${cell.facing} but its partner faces ${partner.facing}` });
      continue;
    }
    // The partner must point back at us, or these are two halves of different pairs.
    const back = partnerDirection(partner.facing, partner.type);
    if (back !== OPPOSITE_H[direction]) {
      broken.push({ cell, reason: `its partner is a ${partner.type}, which pairs the other way` });
      continue;
    }

    const [first, second] = orderHalves(cell, partner);
    const clickedFace = directionBetween(first, second);
    if (!clickedFace) {
      broken.push({ cell, reason: 'the two halves are not horizontally adjacent' });
      continue;
    }

    /**
     * Prove the placement produces the type the schematic asked for, BEFORE building anything.
     *
     * This is cheap here and impossible to get right by inspection at 18,816 repetitions. If the
     * arithmetic above is ever wrong, this catches it on the first pair rather than after a day of
     * placing chests that pair the wrong way round.
     */
    const predicted = typeFromForcePair(first.facing, clickedFace);
    if (predicted !== second.type) {
      broken.push({
        cell,
        reason: `placing the ${second.type} half by clicking ${clickedFace} would produce a ${predicted}`,
      });
      continue;
    }

    pairs.push({ first, second, clickedFace });
    consumed.add(cellKey(first));
    consumed.add(cellKey(second));
  }

  return { pairs, singles, broken };
}

/** Lower (y, z, x) first — a stable, bottom-up, front-to-back order. */
function orderHalves(a: ChestCell, b: ChestCell): [ChestCell, ChestCell] {
  if (a.y !== b.y) return a.y < b.y ? [a, b] : [b, a];
  if (a.z !== b.z) return a.z < b.z ? [a, b] : [b, a];
  return a.x <= b.x ? [a, b] : [b, a];
}

export function directionBetween(from: Cell, to: Cell): Horizontal | null {
  if (from.y !== to.y) return null;
  const dx = to.x - from.x;
  const dz = to.z - from.z;
  for (const [name, offset] of Object.entries(OFFSETS) as [Horizontal, { dx: number; dz: number }][]) {
    if (offset.dx === dx && offset.dz === dz) return name;
  }
  return null;
}

/**
 * Read back what the world actually produced and say whether it matches the plan.
 *
 * Separate from placement on purpose: this is the check the previous builder did not have. It
 * verified the block was a chest and stopped there, so a single standing where a double belonged
 * read as success. `facing` is checked too — for a double it is NOT cosmetic, because both halves
 * must agree on it or they are not one container.
 */
export function pairMatches(
  plan: ChestPair,
  actual: { readonly first: { facing: string; type: string } | null; readonly second: { facing: string; type: string } | null },
): { ok: boolean; reason: string } {
  if (!actual.first || !actual.second) {
    return { ok: false, reason: 'one or both halves are missing' };
  }
  if (actual.first.type === 'single' || actual.second.type === 'single') {
    return { ok: false, reason: 'the halves did not pair — they are two separate single chests' };
  }
  if (actual.first.facing !== plan.first.facing || actual.second.facing !== plan.first.facing) {
    return {
      ok: false,
      reason: `facing mismatch: wanted ${plan.first.facing}, got ${actual.first.facing}/${actual.second.facing}`,
    };
  }
  if (actual.first.type !== plan.first.type || actual.second.type !== plan.second.type) {
    return {
      ok: false,
      reason: `paired the wrong way round: wanted ${plan.first.type}/${plan.second.type}, got ${actual.first.type}/${actual.second.type}`,
    };
  }
  return { ok: true, reason: 'both halves present, paired, and facing correctly' };
}

/* ------------------------------------------------------------------------------------------------
 * The step machine: what to do NEXT, given what is actually standing there.
 *
 * The executor does not run a fixed script. It reads the two cells, asks for one step, performs it,
 * and reads again — so every action is taken against observed state rather than assumed state, and a
 * placement that silently did nothing is caught on the next read instead of being written off as
 * done. That is what "slow and 100% reliable" buys: an extra world read per step.
 *
 * It also means the SAME code builds a pair from bare air, finishes a half-built one, and repairs a
 * defective one. There is no separate repair path to get out of step with the build path, which
 * matters because the site already contains 200 half-built pairs and 18 that came out as two singles.
 * ---------------------------------------------------------------------------------------------- */

export type Half = 'first' | 'second';

/** What is standing in one half's cell right now. */
export type Occupant =
  /** Air, or something a placement may replace outright (water, grass). */
  | { readonly kind: 'empty' }
  | { readonly kind: 'chest'; readonly facing: string; readonly type: string }
  /** A block that is not a chest. It has to come out before a chest can go in. */
  | { readonly kind: 'foreign'; readonly name: string }
  /** The chunk is not loaded. NOT the same as empty — placing here would be placing blind. */
  | { readonly kind: 'unknown' };

export interface PairObservation {
  readonly first: Occupant;
  readonly second: Occupant;
}

export type PairStep =
  | { readonly kind: 'done' }
  | { readonly kind: 'break'; readonly which: Half; readonly why: string }
  /**
   * `against: 'reference'` — place this half as a SINGLE, by clicking a vertical face (or a
   * non-chest block), so the force-pair branch deliberately does not run. Its facing comes from yaw.
   *
   * `against: 'partner'` — place this half by clicking the OTHER half's horizontal face while
   * sneaking. It force-pairs and inherits its facing, so no rotation is involved at all.
   */
  | { readonly kind: 'place'; readonly which: Half; readonly against: 'reference' | 'partner'; readonly why: string }
  | { readonly kind: 'impossible'; readonly why: string };

/**
 * How many steps one pair is allowed before the executor gives up and reports it.
 *
 * The worst legitimate sequence is: break a wrongly-paired first, break the orphaned second, place
 * the first, place the second — four steps, plus the read that confirms success. Anything past that
 * is a placement that is not landing, and spinning on it forever is how a build stops making progress
 * without saying so.
 */
export const MAX_PAIR_STEPS = 10;

/** The face to click on the OTHER half in order to place `which`. */
export function faceForPartnerPlacement(plan: ChestPair, which: Half): Horizontal {
  return which === 'second' ? plan.clickedFace : OPPOSITE_H[plan.clickedFace];
}

/**
 * The type a half will come out as when force-paired against the other one.
 *
 * Placing the SECOND against the FIRST is the direction `pairChests` already proved at plan time.
 * The reverse — placing the FIRST against an already-standing SECOND — is used whenever the site has
 * a half-built pair the wrong way round, which is 200 cells here, so it is worth having rather than
 * breaking a perfectly good chest to rebuild the pair in the canonical order.
 */
export function predictedTypeAgainstPartner(plan: ChestPair, which: Half): ChestType {
  return typeFromForcePair(plan.first.facing, faceForPartnerPlacement(plan, which));
}

/** A chest that can serve as the anchor for a force-pair: same block, currently single, right facing. */
function usableAnchor(occupant: Occupant, wantFacing: Horizontal): boolean {
  return occupant.kind === 'chest' && occupant.type === 'single' && occupant.facing === wantFacing;
}

export function nextStep(plan: ChestPair, seen: PairObservation): PairStep {
  const wantFacing = plan.first.facing;

  if (seen.first.kind === 'unknown' || seen.second.kind === 'unknown') {
    return { kind: 'impossible', why: 'the chunk is not loaded — nothing can be read or placed here' };
  }

  /**
   * SUCCESS IS ONLY EVER DECIDED ON THE PAIR. Both halves being chests that face the right way is
   * exactly the state that fooled the previous verifier: `type` is the only property that says
   * whether the world joined them into one container, and it is set by the world, not by us.
   */
  if (
    seen.first.kind === 'chest' &&
    seen.second.kind === 'chest' &&
    seen.first.facing === wantFacing &&
    seen.second.facing === wantFacing &&
    seen.first.type === plan.first.type &&
    seen.second.type === plan.second.type
  ) {
    return { kind: 'done' };
  }

  // A non-chest has to come out first; nothing else can proceed around it.
  if (seen.first.kind === 'foreign') {
    return { kind: 'break', which: 'first', why: `a ${seen.first.name} is standing where the ${plan.first.type} half goes` };
  }
  if (seen.second.kind === 'foreign') {
    return { kind: 'break', which: 'second', why: `a ${seen.second.name} is standing where the ${plan.second.type} half goes` };
  }

  const firstAnchors = usableAnchor(seen.first, wantFacing);
  const secondAnchors = usableAnchor(seen.second, wantFacing);

  if (seen.first.kind === 'empty' && seen.second.kind === 'empty') {
    return {
      kind: 'place',
      which: 'first',
      against: 'reference',
      why: 'both halves are missing — the first goes in as a single, facing set by yaw',
    };
  }

  if (seen.first.kind === 'empty') {
    if (secondAnchors) {
      return {
        kind: 'place',
        which: 'first',
        against: 'partner',
        why: 'the second half is already a correctly-facing single — force-pair the first onto it',
      };
    }
    return {
      kind: 'break',
      which: 'second',
      why: `the second half cannot anchor a pair (${describeOccupant(seen.second)}, wanted a single facing ${wantFacing})`,
    };
  }

  if (seen.second.kind === 'empty') {
    if (firstAnchors) {
      return {
        kind: 'place',
        which: 'second',
        against: 'partner',
        why: 'the first half is a correctly-facing single — force-pair the second onto it',
      };
    }
    return {
      kind: 'break',
      which: 'first',
      why: `the first half cannot anchor a pair (${describeOccupant(seen.first)}, wanted a single facing ${wantFacing})`,
    };
  }

  /**
   * Both cells hold a chest and they are not the pair we asked for — the 0.53% failure the survey
   * found in the existing build. Breaking ONE of them is enough: removing a half resets the other to
   * single, which is precisely the anchor a force-pair needs. Which one to break is decided by which
   * one is already a usable anchor, so the common case costs one break and one place rather than two
   * of each.
   */
  if (firstAnchors) {
    return {
      kind: 'break',
      which: 'second',
      why: 'the halves did not pair — breaking the second so it can be force-paired onto the first',
    };
  }
  return {
    kind: 'break',
    which: 'first',
    why: `the halves did not pair and the first cannot anchor (${describeOccupant(seen.first)})`,
  };
}

export function describeOccupant(occupant: Occupant): string {
  switch (occupant.kind) {
    case 'empty':
      return 'empty';
    case 'chest':
      return `chest facing ${occupant.facing || '?'}, type ${occupant.type || '?'}`;
    case 'foreign':
      return occupant.name;
    case 'unknown':
      return 'not loaded';
  }
}
