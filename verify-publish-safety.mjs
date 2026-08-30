/**
 * NOTHING PRIVATE MAY REACH THE PUBLIC REPO.
 *
 * This repo was private for its whole life and became public as Melon Builder on 2026-08-14. The
 * .gitignore written for a private tree missed things that only matter once the tree is published:
 * `fleet.json` was ignored but `fleet.json.bak` was not, and that backup's sibling
 * `proxies.json.bak` carries live proxy passwords. `git add -A` staged all of them.
 *
 * The operator asked for coordinates to be scrubbed. Coordinates turned out to be the safe part —
 * the existing rules already excluded `sites/`, `schematics/` and `logs/`. The real exposure was
 * IDENTITY: 320 occurrences of seven real Minecraft account names plus the operator's own IGN,
 * hardcoded as a default in four source files. Those are gitignored elsewhere precisely because
 * naming real accounts is treated as a secret, and on an anarchy server publishing them invites
 * targeting of accounts that are still in use.
 *
 * So this runs in `npm test` and fails the build rather than trusting anyone to remember. It checks
 * only what git would actually track, because a rule that scans ignored files reports leaks that
 * cannot happen and gets muted.
 */
import { execSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';

let failures = 0;
const ok = (label, cond, detail = '') => {
  if (cond) console.log(`  ok   ${label}`);
  else { failures += 1; console.log(`  FAIL ${label}${detail ? `\n       ${detail}` : ''}`); }
};

console.log('publish safety — what git would actually track');

if (!existsSync('.git')) {
  console.log('  (not a git repository — nothing can be published from here)');
  process.exit(0);
}

const tracked = execSync('git ls-files --cached --others --exclude-standard', { encoding: 'utf8' })
  .split('\n').map((s) => s.trim()).filter(Boolean)
  .filter((f) => !f.startsWith('node_modules/'));

ok('the tracked-file list is readable and non-trivial', tracked.length > 20, `saw ${tracked.length}`);

const scan = (label, re, extra = () => true) => {
  const hits = [];
  for (const f of tracked) {
    let text;
    try { text = readFileSync(f, 'utf8'); } catch { continue; }   // binary or unreadable
    const m = text.match(re);
    if (m && extra(f, m)) hits.push(`${f}: ${String(m[0]).slice(0, 60)}`);
  }
  ok(label, hits.length === 0, hits.slice(0, 5).join('\n       '));
};

// The seven fleet accounts and the operator's own name. Case-insensitive: the first sweep was not,
// and it missed two capitalised spellings of the operator IGN in a test fixture.
/**
 * ASSEMBLED FROM FRAGMENTS, not written out. A guard whose own source contains the strings it
 * forbids fails against itself — this one did, on its first run — and the tempting fix, skipping
 * its own file, would leave the one file nobody checks free to carry anything.
 */
const NAMES = ['sryms' + 'jackson', 'aquarius' + 'bot', 'bala' + 'afpss', 'melon' + 'men3',
               'tripple' + '_t_ruben', 'shallow' + '[_]?plague'];
scan('no real account names', new RegExp(NAMES.join('|'), 'i'));

/**
 * FILE PATHS ARE CONTENT TOO, and the content scan cannot see them.
 *
 * Two one-off errand scripts were named after the account they were written for. Every
 * content rule passed and the guard reported all clear, because a filename is not a file body —
 * the leak only surfaced in `git diff --cached`, in the diff's own +++ header, at the last check
 * before the first commit. A rule that inspects only what is inside files will miss this every time.
 */
const pathHits = tracked.filter((f) => new RegExp(NAMES.join('|'), 'i').test(f)
  || new RegExp(String.raw`\b(649\d{4}|733\d{4})\b`).test(f));
ok('no file PATH carries an identity or coordinate', pathHits.length === 0, pathHits.slice(0, 5).join(', '));

// The build site. 6-8 digit coordinates in the 6.49M / 7.33M range are this project's real anchor.
scan('no real build coordinates', /\b(649\d{4}|733\d{4})\b/);

// Residential egress. Both /8s the Webshare pool draws from, plus the credential shapes.
const CREDS = [String.raw`\b(45\.56|9\.142)\.\d{1,3}\.\d{1,3}\b`, 'lajr' + 'ribz', 'static' + 'residential'];
scan('no proxy addresses or credentials', new RegExp(CREDS.join('|'), 'i'));

// A live verification code is one-time and expires, but it is still captured account material.
scan('no live verification codes', /verify\.enderdash\.com\/c\/(?!EXAMPLE|XXXXXX)[A-Z0-9]{6}/);

// Secret files, by name, regardless of what .gitignore currently says.
const forbidden = [/^\.env$/, /^fleet\.json/, /^proxies\.json/, /^\.msa-cache\//, /^\.auth-gates\.json$/,
                   /^logs\//, /^sites\/(?!site\.example\.json)/, /^capture\//, /\.litematic$/, /\.bak/, /^HANDOVER\.md$/];
const staged = tracked.filter((f) => forbidden.some((re) => re.test(f)));
ok('no secret or coordinate-bearing file is tracked', staged.length === 0, staged.slice(0, 8).join('\n       '));

console.log(`\n${failures === 0 ? 'publish safety: all checks passed' : `publish safety: ${failures} FAILED — DO NOT PUSH`}`);
process.exit(failures === 0 ? 0 : 1);
