import { createRequire } from 'node:module';

import { Builder, validateGeometry } from './builder.js';
import { loadConfig, loadSiteFromEnv } from './config.js';
import { ElytraPilot } from './elytra.js';
import { generatePlacements, materialBill } from './geometry.js';
import { runBlockPass } from './blocks.js';
import { runHopperPass } from './hoppers.js';
import { runHoverProbe } from './hoverprobe.js';
import { JoinError } from './join.js';
import { diagnoseLobby } from './lobby.js';
import { Logger, dist } from './logger.js';
import type { Verdict } from './worldstate.js';

/** Exit codes that name the reason a join failed, so unattended runs are diagnosable. */
const JOIN_EXIT_CODES: Partial<Record<Verdict, number>> = {
  lobby: 3,
  queue: 4,
  limbo: 5,
  'auth-gate': 6,
  unknown: 3,
};
import { connect } from './session.js';
import { pruneDistantChunks } from './world.js';
import { describe, loadBuildFile } from './plan/buildfile.js';
import { countBlocks, countPlaceable, readLitematic, type Schematic } from './plan/litematic.js';
import { formatRejections, resolvePalette, TARGET_VERSION, type PaletteRejection } from './plan/palette.js';
import { login } from './fleet/auth.js';
import { loadRoster } from './fleet/roster.js';
import { connectionForAccount, rosterPath, proxiesPath } from './fleet/connection.js';
import { loadProxies } from './fleet/proxies.js';
import { runBootstrap } from './bootstrap.js';
import { runChestPass } from './chests.js';
import { runSurvey } from './survey.js';

/** Token cache, kept inside the repo (gitignored) so it is obvious where it lives and easy to revoke. */
const MSA_CACHE_DIR = './.msa-cache';

function usage(): void {
  process.stdout.write(
    [
      'stash-builder — chest/hopper stash towers on 6b6t',
      '',
      'Usage:',
      '  npm run plan          Dry run: material bill + geometry check. No connection made.',
      '  npm run build-stash   Fly to the site (if configured) and build it.',
      '  npm run probe         Diagnostic: packet-control flight test, flown at the build site.',
      '                        Takes off, holds station, climbs, translates and lands, counting',
      '                        server rubber-bands per manoeuvre.',
      '  npm run lobby         Diagnostic: report what the bot sees on join — chat, NPCs, whether',
      '                        an inventory ever arrives. Use this to work out the lobby escape.',
      '  npm run schematic     Offline: read a .litematic and report its size, material bill and',
      '                        whether our block count agrees with the one Litematica stored.',
      '                        Takes a path, or reads the file named by STASH_BUILD_FILE.',
      '  npm run login         Sign the fleet in via Microsoft device code, one account at a time,',
      '                        caching a token each. Takes a username, or does the whole roster.',
      '  npm run bootstrap     One-time, per account: /skiplobby on, reach the build site, /sethome.',
      '                        Connects the anchor too, because a teleport needs both halves. After',
      '                        this the account reaches the site with /home and never repeats it.',
      '  npm run survey        Read-only: compare the schematic against the world and report what is',
      '                        already built, what is defective, and the material actually still needed.',
      '  npm run chests        Build and repair the double chests. Set CHEST_DRY=1 first — a dry run',
      '                        touches nothing and prints the same work list an armed run would act on.',
      '  npm run rehome        Move an account\'s home (or, bare, EVERY account\'s) onto the fleet\'s',
      '                        shared open-sky spot beside the supply chest: /delhome, a minute,',
      '                        /sethome, confirmed from the server\'s own reply.',
      '',
      'Configuration lives in .env; the site geometry and its coordinates live in the',
      'gitignored file named by STASH_SITE_FILE.',
      '',
    ].join('\n'),
  );
}

async function planOnly(): Promise<number> {
  const config = loadConfig();
  const site = loadSiteFromEnv();
  const log = new Logger('plan', config.logLevel);
  const placements = generatePlacements(site.tower);

  log.info(`site "${site.name}" — pattern ${site.tower.pattern}`);
  log.info(
    `footprint ${site.tower.width}x${site.tower.depth}, ` +
      `${site.tower.height} layers, ${placements.length} blocks total`,
  );
  log.info(`double chests: ${site.tower.doubleChests ? 'yes' : 'no (sneak-placement forces singles)'}`);

  for (const [item, count] of materialBill(placements)) {
    const stacks = Math.ceil(count / 64);
    log.info(`  ${count}x ${item}  (~${stacks} stacks, ~${Math.ceil(stacks / 27)} shulkers)`);
  }
  const scaffoldEstimate = site.tower.height + 8;
  log.info(`  ~${scaffoldEstimate}x ${site.scaffoldItem} for the pillaring column`);

  const verdict = validateGeometry(config.build, site);
  if (verdict.ok) {
    log.info(`geometry OK — ${verdict.message}`);
    return 0;
  }
  log.error(`geometry problem — ${verdict.message}`);
  return 1;
}

async function build(): Promise<number> {
  const config = loadConfig();
  const site = loadSiteFromEnv();
  const log = new Logger('stash', config.logLevel);

  const verdict = validateGeometry(config.build, site);
  if (!verdict.ok) {
    log.error(`geometry problem — ${verdict.message}`);
    return 1;
  }

  const session = await connect(config.connection, log);
  const { bot } = session;

  let exitCode = 0;
  try {
    if (site.travelTo) {
      const pilot = new ElytraPilot(bot, config.elytra, log.child('elytra'));
      const result = await pilot.travelTo(site.travelTo);
      if (result.kind === 'aborted') {
        log.error(`travel aborted: ${result.reason} (${result.rocketsUsed} rockets used)`);
        return 1;
      }
      log.info(
        `arrived after ${Math.round(result.flightMs / 1000)}s using ${result.rocketsUsed} rockets`,
      );
      pruneDistantChunks(bot, config.connection.chunkKeepRadius);
    }

    const builder = new Builder(bot, config.build, site, log.child('build'));
    const report = await builder.run();

    log.info('--- build report ---');
    log.info(`planned:          ${report.planned}`);
    log.info(`placed:           ${report.placed}`);
    log.info(`already present:  ${report.alreadyPresent}`);
    log.info(`left unplaced:    ${report.unplaced}`);
    log.info(`layers completed: ${report.layersReached}/${site.tower.height}`);
    log.info(`stopped because:  ${report.stoppedBecause}`);

    if (report.unplaced > 0) {
      exitCode = 2;
    }
  } catch (error) {
    log.fail('build failed', error);
    exitCode = 1;
  } finally {
    session.stop('done');
  }

  return exitCode;
}

/**
 * Flight diagnostic, flown AT THE BUILD. Answers whether a mineflayer bot on pinned 1.20.1
 * reproduces the packet-control flight the operator's own client does natively — which would remove
 * the standing spot, the climb up a bank layer by layer, and the whole build order that exists only
 * to keep a bot on something solid.
 */
async function probe(): Promise<number> {
  return runHoverProbe(process.argv[3]);
}

/**
 * Lobby reconnaissance. An unranked account lands in 6b6t's lobby rather than the world, so the
 * probe's "no elytra" was really "no world yet". This reports what the bot can see so the escape
 * can be configured from evidence rather than guessed at.
 */
async function lobby(): Promise<number> {
  const config = loadConfig();
  const log = new Logger('lobby', config.logLevel);
  let session;
  try {
    // Takes an optional roster username, so a single account can be tested on its own egress.
    const connection = connectionForAccount(config, process.argv[3], log);
    // requireWorld:false — this is the tool that diagnoses being stuck, so it must not be gated on
    // getting unstuck. Being stuck IS the finding.
    session = await connect(connection, log, { requireWorld: false });
  } catch (error) {
    log.fail('could not connect', error);
    return 1;
  }

  try {
    const report = await diagnoseLobby(session.bot, session.tap, log, config.connection.lobbyReconMs);
    if (report.verdict === 'world') {
      log.info('the bot is in a real world — no lobby escape needed for this account');
      return 0;
    }
    log.warn(`stuck as "${report.verdict}" — see the findings above for what this server offers`);
    return 2;
  } catch (error) {
    log.fail('lobby recon failed', error);
    return 1;
  } finally {
    session.stop('recon complete');
  }
}

/** 1.20.1. The bot's protocol pin, and therefore the registry every palette entry must resolve in. */
const PINNED_DATA_VERSION = 3465;

const require = createRequire(import.meta.url);

function describeDataVersion(dataVersion: number): string {
  if (dataVersion === 0) {
    return 'unknown';
  }
  try {
    // Named lookup rather than a hardcoded table: minecraft-data already knows every mapping, and a
    // stale table here would misreport the one thing this line exists to report.
    const md = require('minecraft-data') as { versions: { pc: { minecraftVersion: string; dataVersion?: number }[] } };
    const hit = md.versions.pc.find((v) => v.dataVersion === dataVersion);
    return hit ? `Minecraft ${hit.minecraftVersion}` : `data version ${dataVersion} (not in minecraft-data)`;
  } catch {
    return `data version ${dataVersion}`;
  }
}

/**
 * Read a .litematic and report what it would take to build. Offline: no connection, no account.
 *
 * This doubles as the compiler's acceptance test against real data. The synthetic fixtures in
 * verify-plan.mjs prove the decoder self-consistent; only a real file proves the format assumptions,
 * and the strongest available evidence is that our own block count matches the one Litematica wrote
 * into the file itself — a bit-packing error changes that number.
 */
async function schematicReport(): Promise<number> {
  const config = loadConfig();
  const log = new Logger('schematic', config.logLevel);

  const explicitPath = process.argv[3];
  let path: string;
  if (explicitPath) {
    path = explicitPath;
  } else {
    const placement = loadBuildFile(process.env['STASH_BUILD_FILE'] ?? './sites/build.json');
    log.info(describe(placement));
    path = placement.schematicPath;
  }

  let schematic: Schematic;
  try {
    schematic = await readLitematic(path);
  } catch (error) {
    log.fail('could not read the schematic', error);
    return 1;
  }

  log.info(`"${schematic.metadata.name}" by ${schematic.metadata.author}`);
  log.info(`authored on ${describeDataVersion(schematic.minecraftDataVersion)}; the bot speaks Minecraft 1.20.1`);
  if (schematic.minecraftDataVersion > PINNED_DATA_VERSION) {
    log.warn('the schematic is newer than the bot\'s pinned protocol — any block added after 1.20.1');
    log.warn('cannot be resolved and will be reported by the palette gate rather than silently skipped');
  }

  for (const region of schematic.regions) {
    // Dimensions, never positions.
    log.info(
      `region "${region.name}": ${region.size.x} wide x ${region.size.z} deep x ${region.size.y} tall ` +
        `(${region.volume} cells, ${region.palette.length} palette entries, ${region.bitsPerEntry} bits each)`,
    );
    if (region.tileEntities.length > 0) {
      const kinds = new Map<string, number>();
      for (const te of region.tileEntities) {
        const id = te.id ?? '(unnamed)';
        kinds.set(id, (kinds.get(id) ?? 0) + 1);
      }
      const summary = [...kinds].sort((a, b) => b[1] - a[1]).map(([id, n]) => `${n}x ${id}`).join(', ');
      log.info(`  tile entities: ${summary}`);
    }
  }

  const total = countPlaceable(schematic);
  log.info(`${total} blocks to place`);

  if (schematic.metadata.totalBlocks >= 0) {
    if (schematic.metadata.totalBlocks === total) {
      log.info(`matches Litematica's own count exactly — the bit unpacking is reading this file correctly`);
    } else {
      log.error(
        `Litematica recorded ${schematic.metadata.totalBlocks} blocks but we decoded ${total}. ` +
          'That gap means the block data is being misread — do NOT build from this.',
      );
      return 2;
    }
  }

  for (const warning of schematic.warnings) {
    log.warn(warning);
  }

  /**
   * The registry gate, run over every region's palette. This is where a schematic drawn on a modern
   * version meets a bot pinned to 1.20.1, and it is deliberately a plan-time hard failure: an
   * unresolvable block found now costs one command, and found later costs however many hours the
   * fleet spent building around the hole.
   *
   * The material bill is derived from the SAME resolution, so it counts the items the bot must
   * actually carry rather than the blocks the schematic draws. Those differ: flowing water is not
   * carried at all, and a wall sign is carried as an ordinary sign.
   */
  log.info('--- registry gate ---');
  const rejections: PaletteRejection[] = [];
  const paletteWarnings = new Set<string>();
  const itemBill = new Map<string, number>();
  const stackSizes = new Map<string, number>();
  const skipTally = new Map<string, number>();

  for (const region of schematic.regions) {
    const resolved = resolvePalette(region.palette);
    rejections.push(...resolved.rejections);
    for (const w of resolved.warnings) {
      paletteWarnings.add(w);
    }

    // One pass over the volume, attributing counts per palette index rather than per block.
    const perIndex = new Uint32Array(region.palette.length);
    for (let i = 0; i < region.indices.length; i += 1) {
      perIndex[region.indices[i] as number] += 1;
    }
    resolved.entries.forEach((entry, index) => {
      const n = perIndex[index] as number;
      if (entry && n > 0) {
        itemBill.set(entry.itemName, (itemBill.get(entry.itemName) ?? 0) + n);
        stackSizes.set(entry.itemName, entry.stackSize);
      }
    });
    for (const skip of resolved.skipped) {
      const n = perIndex[skip.paletteIndex] as number;
      if (skip.reason !== 'air' && n > 0) {
        skipTally.set(skip.reason, (skipTally.get(skip.reason) ?? 0) + n);
      }
    }
  }

  for (const warning of paletteWarnings) {
    log.warn(warning);
  }

  if (rejections.length > 0) {
    // Deduplicated: a palette carries one entry per block STATE, so a single unbuildable block can
    // appear a dozen times and bury everything else under near-identical lines.
    const grouped = new Map<string, { rejection: PaletteRejection; count: number }>();
    for (const r of rejections) {
      const key = `${r.reason} ${r.schematicName}`;
      const seen = grouped.get(key);
      if (seen) {
        seen.count += 1;
      } else {
        grouped.set(key, { rejection: r, count: 1 });
      }
    }
    log.error(`${grouped.size} block(s) cannot be built under the ${TARGET_VERSION} pin:`);
    for (const { rejection, count } of grouped.values()) {
      const suffix = count > 1 ? ` (${count} block states)` : '';
      log.error(`${formatRejections([rejection])[0]}${suffix}`);
    }
    log.error('nothing is ever substituted for air — fix the schematic or extend the tables in palette.ts');
    return 3;
  }

  log.info(`every palette entry resolves to a placeable item under ${TARGET_VERSION}`);
  for (const [reason, count] of skipTally) {
    log.info(`  ${count} blocks are ${reason} — produced by the world, not placed by the bot`);
  }

  log.info('--- material bill (items to carry) ---');
  let shulkerTotal = 0;
  let itemTotal = 0;
  const unstackable: string[] = [];
  for (const [name, count] of [...itemBill].sort((a, b) => b[1] - a[1])) {
    // Real stack size, not an assumed 64 — signs are 16 and buckets are 1.
    const stackSize = stackSizes.get(name) ?? 64;
    const stacks = Math.ceil(count / stackSize);
    const shulkers = Math.ceil(stacks / 27);
    shulkerTotal += shulkers;
    itemTotal += count;
    const note = stackSize === 1 ? ' — does NOT stack' : stackSize !== 64 ? ` — stacks to ${stackSize}` : '';
    log.info(`  ${String(count).padStart(7)}x ${name}  (${stacks} stacks, ~${shulkers} shulkers${note})`);
    if (stackSize === 1 && count > 1) {
      unstackable.push(`${count}x ${name}`);
    }
  }
  log.info(`${itemBill.size} distinct items, ${itemTotal} placements, roughly ${shulkerTotal} shulker boxes`);

  if (unstackable.length > 0) {
    // Worth calling out rather than leaving in the arithmetic: an unstackable item occupies one slot
    // each, so this cannot be hauled and needs a refill loop instead.
    log.warn(`unstackable material: ${unstackable.join(', ')} — one inventory slot each, so these`);
    log.warn('cannot simply be carried; they need a refill step (a bucket is reusable against a source)');
  }

  return 0;
}

/**
 * Sign accounts in, one at a time, caching a refresh token for each.
 *
 * Sequential on purpose. Each account needs a human to approve a code in a browser, and running
 * seven of those concurrently would put seven codes on screen at once with nothing saying which
 * belongs to which account — the exact confusion the profile-name check below exists to catch.
 */
async function loginAccounts(): Promise<number> {
  const config = loadConfig();
  const log = new Logger('login', config.logLevel);
  const path = rosterPath();
  const roster = loadRoster(path);

  const only = process.argv[3];
  const targets = only
    ? roster.accounts.filter((a) => a.username.toLowerCase() === only.toLowerCase())
    : roster.accounts;

  if (targets.length === 0) {
    log.error(`no account named "${only}" in ${path}`);
    log.error(`roster holds: ${roster.accounts.map((a) => a.username).join(', ')}`);
    return 1;
  }

  log.info(`signing in ${targets.length} account(s); already-cached ones are silent`);

  let failed = 0;
  let mismatched = 0;
  for (const account of targets) {
    try {
      const result = await login(account.username, MSA_CACHE_DIR, log.child(account.username));
      if (!result.matched) {
        mismatched += 1;
      } else if (result.fromCache) {
        log.info(`${account.username}: already signed in (cached token still valid)`);
      } else {
        log.info(`${account.username}: signed in and cached`);
      }
    } catch (error) {
      failed += 1;
      log.fail(`${account.username}: sign-in failed`, error);
    }
  }

  if (mismatched > 0) {
    log.error(`${mismatched} account(s) were approved as the wrong Minecraft profile — see above`);
    return 2;
  }
  if (failed > 0) {
    log.error(`${failed} account(s) failed to sign in`);
    return 1;
  }
  log.info('every account in the roster has a cached token; connections will be silent from here');
  return 0;
}

/**
 * Serve the fleet panel until interrupted.
 *
 * Binds to loopback by default. Reaching it from a laptop means setting PANEL_HOST=0.0.0.0, which
 * the panel permits but warns about — it is plain HTTP behind a bearer token, which is appropriate
 * for a private LAN and nothing more.
 */
async function panel(): Promise<number> {
  const config = loadConfig();
  const log = new Logger('panel', config.logLevel);

  const token = process.env['PANEL_TOKEN']?.trim() ?? '';
  if (token === '') {
    log.error('PANEL_TOKEN is not set. Generate one and put it in .env:');
    log.error('  node -e "console.log(require(\'node:crypto\').randomBytes(24).toString(\'hex\'))"');
    return 1;
  }

  const { startPanel } = await import('./panel/server.js');
  startPanel(
    {
      host: process.env['PANEL_HOST']?.trim() || '127.0.0.1',
      port: Number(process.env['PANEL_PORT']?.trim() || 8090),
      token,
      rosterPath: rosterPath(),
      proxiesPath: proxiesPath(),
      cacheDir: MSA_CACHE_DIR,
      webshareKey: process.env['WEBSHARE_API_KEY']?.trim() || undefined,
      target: { host: config.connection.host, port: config.connection.port },
      // Applies to every account regardless of rank — operator-confirmed for 6b6t.
      accountsPerIp: Number(process.env['ACCOUNTS_PER_IP']?.trim() || 3),
    },
    log,
  );

  // Runs until killed; nothing here resolves on its own.
  await new Promise<void>(() => {});
  return 0;
}

/**
 * Serve the egress relay until interrupted.
 *
 * Exists so a verification page can be opened from the same IP an account connects through, without
 * putting proxy credentials on the device doing the opening — see src/fleet/egressrelay.ts.
 */
async function relay(): Promise<number> {
  const config = loadConfig();
  const log = new Logger('relay', config.logLevel);
  const { startRelay, lanAddresses } = await import('./fleet/egressrelay.js');

  const egresses = loadProxies(proxiesPath());
  const host = process.env['RELAY_HOST']?.trim() || '0.0.0.0';
  const running = startRelay(
    { host, basePort: Number(process.env['RELAY_BASE_PORT']?.trim() || 1080), egresses },
    log,
  );

  const roster = loadRoster(rosterPath());
  const addresses = host === '0.0.0.0' ? lanAddresses() : [host];
  log.info('--- egress relay ---');
  log.info(`point a browser at one of: ${addresses.join(', ') || '127.0.0.1'}`);
  log.info('each port speaks BOTH SOCKS5 and HTTP, with no username or password:');
  for (const [name, port] of running.ports) {
    const users = roster.accounts.filter((a) => a.egress === name).map((a) => a.username);
    log.info(`  port ${port}  ->  ${name}${users.length > 0 ? `  (${users.join(', ')})` : ''}`);
  }
  log.info('Windows: Settings > Network & Internet > Proxy > Manual, use the address and port above.');
  log.info('Check https://icanhazip.com shows the proxy IP BEFORE opening a verification page.');

  await new Promise<void>(() => {});
  return 0;
}

async function main(): Promise<void> {
  const command = process.argv[2] ?? 'help';
  let code = 0;

  switch (command) {
    case 'plan':
      code = await planOnly();
      break;
    case 'build':
      code = await build();
      break;
    case 'probe':
      code = await probe();
      break;
    case 'lobby':
      code = await lobby();
      break;
    case 'schematic':
      code = await schematicReport();
      break;
    case 'login':
      code = await loginAccounts();
      break;
    case 'bootstrap':
      code = await runBootstrap(process.argv[3], process.argv[4]);
      break;
    case 'panel':
      code = await panel();
      break;
    case 'survey':
      code = await runSurvey(process.argv[3]);
      break;
    case 'hoppers':
      code = await runHopperPass(process.argv[3]);
      break;
    case 'blocks':
      code = await runBlockPass(process.argv[3]);
      break;
    case 'chests':
      code = await runChestPass(process.argv[3]);
      break;
    case 'rehome':
      code = await (await import('./rehomerun.js')).runRehome(process.argv[3]);
      break;
    case 'relay':
      code = await relay();
      break;
    default:
      usage();
      code = command === 'help' ? 0 : 1;
  }

  process.exitCode = code;
}

main().catch((error: unknown) => {
  const log = new Logger('fatal', 'error');
  // A join failure is a diagnosis, not a crash. Distinct exit codes so an unattended run says WHY it
  // stopped instead of bottoming out downstream in something misleading like "no serviceable elytra".
  if (error instanceof JoinError) {
    log.error(`could not join: ${error.message}`);
    process.exitCode = JOIN_EXIT_CODES[error.verdict] ?? 3;
    return;
  }
  log.fail('unhandled', error);
  process.exitCode = 1;
});
