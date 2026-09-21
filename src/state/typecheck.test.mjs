// @ts-check
/**
 * @file The gate that makes `// @ts-check` mean something in src/state.
 *
 * WHY it exists: every file in this module opens with `// @ts-check` and carries thorough JSDoc,
 * and until this test nothing ever ran a type checker over any of it — no `tsconfig.json`, no
 * `typescript` dependency, no `typecheck` script, and CI runs only `npm test`, `validate-mazes` and
 * `stress`. The module already carries a `@ts-expect-error` and several `/** @type {any} *\/` casts
 * whose continued necessity nobody could confirm, which is the state an unenforced annotation
 * always decays to: decoration. (An unnecessary `@ts-expect-error` is itself an error under
 * `checkJs`, so this gate also tells us when one can be deleted.)
 *
 * WHAT it checks: `src/state/tsconfig.json` — the same config `npx tsc -p src/state` uses by hand, so
 * there is one definition of the contract — over the files this module owns. Diagnostics reported
 * in files OUTSIDE that list (`src/core/types.js`, `src/maze/constants.js`, which belong to other
 * builders) are printed as context and do not fail: a gate that goes red for someone else's edit
 * is a gate that gets ignored.
 *
 * WHEN it skips: `typescript` is a dev-only tool and is not in `package.json` yet (adding it is the
 * integrator's call — see the note this test prints). Without it the test skips loudly rather than
 * failing, so a fresh clone still runs green, and it starts gating the moment the dependency lands.
 *
 * Run: `node src/state/typecheck.test.mjs`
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
  '  package.json  scripts: { "typecheck": "tsc -p src/state && tsc -p src/ui" }   (one -p per module with a tsconfig)',
  'Nothing else changes: src/state/tsconfig.json is already checked in and this test picks it up.',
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

test('src/state type-checks clean: the `// @ts-check` in every file is actually enforced', (t) => {
  const ts = loadTypeScript();
  if (ts === null) {
    t.diagnostic(MISSING);
    t.skip(MISSING);
    return;
  }

  const read = ts.readConfigFile(CONFIG, ts.sys.readFile);
  assert.equal(read.error, undefined, `src/state/tsconfig.json is readable: ${JSON.stringify(read.error)}`);
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, HERE, undefined, CONFIG);
  assert.deepEqual(
    parsed.errors.map((/** @type {any} */ e) => ts.flattenDiagnosticMessageText(e.messageText, ' ')),
    [],
    'src/state/tsconfig.json parses',
  );
  assert.ok(parsed.fileNames.length >= 6, `the config names this module's files (${parsed.fileNames.length})`);

  // The `files` list in tsconfig.json is a hand-maintained copy of "the source files in src/state",
  // and a copy of the truth asserted against itself is decoration: add a new module file, forget to
  // list it, and this gate goes on passing while never looking at it. So the list is checked
  // against the directory. Derived, not transcribed — the gate grows when the module does.
  /** The files this gate is responsible for, by absolute path. */
  const owned = new Set(parsed.fileNames.map((/** @type {string} */ f) => path.resolve(f)));
  const sources = readdirSync(HERE)
    .filter((f) => f.endsWith('.js') && !f.endsWith('.test.mjs'))
    .map((f) => path.resolve(HERE, f));
  assert.ok(sources.length >= 6, `src/state's source files were listed (${sources.length})`);
  const unchecked = sources.filter((f) => !owned.has(f)).map((f) => path.basename(f));
  assert.deepEqual(unchecked, [], `src/state source files missing from tsconfig.json "files": ${unchecked.join(', ')}`);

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
    const where = d.start === undefined ? { line: 0, character: 0 } : d.file.getLineAndCharacterOfPosition(d.start);
    const line = `${path.relative(path.join(HERE, '..', '..'), d.file.fileName).replace(/\\/g, '/')}(${where.line + 1},${where.character + 1}): TS${d.code}: ${message}`;
    if (owned.has(path.resolve(d.file.fileName))) mine.push(line);
    else others.push(line);
  }

  // INTEGRATOR NOTE (gauntlet round 1): this gate used to carry a `CONTRACT_GAP` allow-list
  // suppressing three diagnostics — `Enemy.poise`, `AttackState.buffer` and the `enemyWind`
  // GameEvent — which `src/state` shipped in the New Descent wave but `src/core/types.js` never
  // declared. That contract gap is now CLOSED: all three are in §3 of types.js and in the mirrored
  // union in ARCHITECTURE.md §3, and `npm run typecheck` is clean across all four projects.
  //
  // The allow-list is removed rather than left in place. It was written to "stop matching on its
  // own" once the contract landed, and it has — but a suppression that matches nothing is not
  // inert, it is armed: if types.js ever loses one of those three symbols again, the regression
  // would land back in `gap` and this test would stay GREEN with a diagnostic nobody reads. The
  // whole point of closing the gap is that those symbols are now gated like everything else.
  if (others.length > 0) {
    t.diagnostic(`outside src/state's own files (not this module's to fix):\n  ${others.join('\n  ')}`);
  }
  assert.deepEqual(mine, [], `src/state type errors:\n  ${mine.join('\n  ')}`);
});
