// @ts-check
/**
 * @file The gate that makes `// @ts-check` mean something in src/ui.
 *
 * WHY it exists: every file in this module opens with `// @ts-check` and carries JSDoc types on its
 * exports, and until this test nothing ever ran a type checker over any of it — no `tsconfig.json`,
 * no `typescript` dependency, no `typecheck` script, and `tools/test.mjs` runs only `node:test`.
 * The first pass found seven real defects the annotations were supposed to prevent, including a
 * published `MapView.drawCorner` typedef two parameters behind its own implementation, which
 * silently disabled checking at the one call site that decides where the map lands on a phone.
 * An unenforced annotation is decoration.
 *
 * WHAT it checks: `src/ui/tsconfig.json` — the same config `npx tsc -p src/ui` uses by hand, so
 * there is one definition of the contract — over the files this module owns. Diagnostics reported
 * in files OUTSIDE that list (`src/core/types.js`, `src/ui/audio.js`, which belong to other
 * builders) are printed as context and do not fail: a gate that goes red for someone else's edit
 * is a gate that gets ignored.
 *
 * WHEN it skips: `typescript` is a dev-only tool and is not in `package.json` yet (adding it is the
 * integrator's call — see the note this test prints). Without it the test skips loudly rather than
 * failing, so a fresh clone still runs green, and it starts gating the moment the dependency lands.
 *
 * Run: `node src/ui/typecheck.test.mjs`
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CONFIG = path.join(HERE, 'tsconfig.json');

/** What the integrator has to add for this gate to run everywhere, printed when it cannot. */
const MISSING = [
  'typecheck: SKIPPED — no `typescript` resolvable from this repo.',
  'To turn this gate on for every run and in CI, the integrator adds:',
  '  package.json  devDependencies: { "typescript": "^5" }',
  '  package.json  scripts: { "typecheck": "tsc -p src/ui" }   (one -p per module that has a tsconfig)',
  'Nothing else changes: src/ui/tsconfig.json is already checked in and this test picks it up.',
].join('\n');

/**
 * Load the TypeScript compiler if this repo has one. Resolved from the project root as well as
 * from here, so a hoisted install in a monorepo is still found.
 * @returns {any|null}
 */
function loadTypeScript() {
  for (const from of [import.meta.url, path.join(HERE, '..', '..', 'package.json')]) {
    try {
      return createRequire(from)('typescript');
    } catch (err) {
      // Try the next resolution root; a genuinely absent dependency skips the test below.
    }
  }
  return null;
}

/**
 * Every shipped `.js` file under src/ui, relative to it, read off the DISK.
 * @param {string} dir absolute
 * @param {string} [prefix]
 * @returns {string[]}
 */
function shippedFiles(dir, prefix = '') {
  /** @type {string[]} */
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) out.push(...shippedFiles(path.join(dir, entry.name), `${prefix}${entry.name}/`));
    else if (entry.name.endsWith('.js')) out.push(prefix + entry.name);
  }
  return out;
}

test('every shipped src/ui file is in the type-check list (the list is read off the disk)', (t) => {
  // WHY: `tsconfig.json`'s `files` is a hand-written list, and the gate below only FAILS on
  // diagnostics inside it — anything else is printed as "not this module's to fix". So a new file
  // nobody added to the list is type-checked by nobody while still opening with `// @ts-check`:
  // the Deep wave added `audio/cues-deep.js` and `audio/dread.js`, and the gate stayed green
  // without ever having looked at either. A list beside the real thing drifts in the member nobody
  // transcribed; the directory is the real thing.
  const ts = loadTypeScript();
  if (ts === null) {
    t.skip(MISSING);
    return;
  }
  const read = ts.readConfigFile(CONFIG, ts.sys.readFile);
  const listed = new Set((read.config.files || []).map((/** @type {string} */ f) => f.replace(/\\/g, '/')));
  const onDisk = shippedFiles(HERE);
  // A floor, so a walk that silently found nothing cannot pass vacuously.
  assert.ok(onDisk.length >= 15, `walked src/ui (${onDisk.length} shipped files)`);
  assert.deepEqual(
    onDisk.filter((f) => !listed.has(f)),
    [],
    'shipped files missing from src/ui/tsconfig.json "files" — nothing type-checks them',
  );
  assert.deepEqual(
    [...listed].filter((f) => !onDisk.includes(f)),
    [],
    'src/ui/tsconfig.json names files that no longer exist',
  );
});

test('src/ui type-checks clean: the `// @ts-check` in every file is actually enforced', (t) => {
  const ts = loadTypeScript();
  if (ts === null) {
    t.diagnostic(MISSING);
    t.skip(MISSING);
    return;
  }

  const read = ts.readConfigFile(CONFIG, ts.sys.readFile);
  assert.equal(read.error, undefined, `src/ui/tsconfig.json is readable: ${JSON.stringify(read.error)}`);
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, HERE, undefined, CONFIG);
  assert.deepEqual(
    parsed.errors.map((/** @type {any} */ e) => ts.flattenDiagnosticMessageText(e.messageText, ' ')),
    [],
    'src/ui/tsconfig.json parses',
  );
  assert.ok(parsed.fileNames.length >= 6, `the config names this module's files (${parsed.fileNames.length})`);

  const program = ts.createProgram(parsed.fileNames, parsed.options);
  /** The files this gate is responsible for, by absolute path. */
  const owned = new Set(parsed.fileNames.map((/** @type {string} */ f) => path.resolve(f)));

  /** @type {string[]} */
  const mine = [];
  /** @type {string[]} */
  const others = [];
  for (const d of ts.getPreEmitDiagnostics(program)) {
    const message = ts.flattenDiagnosticMessageText(d.messageText, ' ');
    if (d.file === undefined) {
      others.push(`(no file) TS${d.code}: ${message}`);
      continue;
    }
    const where = d.start === undefined ? { line: 0, character: 0 } : d.file.getLineAndCharacterOfPosition(d.start);
    const line = `${path.relative(path.join(HERE, '..', '..'), d.file.fileName).replace(/\\/g, '/')}(${where.line + 1},${where.character + 1}): TS${d.code}: ${message}`;
    if (owned.has(path.resolve(d.file.fileName))) mine.push(line);
    else others.push(line);
  }

  if (others.length > 0) {
    t.diagnostic(`outside src/ui's own files (not this module's to fix):\n  ${others.join('\n  ')}`);
  }
  assert.deepEqual(mine, [], `src/ui type errors:\n  ${mine.join('\n  ')}`);
});
