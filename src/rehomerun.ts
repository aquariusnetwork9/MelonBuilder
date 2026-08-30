/**
 * One-shot fleet maintenance: move accounts' homes onto the shared open-sky spot by the supply
 * chest — `npm run rehome -- <username>` for one account, or bare for the ENTIRE roster in
 * sequence.
 *
 * Exists because the operator wants every bot to share one home location, and because homes rot:
 * the build grows over the spot an account called home months ago, and the first anyone hears of
 * it is a bot teleporting into a 1-block pocket mid-campaign. This runs the same rehome the
 * drivers trigger reactively, but on demand and fleet-wide, so the standardisation does not wait
 * for seven separate emergencies.
 */
import { Vec3 } from 'vec3';

import { loadConfig } from './config.js';
import { connectionForAccount, rosterPath } from './fleet/connection.js';
import { rehome, takeoffLadder } from './fleet/rehome.js';
import { loadRoster } from './fleet/roster.js';
import { HoverPilot } from './flight/hover.js';
import { Logger } from './logger.js';
import { describe, loadBuildFile } from './plan/buildfile.js';
import { connectWithRetry, type Session } from './session.js';
import { Supplier } from './supply.js';
import { reachSite, settleChunks } from './survey.js';

export async function runRehome(username?: string): Promise<number> {
  const config = loadConfig();
  const log = new Logger('rehome', config.logLevel);

  const placement = loadBuildFile(process.env['STASH_BUILD_FILE'] ?? './sites/build.json');
  log.info(describe(placement));
  if (placement.supplyChest === null) {
    log.error('no supply chest in the build file — there is nothing to anchor the shared home to');
    return 1;
  }
  const supplyChest = new Vec3(placement.supplyChest.x, placement.supplyChest.y, placement.supplyChest.z);

  const roster = loadRoster(rosterPath());
  const targets = username
    ? roster.accounts.filter((a) => a.username.toLowerCase() === username.toLowerCase())
    : roster.accounts;
  if (targets.length === 0) {
    log.error(`no account named "${username}" in the roster`);
    return 1;
  }
  const homeName = (process.env['STASH_HOME_NAME'] ?? 'stash').trim();

  if (!username) {
    log.warn(
      'sweeping the WHOLE roster — connecting an account that is already online elsewhere will ' +
        'kick its running pass. Name accounts one at a time if any of the fleet is mid-campaign.',
    );
  }

  let failed = 0;
  for (const account of targets) {
    log.info(`--- ${account.username} ---`);
    let session: Session;
    try {
      session = await connectWithRetry(connectionForAccount(config, account.username, log), log.child(account.username));
    } catch (error) {
      log.fail(`${account.username}: could not connect`, error);
      failed += 1;
      continue;
    }

    const bot = session.bot;
    try {
      const anchor = new Vec3(placement.anchor.x, placement.anchor.y, placement.anchor.z);
      if (!(await reachSite(bot, anchor, homeName, log))) {
        log.error(`${account.username}: could not reach the site`);
        failed += 1;
        continue;
      }
      await settleChunks(bot, log, Number(process.env['SURVEY_SETTLE_MS'] ?? 15_000));

      // An elytra is required — the trip to the chest is flown. The gear chest supplies one.
      const gearChest = placement.gearChest ?? placement.supplyChest;
      const supplier = new Supplier(
        bot,
        config.build,
        log.child('gear'),
        new Vec3(gearChest.x, gearChest.y, gearChest.z),
        // Boxes opened during this errand stand beside the chest and go back into it — same rules
        // as the passes.
        true,
      );
      const pilot = new HoverPilot(bot, log.child('pilot'));
      supplier.useFerry((chest) => pilot.ferryTo(chest));
      await supplier.replenish('elytra', 1);

      /**
       * Flight is the fast way to the chest, not a requirement — rehome() walks when it must.
       * The first validation run failed an account standing 20 blocks from the chest because the
       * gear chest happened to be out of elytra; that is a supply report, not a reason to keep a
       * roofed home.
       */
      if (!(await takeoffLadder(bot, pilot, log))) {
        log.warn(`${account.username}: not airborne (sealed in, or no elytra) — doing the errand on foot`);
      }

      if (await rehome(bot, pilot, homeName, supplyChest, log)) {
        log.info(`${account.username}: home moved to the shared spot`);
      } else {
        failed += 1;
      }
    } catch (error) {
      log.fail(`${account.username}: rehome errand failed`, error);
      failed += 1;
    } finally {
      session.stop('rehome errand complete');
      // Let the disconnect settle before the next account rides the same proxy.
      await new Promise((resolve) => setTimeout(resolve, 3_000));
    }
  }

  if (failed > 0) {
    log.error(`${failed} of ${targets.length} account(s) still have their old home`);
    return 2;
  }
  log.info(`every targeted account now shares the same open-sky home beside the supply chest`);
  return 0;
}
