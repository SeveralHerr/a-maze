// @ts-check
/**
 * @file The gate that makes `// @ts-check` mean something in src/renderer.
 *
 * WHY it exists: all 23 source files in this module open with `// @ts-check` and carry thorough
 * JSDoc — the gauntlet's own review cited that as the module's engineering hygiene — and until this
 * test nothing had ever run a type checker over any of it. An unenforced annotation is decoration,
 * and the errors it hides are real: a `@param` that says three arguments while the call site passes
 * four is invisible to 117 behavioural tests, because the runtime simply ignores the extra one.
 *
 * WHAT it checks: `src/renderer/tsconfig.json` — the same config `tsc -p src/renderer` uses, so
 * there is one definition of the contract — over the files this module owns. Diagnostics in files
 * OUTSIDE that list (`src/core/types.js`, `src/core/rng.js`, `src/maze/constants.js`, which belong
 * to other builders) are printed as context and do not fail: a gate that goes red for someone
 * else's edit is a gate that gets ignored.
 *
 * WHEN it skips: `typescript` is a dev-only tool and is not in `package.json` yet (adding it is the
 * integrator's call — see the note this test prints). Without it the test skips loudly rather than
 * failing, so a fresh clone still runs green, and it starts gating the moment the dependency lands.
 * `src/state` and `src/ui` ship the same gate in the same shape.
 *
 * Run: `node src/renderer/typecheck.test.mjs`
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readdirSync } from 'node:fs';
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
  '  package.json  scripts: { "typecheck": "tsc -p src/state && tsc -p src/ui && tsc -p src/renderer" }',
  'Nothing else changes: src/renderer/tsconfig.json is already checked in and this test picks it up.',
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
 * Every `.js` source file this module owns, relative to `src/renderer`, sorted.
 * @returns {string[]}
 */
function sourceFiles() {
  /** @type {string[]} */
  const out = [];
  for (const f of readdirSync(HERE)) if (f.endsWith('.js')) out.push(f);
  for (const f of readdirSync(path.join(HERE, 'tilesets'))) if (f.endsWith('.js')) out.push('tilesets/' + f);
  return out.sort();
}

test('src/renderer type-checks clean: the `// @ts-check` in every file is actually enforced', (t) => {
  const ts = loadTypeScript();
  if (ts === null) {
    t.diagnostic(MISSING);
    t.skip(MISSING);
    return;
  }

  const read = ts.readConfigFile(CONFIG, ts.sys.readFile);
  assert.equal(read.error, undefined, `src/renderer/tsconfig.json is readable: ${JSON.stringify(read.error)}`);
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, HERE, undefined, CONFIG);
  assert.deepEqual(
    parsed.errors.map((/** @type {any} */ e) => ts.flattenDiagnosticMessageText(e.messageText, ' ')),
    [],
    'src/renderer/tsconfig.json parses',
  );

  // The `files` list is a hand-maintained copy of "the source files in src/renderer", and a copy of
  // the truth asserted against itself is decoration: add a tileset, forget to list it, and this
  // gate goes on passing while never looking at it. So the list is checked against the directory.
  // Derived, not transcribed — the gate grows when the module does.
  const owned = new Set(parsed.fileNames.map((/** @type {string} */ f) => path.resolve(f)));
  const sources = sourceFiles();
  assert.ok(sources.length >= 20, `src/renderer's source files were listed (${sources.length})`);
  const unchecked = sources.filter((f) => !owned.has(path.resolve(HERE, f)));
  assert.deepEqual(unchecked, [], `src/renderer source files missing from tsconfig.json "files": ${unchecked.join(', ')}`);

  const program = ts.createProgram(parsed.fileNames, parsed.options);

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
    const at = d.start === undefined ? { line: 0, character: 0 } : d.file.getLineAndCharacterOfPosition(d.start);
    const where = path.relative(ROOT, d.file.fileName).split(path.sep).join('/');
    const line = `${where}(${at.line + 1},${at.character + 1}): TS${d.code}: ${message}`;
    if (owned.has(path.resolve(d.file.fileName))) mine.push(line);
    else others.push(line);
  }

  if (others.length > 0) {
    t.diagnostic(`outside src/renderer's own files (not this module's to fix):\n  ${others.join('\n  ')}`);
  }
  assert.deepEqual(mine, [], `src/renderer type errors:\n  ${mine.join('\n  ')}`);
});
