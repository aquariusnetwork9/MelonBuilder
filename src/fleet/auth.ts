/**
 * Microsoft device-code login, one account at a time, into the same token cache mineflayer uses.
 *
 * No password is ever typed into this program. Microsoft issues a short code, the operator approves
 * it on Microsoft's own site in whatever browser they like, and a refresh token lands in the cache
 * folder. Every later connection is silent.
 *
 * THE SETTINGS BELOW ARE NOT ARBITRARY. They are copied from minecraft-protocol's own
 * `validateOptions` (node_modules/minecraft-protocol/src/client/microsoftAuth.js): flow 'live', the
 * MinecraftNintendoSwitch title, deviceType 'Nintendo', and the username string as the cache key.
 * Differ on any of them and prismarine-auth writes a cache mineflayer will not read — so the login
 * appears to succeed and the bot still prompts for a code on every single connection.
 */
import { createRequire } from 'node:module';

import type { Logger } from './../logger.js';

const require = createRequire(import.meta.url);

interface JavaProfile {
  readonly id?: string;
  readonly name?: string;
  readonly error?: string;
}
interface AuthflowLike {
  getMinecraftJavaToken(options: { fetchProfile: boolean }): Promise<{ token: string; profile?: JavaProfile }>;
}
interface MsaCodeResponse {
  readonly user_code?: string;
  readonly verification_uri?: string;
  readonly message?: string;
  readonly expires_in?: number;
}

export interface LoginResult {
  /** The name we asked for — also the cache key. */
  readonly username: string;
  /** The in-game name of whatever account was actually approved. */
  readonly profileName: string | null;
  /** False when the approved account is not the one we asked for. */
  readonly matched: boolean;
  /** True when an existing cached token was reused and no browser step was needed. */
  readonly fromCache: boolean;
}

/**
 * Authenticate one account.
 *
 * `expectedName` guards the mistake this whole command exists to make safe: with seven accounts,
 * approving the wrong Microsoft account in the browser is easy, silent, and produces a bot that logs
 * in perfectly well as somebody else. prismarine-auth keys its cache on the string we pass, not on
 * who actually approved, so nothing downstream would ever notice.
 */
export interface PendingCode {
  readonly userCode: string;
  readonly verificationUri: string;
  readonly expiresInSeconds: number | null;
}

/** sha1(username) truncated to 6 hex — how prismarine-auth names this account's cache files. */
export function cacheKeyFor(username: string): string {
  return createHashSync(username);
}

function createHashSync(input: string): string {
  const { createHash } = require('node:crypto') as typeof import('node:crypto');
  return createHash('sha1').update(input, 'binary').digest('hex').slice(0, 6);
}

/**
 * Whether this account already has a Minecraft token cached, without doing any network work.
 *
 * `mca` is the Minecraft-account cache specifically; the `live` and `xbl` caches can exist for an
 * account that never finished the Java half, so checking those would report success too early.
 */
export function hasCachedToken(username: string, cacheDir: string): boolean {
  const { existsSync } = require('node:fs') as typeof import('node:fs');
  const { join } = require('node:path') as typeof import('node:path');
  return existsSync(join(cacheDir, `${cacheKeyFor(username)}_mca-cache.json`));
}

export async function login(
  username: string,
  cacheDir: string,
  log: Logger,
  onCode?: (code: PendingCode) => void,
): Promise<LoginResult> {
  const { Authflow, Titles } = require('prismarine-auth') as {
    Authflow: new (
      username: string,
      cache: string,
      options: Record<string, unknown>,
      codeCallback?: (data: MsaCodeResponse) => void,
    ) => AuthflowLike;
    Titles: Record<string, string>;
  };

  let promptedForCode = false;
  const handleCode = (data: MsaCodeResponse): void => {
    promptedForCode = true;
    if (onCode) {
      onCode({
        userCode: data.user_code ?? '',
        verificationUri: data.verification_uri ?? 'https://www.microsoft.com/link',
        expiresInSeconds: typeof data.expires_in === 'number' ? data.expires_in : null,
      });
    }
    const minutes = data.expires_in ? Math.floor(data.expires_in / 60) : null;
    const lines = [
      '',
      '='.repeat(68),
      `  SIGN IN AS:  ${username}`,
      '',
      `  1. Open:   ${data.verification_uri ?? 'https://www.microsoft.com/link'}`,
      `  2. Enter:  ${data.user_code ?? '(see the message below)'}`,
      '',
      `  Approve with the Microsoft account that owns ${username} — NOT whichever account`,
      '  your browser happens to be signed in as. The name is checked afterwards.',
      minutes ? `  The code expires in about ${minutes} minutes.` : '',
      '='.repeat(68),
      '',
    ].filter((l) => l !== '');
    process.stdout.write(`${lines.join('\n')}\n`);
    if (!data.user_code && data.message) {
      process.stdout.write(`${data.message}\n`);
    }
  };

  const flow = new Authflow(
    username,
    cacheDir,
    {
      flow: 'live',
      // Not MinecraftJava, despite this being a Java login — minecraft-protocol authenticates as the
      // Nintendo Switch title, and the cache is only shared if we claim to be the same client.
      authTitle: Titles['MinecraftNintendoSwitch'],
      deviceType: 'Nintendo',
    },
    handleCode,
  );

  const { profile } = await flow.getMinecraftJavaToken({ fetchProfile: true });

  if (!profile || profile.error || !profile.name) {
    throw new Error(
      `signed in, but no Minecraft profile came back for ${username} — does that account own Minecraft Java?`,
    );
  }

  const matched = profile.name.toLowerCase() === username.toLowerCase();
  if (!matched) {
    log.error(`approved account is "${profile.name}", but the roster asked for "${username}"`);
    log.error('the cached token is now under the WRONG key — delete it and sign in again, or the');
    log.error(`bot will connect as "${profile.name}" every time it thinks it is "${username}"`);
  }

  return { username, profileName: profile.name, matched, fromCache: !promptedForCode };
}
