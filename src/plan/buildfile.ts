/**
 * The build file: which schematic, anchored where, at what orientation.
 *
 * PRIVACY: this is the one file in the project that holds a real world position. It lives under
 * `sites/`, which is gitignored, and the anchor NEVER leaves this module as a printable string.
 * `describe()` exists so callers have a safe thing to log; the raw anchor is only ever consumed as
 * arithmetic by the planner. The logger scrubs coordinate triples as a backstop, but relying on a
 * regex to catch a leak is not the same as never producing one.
 */
import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';

import type { Vec3i } from './litematic.js';

/** Clockwise about the vertical axis, viewed from above — the direction Litematica rotates. */
export type Rotation = 'none' | 'cw90' | 'cw180' | 'cw270';
export type Mirror = 'none' | 'front-back' | 'left-right';

const ROTATIONS: readonly Rotation[] = ['none', 'cw90', 'cw180', 'cw270'];
const MIRRORS: readonly Mirror[] = ['none', 'front-back', 'left-right'];

/**
 * Minecraft yaw 0 faces south, and Litematica's unrotated placement lines up with it. So an anchor
 * recorded "facing south" means no rotation, and each quarter turn clockwise (south -> west ->
 * north -> east) adds 90 degrees.
 *
 * This is only a DEFAULT. An explicit `rotation` in the build file always wins, because `facing`
 * records which way the operator happened to be looking, which is not necessarily the placement
 * rotation they set in the Litematica GUI.
 */
const FACING_ROTATION: Readonly<Record<string, Rotation>> = {
  south: 'none',
  west: 'cw90',
  north: 'cw180',
  east: 'cw270',
};

export interface BuildPlacement {
  readonly name: string;
  /** Absolute path to the .litematic, resolved relative to the build file. */
  readonly schematicPath: string;
  /** REAL WORLD POSITION. Never log this. Never format it into a message. */
  readonly anchor: Vec3i;
  readonly rotation: Rotation;
  readonly mirror: Mirror;
  /** What the operator wrote, kept only so `describe()` can echo it back for confirmation. */
  readonly facing: string | null;
  /**
   * REAL WORLD POSITION of the chest the fleet restocks from, or null if there is not one.
   * Same rule as the anchor: arithmetic only, never a string, never a log line.
   */
  readonly supplyChest: Vec3i | null;
  /**
   * REAL WORLD POSITION of the chest holding GEAR — totems, armour, food — or null if there is not
   * one. Kept separate from the material chest so a bot restocking chests never has to sift through
   * kit boxes, and so either can be moved without disturbing the other.
   */
  readonly gearChest: Vec3i | null;
  /**
   * REAL WORLD POSITION of the chest holding plain BUILDING BLOCKS (the quartz floor and ceiling),
   * or null. Separate from the material chest for the same reason gear is: the operator stocks
   * quartz shulkers independently, and the block pass must not drain the chest/hopper supply.
   */
  readonly blockChest: Vec3i | null;
  /**
   * REAL WORLD POSITION of the chest holding SEA LANTERNS, or null. Lanterns are a building block
   * like any other to the placer, but they come from their own box because they are not optional
   * decoration: 726 of the 40k schematic's 968 sit on layer 0, the same layer as the quartz floor,
   * which makes them the build's anti-spawn lighting. Placing them with the floor rather than after
   * it is what stops creepers turning up in an unlit half-finished stash (operator's call).
   */
  readonly lanternChest: Vec3i | null;
  /**
   * FURTHER chests stocking the same materials, for builds too big to serve from one corner.
   *
   * A stash grows away from its anchor, so a single chest set is only near the work at the start. On
   * the 10k the chests sit at the north-east corner while the build runs south and west: by the far
   * side every restock is a ~96 block round trip, past the range where walking succeeds, so each one
   * becomes a `/home` on a ten minute cooldown and the pass spends its time travelling. Listing a
   * second chest at the far corner halves the worst case. The supplier uses whichever is nearest at
   * the time, so order here does not matter and an empty list changes nothing.
   */
  readonly blockChestsExtra: readonly Vec3i[];
  readonly lanternChestsExtra: readonly Vec3i[];
}

interface RawBuildFile {
  name?: unknown;
  schematic?: unknown;
  anchor?: unknown;
  rotation?: unknown;
  mirror?: unknown;
  facing?: unknown;
  supplyChest?: unknown;
  gearChest?: unknown;
  blockChest?: unknown;
  lanternChest?: unknown;
  blockChestsExtra?: unknown;
  lanternChestsExtra?: unknown;
}

function readVec3i(raw: unknown, where: string): Vec3i {
  if (typeof raw !== 'object' || raw === null) {
    throw new Error(`${where} must be an object with numeric x, y and z`);
  }
  const rec = raw as Record<string, unknown>;
  const out: Record<string, number> = {};
  for (const axis of ['x', 'y', 'z'] as const) {
    const value = rec[axis];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new Error(`${where}.${axis} must be a finite number`);
    }
    out[axis] = Math.floor(value);
  }
  return { x: out['x'] as number, y: out['y'] as number, z: out['z'] as number };
}

export function loadBuildFile(path: string): BuildPlacement {
  const absolute = resolve(path);
  let parsed: RawBuildFile;
  try {
    parsed = JSON.parse(readFileSync(absolute, 'utf8')) as RawBuildFile;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`could not read build file at ${path}: ${detail}`);
  }

  if (typeof parsed.schematic !== 'string' || parsed.schematic.length === 0) {
    throw new Error('build file must name a "schematic" path');
  }
  const anchor = readVec3i(parsed.anchor, 'build file "anchor"');

  const facing = typeof parsed.facing === 'string' ? parsed.facing.trim().toLowerCase() : null;
  let rotation: Rotation;
  if (parsed.rotation === undefined || parsed.rotation === null) {
    if (facing === null) {
      throw new Error('build file must set either "rotation" or "facing"');
    }
    const derived = FACING_ROTATION[facing];
    if (!derived) {
      throw new Error(`build file "facing" must be one of ${Object.keys(FACING_ROTATION).join('|')}, got "${facing}"`);
    }
    rotation = derived;
  } else {
    if (typeof parsed.rotation !== 'string' || !ROTATIONS.includes(parsed.rotation as Rotation)) {
      throw new Error(`build file "rotation" must be one of ${ROTATIONS.join('|')}, got ${JSON.stringify(parsed.rotation)}`);
    }
    rotation = parsed.rotation as Rotation;
  }

  const rawMirror = parsed.mirror ?? 'none';
  if (typeof rawMirror !== 'string' || !MIRRORS.includes(rawMirror as Mirror)) {
    throw new Error(`build file "mirror" must be one of ${MIRRORS.join('|')}, got ${JSON.stringify(rawMirror)}`);
  }
  const mirror = rawMirror as Mirror;

  /**
   * Litematica's two mirror modes are named for the GUI, not for an axis, and which one flips X
   * versus Z has not been confirmed against a real placement. Guessing would silently build the
   * structure back-to-front, so an unconfirmed mirror is refused rather than assumed. Nothing in the
   * current build needs it.
   */
  if (mirror !== 'none') {
    throw new Error(
      `build file requests mirror "${mirror}", but the axis convention for Litematica's mirror modes ` +
        'has not been verified against a real placement — confirm it before enabling, or the build ' +
        'comes out reversed with nothing to indicate it',
    );
  }

  /**
   * Same reasoning for rotation. The maths in `rotateOffset` is not in doubt; what is unverified is
   * which point Litematica pivots about when the operator sets a rotation in the GUI. Pivoting about
   * the wrong point yields a correctly shaped structure in the wrong place — a failure that costs
   * hours of building before anyone notices, and that a single-block anchor check cannot catch,
   * since one block looks identical under every pivot.
   *
   * Rotation is refused until a rotated placement has been compared against the world. The current
   * build is unrotated, so this costs nothing today and removes a silent failure mode tomorrow.
   */
  if (rotation !== 'none') {
    throw new Error(
      `build file requests rotation "${rotation}"${facing ? ` (derived from facing "${facing}")` : ''}, but ` +
        "Litematica's rotation pivot has not been verified against a real placement. Either set " +
        '"rotation": "none" and re-save the schematic already oriented, or verify the pivot first by ' +
        'comparing several known blocks — not just the anchor, which looks the same under every pivot.',
    );
  }

  /**
   * SWAP THE SCHEMATIC WITHOUT EDITING THE SITE FILE.
   *
   * A site file is anchor and supply coordinates — the one place in this tree that holds real world
   * positions, which is why it is gitignored and never printed. Changing which geometry a site
   * builds is a completely different kind of decision, and it should not require opening that file
   * and rewriting it in place: an edit that goes wrong there does not swap a schematic, it loses the
   * anchor, and every pass afterwards refuses to start.
   *
   * With the path in an env var the swap is one variable on the loop script, reverting is unsetting
   * it, and the coordinates are never touched by either. Relative paths resolve against the site file
   * exactly as the field does, so the two are interchangeable.
   */
  const override = process.env['BUILD_SCHEMATIC'];
  const wanted = override !== undefined && override.length > 0 ? override : parsed.schematic;
  const schematicPath = isAbsolute(wanted) ? wanted : resolve(dirname(absolute), wanted);

  return {
    name: typeof parsed.name === 'string' && parsed.name.length > 0 ? parsed.name : 'unnamed-build',
    schematicPath,
    anchor,
    rotation,
    mirror,
    facing,
    supplyChest:
      parsed.supplyChest === undefined || parsed.supplyChest === null
        ? null
        : readVec3i(parsed.supplyChest, 'build file "supplyChest"'),
    gearChest:
      parsed.gearChest === undefined || parsed.gearChest === null
        ? null
        : readVec3i(parsed.gearChest, 'build file "gearChest"'),
    blockChest:
      parsed.blockChest === undefined || parsed.blockChest === null
        ? null
        : readVec3i(parsed.blockChest, 'build file "blockChest"'),
    lanternChest:
      parsed.lanternChest === undefined || parsed.lanternChest === null
        ? null
        : readVec3i(parsed.lanternChest, 'build file "lanternChest"'),
    blockChestsExtra: readVec3iList(parsed.blockChestsExtra, 'build file "blockChestsExtra"'),
    lanternChestsExtra: readVec3iList(parsed.lanternChestsExtra, 'build file "lanternChestsExtra"'),
  };
}

/** An optional list of positions. Absent or null means none; anything else must be a proper array. */
function readVec3iList(value: unknown, label: string): Vec3i[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(`${label} must be a list of {x,y,z} positions`);
  return value.map((entry, i) => readVec3i(entry, `${label}[${i}]`));
}

/** A loggable summary. Deliberately says nothing about where the build is. */
export function describe(placement: BuildPlacement): string {
  const orientation =
    placement.facing === null
      ? `rotation ${placement.rotation}`
      : `rotation ${placement.rotation} (from facing ${placement.facing})`;
  const supply = placement.supplyChest === null ? 'no supply chest configured' : 'supply chest configured';
  return `build "${placement.name}" — ${orientation}, anchor loaded but not shown, ${supply}`;
}

/* -------------------------------------------------------------------------- */
/* Orientation                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * The bounding box after rotation. A quarter turn swaps the horizontal extents; Y never changes.
 */
export function rotatedSize(size: Vec3i, rotation: Rotation): Vec3i {
  if (rotation === 'cw90' || rotation === 'cw270') {
    return { x: size.z, y: size.y, z: size.x };
  }
  return size;
}

/**
 * Rotate an OFFSET clockwise about the vertical axis through the origin.
 *
 * In Minecraft +X is east and +Z is south, and the compass runs north -> east -> south -> west
 * clockwise. A clockwise quarter turn therefore sends the vector pointing north (0,-1) to the one
 * pointing east (1,0), which in (x,z) terms is (x,z) -> (-z,x).
 *
 * This rotates about the origin and nothing else — no bounding box, no re-centring. That matters:
 * a box-normalised rotation and an origin rotation differ by a translation, and mixing the two is
 * how a build ends up correctly shaped and in the wrong place. Anything needing non-negative local
 * coordinates should rotate the box corners with this and subtract the minimum itself.
 */
export function rotateOffset(rotation: Rotation, x: number, y: number, z: number): Vec3i {
  switch (rotation) {
    case 'none':
      return { x, y, z };
    case 'cw90':
      return { x: -z, y, z: x };
    case 'cw180':
      return { x: -x, y, z: -z };
    case 'cw270':
      return { x: z, y, z: -x };
  }
}

/**
 * Schematic-local position -> world position.
 *
 * REAL COORDINATES COME OUT OF HERE. The result feeds block placement arithmetic and must not be
 * logged, formatted into an error message, or written anywhere outside the gitignored tree.
 *
 * The region's own offset is applied before the rotation, so a multi-region schematic keeps its
 * regions in the right places relative to one another rather than each rotating about itself.
 */
export function toWorld(placement: BuildPlacement, regionMin: Vec3i, x: number, y: number, z: number): Vec3i {
  const rotated = rotateOffset(placement.rotation, regionMin.x + x, regionMin.y + y, regionMin.z + z);
  return {
    x: placement.anchor.x + rotated.x,
    y: placement.anchor.y + rotated.y,
    z: placement.anchor.z + rotated.z,
  };
}
