/**
 * WHY A CELL WAS NOT BUILT — with the coordinate, and a reason that names something.
 *
 * Operator, 2026-08-13: "I'm tired of this 'cant path'. Okay, WHAT path failed, why did a particular
 * block not show as walkable, there needs to be a reason for every path being discarded."
 *
 * They are right, and the tallies this codebase prints are the problem: "out of reach: 4" and
 * "unreachable: 250" are counts of a conclusion, not evidence for it. They cannot distinguish a cell
 * sealed by the build from one the bot merely never walked to, and both have burned whole days.
 *
 * So every refusal writes a record naming:
 *   - WHERE, in world coordinates, because the operator has to fly there and look
 *   - WHAT is in the cell now, and what the schematic wanted
 *   - THE SIX FACES around it, by block name, so "nothing to place against" is checkable
 *   - EVERY CANDIDATE STANDING SPOT nearby and, for each, the SPECIFIC test it failed:
 *       occupied / no floor / no headroom / out of reach / unreachable on foot
 *   - THE NEAREST SPOT THAT WOULD HAVE WORKED, if one exists — which turns "cannot reach" into
 *     "could have stood here and did not", a completely different bug
 *
 * COORDINATES: this is the one place in the tree that writes real world positions, deliberately and
 * at the operator's explicit instruction. It goes to logs/blockers.jsonl, which is gitignored, never
 * to the console and never into a log line that could be pasted. Everything else keeps redacting.
 */
import { appendFileSync } from 'node:fs';
import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';

const BLOCKER_LOG = process.env['BLOCKER_LOG'] ?? 'logs/blockers.jsonl';

export type BlockerKind =
  | 'out-of-reach'
  | 'no-support'
  | 'obstructed'
  | 'path-failed'
  | 'standing-in-it'
  | 'no-hover-spot'
  | 'placement-refused';

/** Why one candidate standing position cannot be used. The first failing test wins. */
interface SpotVerdict {
  readonly at: { x: number; y: number; z: number };
  readonly ok: boolean;
  readonly why: string;
  readonly distance: number;
}

const FACES: ReadonlyArray<readonly [string, Vec3]> = [
  ['east', new Vec3(1, 0, 0)],
  ['west', new Vec3(-1, 0, 0)],
  ['up', new Vec3(0, 1, 0)],
  ['down', new Vec3(0, -1, 0)],
  ['south', new Vec3(0, 0, 1)],
  ['north', new Vec3(0, 0, -1)],
];

const nameAt = (bot: Bot, p: Vec3): string => bot.blockAt(p)?.name ?? 'unloaded';

/** Solid enough to stand on / be blocked by. `boundingBox` is what the pathfinder itself reads. */
const isSolid = (bot: Bot, p: Vec3): boolean => bot.blockAt(p)?.boundingBox === 'block';

/**
 * A LADDER IS MOVEMENT, NOT A WALL.
 *
 * minecraft-data gives `ladder` boundingBox 'block' on the pinned 1.20.1 — verified, not assumed —
 * so `isSolid` returns TRUE for every rung. To a flood that treats solid as impassable, the four
 * ladder shafts on this build are four solid COLUMNS: not merely unclimbable, actively obstructing.
 * The same bounding box also makes a rung look like a floor worth standing on, which it is not.
 *
 * mineflayer-pathfinder gets this right and anything filtering routes for it must agree:
 * `climbables` is seeded with ladder (lib/movements.js:64), `b.safe` counts a climbable as enterable
 * (:233), and `getMoveUp` takes a climbable at the FEET at cost 1 (:536).
 *
 * ONLY `ladder`. Vine is deliberately commented out in the pathfinder's own climbables (:65), so
 * claiming vines are climbable here would assert routes the walk cannot take — and a false positive
 * is far worse than a false negative: it sends a bot on a doomed walk that costs a think timeout
 * plus a 45s deadline, where a false negative merely reorders a list.
 */
const CLIMBABLE = new Set(['ladder']);
const isClimbable = (bot: Bot, p: Vec3): boolean => CLIMBABLE.has(bot.blockAt(p)?.name ?? '');

/** Can a body occupy this cell? Climbables are passable despite their bounding box. */
const enterable = (bot: Bot, p: Vec3): boolean => {
  const b = bot.blockAt(p);
  return b !== null && (b.boundingBox !== 'block' || CLIMBABLE.has(b.name));
};

/** Can the bot stand ON this cell, as the block under its feet? A rung cannot be stood on. */
const standableFloor = (bot: Bot, p: Vec3): boolean => {
  const b = bot.blockAt(p);
  return b !== null && b.boundingBox === 'block' && !CLIMBABLE.has(b.name);
};

/**
 * Can a bot stand here, and if not, WHICH condition failed?
 *
 * The order matters: it reports the FIRST reason, which is the one a human would give. "no floor"
 * beats "no headroom" because a cell with neither is a hole, not a low ceiling.
 */
function judgeSpot(bot: Bot, feet: Vec3, target: Vec3, reach: number): SpotVerdict {
  const at = { x: feet.x, y: feet.y, z: feet.z };
  const eye = feet.offset(0.5, 1.62, 0.5);
  const distance = Number(eye.distanceTo(target.offset(0.5, 0.5, 0.5)).toFixed(2));

  const floor = bot.blockAt(feet.offset(0, -1, 0));
  if (!floor) return { at, ok: false, why: 'chunk not loaded below this spot', distance };
  if (floor.boundingBox !== 'block') {
    return { at, ok: false, why: `no floor — block below is ${floor.name}`, distance };
  }
  if (isSolid(bot, feet)) {
    return { at, ok: false, why: `occupied — ${nameAt(bot, feet)} is in the way at foot level`, distance };
  }
  if (isSolid(bot, feet.offset(0, 1, 0))) {
    return { at, ok: false, why: `no headroom — ${nameAt(bot, feet.offset(0, 1, 0))} at head level`, distance };
  }
  if (distance > reach - 0.5) {
    return { at, ok: false, why: `standable but ${distance} away, past reach ${reach - 0.5}`, distance };
  }
  return { at, ok: true, why: 'standable and in reach', distance };
}

const cellKey = (p: { x: number; y: number; z: number }): string => `${p.x},${p.y},${p.z}`;

/**
 * WHICH OF THESE SPOTS COULD THE BOT ACTUALLY WALK TO? Returns the reachable subset, by cell key.
 *
 * This is THE check that separates "in reach" from "usable", and it is exported because two places
 * need the same answer and must not each grow their own version. `standingSpotFor` uses it to choose
 * where to stand; `recordBlocker` uses it to say why a cell was refused. When those two disagree the
 * diagnostics lie about the driver, which is exactly what happened on 2026-08-13.
 *
 * The rules are the walk's own rules: one-block step up, drops bounded by WALK_MAX_DROP, headroom at
 * both the source and the destination, no digging.
 *
 * TWO THINGS THAT MADE THE PREVIOUS VERSION WRONG, both fixed here:
 *
 *  1. It ran a fresh BFS PER CANDIDATE. With 20-40 candidates per cell that is 20-40 floods of the
 *     same corridor for one answer. One flood, membership tested against the whole set.
 *
 *  2. It pruned to 12 blocks around the TARGET. `standingSpotFor` runs while the bot may still be 46
 *     blocks away — the field logs show approaches of 46, 20, 18, 17, 14, 12, 12 and 9 blocks — so
 *     the bot's own starting cell was outside the prune and the flood died on its first pop,
 *     reporting that NOTHING was routable. Dropped into a spot chooser that falls back when nothing
 *     is routable, that silently reinstates the bug it was added to fix. The corridor must therefore
 *     contain the bot AND the targets, not just the targets.
 */
export function routableOnFoot(
  bot: Bot,
  targets: readonly Vec3[],
  options: { readonly margin?: number; readonly budget?: number; readonly maxDrop?: number } = {},
): Set<string> {
  const reached = new Set<string>();
  const start = bot.entity?.position;
  if (!start || targets.length === 0) return reached;

  const from = new Vec3(Math.floor(start.x), Math.round(start.y), Math.floor(start.z));
  const wanted = new Set(targets.map(cellKey));

  /* Corridor wide enough to hold the approach as well as the destinations. */
  const margin = options.margin ?? Number(process.env['WALK_ROUTE_MARGIN'] ?? 8);
  let minX = from.x, maxX = from.x, minZ = from.z, maxZ = from.z;
  let minY = from.y, maxY = from.y;
  for (const t of targets) {
    minX = Math.min(minX, t.x); maxX = Math.max(maxX, t.x);
    minZ = Math.min(minZ, t.z); maxZ = Math.max(maxZ, t.z);
    minY = Math.min(minY, t.y); maxY = Math.max(maxY, t.y);
  }
  minX -= margin; maxX += margin; minZ -= margin; maxZ += margin;
  /* Y is bounded too. With a 24-block drop allowance a depth-first flood will happily step off the
   * build and spend its whole budget falling through levels nothing is being built on. A landing
   * below the lowest target is never a usable standing spot. */
  minY -= 1; maxY += 2;

  /**
   * THE DROP BOUND MUST BE THE CALLER'S, NOT A LOCAL GUESS.
   *
   * This read WALK_MAX_DROP (default 3) while the chest pass walks under `applyTravelRules(m, 24)`
   * — deliberately, because a geared bot finishing a bank twenty layers up gets down by stepping off
   * the edge. A flood that models 3 declares that bot stranded, returns nothing routable, and drops
   * the caller into its fallback: the unfiltered ranking that review already rejected. The filter
   * that was added to prevent a regression would have caused one.
   */
  const maxDrop = options.maxDrop ?? Number(process.env['WALK_MAX_DROP'] ?? 3);
  let budget = options.budget ?? Number(process.env['WALK_ROUTE_BUDGET'] ?? 20_000);
  const seen = new Set<string>([cellKey(from)]);
  const queue: Vec3[] = [from];

  while (queue.length > 0 && budget-- > 0) {
    const p = queue.pop() as Vec3;
    const here = cellKey(p);
    if (wanted.has(here)) {
      reached.add(here);
      if (reached.size === wanted.size) return reached;
    }
    if (p.x < minX || p.x > maxX || p.z < minZ || p.z > maxZ) continue;
    if (p.y < minY || p.y > maxY) continue;

    /* Vertical, and ONLY from inside a climbable column — the same precondition as getMoveUp, which
     * reads the block at the bot's own feet. This is what makes a ladder a route instead of a wall. */
    if (isClimbable(bot, p)) {
      for (const dy of [1, -1] as const) {
        const n = p.offset(0, dy, 0);
        const k = cellKey(n);
        if (seen.has(k)) continue;
        if (!enterable(bot, n) || !enterable(bot, n.offset(0, 1, 0))) continue;
        /* Still supported: either still on the ladder, or stepping off onto real floor. */
        if (!isClimbable(bot, n) && !standableFloor(bot, n.offset(0, -1, 0))) continue;
        seen.add(k);
        queue.push(n);
      }
    }

    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      for (let dy = 1; dy >= -maxDrop; dy -= 1) {
        const n = p.offset(dx, dy, dz);
        const k = cellKey(n);
        if (seen.has(k)) continue;
        /* A rung supports the bot without any floor under it — that is how a shaft is entered. */
        if (!isClimbable(bot, n) && !standableFloor(bot, n.offset(0, -1, 0))) continue;
        if (!enterable(bot, n) || !enterable(bot, n.offset(0, 1, 0))) continue;
        if (dy === 1 && !enterable(bot, p.offset(0, 2, 0))) continue;
        seen.add(k);
        queue.push(n);
        break;
      }
    }
  }
  return reached;
}

/**
 * Record one refusal. Never throws — diagnostics must not be able to break a build pass.
 *
 * `radius` bounds the search for a usable standing spot; 4 covers everything a placement could work
 * from and keeps the record small enough to read.
 */
export function recordBlocker(
  bot: Bot,
  cell: { position: Vec3; item: string; label: string },
  kind: BlockerKind,
  context: Readonly<Record<string, unknown>> = {},
  reach = 4.5,
  radius = 4,
  /* The CALLER's drop bound. Drivers differ (the chest walk allows 24, the block walk far less), so
   * this cannot be one global constant — and if the diagnostics flood under different rules than the
   * driver, the blocker log lies about the driver. That is the exact failure this helper was shared
   * to prevent. */
  maxDrop?: number,
): void {
  try {
    const p = cell.position;
    const here = bot.entity?.position;

    const faces: Record<string, string> = {};
    for (const [name, delta] of FACES) faces[name] = nameAt(bot, p.plus(delta));

    /* Every spot a bot could stand in to build this cell, judged individually. */
    const spots: SpotVerdict[] = [];
    for (let dx = -radius; dx <= radius; dx += 1) {
      for (let dz = -radius; dz <= radius; dz += 1) {
        for (let dy = -3; dy <= 2; dy += 1) {
          if (dx === 0 && dz === 0 && dy === 0) continue;
          const feet = p.offset(dx, dy, dz);
          const verdict = judgeSpot(bot, feet, p, reach);
          /* Keep the usable ones and a bounded sample of the rest, newest reason first. */
          spots.push(verdict);
        }
      }
    }
    /**
     * A SPOT THE BOT CANNOT GET TO IS NOT A SPOT — and omitting this made the first version of this
     * file actively misleading.
     *
     * `judgeSpot` proves a cell is standable and in reach. It says nothing about whether a route
     * exists. On 2026-08-13 that produced "could have stood at <x> <y> <z> (1.5 away) — so this is an
     * approach failure" for layer 4, where every suggested spot was ON TOP OF A LAYER-3 MODULE: three
     * blocks above the floor, with no deck, ladder or step to climb. The bots were right and the
     * report was wrong, and it nearly bought a pointless rewrite of the pathfinder goal.
     *
     * So a spot only counts if a bot standing HERE could walk there: one-block steps up, bounded
     * drops, no digging — the same rules the walk itself runs under. Anything else is reported as
     * out-of-route, which is a different bug with a different fix.
     */
    const standableInReach = spots.filter((s) => s.ok).sort((a, b) => a.distance - b.distance);
    /* ONE flood for all candidates, via the shared helper the spot chooser also uses — so the
     * diagnostics and the driver can never disagree about what "usable" means. */
    const routable = routableOnFoot(
      bot,
      standableInReach.map((s) => new Vec3(s.at.x, s.at.y, s.at.z)),
      maxDrop === undefined ? {} : { maxDrop },
    );
    const usable = standableInReach.filter((s) => routable.has(cellKey(s.at)));
    const strandedSpots = standableInReach.length - usable.length;
    const blocked = spots.filter((s) => !s.ok);

    /* Why the near misses failed, aggregated — this is the "criteria for rejection" answer. */
    const rejectionCounts: Record<string, number> = {};
    for (const s of blocked) {
      const key = s.why.replace(/ — .*$/, '').replace(/\d+(\.\d+)?/g, 'N');
      rejectionCounts[key] = (rejectionCounts[key] ?? 0) + 1;
    }

    const record = {
      at: new Date().toISOString(),
      account: bot.username ?? 'unknown',
      pass: process.env['npm_lifecycle_event'] ?? 'unknown',
      kind,
      item: cell.item,
      local: cell.label,
      world: { x: p.x, y: p.y, z: p.z },
      worldFlat: `${p.x} ${p.y} ${p.z}`,
      inCellNow: nameAt(bot, p),
      wanted: cell.item,
      faces,
      bot: here ? { x: Math.round(here.x), y: Math.round(here.y), z: Math.round(here.z) } : null,
      botDistance: here ? Number(here.distanceTo(p).toFixed(2)) : null,
      eyeDistance: here
        ? Number(here.offset(0, 1.62, 0).distanceTo(p.offset(0.5, 0.5, 0.5)).toFixed(2))
        : null,
      reachBudget: reach - 0.5,
      usableStandingSpots: usable.length,
      /** Standable and in reach, but with NO route from where the bot is — the layer-4 case. */
      standableButStranded: strandedSpots,
      /** The spot the bot SHOULD have used, if the complaint is "cannot reach". */
      nearestUsable: usable[0] ?? null,
      rejectionCounts,
      examples: blocked
        .filter((s) => s.distance <= reach)
        .slice(0, 8)
        .map((s) => ({ at: `${s.at.x} ${s.at.y} ${s.at.z}`, why: s.why, distance: s.distance })),
      ...context,
    };

    appendFileSync(BLOCKER_LOG, `${JSON.stringify(record)}\n`);
  } catch {
    /* Diagnostics never take down a pass. */
  }
}
