// @ts-check
/**
 * @file The gate that keeps ARCHITECTURE.md §4.5 honest about what `src/renderer` actually contains.
 *
 * WHY it exists: §4.5 is the binding contract for this module, and it was describing eleven of the
 * module's nineteen source files. `creature-kit.js`, the four `creature-*.js` defs, `sword.js`,
 * `hand.js`, `pickaxe.js`, `carried-flame.js` and the brand-new `colormap.js` had no entry at all —
 * a file that no contract names is a file nobody agreed to, and the drift is silent because the
 * document cannot fail. The builder that split `colormap.js` out asked for the text and correctly
 * declined to add this test in the same breath, because it would have been red on arrival for ten
 * files it was not allowed to document. The contract text and this gate land together.
 *
 * WHAT it checks, in the shape CLAUDE.md asks of every gate ("a gate must read the thing it guards,
 * not a copy of it"): the list of files comes from `readdirSync`, never from a list typed out here,
 * so adding a file to the module is what makes this go red. The floor assertions (`>= 15`, `>= 4`)
 * exist so an extraction that silently matches nothing — a renamed directory, a changed heading —
 * fails loudly instead of passing vacuously over an empty set.
 *
 * Run: `node --test src/renderer/contract.test.mjs`
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { CREATURE_KINDS } from './enemies.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..', '..');
const ARCHITECTURE = readFileSync(path.join(ROOT, 'ARCHITECTURE.md'), 'utf8');

/**
 * §4.5 alone — the section that IS this module's contract.
 *
 * WHY not the whole document: searching all 2 000 lines for a name is a measurement over a region
 * that contains far more than the subject (CLAUDE.md: name everything else that lands in the bucket
 * before reading the number). It showed up the first time these gates were made to fail on purpose:
 * deleting `GLOW_MIN_LIGHT` from the colormap entry left the test GREEN, because §4.5's *palette*
 * bullet happens to mention the same constant in passing. A whole-file search cannot tell "the
 * contract documents this export" from "the word occurs somewhere".
 */
const SECTION = (() => {
  const from = ARCHITECTURE.indexOf('### 4.5 `src/renderer`');
  if (from < 0) throw new Error('ARCHITECTURE.md §4.5 not found — this gate is reading the wrong file');
  const to = ARCHITECTURE.indexOf('\n### ', from + 1);
  return ARCHITECTURE.slice(from, to < 0 ? ARCHITECTURE.length : to);
})();

/**
 * The §4.5 bullet that SPECIFIES one file: from the `- \`…\`` opener that names it, to the next
 * top-level bullet.
 *
 * A bullet may head several files — the four `creature-*.js` defs share one, because they are the
 * same shape four times and four near-identical bullets would be four things to keep in step. So
 * the opener is matched up to the first em dash, not just at position 0.
 * @param {string} file
 * @returns {string} '' when no bullet heads this file
 */
function entryFor(file) {
  const needle = '`' + file + '`';
  for (let i = SECTION.indexOf('\n- `'); i >= 0; i = SECTION.indexOf('\n- `', i + 1)) {
    const to = SECTION.indexOf('\n- `', i + 1);
    const bullet = SECTION.slice(i + 1, to < 0 ? SECTION.length : to);
    // The heading is everything before the em dash that starts the prose; a file merely referred to
    // in another bullet's body is a cross-reference, not a specification.
    const dash = bullet.indexOf(' — ');
    if (bullet.slice(0, dash < 0 ? bullet.length : dash).includes(needle)) return bullet;
  }
  return '';
}

/**
 * Every runtime source file this module ships, derived from the directory.
 *
 * `preview*.js` are excluded deliberately: they are the browser harnesses behind
 * `/src/renderer/preview.html`, documented in §4.5's tooling prose rather than as module exports,
 * and nothing in the game imports them. Everything else is a file the contract owes an entry.
 * @returns {string[]}
 */
function moduleFiles() {
  return readdirSync(HERE)
    .filter((f) => f.endsWith('.js') && !f.endsWith('.test.mjs') && !f.startsWith('preview'))
    .sort();
}

test('ARCHITECTURE.md §4.5 names every file in src/renderer', () => {
  const files = moduleFiles();
  // A floor, not an equality: the point is that the list was really read, and that a module which
  // grows cannot quietly outrun its contract. `=== 19` would just be the same transcription again.
  assert.ok(files.length >= 15, `src/renderer's source files were enumerated (${files.length})`);

  // An entry of its own in §4.5, not a mention anywhere in the document: §4.13 and §5 name plenty
  // of these files in passing, and being referred to is not being specified.
  const undocumented = files.filter((f) => entryFor(f) === '');
  assert.deepEqual(
    undocumented,
    [],
    `src/renderer files with no entry in ARCHITECTURE.md: ${undocumented.join(', ')}. ` +
      'ARCHITECTURE.md is the binding contract (CLAUDE.md: change it first, then code) — add the ' +
      'bullet to §4.5 naming the file and its exports.',
  );
});

test('every creature kind has a file, and the contract names it', () => {
  // The kinds come from `enemies.js`, not from a list here, for the reason `enemies.test.mjs` gives:
  // a transcribed `['crawler', 'wraith']` went on passing for two waves after the Gorger and the
  // Pilferer arrived, testing neither of them.
  assert.ok(CREATURE_KINDS.length >= 4, `every creature kind was enumerated (${CREATURE_KINDS.length})`);
  const present = new Set(moduleFiles());
  for (const kind of CREATURE_KINDS) {
    const file = `creature-${kind}.js`;
    assert.ok(present.has(file), `${kind} is defined in its own ${file}`);
    // The four defs share one §4.5 bullet, so this asks the SECTION rather than for an entry each.
    assert.ok(SECTION.includes('`' + file + '`'), `ARCHITECTURE.md §4.5 names ${file}`);
  }
});

test('the CreatureDef contract in ARCHITECTURE.md carries the fields the code declares', () => {
  // §4.5 reproduces the typedef verbatim so a reader of the contract sees the same shape a reader
  // of `creature-kit.js` does. Derived from the JSDoc rather than transcribed beside it: the two
  // `@property` names this pass ADDED (`gaitMax`, `viewMax`) are exactly the kind that get added to
  // the code and forgotten in the document.
  const kit = readFileSync(path.join(HERE, 'creature-kit.js'), 'utf8');
  const typedef = kit.slice(kit.indexOf('@typedef {Object} CreatureDef'));
  const end = typedef.indexOf('*/');
  assert.ok(end > 0, 'the CreatureDef typedef block was located in creature-kit.js');
  const props = [...typedef.slice(0, end).matchAll(/@property \{[^}]*\}\s+(\w+)/g)].map((m) => m[1]);
  assert.ok(props.length >= 8, `CreatureDef's properties were extracted (${props.join(', ')})`);

  // The contract's own copy of the typedef, so this compares document against code — not document
  // against a second reading of the document.
  const i = SECTION.indexOf('@typedef {Object} CreatureDef');
  assert.ok(i > 0, 'ARCHITECTURE.md §4.5 carries the CreatureDef typedef');
  const documented = SECTION.slice(i, SECTION.indexOf('```', i));
  const missing = props.filter((p) => !new RegExp(`@property \\{[^}]*\\}\\s+${p}\\b`).test(documented));
  assert.deepEqual(missing, [], `CreatureDef fields in the code but not in ARCHITECTURE.md: ${missing.join(', ')}`);
});

test('the creature import graph is acyclic and one-way, as §4.5 promises', () => {
  // §4.5 now states this in as many words, and a promise in a document that nothing reads is a
  // promise that holds until the first person who has not read it. The whole point of the layering
  // is that a new creature is one file plus one row in `enemies.js`; a kit that reached back into a
  // creature, or a creature that borrowed a limb from its neighbour, quietly ends that.
  const imports = (/** @type {string} */ file) =>
    [...readFileSync(path.join(HERE, file), 'utf8').matchAll(/^import\s[^'"]*['"]\.\/([\w.-]+)['"]/gm)].map(
      (m) => m[1],
    );

  const creatures = moduleFiles().filter((f) => f.startsWith('creature-') && f !== 'creature-kit.js');
  assert.ok(creatures.length >= 4, `the creature files were enumerated (${creatures.join(', ')})`);

  const kitImports = imports('creature-kit.js');
  assert.ok(kitImports.length >= 2, `creature-kit.js's imports were extracted (${kitImports.join(', ')})`);
  const kitReachesBack = kitImports.filter((f) => f.startsWith('creature-'));
  assert.deepEqual(kitReachesBack, [], `creature-kit.js imports a creature: ${kitReachesBack.join(', ')}`);

  for (const file of creatures) {
    const deps = imports(file);
    assert.ok(deps.includes('creature-kit.js'), `${file} builds on the shared kit`);
    const siblings = deps.filter((f) => f.startsWith('creature-') && f !== 'creature-kit.js');
    assert.deepEqual(siblings, [], `${file} imports another creature (${siblings.join(', ')}) — see §4.5`);
  }

  // And the leaves stay leaves: a palette or a mesh rasteriser that knew about a creature would
  // make the whole layer circular.
  for (const leaf of ['palette.js', 'models.js', 'textures.js']) {
    const up = imports(leaf).filter((f) => f.startsWith('creature-'));
    assert.deepEqual(up, [], `${leaf} imports ${up.join(', ')} — the leaves may not know about creatures`);
  }
});

test('ARCHITECTURE.md names the colormap constants a gate is allowed to import', () => {
  // `colormap.js` exists so a test can shade a colour through the REAL table instead of a copy of
  // the arithmetic (CLAUDE.md: a gate must read the thing it guards). That is only true while the
  // addressing constants stay exported, so the contract names them and this checks it still does —
  // derived from the module's exports, so a new one has to be documented too.
  const src = readFileSync(path.join(HERE, 'colormap.js'), 'utf8');
  const exported = [...src.matchAll(/^export (?:const|function) (\w+)/gm)].map((m) => m[1]);
  assert.ok(exported.length >= 9, `colormap.js's exports were extracted (${exported.join(', ')})`);
  // A constant is documented as `NAME`, a function as `name(args)` — the signature is more useful
  // in the contract than the bare identifier, so accept either rather than forcing the text to
  // shed information to satisfy the gate. (This is the assertion's own first red: it demanded a
  // bare `buildColormap` and §4.5 rightly carries `buildColormap(out, fogIndex, warmth)`.)
  // Scoped to colormap.js's OWN bullet. Against the whole document this assertion was vacuous:
  // §4.5's palette bullet mentions `GLOW_MIN_LIGHT` in passing, so deleting it from the colormap
  // entry left the gate green when that mutation was run on purpose.
  const entry = entryFor('colormap.js');
  assert.ok(entry.length > 200, 'colormap.js has a substantive §4.5 entry, not a passing mention');
  const missing = exported.filter((name) => !new RegExp('`' + name + '[`(]').test(entry));
  assert.deepEqual(missing, [], `colormap.js exports absent from ARCHITECTURE.md: ${missing.join(', ')}`);
});
