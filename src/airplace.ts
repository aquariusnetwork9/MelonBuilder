/**
 * Placing a block with nothing to click on.
 *
 * Ordinary placement is a right-click on an EXISTING block: you name a neighbour and a face, and the
 * server puts your block in the cell on the other side of that face. It follows that you cannot place
 * anything that has no neighbour — which on this site is most of the outstanding work. A recent pass
 * gave up on 412 pairs in 500 for exactly this reason, reported as "nothing underneath to build
 * against". Those are not unreachable and not mis-planned; there is simply no block adjacent to them
 * yet, and in a stash of floating chest banks there often never will be.
 *
 * 6b6t accepts a placement addressed to an EMPTY cell (the operator confirms it, and Printer's
 * AirPlaceSwap is built on it). Vanilla is what makes this work rather than a quirk:
 *
 *     BlockPlaceContext(UseOnContext context) {
 *       this.replaceClicked = level.getBlockState(context.getClickedPos()).canBeReplaced(this);
 *     }
 *     public BlockPos getClickedPos() {
 *       return this.replaceClicked ? super.getClickedPos() : this.relativePos;
 *     }
 *
 * Click a SOLID neighbour N on face F and `replaceClicked` is false, so the block lands at
 * `N.relative(F)` — the target T. Address the packet at T itself, which is air and therefore
 * replaceable, and `replaceClicked` is true, so the block lands at T. BOTH ROUTES RESOLVE TO T. Air
 * placement is not a trick played on the server; it is the same code path reached with a different
 * argument.
 *
 * WHY THIS DOES NOT ENDANGER THE DOUBLE CHESTS. Everything about pairing hangs on one line of
 * ChestBlock.getStateForPlacement:
 *
 *     Direction direction2 = this.candidatePartnerFacing(context, direction1.getOpposite());
 *     // ...which reads getClickedPos().relative(direction)
 *
 * Since `getClickedPos()` is T under both routes, the partner examined is `T.relative(direction1
 * .getOpposite())` under both routes. In a normal placement direction1 is the face of N pointing at
 * T, so the partner is N. In an air placement direction1 is whatever we send, so the partner is
 * whichever neighbour we choose to name. The vanilla rule in `plan/chests.ts` is untouched, and the
 * face it already computes is the face to send. Same rule, same arithmetic, same 208 assertions.
 *
 * The corollary is the safety property this module leans on: the force-pair branch is guarded by
 * `direction1.getAxis().isHorizontal()`, so a VERTICAL face cannot pair with anything, whatever the
 * neighbours are and whether or not the bot is sneaking. That is what makes an air-placed single
 * safe to put down next to existing chests.
 */
import { Vec3 } from 'vec3';

/**
 * Vanilla's Direction ordinals, which are what the wire carries. Not guessed — this is the order in
 * Direction.values(): DOWN, UP, NORTH, SOUTH, WEST, EAST.
 */
export const DIRECTION_ID: Readonly<Record<string, number>> = {
  down: 0,
  up: 1,
  north: 2,
  south: 3,
  west: 4,
  east: 5,
};

export const DIRECTION_VECTOR: Readonly<Record<string, { x: number; y: number; z: number }>> = {
  down: { x: 0, y: -1, z: 0 },
  up: { x: 0, y: 1, z: 0 },
  north: { x: 0, y: 0, z: -1 },
  south: { x: 0, y: 0, z: 1 },
  west: { x: -1, y: 0, z: 0 },
  east: { x: 1, y: 0, z: 0 },
};

/** True for the four faces that can trigger a chest force-pair. Vertical faces never can. */
export function isHorizontalFace(face: string): boolean {
  return face === 'north' || face === 'south' || face === 'west' || face === 'east';
}

/**
 * The face to name so that `partner` is the cell vanilla inspects for a force-pair.
 *
 * `candidatePartnerFacing` reads `T.relative(direction.getOpposite())`, so naming the direction that
 * points FROM the partner TO the target makes the partner the candidate — which is exactly what
 * clicking the partner's face does in an ordinary placement.
 */
export function faceFromPartnerToTarget(target: Vec3, partner: Vec3): string | null {
  const dx = target.x - partner.x;
  const dy = target.y - partner.y;
  const dz = target.z - partner.z;
  if (Math.abs(dx) + Math.abs(dy) + Math.abs(dz) !== 1) return null;
  if (dx === 1) return 'east';
  if (dx === -1) return 'west';
  if (dz === 1) return 'south';
  if (dz === -1) return 'north';
  if (dy === 1) return 'up';
  return 'down';
}

export interface AirPlaceFields {
  readonly location: { x: number; y: number; z: number };
  readonly direction: number;
  readonly hand: number;
  readonly cursorX: number;
  readonly cursorY: number;
  readonly cursorZ: number;
  readonly insideBlock: boolean;
  readonly sequence: number;
}

/**
 * Build the packet. Pure, so the addressing can be proved offline — the difference between
 * addressing T and addressing a neighbour of T is one cell, and getting it wrong puts 18,816 chests
 * one block out with every individual placement looking perfectly successful.
 *
 * The cursor sits at the centre of the face named, which is what a client aiming at that face would
 * send. Chests ignore it, but a plausible cursor costs nothing and an implausible one is exactly the
 * sort of thing an anticheat looks at.
 */
export function airPlaceFields(target: Vec3, face: string, sequence = 0): AirPlaceFields {
  const id = DIRECTION_ID[face];
  if (id === undefined) throw new Error(`not a block face: ${face}`);
  const normal = DIRECTION_VECTOR[face] as { x: number; y: number; z: number };

  return {
    location: { x: target.x, y: target.y, z: target.z },
    direction: id,
    hand: 0,
    cursorX: 0.5 + normal.x * 0.5,
    cursorY: 0.5 + normal.y * 0.5,
    cursorZ: 0.5 + normal.z * 0.5,
    insideBlock: false,
    sequence,
  };
}

/**
 * A face that is guaranteed to produce a SINGLE chest.
 *
 * Vertical, because the force-pair branch is gated on a horizontal face. Down rather than up so the
 * cursor sits on the underside, matching how a player placing into empty air below their aim would
 * actually click.
 */
export const SINGLE_SAFE_FACE = 'down';
