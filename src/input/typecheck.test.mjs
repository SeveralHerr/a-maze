// @ts-check
/**
 * @file The gate that makes `// @ts-check` mean something in src/input.
 *
 * WHY it exists: this module's public surface is almost entirely JSDoc. There is no build step, so
 * the typedefs on `Input`, `InputOptions`, `TouchOverlay` and `BindingTables` ARE the contract that
 * `src/main.js` and the tools code against — and until this test nothing ever ran a type checker
 * over any of it. The first pass found three real defects the annotations were supposed to prevent:
 *
 *  - `HOLD`'s hand-written `@type` pinned six slots and never learned about `SWING`, so every
 *    `HOLD.SWING` in the module — `bindings.js`'s pad table, `applyPadHold`, `poll()` — was a type
 *    error. The module's own hold vocabulary disagreed with itself, in the exact file that owns it.
 *  - `radialDeadzone`'s `out` sink was typed `{0:number, 1:number}`, which the `Float64Array`
 *    scratch every real caller passes does not satisfy. The annotation described a call that is
 *    never made and rejected the one that always is.
 *  - `@see ARCHITECTURE.md §…` reported TS1127 "Invalid character" in two files: `@see` parses its
 *    argument as a reference, and `§` is not a legal identifier character.
 *
 * None of those could fail a unit test, and all three are the kind of thing a reader trusts.
 *
 * WHAT it checks: `src/input/tsconfig.json` — the same config `npx tsc -p src/input` uses by hand,
 * so there is one definition of the contract — over the files this module owns. Diagnostics in
 * files OUTSIDE that list (`src/core/types.js`, `src/core/math.js`) are printed as context and do
 * not fail: a gate that goes red for another builder's edit is a gate that gets ignored.
 *
 * WHEN it skips: `typescript` is a dev-only tool and is not in `package.json` yet (adding it is the
 * integrator's call — see the note this test prints). Without it the test skips loudly rather than
 * failing, so a fresh clone still runs green, and it starts gating the moment the dependency lands.
 *
 * Run: `node src/input/typecheck.test.mjs`
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..', '..');
const CONFIG = path.join(HERE, 'tsconfig.json');

/** What the integrator has to add for this gate to run everywhere, printed when it cannot. */
const MISSING = [
  'typecheck: SKIPPED — no `typescript` resolvable from this repo.',
  'To turn this gate on for every run and in CI, the integrator adds:',
  '  package.json  devDependencies: { "typescript": "^5" }',
  '  package.json  scripts: { "typecheck": "tsc -p src/input" }   (one -p per module with a tsconfig)',
  'Nothing else changes: src/input/tsconfig.json is already checked in and this test picks it up.',
].join('\n');

/**
 * Load the TypeScript compiler if this repo has one. Resolved from the project root as well as
 * from here, so a hoisted install in a monorepo is still found.
 * @returns {any|null}
 */
function loadTypeScript() {
  for (const from of [import.meta.url, path.join(ROOT, 'package.json')]) {
    try {
      return createRequire(from)('typescript');
    } catch {
      // Try the next resolution root; a genuinely absent dependency skips the test below.
    }
  }
  return null;
}

/**
 * Render one diagnostic as `path(line,col): TSxxxx: message`, repo-relative and slash-separated so
 * the same string is produced on Windows and CI.
 * @param {any} ts
 * @param {any} d
 * @returns {string}
 */
function formatDiagnostic(ts, d) {
  const message = ts.flattenDiagnosticMessageText(d.messageText, ' ');
  if (d.file === undefined) return `(no file) TS${d.code}: ${message}`;
  const at = d.start === undefined ? { line: 0, character: 0 } : d.file.getLineAndCharacterOfPosition(d.start);
  const where = path.relative(ROOT, d.file.fileName).replace(/\\/g, '/');
  return `${where}(${at.line + 1},${at.character + 1}): TS${d.code}: ${message}`;
}

test('src/input type-checks clean: the `// @ts-check` in every file is actually enforced', (t) => {
  const ts = loadTypeScript();
  if (ts === null) {
    t.diagnostic(MISSING);
    t.skip(MISSING);
    return;
  }

  const read = ts.readConfigFile(CONFIG, ts.sys.readFile);
  assert.equal(read.error, undefined, `src/input/tsconfig.json is readable: ${JSON.stringify(read.error)}`);
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, HERE, undefined, CONFIG);
  assert.deepEqual(
    parsed.errors.map((/** @type {any} */ e) => ts.flattenDiagnosticMessageText(e.messageText, ' ')),
    [],
    'src/input/tsconfig.json parses',
  );
  // Every runtime file this module ships. Read off the DIRECTORY, not transcribed: a hand-written
  // list beside the real one is decoration, and the drift arrives in the file nobody remembered to
  // add — `focus.js` was written, checked in, and would have type-checked nowhere until someone
  // noticed. The floor keeps a glob that silently matched nothing from passing vacuously.
  const shipped = fs
    .readdirSync(HERE)
    .filter((f) => f.endsWith('.js'))
    .sort();
  assert.ok(shipped.length >= 4, `expected at least 4 runtime files in src/input, found ${shipped.length}`);
  const named = new Set(parsed.fileNames.map((/** @type {string} */ f) => path.basename(f)));
  for (const f of shipped) {
    assert.ok(named.has(f), `tsconfig.json names ${f} — otherwise this gate checks less than it claims`);
  }

  const program = ts.createProgram(parsed.fileNames, parsed.options);
  /** The files this gate is responsible for, by absolute path. */
  const owned = new Set(parsed.fileNames.map((/** @type {string} */ f) => path.resolve(f)));

  /** @type {string[]} */
  const mine = [];
  /** @type {string[]} */
  const others = [];
  for (const d of ts.getPreEmitDiagnostics(program)) {
    const line = formatDiagnostic(ts, d);
    if (d.file !== undefined && owned.has(path.resolve(d.file.fileName))) mine.push(line);
    else others.push(line);
  }

  if (others.length > 0) {
    t.diagnostic(`outside src/input's own files (not this module's to fix):\n  ${others.join('\n  ')}`);
  }
  assert.deepEqual(mine, [], `src/input type errors:\n  ${mine.join('\n  ')}`);
});
