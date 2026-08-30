/**
 * The arithmetic behind Control-mode flight, with no bot attached.
 *
 * Everything here is a pure function of numbers and a `solid(x, y, z)` predicate, so the routing can
 * be tested exhaustively offline. That matters more than usual for this module: a routing bug puts a
 * bot inside a chest bank twenty layers up, and the server's response to a player who has moved
 * somewhere it should not be is a teleport back — which the flight code would then fight, tick after
 * tick, in exactly the rubber-band loop the whole approach exists to avoid.
 */

export interface Point {
  x: number;
  y: number;
  z: number;
}

/**
 * Rates measured from the operator's own client (2026-08-10 capture): jump held moved +1.50
 * blocks/tick, sneak held -1.51, forward held +2.07, all with ZERO server corrections. Those are
 * ceilings known to be accepted, not targets.
 *
 * The defaults below sit deliberately under them. A builder gains nothing from crossing a module in
 * four ticks, and every block per tick of speed is another block of travel between the last position
 * the server accepted and the next one it has to judge — which is the quantity vanilla's
 * "moved wrongly" check actually looks at. Slower is strictly safer here and costs a second.
 */
export const OBSERVED_VERTICAL_SPEED = 1.5;
export const OBSERVED_HORIZONTAL_SPEED = 2.07;
export const DEFAULT_VERTICAL_SPEED = 1.0;
export const DEFAULT_HORIZONTAL_SPEED = 1.0;

/** Close enough to call it arrived. Well under the width of a block, so placement reach is unaffected. */
export const ARRIVE_EPSILON = 0.05;

/** Longest leg worth sampling. The whole site is ~170 blocks across; anything past this is a bug. */
export const MAX_LEG_BLOCKS = 1_000;

/** Player hitbox at our pinned 1.20.1: 0.6 wide, 1.8 tall, measured from the feet. */
export const BODY_WIDTH = 0.6;
export const BODY_HEIGHT = 1.8;
/** Eye height, for reach checks. Sneaking lowers it, but a hovering bot is never sneak-crouched. */
export const EYE_HEIGHT = 1.62;

/**
 * Move one tick's worth from `from` toward `to`.
 *
 * Vertical and horizontal budgets are separate, which is how a real client works — jump and forward
 * are different keys and hitting both moves you diagonally at the sum of the two rates, not at a
 * shared cap. Splitting them also means a pure climb runs at the vertical rate rather than at some
 * blend, so an ascent up an aisle takes the number of ticks you would expect.
 *
 * Returns the destination exactly once it is within a tick's reach, rather than approaching it
 * asymptotically — an arrival test against a moving target that never quite lands is a hang.
 */
export function advanceToward(
  from: Point,
  to: Point,
  horizontalSpeed: number,
  verticalSpeed: number,
): { readonly next: Point; readonly arrived: boolean } {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dz = to.z - from.z;

  const flat = Math.hypot(dx, dz);
  const horizontalDone = flat <= horizontalSpeed;
  const verticalDone = Math.abs(dy) <= verticalSpeed;

  if (horizontalDone && verticalDone) {
    return { next: { x: to.x, y: to.y, z: to.z }, arrived: true };
  }

  const stepX = horizontalDone ? dx : (dx / flat) * horizontalSpeed;
  const stepZ = horizontalDone ? dz : (dz / flat) * horizontalSpeed;
  const stepY = verticalDone ? dy : Math.sign(dy) * verticalSpeed;

  return { next: { x: from.x + stepX, y: from.y + stepY, z: from.z + stepZ }, arrived: false };
}

/**
 * Every block cell the body occupies with its feet at `feet`.
 *
 * The hitbox is inset by a hair rather than sampled at its exact corners. A body standing dead centre
 * of a cell spans x+0.2 to x+0.8, but one sitting exactly on a boundary would otherwise report the
 * cell beyond it as occupied — and since a bot flies between cell centres, that false positive would
 * refuse perfectly good routes down open aisles.
 */
export function bodyCells(feet: Point): Point[] {
  const half = BODY_WIDTH / 2 - 0.001;
  /**
   * NO SET, NO STRING KEYS — this function is the hot inner loop of every clearance check and every
   * route search, called millions of times per pass. The original built a Set of string keys per
   * call to dedupe corner cells, and that allocation alone drove a pass to 4GB and an OOM: profile
   * showed ~50-200MB of transient garbage PER TARGET, almost all of it here. The dedupe is four
   * integer comparisons; nothing about it needs a hash table.
   */
  const x0 = Math.floor(feet.x - half);
  const x1 = Math.floor(feet.x + half);
  const z0 = Math.floor(feet.z - half);
  const z1 = Math.floor(feet.z + half);
  // Feet, waist and head. Three levels covers a 1.8-tall body against 1-tall cells with margin.
  const yF = Math.floor(feet.y + 0.001);
  const yW = Math.floor(feet.y + 0.9);
  const yH = Math.floor(feet.y + BODY_HEIGHT - 0.001);

  const cells: Point[] = [];
  for (let x = x0; x <= x1; x += 1) {
    for (let z = z0; z <= z1; z += 1) {
      cells.push({ x, y: yF, z });
      if (yW !== yF) cells.push({ x, y: yW, z });
      if (yH !== yW && yH !== yF) cells.push({ x, y: yH, z });
    }
  }
  return cells;
}

/**
 * Visit the body's cells without allocating anything. The Point-array version above remains for
 * callers that want the list; the searches use this one, because they are the reason a pass can be
 * memory-bound at all. Returns true if the visitor said "solid" for any cell.
 */
export function bodyTouches(
  feetX: number,
  feetY: number,
  feetZ: number,
  solid: (x: number, y: number, z: number) => boolean,
): boolean {
  const half = BODY_WIDTH / 2 - 0.001;
  const x0 = Math.floor(feetX - half);
  const x1 = Math.floor(feetX + half);
  const z0 = Math.floor(feetZ - half);
  const z1 = Math.floor(feetZ + half);
  const yF = Math.floor(feetY + 0.001);
  const yW = Math.floor(feetY + 0.9);
  const yH = Math.floor(feetY + BODY_HEIGHT - 0.001);

  for (let x = x0; x <= x1; x += 1) {
    for (let z = z0; z <= z1; z += 1) {
      if (solid(x, yF, z)) return true;
      if (yW !== yF && solid(x, yW, z)) return true;
      if (yH !== yW && yH !== yF && solid(x, yH, z)) return true;
    }
  }
  return false;
}

/**
 * Points to test along a straight leg, including both ends.
 *
 * Sampled rather than swept. A sweep would be exact, but the spacing here is a fifth of a block
 * against a body more than half a block wide, so nothing thinner than the sampling gap can hide
 * between two samples — and the cells being avoided are chests and quartz, which are full blocks.
 */
export function sampleLeg(from: Point, to: Point, spacing = 0.2): Point[] {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dz = to.z - from.z;
  const length = Math.sqrt(dx * dx + dy * dy + dz * dz);
  /**
   * REFUSE ABSURD LEGS INSTEAD OF ALLOCATING THEM. The build is ~170 blocks across, so a leg over a
   * thousand is always a coordinate bug — a stale position, a post-death spawn 22 million blocks
   * out, a NaN that became Infinity. Sampling one at 0.2 spacing allocates millions of points in a
   * single call, which is indistinguishable from a memory leak right up until the OOM. A thrown
   * stack names the caller; an OOM names nothing.
   */
  if (!Number.isFinite(length) || length > MAX_LEG_BLOCKS) {
    throw new Error(`sampleLeg asked to sample ${length} blocks — a coordinate is wrong`);
  }
  const steps = Math.max(1, Math.ceil(length / spacing));

  const points: Point[] = [];
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    points.push({ x: from.x + dx * t, y: from.y + dy * t, z: from.z + dz * t });
  }
  return points;
}

/**
 * Solid, or touching solid on any axis. Routing against THIS predicate keeps a full block of air
 * around the body — the difference between flying down the middle of an aisle and threading a
 * body-width gap through the inside of a chest bank. The operator's one recurring complaint, in
 * five different costumes across two nights, was bots INSIDE the towers; every costume traced
 * back to some route that was legal by body-fit and terrible by judgement.
 */
export function inflate(
  solid: (x: number, y: number, z: number) => boolean,
): (x: number, y: number, z: number) => boolean {
  return (x, y, z) =>
    solid(x, y, z) ||
    solid(x + 1, y, z) || solid(x - 1, y, z) ||
    solid(x, y + 1, z) || solid(x, y - 1, z) ||
    solid(x, y, z + 1) || solid(x, y, z - 1);
}

/**
 * True when nothing solid overlaps the body anywhere along the leg.
 *
 * `clearanceBeyond`: samples farther than this from BOTH endpoints must also keep a block of air
 * around the body (the inflated predicate). Endpoints stay body-fit — the bot takes off beside
 * the block it just placed and lands beside the one it will place next, and both of those are
 * legitimately snug. It is the MIDDLE of a leg that has no business inside the build.
 */
export function legIsClear(
  from: Point,
  to: Point,
  solid: (x: number, y: number, z: number) => boolean,
  spacing = 0.2,
  clearanceBeyond?: number,
): boolean {
  const strict = clearanceBeyond === undefined ? null : inflate(solid);
  for (const point of sampleLeg(from, to, spacing)) {
    let use = solid;
    if (strict !== null) {
      const dFrom = Math.hypot(point.x - from.x, point.y - from.y, point.z - from.z);
      const dTo = Math.hypot(point.x - to.x, point.y - to.y, point.z - to.z);
      if (dFrom > (clearanceBeyond as number) && dTo > (clearanceBeyond as number)) use = strict;
    }
    for (const cell of bodyCells(point)) {
      if (use(cell.x, cell.y, cell.z)) return false;
    }
  }
  return true;
}

/**
 * How far sideways to look for a clear shaft when the climb straight up is blocked. Chosen against
 * the build: the chest banks are two cells deep and the aisles beside them three wide, so anything
 * standing under a bank is within three blocks of open air.
 */
export const SIDESTEPS: readonly number[] = [2, 3, 4];

/**
 * Routes to try, in the order worth trying them.
 *
 * A short fixed list and no search. This is not a pathfinder and should not become one — but the
 * first version had three candidates and that was one idea short, which the first real flight found
 * immediately: for a PURE VERTICAL move all three degenerate to the same straight line, so a bot that
 * takes off underneath a chest bank cannot climb at all and reports the destination enclosed. On this
 * site that is not an edge case, it is most of the floor.
 *
 * So the list now ends with sidesteps: step into the neighbouring aisle, climb there, then come
 * across at height. That is what a person does, and it is bounded — four directions at three
 * distances, tried nearest-first, with no recursion and nothing to tune.
 *
 * Order is cheapest-first. Straight line, because it is shortest. Then vertical-first, which suits
 * this build: the aisles are open shafts and the banks are walls beside them, so gaining height in
 * the shaft you are already in is usually clear where cutting the corner is not. Then horizontal
 * first. Only then the sidesteps, which cost two extra legs.
 */
export function candidateRoutes(here: Point, destination: Point, cruiseY?: number): Point[][] {
  const verticalFirst = { x: here.x, y: destination.y, z: here.z };
  const horizontalFirst = { x: destination.x, y: here.y, z: destination.z };

  const routes: Point[][] = [
    [destination],
    [verticalFirst, destination],
    [horizontalFirst, destination],
  ];

  /**
   * OVER THE ROOF — the route a person flies, and the one that works at ANY distance.
   *
   * Every other candidate (and the BFS behind them) threads through or around the build, and a long
   * transit through clutter exhausts the search budget: the first twenty targets of one pass all
   * reported "blocked" purely because the bot started far away, and it burned a home-teleport
   * recovery on a problem that was never about reachability. Above the build there is nothing but
   * sky, so climb, cross, drop is three legs of trivially-verifiable clearance no matter how far
   * apart the endpoints are. Callers that know the build height provide it; the clearance check
   * still validates every leg, so a wrong cruiseY fails safe.
   */
  if (cruiseY !== undefined && cruiseY > Math.max(here.y, destination.y)) {
    routes.push([
      { x: here.x, y: cruiseY, z: here.z },
      { x: destination.x, y: cruiseY, z: destination.z },
      destination,
    ]);
  }

  const bearings: ReadonlyArray<readonly [number, number]> = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  for (const distance of SIDESTEPS) {
    for (const [dx, dz] of bearings) {
      const aside = { x: here.x + dx * distance, y: here.y, z: here.z + dz * distance };
      routes.push([aside, { x: aside.x, y: destination.y, z: aside.z }, destination]);
    }
  }
  return routes;
}

/**
 * The highest point directly above `feet` the body can occupy, capped at `limit` blocks of gain.
 *
 * Answers "how much height is there here" without committing to a route, which is the question worth
 * asking before reporting a climb impossible. A ceiling three blocks up is a fact about the build; a
 * ceiling zero blocks up is a bug in the clearance test. Telling those apart from the outside is the
 * difference between a diagnosis and a shrug.
 */
export function clearCeiling(
  feet: Point,
  limit: number,
  solid: (x: number, y: number, z: number) => boolean,
): number {
  let gained = 0;
  for (let step = 1; step <= limit; step += 1) {
    const probe = { x: feet.x, y: feet.y + step, z: feet.z };
    if (bodyCells(probe).some((cell) => solid(cell.x, cell.y, cell.z))) break;
    gained = step;
  }
  return gained;
}

/**
 * A breadth-first search through the air, cell by cell.
 *
 * THE FIXED CANDIDATE LIST IS NOT ENOUGH, and the number that settled it is 60 out of 60: every pair
 * in a live pass had a usable hover spot within reach and no candidate route that reached it. Three
 * lines and twelve sidesteps suit crossing an open aisle, which is what they were designed against.
 * They do not suit threading three blocks through a dense chest bank, where the direct line clips a
 * corner and every sidestep begins by moving into a chest.
 *
 * Flying makes this a much smaller problem than walking: there is no gravity, no jump height, no
 * standing requirement, so any air cell connects to any adjacent air cell and six-way BFS over a
 * bounded box is both complete and cheap. The result is the shortest route in cells, which is also
 * the fewest ticks in the air.
 */
export function searchRoute(
  here: Point,
  destination: Point,
  solid: (x: number, y: number, z: number) => boolean,
  margin = 16,
  maxNodes = 60_000,
): Point[] | null {
  return searchRouteToAny(here, [destination], solid, margin, maxNodes);
}

/**
 * One flood, many acceptable destinations — "fly to whichever face you can reach", literally.
 *
 * The per-spot version ran a fresh BFS for each candidate hover spot, and the EXPENSIVE case is the
 * failed one: an unreachable neighbourhood exhausts the whole node budget, and six candidates in
 * that neighbourhood exhausted it six times. Flooding once from the bot and accepting the first
 * candidate reached costs one search whatever the answer, returns the genuinely nearest option
 * rather than the best-scored one, and cannot be fooled by all six candidates sharing one blocked
 * approach — the flood finds any of them that any route reaches.
 */
export function searchRouteToAny(
  here: Point,
  destinations: readonly Point[],
  solid: (x: number, y: number, z: number) => boolean,
  /**
   * These defaults are sized to the SITE, not to a neighbourhood. The build's open interior is
   * about 250k air cells, and a bot at the home spot is buried in the middle of it with targets
   * 60-100 maze-blocks away — a 60k-node budget exhausted before reaching them and reported
   * "blocked" on 57 of 60 perfectly reachable targets. Now that a node costs a memoised lookup and
   * no allocation (see bodyCells), flooding the whole interior is a few hundred milliseconds, and
   * a search that covers every cell the bot could ever occupy cannot lie about reachability.
   */
  margin = 24,
  maxNodes = 300_000,
  /**
   * When true, cells away from the start and the goals must keep a full block of air around the
   * body (`inflate`) — the route flies the middle of aisles and the open sky, never threads the
   * inside of a bank. Small bubbles (radius 3) around the endpoints stay body-fit, because taking
   * off beside a freshly placed block and arriving beside the next one are legitimately snug.
   */
  clearance = false,
): Point[] | null {
  if (destinations.length === 0) return null;
  const start = { x: Math.floor(here.x), y: Math.floor(here.y), z: Math.floor(here.z) };
  const key = (c: Point): string => `${c.x},${c.y},${c.z}`;

  const strict = clearance ? inflate(solid) : solid;
  const EXEMPT_SQ = 3 * 3;

  const fits = (cell: Point): boolean =>
    !bodyCells({ x: cell.x + 0.5, y: cell.y, z: cell.z + 0.5 }).some((c) => solid(c.x, c.y, c.z));

  /**
   * Bound the search to the box spanning the start and every destination, loosened enough to route
   * AROUND an obstacle rather than only through gaps in it. Unbounded BFS through open sky would
   * explore the world. The margin started at 6 and that was too mean once hover spots moved outside
   * the banks: crossing to the far side of a bank is a detour wider than the straight line, and a
   * tight box turned those into "no route" — 317 in one pass, on perfectly reachable targets.
   */
  const lo = { x: start.x, y: start.y, z: start.z };
  const hi = { x: start.x, y: start.y, z: start.z };
  const goals = new Map<string, Point>();
  for (const destination of destinations) {
    const goal = { x: Math.floor(destination.x), y: Math.floor(destination.y), z: Math.floor(destination.z) };
    if (!fits(goal)) continue;
    goals.set(key(goal), destination);
    lo.x = Math.min(lo.x, goal.x); lo.y = Math.min(lo.y, goal.y); lo.z = Math.min(lo.z, goal.z);
    hi.x = Math.max(hi.x, goal.x); hi.y = Math.max(hi.y, goal.y); hi.z = Math.max(hi.z, goal.z);
  }
  if (goals.size === 0) return null;
  lo.x -= margin; lo.y -= margin; lo.z -= margin;
  hi.x += margin; hi.y += margin; hi.z += margin;

  const goalCells: Point[] = [];
  for (const goalKey of goals.keys()) {
    const [gx, gy, gz] = goalKey.split(',').map(Number);
    goalCells.push({ x: gx as number, y: gy as number, z: gz as number });
  }
  const exempt = (cell: Point): boolean => {
    const ds = (cell.x - start.x) ** 2 + (cell.y - start.y) ** 2 + (cell.z - start.z) ** 2;
    if (ds <= EXEMPT_SQ) return true;
    for (const goal of goalCells) {
      const dg = (cell.x - goal.x) ** 2 + (cell.y - goal.y) ** 2 + (cell.z - goal.z) ** 2;
      if (dg <= EXEMPT_SQ) return true;
    }
    return false;
  };
  const admits = (cell: Point): boolean => {
    if (!clearance || exempt(cell)) return fits(cell);
    return !bodyCells({ x: cell.x + 0.5, y: cell.y, z: cell.z + 0.5 }).some((c) => strict(c.x, c.y, c.z));
  };

  // Same reasoning as sampleLeg's guard: a box this size means a coordinate is wrong, and throwing
  // with a stack beats allocating toward an OOM that names nothing.
  const volume = (hi.x - lo.x + 1) * (hi.y - lo.y + 1) * (hi.z - lo.z + 1);
  if (!Number.isFinite(volume) || volume > 8_000_000) {
    throw new Error(`route search box of ${volume} cells — a coordinate is wrong`);
  }

  const cameFrom = new Map<string, string | null>();
  const at = new Map<string, Point>();

  let frontier: Point[] = [start];
  cameFrom.set(key(start), null);
  at.set(key(start), start);
  let visited = 0;

  const STEPS: readonly Point[] = [
    { x: 1, y: 0, z: 0 }, { x: -1, y: 0, z: 0 },
    { x: 0, y: 1, z: 0 }, { x: 0, y: -1, z: 0 },
    { x: 0, y: 0, z: 1 }, { x: 0, y: 0, z: -1 },
  ];

  while (frontier.length > 0 && visited < maxNodes) {
    const next: Point[] = [];
    for (const cell of frontier) {
      const hit = goals.get(key(cell));
      if (hit !== undefined) {
        return reconstruct(cameFrom, at, key(cell), hit);
      }
      for (const step of STEPS) {
        const neighbour = { x: cell.x + step.x, y: cell.y + step.y, z: cell.z + step.z };
        if (neighbour.x < lo.x || neighbour.x > hi.x) continue;
        if (neighbour.y < lo.y || neighbour.y > hi.y) continue;
        if (neighbour.z < lo.z || neighbour.z > hi.z) continue;
        const id = key(neighbour);
        if (cameFrom.has(id)) continue;
        if (!admits(neighbour)) continue;
        cameFrom.set(id, key(cell));
        at.set(id, neighbour);
        next.push(neighbour);
        visited += 1;
      }
    }
    frontier = next;
  }
  return null;
}

/** Walk the parent chain back, collapse straight runs, and finish on the exact destination. */
function reconstruct(
  cameFrom: Map<string, string | null>,
  at: Map<string, Point>,
  goalKey: string,
  destination: Point,
): Point[] {
  const cells: Point[] = [];
  let cursor: string | null = goalKey;
  while (cursor !== null && cursor !== undefined) {
    const cell = at.get(cursor);
    if (cell) cells.push(cell);
    cursor = cameFrom.get(cursor) ?? null;
  }
  cells.reverse();

  /**
   * Collapse collinear runs. Every cell is a legal waypoint, but flying them one at a time means one
   * arrival check per block; a straight run of twelve is one leg, and the clearance is identical
   * because BFS already proved every cell along it fits.
   */
  const waypoints: Point[] = [];
  for (let i = 1; i < cells.length; i += 1) {
    const previous = cells[i - 1] as Point;
    const cell = cells[i] as Point;
    const nextCell = cells[i + 1];
    if (nextCell) {
      const goingX = cell.x - previous.x, goingY = cell.y - previous.y, goingZ = cell.z - previous.z;
      const thenX = nextCell.x - cell.x, thenY = nextCell.y - cell.y, thenZ = nextCell.z - cell.z;
      if (goingX === thenX && goingY === thenY && goingZ === thenZ) continue; // still straight
    }
    waypoints.push({ x: cell.x + 0.5, y: cell.y, z: cell.z + 0.5 });
  }

  // Land on exactly what was asked for, not on the centre of the cell containing it.
  waypoints[waypoints.length - 1] = { x: destination.x, y: destination.y, z: destination.z };
  return waypoints.length > 0 ? waypoints : [destination];
}

/**
 * The cheap fixed-candidate routes only — a few clearance samples, no search. Covers the common
 * case of an open aisle, which orbit ordering makes the overwhelming majority: the next target is
 * usually a hop along the face the bot is already working.
 */
export function candidateRouteTo(
  here: Point,
  destination: Point,
  solid: (x: number, y: number, z: number) => boolean,
  spacing = 0.2,
  cruiseY?: number,
  clearanceBeyond?: number,
): Point[] | null {
  for (const legs of candidateRoutes(here, destination, cruiseY)) {
    let from = here;
    let clear = true;
    for (const leg of legs) {
      if (!legIsClear(from, leg, solid, spacing, clearanceBeyond)) {
        clear = false;
        break;
      }
      from = leg;
    }
    if (clear) return legs;
  }
  return null;
}

/**
 * The route to fly, or null when the destination is genuinely unreachable through air.
 *
 * The cheap fixed candidates are tried first because they cost a few clearance samples and cover the
 * common case of an open aisle; the search is the fallback that actually makes flying general.
 */
export function routeTo(
  here: Point,
  destination: Point,
  solid: (x: number, y: number, z: number) => boolean,
  spacing = 0.2,
): Point[] | null {
  return candidateRouteTo(here, destination, solid, spacing) ?? searchRoute(here, destination, solid);
}

/**
 * Does this route pass close enough to solid blocks to be worth slowing down for?
 *
 * Corrections went from zero to 17-41 per pass the moment BFS routing started threading gaps inside
 * the build, and the probe measures zero in open air — so the difference is proximity, not the
 * technique. The likely mechanism is vanilla's own move check: the server re-simulates the movement
 * with collision and compares against what we claimed, and a body travelling a full block per tick
 * with 0.2 of clearance either side is the case most likely to disagree.
 *
 * "Close" is one cell around the body, tested horizontally and above. Deliberately cheap and
 * deliberately pessimistic: the cost of a false positive is a slower flight, and the cost of a false
 * negative is a rubber-band that voids the whole placement.
 */
export function routeHugsBlocks(
  from: Point,
  legs: readonly Point[],
  solid: (x: number, y: number, z: number) => boolean,
  spacing = 0.5,
): boolean {
  let cursor = from;
  for (const leg of legs) {
    for (const point of sampleLeg(cursor, leg, spacing)) {
      for (const cell of bodyCells(point)) {
        for (const [dx, dy, dz] of NEIGHBOUR_OFFSETS) {
          if (solid(cell.x + dx, cell.y + dy, cell.z + dz)) return true;
        }
      }
    }
    cursor = leg;
  }
  return false;
}

const NEIGHBOUR_OFFSETS: ReadonlyArray<readonly [number, number, number]> = [
  [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0],
];

/**
 * Pick a spread of candidates from a best-first list, rather than the top of it.
 *
 * "Try the other faces of the tower" fails silently if every candidate is on the SAME face. A
 * best-first list clusters: the six best hover spots for a cell are usually six neighbouring cells in
 * one pocket, reached by one route — so when that route is blocked, all six retries fail identically
 * and the multi-spot loop was theatre. Greedily requiring separation turns the list into what the
 * retry loop actually wants: the best spot on each SIDE.
 *
 * Best-first order is preserved among the survivors, and if separation leaves slots unfilled the
 * remaining best candidates top the list back up — a cramped cluster still beats an empty list.
 */
export function pickDiverse(points: readonly Point[], howMany: number, minSeparation: number): Point[] {
  const kept: Point[] = [];
  for (const point of points) {
    if (kept.length >= howMany) break;
    const clear = kept.every(
      (other) => Math.hypot(point.x - other.x, point.y - other.y, point.z - other.z) >= minSeparation,
    );
    if (clear) kept.push(point);
  }
  for (const point of points) {
    if (kept.length >= howMany) break;
    if (!kept.includes(point)) kept.push(point);
  }
  return kept;
}

/** Distance from the eye of a body with its feet at `feet` to a point. */
export function eyeDistance(feet: Point, target: Point): number {
  const dx = feet.x - target.x;
  const dy = feet.y + EYE_HEIGHT - target.y;
  const dz = feet.z - target.z;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}
