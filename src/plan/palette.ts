/**
 * Palette resolution: a 1.21.4 schematic entry -> something a 1.20.1 bot can actually place.
 *
 * Pure and offline. Touches prismarine-registry (which is minecraft-data plus two dimension-codec
 * helpers) and nothing else — no mineflayer, no prismarine-block, no network.
 *
 * TWO RULES DRIVE EVERY DECISION HERE.
 *
 * RULE 1 — NEVER COMPUTE A BLOCK STATE ID.
 *
 * It is tempting to resolve a palette entry to a numeric state id and compare that after placement.
 * Do not. prismarine-block's `fromProperties` is unchecked index arithmetic over the state table:
 * give it a property value the block does not have and `indexOf` returns -1, the fold goes negative,
 * and the result lands inside some OTHER block's id range. Verified on this machine against the
 * installed registry: `fromProperties(chest.id, {facing:'up', type:'single', waterlogged:'false'})`
 * returns state 2949, whose block is `oak_stairs`. It does not throw. Omitting a property is just as
 * bad — leaving out `waterlogged` selects index 0, which for a boolean is `true`, so the "default"
 * chest you get is the waterlogged one (2954, not 2955).
 *
 * State ids are also not portable across versions: chest starts at 2954 in 1.20.1 and 3009 in
 * 1.21.4. So this module carries names and property strings, and validates every value against the
 * target registry's own state table. Nothing downstream needs more than that.
 *
 * RULE 2 — NEVER FALL BACK TO AIR.
 *
 * An unresolvable palette entry is a rejection that stops the plan, not a hole quietly left in the
 * build. Resolution accumulates every problem and reports them together, so one run tells the
 * operator everything wrong with the schematic. Failing before the bot logs in costs nothing;
 * failing forty thousand blocks into a slow anarchy build costs the build.
 */
import { createRequire } from 'node:module';

import { isAir, type PaletteEntry } from './litematic.js';

const require = createRequire(import.meta.url);

/* -------------------------------------------------------------------------- */
/* The slice of the registry we use                                            */
/* -------------------------------------------------------------------------- */

interface RegistryState {
  readonly name: string;
  readonly type: 'enum' | 'bool' | 'int';
  readonly num_values: number;
  readonly values?: readonly string[];
}
interface RegistryBlock {
  readonly id: number;
  readonly name: string;
  readonly states?: readonly RegistryState[];
}
interface Registry {
  readonly blocksByName: Record<string, RegistryBlock | undefined>;
  readonly itemsByName: Record<string, { id: number; name: string; stackSize?: number } | undefined>;
  readonly version: { dataVersion?: number };
}

const registryCache = new Map<string, Registry>();

function registryFor(version: string): Registry {
  const cached = registryCache.get(version);
  if (cached) {
    return cached;
  }
  const load = require('prismarine-registry') as (v: string) => Registry;
  const registry = load(version);
  if (!registry?.blocksByName) {
    throw new Error(`prismarine-registry could not load Minecraft ${version}`);
  }
  registryCache.set(version, registry);
  return registry;
}

/** The bot's pinned protocol. Every palette entry must be representable here or it cannot be built. */
export const TARGET_VERSION = '1.20.1';
/** The version the operator's schematic was authored at — used only to explain rejections. */
export const AUTHORED_VERSION = '1.21.4';

/* -------------------------------------------------------------------------- */
/* Renames                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Blocks renamed between the authored version and the target.
 *
 * Verified by diffing the two installed registries rather than recalled: of 1095 block identifiers
 * in 1.21.4 and 1003 in 1.20.1, exactly one 1.20.1 name has no 1.21.4 counterpart — `grass`, which
 * became `short_grass` in 1.20.3. Everything else in the gap is a genuinely new block that simply
 * cannot exist under the pin. A one-line table beats a heuristic here.
 */
const RENAMES: Readonly<Record<string, string>> = {
  short_grass: 'grass',
};

/* -------------------------------------------------------------------------- */
/* Placing items                                                               */
/* -------------------------------------------------------------------------- */

/**
 * Blocks placed by an item that does NOT share their name.
 *
 * Name identity covers 856 of 1003 blocks in 1.20.1, and the exceptions are not exotic — a real
 * stash schematic hit two of them immediately. Falling back to name identity alone would reject
 * water and every wall sign, which are ordinary things to draw.
 *
 * Two families matter:
 *
 *  - FLUIDS are placed from a bucket, and the bucket empties on use. That is a different placement
 *    path from a block (use-item against a face, not place-block), which the planner must handle.
 *  - WALL VARIANTS are not separate items at all. You hold the ordinary item and click a vertical
 *    face; the server decides you meant the wall form. So `oak_wall_sign` is placed with `oak_sign`,
 *    and its `facing` comes from the clicked face — which is why the facing table already routes the
 *    whole wall family through `clicked-face`.
 */
const PLACING_ITEM_EXACT: Readonly<Record<string, string>> = {
  water: 'water_bucket',
  lava: 'lava_bucket',
  powder_snow: 'powder_snow_bucket',
  redstone_wire: 'redstone',
  tripwire: 'string',
  cocoa: 'cocoa_beans',
  wheat: 'wheat_seeds',
  carrots: 'carrot',
  potatoes: 'potato',
  beetroots: 'beetroot_seeds',
  melon_stem: 'melon_seeds',
  pumpkin_stem: 'pumpkin_seeds',
  sweet_berry_bush: 'sweet_berries',
  bamboo_sapling: 'bamboo',
  // Needs an exact entry: unlike `soul_wall_torch` and `redstone_wall_torch`, this one has no
  // material prefix, so the `_wall_torch` suffix rule cannot match it.
  wall_torch: 'torch',
};

/** Suffix rewrites, tried in order. Longest and most specific first. */
const PLACING_ITEM_SUFFIX: readonly (readonly [string, string])[] = [
  ['_wall_hanging_sign', '_hanging_sign'],
  ['_wall_sign', '_sign'],
  ['_wall_banner', '_banner'],
  ['_wall_head', '_head'],
  ['_wall_skull', '_skull'],
  ['_wall_fan', '_fan'],
  ['_wall_torch', '_torch'],
];

/** The block name -> the item name that places it. Does not check the item exists. */
export function placingItemNameFor(blockName: string): string {
  const exact = PLACING_ITEM_EXACT[blockName];
  if (exact) {
    return exact;
  }
  for (const [suffix, replacement] of PLACING_ITEM_SUFFIX) {
    if (blockName.endsWith(suffix)) {
      return blockName.slice(0, -suffix.length) + replacement;
    }
  }
  return blockName;
}

/** Fluids whose flowing levels are produced by the server from a source block. */
const FLUIDS = new Set(['water', 'lava']);

/* -------------------------------------------------------------------------- */
/* Property classification                                                     */
/* -------------------------------------------------------------------------- */

export type PropertyClass = 'significant' | 'derived' | 'contextual';

/**
 * SERVER-DERIVED. The bot cannot set these and must never compare them after placing — a mismatch
 * here is normal, not a failure. Redstone state, neighbour-driven connections, growth, and the
 * physics-driven flags all live here.
 */
const DERIVED = new Set([
  'enabled',
  'powered',
  'triggered',
  'locked',
  'power',
  'distance',
  'snowy',
  'occupied',
  'instrument',
  'note',
  'lit',
  'open',
  'signal_fire',
  'age',
  'level',
  'bottom',
  'attached',
  'in_wall',
  'persistent',
  // Not player-settable: it follows from whether the target cell already held water. Since
  // `waterlogged=true` is rejected outright below as unreachable, the only value that survives to
  // here is `false`, which the server produces on its own.
  'waterlogged',
  'has_bottle_0',
  'has_bottle_1',
  'has_bottle_2',
  'has_record',
  'has_book',
  'eye',
  'conditional',
  'inverted',
  'disarmed',
  'unstable',
  'extended',
  'short',
  'charges',
  'berries',
  'tilt',
  'sculk_sensor_phase',
  'bloom',
  'can_summon',
  'shrieking',
  'thickness',
  'vertical_direction',
  'crafting',
  'orientation',
  'ominous',
  'trial_spawner_state',
  'vault_state',
]);

/**
 * NEIGHBOUR- OR ORDER-DEPENDENT. These are reachable, but only by controlling placement order or
 * technique, so they are neither "just set it" nor "ignore it". They are surfaced separately
 * precisely so the planner cannot quietly treat them as derived and build the wrong shape.
 */
const CONTEXTUAL = new Set([
  'shape', // stairs and rails, from neighbours
  'north',
  'south',
  'east',
  'west',
  'up',
  'down', // fences, walls, panes, redstone, chorus
  'part', // bed head/foot: one placement makes both
  'hinge', // door hinge side, from the click position and neighbours
  'layers', // snow: N placements
]);

/**
 * Which player input drives `facing` for this block. There is no general rule — arity does not tell
 * you: of the four-value `facing` blocks in 1.20.1, a chest takes it from yaw while a ladder takes
 * it from the clicked face. So this is an explicit table, and a block carrying `facing` that is not
 * in it is REJECTED rather than guessed at. Guessing yields a structure that is built, complete, and
 * facing the wrong way.
 */
export type FacingStrategy =
  /** Horizontal, faces back toward the placer. Chests, furnaces, most "front" blocks. */
  | 'yaw-opposite'
  /** Horizontal, points away from the placer. Stairs, doors. */
  | 'yaw-direct'
  /** Six-way, opposite the look vector — needs pitch as well as yaw. Barrels, droppers, pistons. */
  | 'look-opposite'
  /** Whichever face was clicked. Shulker boxes, ladders, wall-mounted blocks. */
  | 'clicked-face'
  /** Hopper: opposite the clicked face, except that "up" collapses to "down". */
  | 'hopper';

const FACING_EXACT: Readonly<Record<string, FacingStrategy>> = {
  chest: 'yaw-opposite',
  trapped_chest: 'yaw-opposite',
  ender_chest: 'yaw-opposite',
  furnace: 'yaw-opposite',
  blast_furnace: 'yaw-opposite',
  smoker: 'yaw-opposite',
  loom: 'yaw-opposite',
  lectern: 'yaw-opposite',
  stonecutter: 'yaw-opposite',
  beehive: 'yaw-opposite',
  bee_nest: 'yaw-opposite',
  campfire: 'yaw-opposite',
  soul_campfire: 'yaw-opposite',
  carved_pumpkin: 'yaw-opposite',
  jack_o_lantern: 'yaw-opposite',

  barrel: 'look-opposite',
  dispenser: 'look-opposite',
  dropper: 'look-opposite',
  piston: 'look-opposite',
  sticky_piston: 'look-opposite',

  hopper: 'hopper',

  ladder: 'clicked-face',
  wall_torch: 'clicked-face',
  soul_wall_torch: 'clicked-face',
  redstone_wall_torch: 'clicked-face',
  tripwire_hook: 'clicked-face',
  shulker_box: 'clicked-face',
};

/** Family rules, checked after the exact table. Ordered longest-suffix-first where they overlap. */
const FACING_SUFFIX: readonly (readonly [string, FacingStrategy])[] = [
  ['_shulker_box', 'clicked-face'],
  ['_wall_sign', 'clicked-face'],
  ['_wall_hanging_sign', 'clicked-face'],
  ['_wall_banner', 'clicked-face'],
  ['_wall_head', 'clicked-face'],
  ['_wall_skull', 'clicked-face'],
  ['_wall_fan', 'clicked-face'],
  ['_stairs', 'yaw-direct'],
  ['_door', 'yaw-direct'],
  ['_trapdoor', 'yaw-direct'],
  ['_bed', 'yaw-direct'],
  ['_glazed_terracotta', 'yaw-opposite'],
  ['_button', 'yaw-opposite'],
];

export function facingStrategyFor(blockName: string): FacingStrategy | null {
  const exact = FACING_EXACT[blockName];
  if (exact) {
    return exact;
  }
  for (const [suffix, strategy] of FACING_SUFFIX) {
    if (blockName.endsWith(suffix)) {
      return strategy;
    }
  }
  return null;
}

function classifyProperty(blockName: string, key: string): PropertyClass {
  if (DERIVED.has(key)) {
    return 'derived';
  }
  if (CONTEXTUAL.has(key)) {
    return 'contextual';
  }
  // A chest's `type` decides single vs double, which is steerable through sneak state, clicked face
  // and placement order — a real planning decision, not something the server just hands back.
  if (key === 'type') {
    return blockName.endsWith('_slab') || blockName === 'slab' ? 'significant' : 'contextual';
  }
  return 'significant';
}

/* -------------------------------------------------------------------------- */
/* Results                                                                     */
/* -------------------------------------------------------------------------- */

export interface ResolvedBlock {
  /** Exactly as the schematic stored it, namespace included. */
  readonly schematicName: string;
  /** Un-namespaced name in the TARGET registry, after renames. */
  readonly blockName: string;
  /** Item used to place it. */
  readonly itemName: string;
  /** ITEM id, never the block id — the two spaces differ (chest is block 177, item 277). */
  readonly itemId: number;
  /**
   * How many fit in a slot. NOT always 64: signs stack to 16 and buckets not at all, so a bill that
   * assumes 64 understates a sign run fourfold and makes 392 water buckets look like seven stacks
   * when they are 392 occupied slots — more than five double chests of inventory.
   */
  readonly stackSize: number;
  readonly significantProps: Readonly<Record<string, string>>;
  readonly derivedProps: Readonly<Record<string, string>>;
  readonly contextualProps: Readonly<Record<string, string>>;
  /** Set when the block carries `facing`; null otherwise. */
  readonly facingStrategy: FacingStrategy | null;
  readonly warnings: readonly string[];
}

export interface PaletteRejection {
  readonly paletteIndex: number;
  readonly schematicName: string;
  readonly reason:
    | 'not-vanilla'
    | 'block-missing-in-target'
    | 'no-placing-item'
    | 'unknown-property-value'
    | 'unreachable-state'
    | 'unknown-facing-strategy';
  readonly detail: string;
}

/** A palette entry that is legitimately not placed, as opposed to one that could not be resolved. */
export interface PaletteSkip {
  readonly paletteIndex: number;
  readonly schematicName: string;
  readonly reason: 'air' | 'flowing-fluid';
  readonly detail: string;
}

export interface ResolvedPalette {
  /** Index-parallel to the region palette. `null` means nothing to place — see `skipped` for why. */
  readonly entries: readonly (ResolvedBlock | null)[];
  readonly rejections: readonly PaletteRejection[];
  /**
   * Entries deliberately not placed. Recorded rather than silently dropped, so the planner can tell
   * "this cell should be empty" from "this cell fills itself" when it verifies the finished build.
   */
  readonly skipped: readonly PaletteSkip[];
  readonly warnings: readonly string[];
}

export interface ResolveOptions {
  readonly targetVersion?: string;
  readonly authoredVersion?: string;
}

/* -------------------------------------------------------------------------- */
/* Resolution                                                                  */
/* -------------------------------------------------------------------------- */

function resolveOne(
  entry: PaletteEntry,
  paletteIndex: number,
  target: Registry,
  authored: Registry | null,
  rejections: PaletteRejection[],
  skipped: PaletteSkip[],
): ResolvedBlock | null {
  const reject = (reason: PaletteRejection['reason'], detail: string): null => {
    rejections.push({ paletteIndex, schematicName: entry.name, reason, detail });
    return null;
  };
  const skip = (reason: PaletteSkip['reason'], detail: string): null => {
    skipped.push({ paletteIndex, schematicName: entry.name, reason, detail });
    return null;
  };

  if (isAir(entry)) {
    return skip('air', 'air');
  }

  const colon = entry.name.indexOf(':');
  const namespace = colon === -1 ? 'minecraft' : entry.name.slice(0, colon);
  const bare = colon === -1 ? entry.name : entry.name.slice(colon + 1);
  if (namespace !== 'minecraft') {
    return reject('not-vanilla', `"${namespace}" is a modded namespace and cannot be placed by a vanilla bot`);
  }

  const blockName = RENAMES[bare] ?? bare;

  /**
   * Flowing fluid is not built, it happens.
   *
   * `level` 0 is a source block; 1-7 are the horizontal spread the server computes from that source,
   * and 8+ are falling. Placing those would be both impossible and pointless — the bot would empty a
   * bucket into a cell the source is already filling, and fight the fluid tick forever.
   *
   * The real schematic makes this concrete: 392 source blocks produce 1736 flowing ones. Treating
   * all 2128 as work would have quadrupled the water budget and never converged.
   */
  if (FLUIDS.has(blockName)) {
    const level = entry.properties['level'] ?? '0';
    if (level !== '0') {
      return skip(
        'flowing-fluid',
        `${blockName} at level ${level} is flow produced by a source block, not something to place`,
      );
    }
  }

  const block = target.blocksByName[blockName];
  if (!block) {
    const existsUpstream = authored?.blocksByName[bare] !== undefined;
    return reject(
      'block-missing-in-target',
      existsUpstream
        ? `exists in ${AUTHORED_VERSION} but not in ${TARGET_VERSION}, and the protocol pin cannot change`
        : `not a block in ${TARGET_VERSION}`,
    );
  }

  /**
   * The placing item. Usually the block's own name, with an explicit table for the families where
   * it is not — fluids come from buckets, wall variants from the ordinary item.
   *
   * NOT `block.drops`, which is loot: ender_chest drops obsidian (item 268) but is placed with item
   * 359. Sourcing the item from drops sends the bot to place the wrong block and never notice.
   */
  const itemName = placingItemNameFor(blockName);
  const item = target.itemsByName[itemName];
  if (!item) {
    return reject(
      'no-placing-item',
      itemName === blockName
        ? `no item named ${blockName} exists, so nothing can place it`
        : `${blockName} would be placed with ${itemName}, which does not exist in ${TARGET_VERSION}`,
    );
  }

  const states = block.states ?? [];
  const byKey = new Map(states.map((s) => [s.name, s]));

  const significantProps: Record<string, string> = {};
  const derivedProps: Record<string, string> = {};
  const contextualProps: Record<string, string> = {};
  const warnings: string[] = [];

  for (const [key, value] of Object.entries(entry.properties)) {
    const state = byKey.get(key);
    if (!state) {
      // An unknown KEY is survivable: the target simply does not model this property, so there is
      // nothing to plan and nothing to verify. Only 15 blocks changed property signature across the
      // gap and none is a stash block, so this should be rare enough to be worth reading.
      warnings.push(`${blockName} has no property "${key}" in ${TARGET_VERSION} — ignoring it`);
      continue;
    }

    // An unknown VALUE is not survivable. It means the two versions disagree about what this
    // property can be, and acting on it would place something other than what was drawn.
    /**
     * Membership in the registry's own `values` list, for int properties as much as enums.
     *
     * Integer ranges do NOT all start at zero — leaves' `distance` runs 1..7 and snow's `layers`
     * runs 1..8 — so treating an int as `0 <= n < num_values` rejects the topmost legal value and
     * accepts an illegal zero. minecraft-data ships an explicit `values` array for every int
     * property in 1.20.1, so there is no reason to reconstruct the range at all.
     */
    const legal =
      state.type === 'bool'
        ? value === 'true' || value === 'false'
        : state.values
          ? state.values.includes(value)
          : Number.isInteger(Number(value)) && Number(value) >= 0 && Number(value) < state.num_values;
    if (!legal) {
      const allowed = state.type === 'bool' ? 'true|false' : (state.values ?? []).join('|') || `0..${state.num_values - 1}`;
      return reject('unknown-property-value', `${blockName}.${key}="${value}" is not one of ${allowed} in ${TARGET_VERSION}`);
    }

    const klass = classifyProperty(blockName, key);
    if (klass === 'derived') {
      derivedProps[key] = value;
    } else if (klass === 'contextual') {
      contextualProps[key] = value;
    } else {
      significantProps[key] = value;
    }
  }

  /**
   * States no sequence of placements can reach.
   *
   * `waterlogged=true` requires the target cell to already contain water; the builder has no
   * water-placement step, so it would retry forever. `persistent=false` on leaves is what naturally
   * grown leaves have — the server forces `persistent=true` on anything a player places.
   *
   * Both are caught here, before the bot logs in, rather than burning the whole build budget on
   * blocks that can never verify.
   */
  if (entry.properties['waterlogged'] === 'true') {
    return reject(
      'unreachable-state',
      `${blockName} is waterlogged, which requires water already in the cell — the builder cannot place water`,
    );
  }
  if (blockName.endsWith('_leaves') && entry.properties['persistent'] === 'false') {
    return reject('unreachable-state', `${blockName} is non-persistent, which only naturally grown leaves are`);
  }

  let facingStrategy: FacingStrategy | null = null;
  if (byKey.has('facing')) {
    facingStrategy = facingStrategyFor(blockName);
    if (facingStrategy === null) {
      return reject(
        'unknown-facing-strategy',
        `${blockName} has a "facing" property but no orientation strategy is defined for it — add one ` +
          'to FACING_EXACT or FACING_SUFFIX in palette.ts rather than letting it be placed at a guess',
      );
    }
  }

  return {
    schematicName: entry.name,
    blockName,
    itemName,
    itemId: item.id,
    stackSize: item.stackSize ?? 64,
    significantProps,
    derivedProps,
    contextualProps,
    facingStrategy,
    warnings,
  };
}

/**
 * Resolve a whole palette.
 *
 * Never throws on a bad entry — it accumulates. The caller hard-fails at plan time if `rejections`
 * is non-empty, having printed all of them, so one run tells the operator everything that is wrong
 * with the schematic instead of one thing per attempt.
 */
export function resolvePalette(palette: readonly PaletteEntry[], opts: ResolveOptions = {}): ResolvedPalette {
  const target = registryFor(opts.targetVersion ?? TARGET_VERSION);
  let authored: Registry | null = null;
  try {
    authored = registryFor(opts.authoredVersion ?? AUTHORED_VERSION);
  } catch {
    // Only used to make rejection messages more useful. Not having it is not a failure.
    authored = null;
  }

  const rejections: PaletteRejection[] = [];
  const skipped: PaletteSkip[] = [];
  const entries = palette.map((entry, i) => resolveOne(entry, i, target, authored, rejections, skipped));
  const warnings = entries.flatMap((e) => e?.warnings ?? []);

  return { entries, rejections, skipped, warnings };
}

/** One line per rejection, ready to print. Never includes a position. */
export function formatRejections(rejections: readonly PaletteRejection[]): string[] {
  return rejections.map((r) => `  [${r.reason}] ${r.schematicName} — ${r.detail}`);
}
