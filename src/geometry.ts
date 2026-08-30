import { Vec3 } from 'vec3';

/**
 * Block-orientation math for chests and hoppers.
 *
 * This is the part that Musheor's Printer solves by brute force: it simulates
 * `Block.getPlacementState(ItemPlacementContext)` across every hit face x {0.25, 0.75} y-fraction x
 * 4 yaw directions x {-89, 0, +89} pitch, then keeps the first strategy whose resulting BlockState
 * matches the target. That search exists because Printer must handle *any* block from an arbitrary
 * schematic and cannot know the rules ahead of time.
 *
 * We only ever place two blocks, and their vanilla rules are short enough to encode directly — which
 * is both faster and exact, with no simulated client needed:
 *
 *   ChestBlock.getPlacementState:
 *       facing = ctx.getHorizontalPlayerFacing().getOpposite()
 *     -> orientation comes from the bot's YAW; the clicked face is irrelevant.
 *
 *   HopperBlock.getPlacementState:
 *       d = ctx.getSide().getOpposite()
 *       facing = (d.getAxis() == Y) ? DOWN : d
 *     -> orientation comes from the CLICKED FACE; yaw is irrelevant.
 *
 * The useful consequence for hoppers: since `faceVector` points from the reference block R to the
 * target T, `facing` always ends up pointing from T back at R. In other words, to make a hopper feed
 * into a container, click the face of that container which points at where the hopper will go.
 */

export type Horizontal = 'north' | 'south' | 'west' | 'east';
export type Facing = Horizontal | 'up' | 'down';

export const HORIZONTALS: readonly Horizontal[] = ['north', 'south', 'west', 'east'];

export const DIRECTION_VECTORS: Record<Facing, Vec3> = {
  north: new Vec3(0, 0, -1),
  south: new Vec3(0, 0, 1),
  west: new Vec3(-1, 0, 0),
  east: new Vec3(1, 0, 0),
  up: new Vec3(0, 1, 0),
  down: new Vec3(0, -1, 0),
};

export const OPPOSITE: Record<Facing, Facing> = {
  north: 'south',
  south: 'north',
  west: 'east',
  east: 'west',
  up: 'down',
  down: 'up',
};

export function vectorFor(facing: Facing): Vec3 {
  return DIRECTION_VECTORS[facing].clone();
}

export function isHorizontal(facing: Facing): facing is Horizontal {
  return facing !== 'up' && facing !== 'down';
}

/**
 * The mineflayer yaw (radians) that points the bot along `dir`.
 *
 * mineflayer derives yaw as `atan2(-dx, -dz)`, so 0 = north(-Z), pi/2 = west(-X), pi = south(+Z),
 * 3pi/2 = east(+X). This is offset by pi from the wire/vanilla yaw where 0 = south — do not mix them.
 */
export function yawLookingAt(dir: Horizontal): number {
  const v = DIRECTION_VECTORS[dir];
  // Normalised into [0, 2pi). atan2 returns (-pi, pi], and for south specifically it returns -pi
  // rather than +pi (the x argument is -0). Both point the same way, but leaving the sign alone
  // would let the Placer's "has the yaw changed?" cache see a phantom 2pi jump and re-send a look.
  return (Math.atan2(-v.x, -v.z) + 2 * Math.PI) % (2 * Math.PI);
}

/** Straight down, in mineflayer's pitch convention (negative = downward). */
export const PITCH_DOWN = -Math.PI / 2;
export const PITCH_LEVEL = 0;

/**
 * Yaw that makes a placed chest end up facing `facing`.
 * Chest facing is the opposite of the bot's look direction, so we look the other way.
 */
export function yawForChestFacing(facing: Horizontal): number {
  return yawLookingAt(OPPOSITE[facing] as Horizontal);
}

/** Which face of the reference block to click so a hopper ends up facing `facing`. */
export function clickedFaceForHopperFacing(facing: Facing): Facing {
  // faceVector = opposite(facing); the clicked face IS the faceVector direction.
  return OPPOSITE[facing];
}

/** What a hopper will actually face if we click `face` on the reference block. */
export function hopperFacingFromClickedFace(face: Facing): Facing {
  const opposite = OPPOSITE[face];
  return opposite === 'up' || opposite === 'down' ? 'down' : opposite;
}

// -------------------------------------------------------------------------------------------------
// Tower geometry
// -------------------------------------------------------------------------------------------------

export type StashBlock = 'chest' | 'hopper';

export interface PlacementSpec {
  /** World position the block goes at. Never logged — see logger.ts. */
  readonly pos: Vec3;
  readonly block: StashBlock;
  /** Required orientation. Undefined means "don't care" (any facing is acceptable). */
  readonly facing?: Facing;
  /** Layer index from the tower base, used for safe logging. */
  readonly layer: number;
  /** Footprint offset from the tower origin, used for safe logging. */
  readonly offsetX: number;
  readonly offsetZ: number;
}

export type PatternName = 'chest-column' | 'hopper-fed-column' | 'hopper-chain' | 'chest-slab';

export interface TowerSpec {
  readonly pattern: PatternName;
  /** Bottom-centre of the tower footprint. */
  readonly origin: Vec3;
  /**
   * Footprint size in blocks. Ignored (forced to 1x1) by the column patterns.
   * Bounded by interaction reach from the pillaring column — see `validateGeometry`, which computes
   * the real limit (2x2 at the default reach) and refuses anything it cannot finish.
   */
  readonly width: number;
  readonly depth: number;
  /** Number of vertical layers. */
  readonly height: number;
  /**
   * Let horizontally-adjacent chests merge into double chests. Doubles are usually what you want in
   * a stash: same slot count per block, but half the block entities, so materially less server load.
   * Set false to force singles — we then alternate facing on a checkerboard, which makes pairing
   * impossible because vanilla only merges chests that share a facing.
   */
  readonly doubleChests: boolean;
}

/** Chest facing for a slab cell. Uniform when doubles are wanted, checkerboard when they are not. */
function slabChestFacing(spec: TowerSpec, offsetX: number, offsetZ: number): Horizontal {
  if (spec.doubleChests) {
    return 'north';
  }
  return (offsetX + offsetZ) % 2 === 0 ? 'north' : 'east';
}

/**
 * Expand a TowerSpec into the ordered list of blocks to place.
 *
 * Order is bottom-up, then nearest-to-origin within a layer. Bottom-up matters: every placement
 * needs an existing adjacent block to click, and the layer below is the one guaranteed to be there.
 */
export function generatePlacements(spec: TowerSpec): PlacementSpec[] {
  const out: PlacementSpec[] = [];
  const isColumn = spec.pattern !== 'chest-slab';
  const width = isColumn ? 1 : Math.max(1, spec.width);
  const depth = isColumn ? 1 : Math.max(1, spec.depth);

  for (let layer = 0; layer < spec.height; layer += 1) {
    for (let ox = 0; ox < width; ox += 1) {
      for (let oz = 0; oz < depth; oz += 1) {
        const pos = spec.origin.offset(ox, layer, oz);
        const cell = { layer, offsetX: ox, offsetZ: oz } as const;

        switch (spec.pattern) {
          case 'chest-column':
            out.push({ pos, block: 'chest', facing: 'north', ...cell });
            break;

          case 'chest-slab':
            out.push({ pos, block: 'chest', facing: slabChestFacing(spec, ox, oz), ...cell });
            break;

          case 'hopper-fed-column':
            // Alternating chest / hopper. The hopper sits directly above a chest and faces down, so
            // anything dropped in the top of the stack cascades all the way to the bottom chest.
            if (layer % 2 === 0) {
              out.push({ pos, block: 'chest', facing: 'north', ...cell });
            } else {
              out.push({ pos, block: 'hopper', facing: 'down', ...cell });
            }
            break;

          case 'hopper-chain':
            // One chest at the base, everything above it a downward hopper column.
            if (layer === 0) {
              out.push({ pos, block: 'chest', facing: 'north', ...cell });
            } else {
              out.push({ pos, block: 'hopper', facing: 'down', ...cell });
            }
            break;
        }
      }
    }
  }

  return out;
}

/** Item name required for a spec's block. Same string in both directions for these two. */
export function itemNameFor(block: StashBlock): string {
  return block;
}

/** Total material bill for a tower, keyed by item name. */
export function materialBill(placements: readonly PlacementSpec[]): Map<string, number> {
  const bill = new Map<string, number>();
  for (const placement of placements) {
    const name = itemNameFor(placement.block);
    bill.set(name, (bill.get(name) ?? 0) + 1);
  }
  return bill;
}
