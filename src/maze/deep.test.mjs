// @ts-check
/**
 * Unit tests for src/maze/deep.js — run with `node src/maze/deep.test.mjs`.
 *
 * What is pinned here is a set of PROMISES (ARCHITECTURE.md §4.13), each stated as something a
 * player could be hurt by if it broke:
 * - Classic Descent is untouched: no `deep` params, no stamped tile, the same items.
 * - A chamber really is sealed, really opens with its one seal, and really holds the loot.
 * - Nothing the level already placed — above all no chain flask — is ever walled in, so the §1
 *   refuel guarantee survives the stamping.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildLevel } from './level.js';
import { placeDeepFeatures, MIN_ROOM_CELLS, MAX_ROOM_CELLS, DEEP_CLEAR_TILES } from './deep.js';
import { walkRefuelChain } from './populate.js';
import { TILE, DIR_DX, DIR_DY } from './constants.js';

const BASE = { cols: 24, rows: 24, braid: 0.2, gems: 12, oil: 6 };
const DEEP = { secrets: 4, spikes: 20, picks: 1 };
const SEEDS = [1, 7, 42, 1337, 9001, 0xbeef, 123456, 777, 31415, 27182];

/**
 * Flood the floor from `from`, optionally treating one extra tile as open.
 * @param {import('../core/types.js').Maze} maze
 * @param {number} from
 * @param {number} [alsoOpen]
 * @returns {Uint8Array} 1 = reached
 */
function flood(maze, from, alsoOpen = -1) {
  const { tiles, width } = maze;
  const seen = new Uint8Array(tiles.length);
  const queue = [from];
  seen[from] = 1;
  while (queue.length > 0) {
    const cur = /** @type {number} */ (queue.pop());
    for (let d = 0; d < 4; d++) {
      const ni = cur + DIR_DX[d] + DIR_DY[d] * width;
      if (seen[ni] === 1) continue;
      if (tiles[ni] !== TILE.FLOOR && ni !== alsoOpen) continue;
      seen[ni] = 1;
      queue.push(ni);
    }
  }
  return seen;
}

test('without deep params a level is exactly what it was: no stamped tile, no deep block', () => {
  for (const seed of SEEDS) {
    const level = buildLevel(BASE, seed);
    assert.equal(/** @type {any} */ (level).deep, undefined);
    for (let i = 0; i < level.maze.tiles.length; i++) assert.ok(level.maze.tiles[i] <= TILE.WALL);
    assert.equal(level.items.filter((it) => it.kind === 'pick').length, 0);
  }
});

test('the stamped level is the classic level plus stamps: same base tiles, classic items as a prefix', () => {
  for (const seed of SEEDS) {
    const classic = buildLevel(BASE, seed);
    const deep = buildLevel({ ...BASE, deep: DEEP }, seed);
    assert.equal(deep.maze.tiles.length, classic.maze.tiles.length);
    for (let i = 0; i < classic.maze.tiles.length; i++) {
      const t = deep.maze.tiles[i];
      const base = t === TILE.CRACKED ? TILE.FLOOR : t === TILE.SPIKED ? TILE.WALL : t;
      assert.equal(base, classic.maze.tiles[i], `tile ${i} of seed ${seed}`);
    }
    assert.deepEqual(deep.items.slice(0, classic.items.length), classic.items);
    assert.deepEqual(deep.torches, classic.torches);
    assert.equal(deep.fuel, classic.fuel);
  }
});

test('every chamber is sealed, opens with its own seal alone, and holds the promised loot', () => {
  let chambers = 0;
  let proper = 0;
  for (const seed of SEEDS) {
    const level = buildLevel({ ...BASE, deep: DEEP }, seed);
    const { maze, items } = level;
    const deep = /** @type {import('../core/types.js').DeepFeatures} */ (level.deep);
    const startIdx = maze.start.y * maze.width + maze.start.x;
    const sealed = flood(maze, startIdx);
    assert.equal(sealed[maze.exit.y * maze.width + maze.exit.x], 1, 'the exit is never sealed in');
    for (const r of deep.rooms) {
      assert.equal(maze.tiles[r], TILE.FLOOR);
      assert.equal(sealed[r], 0, `room tile ${r} is reachable with every seal shut (seed ${seed})`);
    }
    // Everything that is NOT a room is still reachable: a seal never orphans ordinary corridor.
    const rooms = new Set(deep.rooms);
    for (let i = 0; i < maze.tiles.length; i++) {
      if (maze.tiles[i] === TILE.FLOOR && !rooms.has(i)) assert.equal(sealed[i], 1, `floor ${i} orphaned (seed ${seed})`);
    }
    const onPath = new Set(level.validation.path || []);
    for (const seal of deep.seals) {
      chambers++;
      assert.equal(maze.tiles[seal], TILE.CRACKED);
      const sx = seal % maze.width;
      const sy = (seal - sx) / maze.width;
      assert.equal((sx & 1) + (sy & 1), 1, 'a seal is a gap tile: exactly one even coordinate');
      assert.ok(!onPath.has(seal), 'a seal is never on the route');
      const dx = sx - maze.start.x;
      const dy = sy - maze.start.y;
      assert.ok(dx * dx + dy * dy >= DEEP_CLEAR_TILES * DEEP_CLEAR_TILES, 'seals keep clear of the start');
      // Opening THIS seal alone reaches its room: chambers never nest.
      const opened = flood(maze, startIdx, seal);
      const gained = deep.rooms.filter((r) => opened[r] === 1);
      assert.ok(gained.length >= 1 && gained.length <= MAX_ROOM_CELLS * 2 - 1, `room of ${gained.length} tiles`);
      const loot = items.filter((it) => gained.includes(Math.floor(it.y) * maze.width + Math.floor(it.x)));
      // A proper chamber (two cells or more) holds the flask and at least two more things; a one-tile
      // alcove — the second pass's fallback — holds exactly one: the pickaxe or the flask.
      if (gained.length >= MIN_ROOM_CELLS * 2 - 1) {
        proper++;
        assert.equal(loot.filter((it) => it.kind === 'oil').length, 1, 'exactly one flask');
        assert.ok(loot.length >= 3, `a chamber holds at least three things, got ${loot.length}`);
      } else {
        assert.equal(loot.length, 1, 'an alcove holds one thing');
        assert.ok(loot[0].kind === 'pick' || loot[0].kind === 'oil');
      }
      for (const it of loot) assert.ok(!onPath.has(Math.floor(it.y) * maze.width + Math.floor(it.x)));
    }
    if (deep.seals.length > 0) {
      const first = flood(maze, startIdx, deep.seals[0]);
      const picks = items.filter((it) => it.kind === 'pick' && first[Math.floor(it.y) * maze.width + Math.floor(it.x)] === 1 && sealed[Math.floor(it.y) * maze.width + Math.floor(it.x)] === 0);
      assert.equal(picks.length, 1, "the floor's first chamber always holds a pickaxe");
    }
  }
  // A floor, not an exact count: a vacuous pass (no chamber ever placed) must fail.
  assert.ok(chambers >= SEEDS.length * 2, `only ${chambers} chambers across ${SEEDS.length} seeds`);
  assert.ok(proper >= chambers / 2, `alcoves are the fallback, not the rule: ${proper} proper of ${chambers}`);
});

test('no flask and no map scroll is ever walled in, so the refuel chain still walks', () => {
  for (const seed of SEEDS) {
    const classic = buildLevel(BASE, seed);
    const level = buildLevel({ ...BASE, deep: DEEP }, seed);
    const rooms = new Set(/** @type {any} */ (level).deep.rooms);
    for (const it of classic.items) {
      // A gem may be walled in — it becomes part of the hoard. A flask or the scroll never.
      if (it.kind === 'gem') continue;
      assert.ok(!rooms.has(Math.floor(it.y) * level.maze.width + Math.floor(it.x)), `${it.kind} sealed in (seed ${seed})`);
    }
    const before = walkRefuelChain(classic.maze, classic.validation, classic.items, BASE);
    // Walked over the CLASSIC items on the STAMPED maze: the chamber's bonus flask must not be what
    // keeps the chain alive, and the seals must not be what breaks it.
    const after = walkRefuelChain(level.maze, level.validation, classic.items, BASE);
    assert.equal(after.ok, before.ok);
    assert.equal(after.maxGap, before.maxGap);
  }
});

test('spiked walls are touchable interior walls with no sconce on them, clear of the start', () => {
  let spikes = 0;
  for (const seed of SEEDS) {
    const level = buildLevel({ ...BASE, deep: DEEP }, seed);
    const { maze, torches } = level;
    const mounts = new Set(torches.map((t) => t.y * maze.width + t.x));
    for (const s of /** @type {any} */ (level).deep.spikes) {
      spikes++;
      assert.equal(maze.tiles[s], TILE.SPIKED);
      assert.ok(!mounts.has(s), 'a sconce is never mounted on spikes');
      const x = s % maze.width;
      const y = (s - x) / maze.width;
      assert.ok(x > 0 && y > 0 && x < maze.width - 1 && y < maze.height - 1, 'never the outer ring');
      let open = 0;
      for (let d = 0; d < 4; d++) if (maze.tiles[s + DIR_DX[d] + DIR_DY[d] * maze.width] === TILE.FLOOR) open++;
      assert.ok(open > 0, 'a spiked wall faces a corridor');
      const dx = x - maze.start.x;
      const dy = y - maze.start.y;
      assert.ok(dx * dx + dy * dy >= DEEP_CLEAR_TILES * DEEP_CLEAR_TILES);
    }
  }
  assert.ok(spikes >= SEEDS.length * 10, `only ${spikes} spiked walls across ${SEEDS.length} seeds`);
});

test('loose pickaxes lie on free dead-end floor, off the route', () => {
  let found = 0;
  for (const seed of SEEDS) {
    const level = buildLevel({ ...BASE, deep: { secrets: 0, spikes: 0, picks: 2 } }, seed);
    const onPath = new Set(level.validation.path || []);
    const picks = level.items.filter((it) => it.kind === 'pick');
    found += picks.length;
    const seenTiles = new Set();
    for (const it of level.items) {
      const idx = Math.floor(it.y) * level.maze.width + Math.floor(it.x);
      assert.ok(!seenTiles.has(idx), 'one item per tile');
      seenTiles.add(idx);
    }
    for (const it of picks) {
      const idx = Math.floor(it.y) * level.maze.width + Math.floor(it.x);
      assert.equal(level.maze.tiles[idx], TILE.FLOOR);
      assert.ok(!onPath.has(idx));
    }
  }
  assert.ok(found >= SEEDS.length, `only ${found} pickaxes across ${SEEDS.length} seeds`);
});

test('stamping is deterministic, and junk params stamp nothing', () => {
  const a = buildLevel({ ...BASE, deep: DEEP }, 99);
  const b = buildLevel({ ...BASE, deep: DEEP }, 99);
  assert.deepEqual(Array.from(a.maze.tiles), Array.from(b.maze.tiles));
  assert.deepEqual(a.items, b.items);
  assert.deepEqual(a.deep, b.deep);
  const plain = buildLevel(BASE, 99);
  for (const junk of [{}, { secrets: NaN, spikes: -4, picks: 'x' }, { secrets: 0, spikes: 0, picks: 0 }]) {
    const level = buildLevel({ ...BASE, deep: /** @type {any} */ (junk) }, 99);
    assert.deepEqual(Array.from(level.maze.tiles), Array.from(plain.maze.tiles));
    assert.deepEqual(level.items, plain.items);
  }
  // A maze too small to hold anything is left alone rather than thrown at.
  const tiny = buildLevel({ cols: 1, rows: 1, deep: DEEP }, 5);
  assert.deepEqual(/** @type {any} */ (tiny).deep, { seals: [], rooms: [], spikes: [] });
  assert.deepEqual(placeDeepFeatures(/** @type {any} */ (null), /** @type {any} */ (null), [], [], DEEP, 1), { seals: [], rooms: [], spikes: [] });
});
