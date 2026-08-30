/**
 * Hopper placement geometry.
 *
 * A hopper's spout is decided entirely by which face you click, and vanilla is short enough to quote:
 *
 *     public BlockState getStateForPlacement(BlockPlaceContext context) {
 *       Direction direction = context.getClickedFace().getOpposite();
 *       return this.defaultBlockState()
 *         .setValue(FACING, direction.getAxis() == Direction.Axis.Y ? Direction.DOWN : direction)
 *         .setValue(ENABLED, true);
 *     }
 *
 * So the hopper points back at whatever you clicked, and any vertical answer collapses to DOWN —
 * there is no such thing as a hopper facing up. Everything below follows from those two lines.
 *
 * WHY THIS IS EASIER THAN IT LOOKED. The standing assumption was that a hopper's target has to exist
 * before the hopper does, which would have forced the hopper pass to interleave with the chest pass
 * bank by bank. It does not: FACING is a blockstate decided at placement time from the clicked face,
 * and a hopper pointing at empty air is perfectly legal — it simply starts pushing when a container
 * appears. Combined with air placement (see airplace.ts), which needs no neighbour at all, hoppers
 * can go in at any time in any order.
 *
 * There are 15,044 of them in this build and they are, geometrically, the simplest thing in it: one
 * block, one property, no pairing, no partner, nothing to get silently wrong twice over.
 */

export type HopperFacing = 'down' | 'north' | 'south' | 'east' | 'west';

const OPPOSITE: Readonly<Record<string, string>> = {
  north: 'south',
  south: 'north',
  east: 'west',
  west: 'east',
  up: 'down',
  down: 'up',
};

export const HOPPER_FACINGS: readonly HopperFacing[] = ['down', 'north', 'south', 'east', 'west'];

export function isHopperFacing(value: string): value is HopperFacing {
  return (HOPPER_FACINGS as readonly string[]).includes(value);
}

/**
 * The face to name so the hopper comes out pointing `facing`.
 *
 * Invert the vanilla rule: FACING is the opposite of the clicked face, so the clicked face is the
 * opposite of the wanted facing. `down` is the special case — it is what the Y axis collapses to, so
 * either vertical face produces it, and `up` is chosen because clicking the top of the block below is
 * what a player does.
 */
export function faceForHopperFacing(facing: HopperFacing): string {
  return facing === 'down' ? 'up' : (OPPOSITE[facing] as string);
}

/**
 * What a hopper placed against `face` will actually come out as.
 *
 * The forward direction of the same rule, kept separate so the two can be checked against each other
 * rather than one being assumed from the other.
 */
export function hopperFacingFromFace(face: string): HopperFacing {
  const opposite = OPPOSITE[face];
  if (opposite === undefined) throw new Error(`not a block face: ${face}`);
  if (opposite === 'up' || opposite === 'down') return 'down';
  return opposite as HopperFacing;
}

/** Is the world's hopper the one the schematic asked for? */
export function hopperMatches(planned: HopperFacing, observed: { name: string; facing?: string }): boolean {
  return observed.name === 'hopper' && observed.facing === planned;
}
