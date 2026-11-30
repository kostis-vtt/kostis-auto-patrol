// Tests for Kostis's Auto-Patrol System: the vision → walls → navigation → rooms → patrols pipeline runs on a
// synthetic dungeon image; Foundry glue is tested further down with mocks.
import {pathToFileURL, fileURLToPath} from "node:url";
import {dirname} from "node:path";

// Foundry's own files (Handlebars, PIXI, its stylesheets) come from a local install: set FOUNDRY_APP if it lives elsewhere
const FOUNDRY_APP = (process.env.FOUNDRY_APP ?? "C:/Program Files/Foundry Virtual Tabletop/resources/app").replace(/\\/g, "/");
const ROOT = dirname(dirname(fileURLToPath(import.meta.url))) + "/";
const MODS = dirname(ROOT) + "/";
let fails = 0;
const ok = (c, m) => { if ( !c ) { fails++; console.log("FAIL:", m); } else console.log("ok  :", m); };
const imp = f => import(pathToFileURL(ROOT + "scripts/" + f).href);
// The hub's maths (seeded randomness, hashes): the module requires the hub and uses its KFP.math
const hubRng = await import(pathToFileURL(MODS + "kostis-flying-paths/scripts/math/rng.js").href);
globalThis.KFP = {math: {...hubRng}};
const seedOf = hubRng.hash32;

const {analyzeMap, kmeans, toOklab, close, open, components} = await imp("vision.js");
const {traceContours, simplify, wallSegments} = await imp("contours.js");
const {NavGrid, segmentsIntersect} = await imp("nav.js");
const {findRooms} = await imp("rooms.js");
const {planWaypoints, routeLegs, patrolAnimation, chooseStrategy, squads} = await imp("patrols.js");

/* ---------------- A synthetic dungeon ---------------- */
// 30 x 20 squares, 10 samples per square. Black void; two stone rooms joined by a 2-square corridor; dark walls
// drawn around the floor; plank lines across the floor every square; a table (obstacle) in room A.
const S = 10;
const GW = 30;
const GH = 20;
const W = GW * S;
const H = GH * S;
const data = new Uint8ClampedArray(W * H * 4);
let rs = 7;
const rnd = () => ((rs = (rs * 16807) % 2147483647) / 2147483647);
const inRect = (x, y, r) => (x >= r[0] * S) && (x < r[2] * S) && (y >= r[1] * S) && (y < r[3] * S);
const roomA = [2, 2, 12, 10];      // squares [x0, y0, x1, y1)
const roomB = [18, 3, 26, 11];
const corridor = [12, 5, 18, 7];
const table = [5, 5, 7, 6];
const floorAt = (x, y) => inRect(x, y, roomA) || inRect(x, y, roomB) || inRect(x, y, corridor);
for ( let y = 0; y < H; y++ ) {
  for ( let x = 0; x < W; x++ ) {
    const i = ((y * W) + x) * 4;
    let c = [10, 10, 14];
    if ( floorAt(x, y) ) {
      const n = (rnd() - 0.5) * 30;
      c = [150 + n, 128 + n, 100 + n];                       // warm stone
      if ( (y % S) === 0 ) c = [118, 100, 78];               // plank / grout lines
      if ( inRect(x, y, table) ) c = [70, 42, 20];           // dark wooden table
    } else {
      // Wall band: 3 samples of dark grey around any floor
      let near = false;
      for ( let dy = -3; dy <= 3 && !near; dy++ ) for ( let dx = -3; dx <= 3 && !near; dx++ ) if ( floorAt(x + dx, y + dy) ) near = true;
      if ( near ) c = [45, 45, 50];
    }
    data[i] = c[0]; data[i + 1] = c[1]; data[i + 2] = c[2]; data[i + 3] = 255;
  }
}
const img = {width: W, height: H, data};
const sq = (x, y) => ({x: x * S, y: y * S});    // square coords → samples
const tokens = [{id: "goblin", at: sq(4, 8)}, {id: "wolf", at: sq(14.5, 6)}, {id: "orc", at: sq(19, 6)}, {id: "orc2", at: sq(19.8, 6.6)}];

/* ---------------- Vision ---------------- */
const t0 = performance.now();
const vis = analyzeMap(img, {S, seeds: tokens.map(t => t.at)});
const tVision = performance.now() - t0;
const M = (sx, sy) => vis.mask[(Math.round(sy * S) * W) + Math.round(sx * S)];
ok(vis.W === W && vis.H === H, "the mask matches the image");
ok(M(7, 3) && M(22, 8) && M(15, 6), "room A, room B and the corridor are floor");
ok(!M(0.5, 0.5) && !M(15, 2) && !M(28, 18), "the void is not floor");
ok(!M(12, 3.5) && !M(18, 10), "wall bands are not floor");
ok(!M(6, 5.5), "a dark table in the room is an obstacle");
const plankRow = Math.round(4 * S);
let cracks = 0;
for ( let x = Math.round(3 * S); x < Math.round(11 * S); x++ ) if ( !vis.mask[(plankRow * W) + x] ) cracks++;
ok(cracks === 0, `plank lines across the floor are closed up (${cracks} gaps)`);
const floorClusters = vis.clusters.filter(c => c.floor);
ok(floorClusters.length >= 1 && floorClusters.every(c => c.L > 0.3), `floor materials found (${floorClusters.length}: ${floorClusters.map(c => c.reason).join(", ")})`);
ok(tVision < 4000, `vision takes ${Math.round(tVision)} ms for ${W}x${H} samples`);
const truthFloor = (() => { let n = 0; for ( let y = 0; y < H; y++ ) for ( let x = 0; x < W; x++ ) if ( floorAt(x, y) && !inRect(x, y, table) ) n++; return n / (W * H); })();
ok(Math.abs(vis.floorShare - truthFloor) < 0.03, `floor area is accurate (${(vis.floorShare * 100).toFixed(1)}% vs ${(truthFloor * 100).toFixed(1)}%)`);
// Hints override
const hinted = analyzeMap(img, {S, seeds: tokens.map(t => t.at), wallHints: [sq(15, 6)]});
ok(!hinted.mask[(6 * S * W) + (15 * S)], "painting a wall hint blocks that spot");
const noSeeds = analyzeMap(img, {S});
ok(noSeeds.mask[(3 * S * W) + (7 * S)] === 1, "without tokens, the largest mid-tone material is taken as floor");
const again = analyzeMap(img, {S, seeds: tokens.map(t => t.at)});
ok(again.mask.every((v, i) => v === vis.mask[i]), "analysis is deterministic");
// Morphology & components sanity
const m = new Uint8Array(25); m[12] = 1;
ok(close(m, 5, 5, 1)[12] === 1 && open(m, 5, 5, 1)[12] === 0, "opening removes specks; closing keeps solids");
ok(components(new Uint8Array([1, 0, 0, 0, 1, 0, 0, 0, 1]), 3, 3, 1).sizes.length === 3, "components are 4-connected (diagonals don't join)");

/* ---------------- Walls ---------------- */
const segs = wallSegments(vis.mask, W, H, {S, tolerance: 0.2, minLength: 0.75});
ok(segs.length > 8 && segs.length < 120, `${segs.length} wall segments`);
// Every generated wall sits on the floor's edge: floor on one side, not-floor on the other
const onEdge = segs.filter(([x0, y0, x1, y1]) => {
  const mx = (x0 + x1) / 2;
  const my = (y0 + y1) / 2;
  const L = Math.hypot(x1 - x0, y1 - y0) || 1;
  const nx = -(y1 - y0) / L;
  const ny = (x1 - x0) / L;
  const at = (x, y) => vis.mask[(Math.min(H - 1, Math.max(0, Math.floor(y))) * W) + Math.min(W - 1, Math.max(0, Math.floor(x)))];
  return at(mx + (nx * 2), my + (ny * 2)) !== at(mx - (nx * 2), my - (ny * 2));
});
ok(onEdge.length / segs.length > 0.9, `walls follow the floor's outline (${onEdge.length}/${segs.length})`);
const loop = traceContours(new Uint8Array([0, 0, 0, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 0, 0, 0]), 4, 4);
ok(loop.length === 1 && loop[0].length === 9 && loop[0][0].x === loop[0].at(-1).x && loop[0][0].y === loop[0].at(-1).y, "marching squares closes loops");
ok(simplify([{x: 0, y: 0}, {x: 1, y: 0.01}, {x: 2, y: 0}, {x: 2, y: 2}], 0.1).length === 3, "RDP keeps corners, drops wiggles");
const noEdges = wallSegments(new Uint8Array(100).fill(1), 10, 10, {S: 10, edges: false});
ok(noEdges.length === 0, "floor that runs off the map makes no walls when map edges are off");

/* ---------------- Navigation ---------------- */
const grid = 100;
const toScene = ([x0, y0, x1, y1]) => [x0 / S * grid, y0 / S * grid, x1 / S * grid, y1 / S * grid];
const sceneWalls = segs.map(toScene);
const nav = NavGrid.fromMask(vis, {sceneX: 0, sceneY: 0, grid, cellsPerSquare: 2, walls: sceneWalls});
ok(nav.cols === 60 && nav.rows === 40, "two navigation cells per square");
const P = (x, y) => ({x: x * grid, y: y * grid});
const t1 = performance.now();
const route = nav.route(P(4, 8), P(23, 9));
const tRoute = performance.now() - t1;
ok(route && route.length >= 2, `a route from room A to room B exists (${route?.length} waypoints, ${Math.round(tRoute)} ms)`);
const crossesAny = pts => pts.some((p, i) => i && sceneWalls.some(w => segmentsIntersect(pts[i - 1].x, pts[i - 1].y, p.x, p.y, ...w)));
ok(route && !crossesAny(route), "the route crosses no wall");
ok(route && route.every(p => nav.isWalkable(nav.cellAt(p.x, p.y))), "every waypoint is on the floor");
ok(route && route.some(p => (p.x > 12 * grid) && (p.x < 18 * grid)), "it goes through the corridor");
ok(route && route.length <= 8, "string pulling keeps routes simple");
// A closed door (wall across the corridor) cuts the map in two
const door = [15 * grid, 5 * grid, 15 * grid, 7 * grid];
const shut = NavGrid.fromMask(vis, {sceneX: 0, sceneY: 0, grid, cellsPerSquare: 2, walls: [...sceneWalls, door]});
ok(shut.route(P(4, 8), P(23, 9)) === null, "a closed door blocks the way");
ok(shut.route(P(4, 8), P(10, 3)) !== null, "but each side is still walkable");
const tableCell = nav.cellAt(6 * grid, 5.5 * grid);
ok(!nav.isWalkable(tableCell), "the table blocks navigation");
ok(nav.clearance[nav.cellAt(7 * grid, 6.5 * grid)] < nav.clearance[nav.cellAt(9 * grid, 7 * grid)] + 3, "clearance grows away from obstacles");

/* ---------------- Rooms ---------------- */
const rooms = findRooms(nav, {cellsPerSquare: 2});
const roomAt = (x, y) => rooms.roomOf[nav.cellAt(x * grid, y * grid)];
ok(rooms.rooms.length >= 2 && rooms.rooms.length <= 5, `${rooms.rooms.length} rooms found`);
ok(roomAt(7, 4) !== roomAt(22, 7), "the two halls are different rooms");
ok(rooms.doorways.length >= 1, `${rooms.doorways.length} doorway(s)`);
const ra = rooms.rooms[roomAt(7, 4)];
ok(ra.area > 200 && Math.abs(ra.center.x - 700) < 300, "room sizes and hearts are sensible");
const corridorRoom = rooms.rooms[roomAt(15, 6)];
ok(corridorRoom && ((corridorRoom.elongation > 2) || (corridorRoom.id === ra.id) || (corridorRoom.id === roomAt(22, 7))), "the corridor is long and thin, or part of a hall");

/* ---------------- Patrols ---------------- */
const {buildShape} = await import(pathToFileURL(MODS + "kostis-actual-animator/scripts/shapes.js").href);
const sample = shape => {
  const lut = buildShape(shape).lut;
  const pts = [];
  for ( let i = 0; i < lut.count; i += 2 ) pts.push({x: lut.xs[i], y: lut.ys[i]});
  pts.push({x: lut.xs[lut.count - 1], y: lut.ys[lut.count - 1]});
  return pts;
};
const ctx = {nav, rooms: rooms.rooms, roomOf: rooms.roomOf, cellsPerSquare: 2};
const results = {};
for ( const strategy of ["rounds", "perimeter", "pace", "guard", "wander", "stationary", "auto"] ) {
  const at = strategy === "pace" ? P(15, 6) : P(4, 8);
  const plan = planWaypoints(ctx, at, strategy, {seed: seedOf("goblin")});
  const legs = routeLegs(nav, plan.waypoints);
  const anim = patrolAnimation(plan, legs, {name: "x", tokens: ["goblin"], speed: 1, sample, nav});
  const allPts = anim.steps.flatMap(st => (st.shape.type === "path" ? sample(st.shape) : [{x: st.shape.x, y: st.shape.y}]));
  results[strategy] = {plan, legs, anim, allPts};
}
ok(Object.values(results).every(r => r.anim.steps.length >= 1), "every strategy produces an animation");
ok(results.rounds.plan.waypoints.length >= 3 && results.rounds.legs.length >= 3, "rounds visit several rooms");
const rRooms = new Set(results.rounds.plan.waypoints.map(p => roomAt(p.x / grid, p.y / grid)));
ok(rRooms.size >= 2, `rounds cross into other rooms (${rRooms.size})`);
ok(results.perimeter.plan.waypoints.length >= 4, "the perimeter walk has a ring of waypoints");
ok(results.pace.plan.waypoints.length === 3, "pacing goes to both ends and back");
ok(results.guard.anim.steps[0].shape.type === "point" && results.guard.anim.facing.swayAmp > 0, "guards stand still and look around");
ok(results.wander.plan.waypoints.length >= 4, "wandering visits a few nearby spots");
for ( const [name, r] of Object.entries(results) ) {
  const clear = r.allPts.every((p, i) => !i || nav.lineClear(r.allPts[i - 1], p, {margin: 0}));
  ok(clear, `${name}: the final curved path stays on the floor and never crosses a wall`);
}
ok(Object.values(results).every(r => {
  const first = r.anim.steps[0].shape;
  const p0 = first.type === "path" ? first.nodes[0] : first;
  const lastStep = r.anim.steps.at(-1).shape;
  const pn = lastStep.type === "path" ? lastStep.nodes.at(-1) : lastStep;
  return Math.hypot(p0.x - pn.x, p0.y - pn.y) < 1e-6;
}), "every routine is a closed tour that starts and ends at the NPC");
const a1 = planWaypoints(ctx, P(4, 8), "wander", {seed: 5});
const a2 = planWaypoints(ctx, P(4, 8), "wander", {seed: 5});
ok(JSON.stringify(a1) === JSON.stringify(a2), "plans are deterministic per NPC");
ok(results.rounds.anim.motion.loop === "loop" && results.rounds.anim.motion.anchor === "absolute" && results.rounds.anim.motion.speedUnit === "grid", "patrols loop forever on absolute paths");
const autoPick = chooseStrategy(ctx, P(15, 6));
ok(autoPick === "pace" || autoPick === "guard", `an NPC in the corridor paces or guards (${autoPick})`);
const groups = squads(tokens.map(t => ({x: t.at.x * 10, y: t.at.y * 10})), 150);
ok(groups.length === 3 && groups.some(g => g.length === 2), "the two orcs standing together form a squad");

/* ============================================================================================================
   Foundry glue (mocked Foundry, mocked animator API with the animator's real geometry)
   ============================================================================================================ */
{
  const {readFileSync} = await import("node:fs");
  const {createRequire} = await import("node:module");
  const require = createRequire(import.meta.url);
  const Handlebars = require(`${FOUNDRY_APP}/node_modules/handlebars`);
  const MOD = "kostis-auto-patrol";
  const KAA = "kostis-actual-animator";
  const flush = () => new Promise(r => setTimeout(r, 5));
  class ForcedDeletion {}
  class Replace { constructor(v) { this.v = v; } }
  globalThis._replace = v => new Replace(v);
  const isDel = v => v instanceof ForcedDeletion;
  const applyChanges = (target, ch) => {
    for ( const [k, v] of Object.entries(ch) ) {
      if ( isDel(v) ) delete target[k];
      else if ( v instanceof Replace ) target[k] = structuredClone(v.v);
      else if ( v && (typeof v === "object") && !Array.isArray(v) ) {
        if ( !target[k] || (typeof target[k] !== "object") ) target[k] = {};
        applyChanges(target[k], v);
      } else target[k] = v;
    }
  };
  const hooks = {};
  globalThis.Hooks = {
    on: (n, f) => (hooks[n] ??= []).push(f), once: (n, f) => (hooks[n] ??= []).push(f),
    callAll: (n, ...a) => { for ( const f of hooks[n] ?? [] ) f(...a); }
  };
  class Collection extends Map {
    filter(fn) { return [...this.values()].filter(fn); }
    find(fn) { return [...this.values()].find(fn); }
    some(fn) { return [...this.values()].some(fn); }
    map(fn) { return [...this.values()].map(fn); }
    get contents() { return [...this.values()]; }
    [Symbol.iterator]() { return this.values(); }
  }
  let idn = 0;
  class Doc {
    constructor(parent, data, name) { this.parent = parent; this.documentName = name; this.id = data._id ?? `${name}${++idn}`; this.flags = {}; Object.assign(this, structuredClone(data)); }
    getFlag(s, k) { return this.flags?.[s]?.[k]; }
    async update(changes, options = {}) { this.lastUpdateOptions = options; applyChanges(this, changes); Hooks.callAll(`update${this.documentName}`, this, changes, options); return this; }
    toObject() { const {parent, id, documentName, ...rest} = this; return {...structuredClone(rest), _id: id}; }
  }
  class TokenD extends Doc {
    constructor(parent, data) { super(parent, {width: 1, height: 1, rotation: 0, disposition: -1, hidden: false, texture: {src: "icons/svg/mystery-man.svg"}, ...data}, "Token"); }
    // As Foundry: a token has a placeable only while its scene is the one on the canvas
    get object() { return (this.parent === globalThis.canvas?.scene) ? {center: {x: this.x + 50, y: this.y + 50}, document: this} : null; }
  }
  // As Foundry's WallDocument: its levels are a set (none: every level), doors have a state, one-way walls a direction
  class WallD extends Doc {
    constructor(parent, data) {
      super(parent, {dir: 0, door: 0, ds: 0, light: 20, sound: 20, threshold: {light: null, sight: null, sound: null, attenuation: false}, ...data}, "Wall");
      this.levels = new Set(data.levels ?? []);
    }
    includedInLevel(level) {
      if ( !this.levels.size ) return true;
      const id = typeof level === "string" ? level : level?.id;
      return this.levels.has(id);
    }
    toObject() { const o = super.toObject(); o.levels = [...this.levels]; return o; }
  }
  /** Every scene update made ({changes, options}), to check how they are made. */
  const sceneUpdates = [];
  const scene = {
    id: "S1", flags: {}, tokens: new Collection(), walls: new Collection(),
    dimensions: {size: 100, distance: 5, sceneX: 0, sceneY: 0, sceneWidth: 3000, sceneHeight: 2000},
    grid: {distance: 5, units: "ft"},
    // v14 scene levels (Level documents: what a sight test is given as `level`)
    levels: new Collection([["L1", {id: "L1", elevation: {base: 0}}], ["L2", {id: "L2", elevation: {base: 20}}]]),
    getFlag(s, k) { return this.flags?.[s]?.[k]; },
    // As Foundry: the change goes to the server and comes back before it is applied (two updates made at the same
    // moment both start from what was there before either)
    async update(changes, options = {}) {
      writes.scene++;
      sceneUpdates.push({changes, options});
      await new Promise(r => setTimeout(r, 0));
      applyChanges(this, changes);
      Hooks.callAll("updateScene", this, changes, options, game.user.id);
      return this;
    },
    async createEmbeddedDocuments(type, data, options) {
      const docs = data.map(d => (type === "Wall" ? new WallD(this, d) : new TokenD(this, d)));
      for ( const d of docs ) { (type === "Wall" ? this.walls : this.tokens).set(d.id, d); Hooks.callAll(`create${type}`, d, options); }
      this.lastOptions = options;
      return docs;
    },
    async deleteEmbeddedDocuments(type, ids, options) {
      for ( const id of ids ) { const c = type === "Wall" ? this.walls : this.tokens; const d = c.get(id); c.delete(id); Hooks.callAll(`delete${type}`, d, options); }
      this.lastOptions = options;
    }
  };
  const mkToken = (id, sx, sy, extra = {}) => { const t = new TokenD(scene, {_id: id, name: id, x: (sx * 100) - 50, y: (sy * 100) - 50, ...extra}); scene.tokens.set(id, t); return t; };
  mkToken("goblin", 4, 8, {actor: {hasPlayerOwner: false, system: {attributes: {movement: {walk: 30, units: "ft"}}}}});
  mkToken("wolf", 14.5, 6, {actor: {hasPlayerOwner: false, system: {attributes: {movement: {walk: 40}}}}});
  mkToken("orc", 19, 6, {actor: {hasPlayerOwner: false, system: {attributes: {movement: {walk: 30}}}}});
  mkToken("orc2", 19.8, 6.6, {actor: {hasPlayerOwner: false, system: {attributes: {movement: {walk: 25}}}}});
  mkToken("ally", 8, 3, {disposition: 1, actor: {hasPlayerOwner: false}});
  const hero = mkToken("hero", 24, 9, {disposition: 1, actor: {hasPlayerOwner: true}});

  // Animator mock (real geometry)
  const {buildShape: realBuild} = await import(pathToFileURL(MODS + "kostis-actual-animator/scripts/shapes.js").href);
  const {normalizeShape} = await import(pathToFileURL(MODS + "kostis-actual-animator/scripts/shapes.js").href);
  const anims = new Map();
  /** Which scene each animation lives on (the animator keeps them in its scene's flags); none: the first scene. */
  const animScene = new Map();
  const sceneOf = o => o?.scene ?? globalThis.canvas?.scene ?? scene;
  const onScene = (id, sc) => anims.has(id) && ((animScene.get(id) ?? "S1") === (sc ?? sceneOf()).id);
  const plays = [];
  const stops = [];
  let an = 0;
  // Writes the animator makes, as scene updates (animations live in scene flags) and token updates (playbacks)
  const writes = {scene: 0, token: 0};
  // The animator 1.6 writes another module's scene flags given with an animation in the same scene update
  const sceneFlags = o => {
    const sc = sceneOf(o);
    if ( o?.sceneFlags ) applyChanges(sc.flags, o.sceneFlags);
    Hooks.callAll("updateScene", sc, {flags: {[KAA]: {animations: {}}, ...(o?.sceneFlags ?? {})}}, {}, "gm");
  };
  const kaaApi = {
    createAnimation: async (data, o) => { writes.scene++; sceneFlags(o); const id = (data.id && !anims.has(data.id)) ? data.id : `A${++an}`; const a = {...structuredClone(data), id, steps: data.steps.map(s => ({...s, shape: normalizeShape(s.shape)}))}; anims.set(id, a); animScene.set(id, sceneOf(o).id); return a; },
    getAnimation: (id, sc) => (onScene(id, sc) ? anims.get(id) : null),
    updateAnimation: async (id, changes, o) => {
      const a = onScene(id, o?.scene) ? anims.get(id) : null;
      if ( !a ) return null;
      writes.scene++; sceneFlags(o);
      const copy = structuredClone(a);
      const next = (typeof changes === "function" ? changes(copy) : Object.assign(copy, changes)) ?? copy;
      next.steps = next.steps.map(st => ({...st, shape: normalizeShape(st.shape)}));
      anims.set(id, next);
      return next;
    },
    deleteAnimation: async (id, o) => { const sc = sceneOf(o); if ( !onScene(id, sc) ) return; writes.scene++; sceneFlags(o); for ( const d of sc.tokens.values() ) if ( d.flags[KAA]?.playback?.anim === id ) { writes.token++; delete d.flags[KAA].playback; } anims.delete(id); animScene.delete(id); },
    play: async (id, tokens, o) => { const sc = sceneOf(o); if ( !onScene(id, sc) ) return []; writes.token++; plays.push({id, tokens: [...tokens], scene: sc.id}); for ( const t of tokens ) { const d = sc.tokens.get(t); if ( d ) { d.flags[KAA] ??= {}; d.flags[KAA].playback = {anim: id, paused: false}; } } Hooks.callAll(`${KAA}.started`, sc, anims.get(id), tokens.map(t => sc.tokens.get(t))); },
    stop: async (tokens, opts) => { const sc = sceneOf(opts); if ( tokens.some(t => sc.tokens.get(t)?.flags?.[KAA]?.playback) ) writes.token++; stops.push({tokens: [...tokens], opts, scene: sc.id}); for ( const t of tokens ) delete sc.tokens.get(t)?.flags?.[KAA]?.playback; },
    pause: async (tokens, o) => { const sc = sceneOf(o); writes.token++; for ( const t of tokens ) { const pb = sc.tokens.get(t)?.flags?.[KAA]?.playback; if ( pb ) pb.paused = true; } },
    resume: async (tokens, o) => { const sc = sceneOf(o); writes.token++; for ( const t of tokens ) { const pb = sc.tokens.get(t)?.flags?.[KAA]?.playback; if ( pb ) pb.paused = false; } },
    internals: {buildShape: realBuild}
  };
  const settings = new Map(Object.entries({watch: true, alertSeconds: 12, chaseSpeed: 1.8, alarmRadius: 12, whisper: true, pauseOnSpot: false, pauseInCombat: true}).map(([k, v]) => [`${MOD}.${k}`, v]));
  settings.set("kostis-flying-paths.assetFolder", "");
  const gmUser = {id: "gm", name: "GM", role: 4, isGM: true, isSelf: true, active: true, can: () => true};
  // A second GM (another client): not here until a test brings it in
  const gm2 = {id: "gm2", name: "GM 2", role: 4, isGM: true, isSelf: false, active: false, can: () => true};
  const allUsers = [gmUser, gm2];
  const chats = [];
  globalThis.ChatMessage = {create: m => chats.push(m)};
  globalThis.foundry = {
    utils: {randomID: (n = 8) => Math.random().toString(36).slice(2, 2 + n), hasProperty: (o, p) => p.split(".").reduce((a, k) => (a == null ? undefined : a[k]), o) !== undefined,
      deepClone: o => structuredClone(o), mergeObject: (a, b) => Object.assign(a, b), debounce: f => f, Color: {from: c => ({valueOf: () => parseInt(String(c).replace("#", ""), 16) || 0})}},
    data: {operators: {ForcedDeletion}},
    canvas: {layers: {PlaceablesLayer: class {}, InteractionLayer: class { static get layerOptions() { return {}; } }}},
    applications: {
      // As Foundry's ApplicationV2: render states, renders and closes one after another, a closed window rendered
      // again from scratch (_onFirstRender), a render that isn't forced does nothing to a closed one
      api: {ApplicationV2: class {
        #state = 0;
        #queue = Promise.resolve();
        constructor(options = {}) { this.options = options; this.element = null; }
        get rendered() { return this.#state === 2; }
        get state() { return this.#state; }
        #enqueue(fn) { const run = this.#queue.then(fn); this.#queue = run.catch(() => {}); return run; }
        render(options = {}) {
          if ( typeof options === "boolean" ) options = {force: options};
          return this.#enqueue(async () => {
            const first = this.#state <= 0;
            if ( first && !options?.force ) return this;
            const context = await this._prepareContext?.(options ?? {});
            if ( first ) this.element = {addEventListener: () => {}};
            this.#state = 2;
            if ( first ) await this._onFirstRender(context, options);
            return this;
          });
        }
        close(options = {}) {
          return this.#enqueue(async () => {
            if ( !this.element ) { this.#state = -1; return this; }
            this.#state = -2;
            await new Promise(r => setTimeout(r, 0));
            this.element = null;
            this.#state = -1;
            this._onClose(options);
            return this;
          });
        }
        _onClose() {} async _onFirstRender() {} bringToFront() {}
      },
        HandlebarsApplicationMixin: B => class extends B {}, DialogV2: {confirm: async () => true}},
      handlebars: {loadTemplates: () => {}},
      apps: {FilePicker: {implementation: {}}}, sidebar: {apps: {ModuleManagement: class {}}}
    }
  };
  globalThis._del = new ForcedDeletion();
  // The module's strings (lang/en.json), looked up and formatted as Foundry does; KAP keys it lacks are noted
  const LANG = JSON.parse(readFileSync(ROOT + "lang/en.json", "utf8"));
  const i18nMissing = new Set();
  const translate = (k, data) => {
    let str = String(k).split(".").reduce((o, part) => o?.[part], LANG);
    if ( typeof str !== "string" ) {
      if ( /^KAP\./.test(k) ) i18nMissing.add(k);
      str = k;
    }
    return data ? str.replace(/{[^}]+}/g, m => data[m.slice(1, -1)]) : str;
  };
  globalThis.CONST = {TOKEN_DISPOSITIONS: {HOSTILE: -1, NEUTRAL: 0, FRIENDLY: 1}, WALL_MOVEMENT_TYPES: {NONE: 0, NORMAL: 20}, EDGE_SENSE_TYPES: {NONE: 0, LIMITED: 10, NORMAL: 20, PROXIMITY: 30, DISTANCE: 40}, EDGE_DIRECTIONS: {BOTH: 0, LEFT: 1, RIGHT: 2},
    WALL_DOOR_STATES: {CLOSED: 0, OPEN: 1, LOCKED: 2}, OCCLUSION_MODES: {NONE: 0}, TEXT_ANCHOR_POINTS: {TOP: 1}};
  // As v14's PointSourcePolygon.testCollision: the walls of the level it is given, else of the viewed level
  // (canvas.level); a wall with `levels` belongs only to those
  const sightTests = [];
  const collide = (a, b, cfg = {}) => {
    const level = cfg.level ?? canvas.level ?? null;
    sightTests.push({a, b, level: level?.id ?? null});
    return scene.walls.some(w => (w.sight !== 0) && (!w.door || (w.ds !== 1)) && (!level || (w.includedInLevel ? w.includedInLevel(level) : true))
      && segmentsIntersect(a.x, a.y, b.x, b.y, ...w.c));
  };
  globalThis.CONFIG = {Canvas: {layers: {}, polygonBackends: {sight: {testCollision: (a, b, cfg) => collide(a, b, cfg)}}}, queries: {}};
  // As Foundry's Users#activeGM: the active GM with the highest role, then the lowest id
  const users = Object.defineProperties([...allUsers], {
    activeGM: {get: () => allUsers.filter(u => u.active && u.isGM).sort((a, b) => (b.role - a.role) || a.id.localeCompare(b.id))[0] ?? null},
    get: {value: id => allUsers.find(u => u.id === id) ?? null}
  });
  globalThis.game = {
    ready: true, user: gmUser, paused: false,
    users,
    world: {id: "w"}, scenes: Object.assign([scene], {get: id => (id === scene.id ? scene : undefined)}),
    settings: {register: () => {}, registerMenu: () => {}, get: (m, k) => settings.get(`${m}.${k}`), set: async (m, k, v) => settings.set(`${m}.${k}`, v)},
    keybindings: {register: () => {}},
    modules: {get: id => ({[KAA]: {active: true, api: kaaApi}, [MOD]: {active: true}, "kostis-flying-paths": {active: true}})[id] ?? null},
    // As Foundry's Localization, with the module's real lang/en.json: a key it doesn't have comes back as itself
    i18n: {localize: k => translate(k), format: (k, d = {}) => translate(k, d), lang: "en",
      getListFormatter: () => new Intl.ListFormat("en", {style: "long", type: "conjunction"})},
    togglePause: p => { game.paused = p; Hooks.callAll("pauseGame", p, {}); },
    combats: []
  };
  globalThis.ui = {notifications: {info: () => {}, warn: () => {}, error: m => console.log("  [error]", m)}, controls: {render: () => {}, activate: () => {}}};
  class Gfx { constructor() { this.children = []; } lineStyle() { return this; } beginFill() { return this; } endFill() { return this; } drawCircle() { return this; } drawRect() { return this; } moveTo() { return this; } lineTo() { return this; } destroy() {} }
  globalThis.PIXI = {Graphics: Gfx, Sprite: class { constructor(t) { this.texture = t; this.position = {set() {}}; } destroy() {} }, Texture: {from: () => ({baseTexture: {}, destroy() {}})},
    Container: class { constructor() { this.children = []; } addChild(c) { this.children.push(c); c.parent = this; return c; } removeChild(c) { this.children = this.children.filter(x => x !== c); c.parent = null; return c; } removeChildren() { const c = this.children; this.children = []; for ( const x of c ) x.parent = null; return c; } }, LINE_CAP: {ROUND: "round"}, SCALE_MODES: {NEAREST: 0}};
  globalThis.document = {createElement: () => ({getContext: () => ({createImageData: (w, h) => ({data: new Uint8ClampedArray(w * h * 4)}), putImageData() {}})})};
  const overlayRoot = new PIXI.Container();
  globalThis.canvas = {ready: true, scene, dimensions: scene.dimensions, tokens: {controlled: [], get: id => scene.tokens.get(id)?.object}, interface: {createScrollingText: (...a) => (canvas.texts = (canvas.texts ?? 0) + 1)},
    animatePan: () => {}};
  // The hub's overlay container for this module
  const {UndoStack} = await import(pathToFileURL(MODS + "kostis-flying-paths/scripts/history.js").href);
  const history = {push: (...a) => UndoStack.push(...a), undo: () => UndoStack.undo(), peek: () => UndoStack.peek(), clear: id => UndoStack.clear(id)};
  // The hub's real relay (scripts/relay.js), on Foundry's user queries: a query runs the handler as the GM it is sent
  // to would (on its client: here, with that GM as the user for the moment)
  const {Relay} = await import(pathToFileURL(MODS + "kostis-flying-paths/scripts/relay.js").href);
  Relay.listen();
  const queries = [];
  for ( const u of allUsers ) {
    u.query = async (name, data) => {
      const asker = game.user;
      queries.push({to: u.id, from: asker.id, data: structuredClone(data)});
      const was = allUsers.map(x => x.isSelf);
      for ( const x of allUsers ) x.isSelf = (x === u);
      game.user = u;
      try { return await CONFIG.queries[name](structuredClone(data), {user: asker}); } finally {
        allUsers.forEach((x, i) => { x.isSelf = was[i]; });
        game.user = asker;
      }
    };
  }
  const relay = {register: (n, fn) => Relay.register(n, fn), call: (n, p) => Relay.call(n, p)};
  const hubApi = {layer: {overlay: () => overlayRoot}, math: null, activateTool: () => {}, history, relay};
  game.modules.get = (orig => id => (id === "kostis-flying-paths" ? {active: true, api: hubApi} : orig(id)))(game.modules.get);
  Math.toRadians = d => d * Math.PI / 180;
  Math.toDegrees = r => r * 180 / Math.PI;

  const {Scanner, movementWalls} = await imp("scanner.js");
  const {createWalls, generatedWalls, removeGeneratedWalls} = await imp("walls.js");
  const {Patroller} = await imp("patroller.js");
  const {Behaviour, canSee, lookDirection} = await imp("behaviour.js");
  const {Hints} = await imp("hints.js");
  const {Overlay} = await imp("overlay.js");
  await imp("main.js");
  Hooks.callAll("init");
  ok(globalThis.KAP && typeof KAP.generate === "function", "API exposed as KAP");

  // Scan with tokens as floor seeds
  const image = {...img, S, sceneX: 0, sceneY: 0, grid: 100};
  const r = await Scanner.scan({image});
  ok(r && r.vision.floorShare > 0.2 && r.proposed.length > 8 && r.rooms.rooms.length >= 2, `scanning the scene finds floor, ${r.proposed.length} walls and ${r.rooms.rooms.length} rooms`);
  // Walls
  const proposed = [...r.proposed];
  const made = await createWalls(proposed);
  ok(made.length === proposed.length && generatedWalls(scene).length === made.length && scene.lastOptions.kfpNoHistory, "proposed walls are created (flagged, outside Ctrl+Z)");
  ok(made.every(w => w.move === 20 && w.sight === 20), "they block movement and sight");
  Scanner.refreshNav();
  ok(Scanner.current.proposed.length === 0, "once created, walls are no longer proposed");
  const rescan = await Scanner.scan({image});
  ok(rescan.proposed.length === 0 && movementWalls(scene).length === made.length, "a rescan does not propose existing walls again");
  ok(history.peek()?.label === `Create ${made.length} walls`, "creating walls can be undone");
  await history.undo();
  ok(scene.walls.size === 0, "undo removes the created walls");
  const remade = await createWalls(proposed);
  const nGen = await removeGeneratedWalls(scene);
  ok(nGen === remade.length && scene.walls.size === 0, "generated walls can be removed");
  await history.undo();
  ok(scene.walls.size === remade.length && generatedWalls(scene).length === remade.length, "and undoing brings them back");
  made.length = 0;
  made.push(...scene.walls.contents);
  UndoStack.clear();
  Scanner.refreshNav();
  // Hints
  await Hints.add("wall", [{x: 1500, y: 600}]);
  ok(Hints.get(scene).wall.length === 1, "hints are saved on the scene");
  await Hints.add("floor", [{x: 1510, y: 610}]);
  ok(Hints.get(scene).wall.length === 0 && Hints.get(scene).floor.length === 1, "a floor hint cancels a nearby wall hint");
  await Hints.clear();
  ok(!Hints.get(scene).floor.length, "hints can be cleared");
  // Undo, erase
  await history.undo();
  ok(Hints.get(scene).floor.length === 1, "Ctrl+Z brings cleared hints back");
  await history.undo();
  ok(Hints.get(scene).floor.length === 0 && Hints.get(scene).wall.length === 1, "and undoes a floor stroke (restoring the wall hint it replaced)");
  await history.undo();
  ok(!Hints.get(scene).wall.length && !Hints.get(scene).floor.length, "and the stroke before it");
  const {Hints: H} = await imp("hints.js");
  const brush = H.brush("floor");
  brush.dragStart({}, {x: 300, y: 300});
  brush.dragMove({}, {x: 360, y: 300});
  brush.dragMove({}, {x: 420, y: 300});
  await brush.dragDrop({}, {x: 480, y: 300});
  const stroke = Hints.get(scene).floor.length;
  ok(stroke >= 3, `a dragged stroke paints a line of hints (${stroke})`);
  await brush.rightClick({}, {x: 420, y: 300});
  ok(Hints.get(scene).floor.length < stroke, "right-click with a brush erases the hints under it");
  await H.brush("erase").click({}, {x: 300, y: 300});
  const left = Hints.get(scene).floor.length;
  await history.undo();
  ok(Hints.get(scene).floor.length > left, "erasing can be undone");
  await Hints.clear();
  UndoStack.clear();

  // Patrol generation
  ok(Patroller.speedOf(scene.tokens.get("wolf")) > Patroller.speedOf(scene.tokens.get("orc2")), "faster creatures patrol faster");
  const candidates = Patroller.candidates(scene);
  ok(candidates.length === 4 && !candidates.some(t => ["hero", "ally"].includes(t.id)), "hostile NPCs are candidates; player characters and allies are not");
  const created = await KAP.generate(undefined, {response: "alert", range: 12, cone: 360});
  ok(created.length === 3, `three patrols (the two orcs share one): ${created.map(p => p.strategy).join(", ")}`);
  const orcs = created.find(p => p.tokens.includes("orc"));
  ok(orcs.tokens.includes("orc2") && anims.get(orcs.animId).stagger.mode === "delay", "the squad walks in file");
  ok(created.every(p => plays.some(pl => pl.id === p.animId)), "patrols start right away");
  ok(created.some(p => anims.get(p.animId).facing.smoothing === 60), "facing is smoothed over 0.6 squares of path (in pixels)");
  ok(created.every(p => scene.flags[MOD].patrols[p.animId].active === true && scene.flags[MOD].patrols[p.animId].waypoints?.length), "patrols remember that they are on, and the points they visit");
  ok(Object.keys(scene.flags[MOD].patrols).length === 3, "patrols are recorded on the scene");
  const allClear = [...anims.values()].every(a => a.steps.every(st => st.shape.type !== "path" || (() => {
    const lut = realBuild(st.shape).lut;
    for ( let i = 1; i < lut.count; i++ ) {
      if ( scene.walls.some(w => segmentsIntersect(lut.xs[i - 1], lut.ys[i - 1], lut.xs[i], lut.ys[i], ...w.c)) ) return false;
    }
    return true;
  })()));
  ok(allClear, "no patrol route crosses a wall");
  // Regenerating replaces
  const before = anims.size;
  const oldGoblin = Patroller.of("goblin").strategy;
  await KAP.generate([scene.tokens.get("goblin")], {strategy: "perimeter"});
  ok(anims.size === before && Patroller.of("goblin").strategy === "perimeter", "regenerating a token's patrol replaces the old one");
  await history.undo();
  ok(Patroller.of("goblin")?.strategy === oldGoblin && anims.size === before, `undoing a regenerate brings the old patrol back (${oldGoblin})`);
  await KAP.generate([scene.tokens.get("goblin")], {strategy: "perimeter"});
  const removedOne = await KAP.remove(["goblin"]);
  ok(removedOne === 1 && !Patroller.of("goblin"), "removing a patrol");
  await history.undo();
  ok(Patroller.of("goblin")?.strategy === "perimeter" && plays.some(p => p.id === Patroller.of("goblin").animId), "can be undone (and it starts patrolling again)");

  // Route ends never cross a wall
  {
    const {NavGrid} = await imp("nav.js");
    const walkable = new Uint8Array(100).fill(1);
    for ( let r = 0; r < 10; r++ ) walkable[(r * 10) + 5] = 0;
    const g = new NavGrid({cols: 10, rows: 10, cell: 10, x: 0, y: 0, walkable, walls: [[57, 0, 57, 100]]});
    const cell = g.nearestWalkable(56, 55);
    ok(g.center(cell).x === 45, "the nearest walkable cell is on this side of a wall (not the closer one behind it)");
    const route = [{x: 45, y: 55}, {x: 45, y: 75}];
    g.joinEnds(route, {x: 52, y: 55}, {x: 45, y: 79});
    ok(route[0].x === 52 && route.at(-1).y === 79, "routes start and end exactly on their points when the way is clear");
    const blockedRoute = [{x: 65, y: 55}, {x: 65, y: 75}];
    g.joinEnds(blockedRoute, {x: 50, y: 55}, null);
    ok(blockedRoute[0].x === 65, "but never through a wall");
    const lw = [{move: 20, c: [0, 0, 1, 1], includedInLevel: l => l.id === "L1"}, {move: 20, c: [2, 2, 3, 3], includedInLevel: l => l.id === "L2"}];
    ok(movementWalls({walls: lw}, {id: "L1"}).length === 1, "walls on other levels don't block this one");
    const sc = {getFlag: (m, k) => (k === "patrols" ? {P1: {}} : undefined), walls: [
      {move: 20, c: [0, 0, 5, 5], flags: {"kostis-particle-effects": {effectWall: {id: "w", animId: "P1"}}}},
      {move: 20, c: [0, 0, 5, 5], flags: {"kostis-particle-effects": {effectWall: {id: "v", animId: "Other"}}}}]};
    ok(movementWalls(sc, null).length === 1, "an effect wall painted along a patrol's own route doesn't block that patrol (no tug of war)");
  }

  // Watching
  const w = {x: 0, y: 0, dir: 0};
  const blockedNever = () => false;
  ok(canSee(w, {x: 300, y: 0}, {range: 500, cone: 90, blocked: blockedNever}), "an NPC sees what is in front of it");
  ok(!canSee(w, {x: -300, y: 0}, {range: 500, cone: 90, blocked: blockedNever}), "but not behind it");
  ok(!canSee(w, {x: 600, y: 0}, {range: 500, cone: 360, blocked: blockedNever}), "or out of range");
  ok(!canSee(w, {x: 300, y: 0}, {range: 500, cone: 90, blocked: () => true}), "or through walls");
  ok(Math.abs(lookDirection({rotation: 0}) - Math.PI / 2) < 1e-9, "rotation 0 looks down the screen (token art convention)");

  // A player's orb in plain sight is not an intruder
  {
    Behaviour.reset();
    const savedHero = {x: hero.x, y: hero.y};
    hero.x = 650; hero.y = 350;
    mkToken("orb", 20.5, 7.5, {actor: {hasPlayerOwner: true}, flags: {"kostis-particle-effects": {particle: {preset: {}}}}});
    await Behaviour.tick();
    ok(!Behaviour.state.has("orc"), "a player's particle isn't mistaken for an intruder");
    scene.tokens.delete("orb");
    hero.x = savedHero.x; hero.y = savedHero.y;
    Behaviour.reset();
  }
  // The orcs' patrol: the hero walks into room B, in plain sight
  const orc = scene.tokens.get("orc");
  hero.x = 2050; hero.y = 750;
  plays.length = 0; stops.length = 0;
  await Behaviour.tick();
  const st = Behaviour.state.get("orc");
  ok(st?.mode === "alert" && stops.some(s => s.tokens.includes("orc")), "a patroller that sees the hero stops");
  ok(chats.some(c => /orc/.test(c.content) && /hero/.test(c.content)) && canvas.texts > 0, "the GM is told and an exclamation mark pops up");
  ok(Math.abs(orc.rotation - (((Math.atan2(800 - 650, 2100 - 1950) * 180 / Math.PI) - 90 + 360) % 360)) < 1, `and turns to face the intruder (${orc.rotation.toFixed(1)}°)`);
  ok(orc.lastUpdateOptions?.kfpNoHistory === true, "(turning isn't something the GM did: it stays out of Ctrl+Z)");
  // Hero hides behind a wall (room A): out of sight
  hero.x = 650; hero.y = 350;
  const realNow = Date.now;
  let fake = realNow();
  Date.now = () => fake;
  await Behaviour.tick();
  ok(Behaviour.state.get("orc").mode === "alert", "it stays alert for a while");
  // It had stepped away from its route (say, to look around)
  orc.x += 250;
  orc.y += 150;
  fake += 13000;
  await Behaviour.tick();
  const back = [...anims.values()].find(a => /Back to route: orc$/.test(a.name));
  ok(Behaviour.state.get("orc").mode === "return" && back && plays.some(p => p.id === back.id), "then walks back to its route");
  ok(scene.flags[MOD].temp?.[back.id] === "orc", "(the walk is recorded on the scene, so a reload can't leave it behind)");
  const backEnd = back.steps[0].shape.nodes.at(-1);
  const routeStart = anims.get(orcs.animId).steps[0].shape.nodes[0];
  ok(Math.hypot(backEnd.x - routeStart.x, backEnd.y - routeStart.y) < 1e-6, "the walk back ends exactly where the route starts");
  delete orc.flags[KAA].playback;
  plays.length = 0;
  await Behaviour.tick();
  ok(!Behaviour.state.has("orc") && plays.some(p => (p.id === orcs.animId) && p.tokens.includes("orc")) && !anims.has(back.id)
    && !scene.flags[MOD].temp?.[back.id], "and carries on patrolling (the walk back is deleted)");
  // Spotting someone on the way back: that walk is deleted, not left behind
  orc.x += 300;
  await Behaviour.sendHome(orc, Patroller.of("orc"));
  const back2 = [...anims.values()].find(a => /Back to route: orc$/.test(a.name));
  ok(back2 && Behaviour.state.get("orc")?.mode === "return", "(walking back again)");
  hero.x = 2050; hero.y = 750;
  await Behaviour.tick();
  ok(Behaviour.state.get("orc")?.mode === "alert" && !anims.has(back2.id) && !scene.flags[MOD].temp?.[back2.id], "an NPC that spots someone on its way back drops that walk");
  hero.x = 650; hero.y = 350;
  Behaviour.reset();
  // A reload in the middle of a walk: the walk is cleaned up and the NPC sent home
  anims.set("Tleft", {id: "Tleft", name: "Chase: orc", steps: [], tokens: ["orc"]});
  await scene.update({flags: {[MOD]: {temp: {Tleft: "orc"}}}}, {test: true});
  await Behaviour.sweep(scene);
  ok(!anims.has("Tleft") && !scene.flags[MOD].temp?.Tleft && Behaviour.state.get("orc")?.mode === "return", "walks interrupted by a reload are cleaned up, and the NPC heads back to its route");
  Behaviour.reset();
  for ( const a of [...anims.values()] ) if ( /^(Chase|Investigate|Back to route): /.test(a.name) ) anims.delete(a.id);
  delete orc.flags[KAA]?.playback;
  // Chase
  await Patroller.configure(orcs.animId, {response: "chase"});
  hero.x = 2450; hero.y = 950;
  delete scene.tokens.get("orc").flags[KAA]?.playback;
  Behaviour.reset();
  await Behaviour.tick();
  const chase = [...anims.values()].find(a => /Chase: orc$/.test(a.name));
  ok(Behaviour.state.get("orc")?.mode === "chase" && chase, "chasers run after the intruder");
  const chaseEnd = chase.steps[0].shape.nodes.at(-1);
  const short = Math.hypot(chaseEnd.x - 2500, chaseEnd.y - 1000);
  ok(short > 90 && short < 110, `stopping a square short (${short.toFixed(1)}px)`);
  ok(chase.motion.speed > anims.get(orcs.animId).motion.speed, "faster than their patrol pace");
  // Alarm
  Behaviour.reset();
  await Patroller.configure(orcs.animId, {response: "alarm"});
  const wolfP = Patroller.of("wolf");
  delete scene.tokens.get("orc").flags[KAA]?.playback;
  await Behaviour.tick();
  ok(Behaviour.state.get("wolf")?.mode === "investigate" || Behaviour.state.get("wolf")?.mode === "alert", "an alarm brings nearby patrols to investigate");
  ok(wolfP, "the wolf has a patrol");
  // Someone coming to investigate who finds an intruder reacts to them
  const wolf = scene.tokens.get("wolf");
  Behaviour.state.set("wolf", {mode: "investigate", since: Date.now(), lastSeen: Date.now(), patrol: wolfP.animId, sceneId: "S1"});
  hero.x = wolf.x + 150; hero.y = wolf.y;
  await Behaviour.tick();
  ok(["alert", "chase"].includes(Behaviour.state.get("wolf")?.mode), `an investigator that finds the intruder reacts (${Behaviour.state.get("wolf")?.mode})`);
  Date.now = realNow;
  // A stopped patrol stays stopped, whatever its NPCs see
  Behaviour.reset();
  await Patroller.stop([wolfP.animId]);
  ok(Patroller.of("wolf").active === false, "stopping a patrol is remembered");
  plays.length = 0;
  await Behaviour.tick();
  ok(!Behaviour.state.has("wolf") && !plays.some(p => p.tokens.includes("wolf")), "and its NPCs neither react nor set off again on their own");
  await Patroller.start([wolfP.animId]);
  ok(Patroller.of("wolf").active === true && (plays.some(p => p.tokens.includes("wolf")) || Behaviour.state.get("wolf")?.mode === "return"), "starting it again");
  hero.x = 650; hero.y = 350;
  // Combat (checked on every tick: any GM may start it, on any client)
  Behaviour.reset();
  stops.length = 0;
  game.combats = [{started: true, scene: {id: "S1"}, combatants: []}];
  await Behaviour.tick();
  ok(stops.length >= 1 && Array.isArray(scene.flags[MOD].combatPaused) && scene.flags[MOD].combatPaused.length >= 1, "patrols hold still while the scene is in combat");
  hero.x = 2050; hero.y = 750;
  const animsInCombat = anims.size;
  await Behaviour.tick();
  ok(!Behaviour.state.size && anims.size === animsInCombat, "and nobody reacts to intruders mid-fight");
  hero.x = 650; hero.y = 350;
  scene.tokens.get("goblin").x += 600;
  plays.length = 0;
  game.combats = [];
  await Behaviour.tick();
  ok([...anims.values()].some(a => /^Back to route: /.test(a.name)) && Behaviour.state.get("goblin")?.mode === "return" && !scene.flags[MOD].combatPaused,
    "after combat, NPCs that moved walk back to their routes first");
  // A patrol stopped before the fight stays stopped after it
  Behaviour.reset();
  await Patroller.stop([wolfP.animId]);
  game.combats = [{started: true, scene: {id: "S1"}, combatants: []}];
  await Behaviour.tick();
  game.combats = [];
  plays.length = 0;
  await Behaviour.tick();
  ok(!plays.some(p => p.tokens.includes("wolf")) && Patroller.of("wolf").active === false, "a patrol stopped before the fight stays stopped after it");
  await Patroller.start([wolfP.animId]);
  Behaviour.reset();

  // Doors: a door that closes on a route sends the patrol around it (and back when it opens)
  {
    const p0 = Patroller.of("orc");
    const before0 = JSON.stringify(anims.get(p0.animId).steps.map(st => st.shape.nodes?.map(n => [Math.round(n.x), Math.round(n.y)])));
    // Find a stretch of the route and drop a closed door across it
    const sampleShape = sh => { const lut = realBuild(sh).lut; const out = []; for ( let i = 0; i < lut.count; i++ ) out.push({x: lut.xs[i], y: lut.ys[i]}); return out; };
    // The middle of the route's longest straight stretch
    let seg = null;
    for ( const st of anims.get(p0.animId).steps ) {
      const n = st.shape.nodes ?? [];
      for ( let k = 1; k < n.length; k++ ) {
        const len = Math.hypot(n[k].x - n[k - 1].x, n[k].y - n[k - 1].y);
        if ( !seg || (len > seg.len) ) seg = {a: n[k - 1], b: n[k], len};
      }
    }
    const mid = {x: (seg.a.x + seg.b.x) / 2, y: (seg.a.y + seg.b.y) / 2};
    const nx = -(seg.b.y - seg.a.y) / seg.len;
    const ny = (seg.b.x - seg.a.x) / seg.len;
    const door = (await scene.createEmbeddedDocuments("Wall", [{c: [mid.x - (nx * 60), mid.y - (ny * 60), mid.x + (nx * 60), mid.y + (ny * 60)].map(Math.round),
      move: 20, sight: 20, door: 1, ds: 0}], {}))[0];
    await new Promise(r => setTimeout(r, 30));
    const crosses = () => anims.get(p0.animId).steps.some(st => st.shape.type === "path" && (() => {
      const q = sampleShape(st.shape);
      for ( let k = 1; k < q.length; k++ ) if ( segmentsIntersect(q[k - 1].x, q[k - 1].y, q[k].x, q[k].y, ...door.c) ) return true;
      return false;
    })());
    ok(seg.len > 100 && !crosses() && Patroller.of("orc").rerouted, `a door closing on a route sends the patrol around it (${door.c.join(",")})`);
    await door.update({ds: 1});
    await new Promise(r => setTimeout(r, 30));
    const reopened = JSON.stringify(anims.get(p0.animId).steps.map(st => st.shape.nodes?.map(n => [Math.round(n.x), Math.round(n.y)])));
    ok(reopened === before0, "and back on its old way once the door opens");
    await scene.deleteEmbeddedDocuments("Wall", [door.id], {});
    await new Promise(r => setTimeout(r, 30));
  }

  // Quick clicks with a hint brush: every one counts
  await Promise.all([Hints.add("floor", [{x: 100, y: 100}]), Hints.add("floor", [{x: 900, y: 900}]), Hints.add("floor", [{x: 1700, y: 300}])]);
  ok(Hints.get(scene).floor.length === 3, "quick clicks each add their hint");
  await Hints.clear();
  UndoStack.clear();

  // Overlay
  Overlay.enabled = true;
  Overlay.show = {mask: true, rooms: true, walls: true, routes: true, hints: true};
  Overlay.draw();
  ok(overlayRoot.children.length >= 4, `the overlay draws floor, rooms, hints and routes (${overlayRoot.children.length} layers)`);
  Overlay.enabled = false;
  Overlay.draw();
  ok(overlayRoot.children.length === 0, "and clears when planning ends");

  // Planner (Foundry's localize helper: a key, formatted with the helper's named arguments)
  Handlebars.registerHelper("eq", (a, b) => a === b);
  Handlebars.registerHelper("localize", (value, options) => {
    const data = Object.keys(options?.hash ?? {}).length ? options.hash : undefined;
    return data ? game.i18n.format(String(value), data) : game.i18n.localize(String(value));
  });
  const tpl = Handlebars.compile(readFileSync(ROOT + "templates/planner.hbs", "utf8"));
  const {PatrolPlanner} = await imp("planner.js");
  const planner = new PatrolPlanner();
  planner.render = function() { return this; };
  let html = "";
  for ( const tab of ["scan", "patrols", "behaviour"] ) {
    PatrolPlanner.DEFAULT_OPTIONS.actions.switchTab.call(planner, {}, {dataset: {tab}});
    html += tpl(await planner._prepareContext({}));
  }
  ok(/data-action="scan"/.test(html) && /data-action="generateAll"/.test(html) && /name="setting.watch"/.test(html), "all three planner tabs render");
  const used = [...readFileSync(ROOT + "templates/planner.hbs", "utf8").matchAll(/data-action="([^"{]+)"/g)].map(m => m[1]);
  const missing = used.filter(a => !(a in PatrolPlanner.DEFAULT_OPTIONS.actions));
  ok(!missing.length, `every planner button is wired${missing.length ? ": missing " + missing.join(", ") : ""}`);
  ok(/orc/.test(html) && /kap-patrol/.test(html), "the planner lists NPCs and their patrols");
  if ( process.env.KAP_PREVIEW ) {
    const {writeFileSync} = await import("node:fs");
    const color = await import(pathToFileURL(MODS + "kostis-flying-paths/scripts/math/color.js").href);
    const getMod = game.modules.get;
    game.modules.get = id => (id === "kostis-flying-paths" ? {active: true, api: {...hubApi, math: {color}}} : getMod(id));
    const PUB = pathToFileURL(`${FOUNDRY_APP}/public/`).href;
    for ( const tab of ["scan", "patrols", "behaviour"] ) {
      PatrolPlanner.DEFAULT_OPTIONS.actions.switchTab.call(planner, {}, {dataset: {tab}});
      const body = tpl(await planner._prepareContext({}));
      writeFileSync(process.env.KAP_PREVIEW + `planner-${tab}.html`, `<!doctype html><html><head><meta charset="utf-8"><base href="${PUB}">
<link rel="stylesheet" href="${PUB}css/foundry2.css"><link rel="stylesheet" href="${PUB}fonts/fontawesome/css/all.min.css">
<link rel="stylesheet" href="file:///${MODS}kostis-flying-paths/styles/hub.css"><link rel="stylesheet" href="file:///${ROOT}styles/kap.css">
<style>html,body{margin:0;width:600px;height:800px;background:#2b2d33;overflow:hidden}#kap-planner{position:absolute;left:20px;top:20px;width:560px;height:760px;display:flex;flex-direction:column}#kap-planner .window-content{flex:1;min-height:0}</style></head>
<body class="vtt game theme-dark"><div id="kap-planner" class="application kfp-app kap-planner themed theme-dark"><header class="window-header"><i class="window-icon fa-solid fa-person-military-pointing"></i><h1 class="window-title">Kostis's Auto-Patrol System</h1></header>
<section class="window-content">${body.replaceAll("icons/svg/mystery-man.svg", PUB + "icons/svg/mystery-man.svg")}</section></div></body></html>`);
    }
    game.modules.get = getMod;
    console.log("planner previews written");
  }

  /* ---------------- 1.3.0: scans that survive reloads, pause, levels, chases, brushes ---------------- */
  {
    const {readFileSync: read} = await import("node:fs");
    const until = async (fn, ms = 4000) => { const t0 = Date.now(); while ( !fn() && (Date.now() - t0 < ms) ) await new Promise(r => setTimeout(r, 10)); return fn(); };
    const wait = ms => new Promise(r => setTimeout(r, ms));
    globalThis.requestIdleCallback = fn => setTimeout(fn, 0);
    Scanner.capture = () => ({...img, S, sceneX: 0, sceneY: 0, grid: 100});
    const orcP = () => Patroller.of("orc");
    const sampleAll = sh => { const lut = realBuild(sh).lut; const out = []; for ( let i = 0; i < lut.count; i++ ) out.push({x: lut.xs[i], y: lut.ys[i]}); return out; };
    const crossesDoor = (animId, c) => anims.get(animId).steps.some(st => st.shape.type === "path" && (() => {
      const q = sampleAll(st.shape);
      for ( let k = 1; k < q.length; k++ ) if ( segmentsIntersect(q[k - 1].x, q[k - 1].y, q[k].x, q[k].y, ...c) ) return true;
      return false;
    })());
    // A closed door across the middle of a patrol's longest straight stretch
    const doorAcross = animId => {
      let seg = null;
      for ( const st of anims.get(animId).steps ) {
        const n = st.shape.nodes ?? [];
        for ( let k = 1; k < n.length; k++ ) {
          const len = Math.hypot(n[k].x - n[k - 1].x, n[k].y - n[k - 1].y);
          if ( !seg || (len > seg.len) ) seg = {a: n[k - 1], b: n[k], len};
        }
      }
      const mid = {x: (seg.a.x + seg.b.x) / 2, y: (seg.a.y + seg.b.y) / 2};
      const nx = -(seg.b.y - seg.a.y) / seg.len;
      const ny = (seg.b.x - seg.a.x) / seg.len;
      return {c: [mid.x - (nx * 60), mid.y - (ny * 60), mid.x + (nx * 60), mid.y + (ny * 60)].map(Math.round), move: 20, sight: 20, door: 1, ds: 0};
    };
    const routeSig = id => JSON.stringify(anims.get(id).steps.map(st => st.shape.nodes?.map(n => [Math.round(n.x), Math.round(n.y)])));
    await Behaviour.forget([...Behaviour.state.keys()]);
    hero.x = 650; hero.y = 350;
    // (The second orc waits in room A, and the hero stays where only the first orc can see him)
    Object.assign(scene.tokens.get("orc2"), {x: 450, y: 450});

    // (10) A scan keeps only what is used afterwards; the overlay lets go of its textures with the canvas
    const r0 = await Scanner.scan({image});
    ok(!("data" in r0.image) && !("labels" in r0.vision) && !("edges" in r0.vision) && r0.vision.mask?.length && r0.vision.clusters?.length,
      "a scan keeps the floor mask, not the captured pixels, colour labels or edge map");
    let destroyed = 0;
    const fromTex = PIXI.Texture.from;
    PIXI.Texture.from = () => ({baseTexture: {}, destroy() { destroyed++; }});
    Overlay.planning = true;
    Overlay.show = {mask: true, rooms: true, walls: true, routes: true, hints: true};
    Overlay.draw();
    Overlay.planning = false;
    Hooks.callAll("canvasTearDown");
    ok(destroyed === 2 && overlayRoot.children.length === 0, "the overlay's floor and room textures are let go when the canvas goes");
    PIXI.Texture.from = fromTex;
    Overlay.show = {mask: true, rooms: false, walls: true, routes: true, hints: true};

    // (1) Scan options are kept on the scene, per level, and automatic scans use them
    ok(scene.flags[MOD].scanOptions?._?.samples === r0.options.samples, "a scan's options are kept on the scene for its level");
    await scene.update({flags: {[MOD]: {scanOptions: {_: {...scene.flags[MOD].scanOptions._, sensitivity: 0.65}}}}}, {test: true});
    Scanner.clear();
    Scanner.options.sensitivity = 0.5;
    const auto = await Scanner.ensure();
    ok(auto?.options.sensitivity === 0.65, "an automatic scan (after a reload) uses the options the level was last scanned with");
    Scanner.loadOptions(scene);
    ok(Scanner.options.sensitivity === 0.65, "opening a level puts its scan options in the planner");

    // (1) After a reload (no scan in memory) a door closing on a route still sends the patrol around it
    const orcAnim = orcP().animId;
    const before = routeSig(orcAnim);
    Scanner.clear();
    const doorData = doorAcross(orcAnim);
    const shut = (await scene.createEmbeddedDocuments("Wall", [doorData], {}))[0];
    await until(() => orcP().rerouted);
    ok(Scanner.current && orcP().rerouted && !crossesDoor(orcAnim, shut.c), "after a reload, a door closing on a route still sends the patrol around it (the map is scanned first)");
    // (5) Back to normal once the door opens
    await shut.update({ds: 1});
    await until(() => !orcP().rerouted);
    ok(routeSig(orcAnim) === before && !orcP().rerouted && (orcP().usual === null), "once the door opens the old route is back and the patrol is no longer marked re-routed");
    const quiet = writes.scene;
    await shut.update({ds: 1, c: shut.c.map(v => v + 1)});
    await wait(30);
    ok(writes.scene === quiet, "wall changes that touch no route write nothing");
    ok(!Scanner.current.hasRooms, "and rooms aren't worked out again until something needs them");
    await scene.deleteEmbeddedDocuments("Wall", [shut.id], {});
    await wait(30);

    // (1) Opening a scene with patrols: the map is scanned once the browser is idle, not while the canvas draws
    Scanner.clear();
    Hooks.callAll("canvasReady");
    ok(!Scanner.current, "(the canvas isn't held up by a scan)");
    ok(await until(() => Scanner.current), "a scene with patrols is scanned once the browser is idle, so routes are ready");

    // (4) A chase: one walk animation per NPC is rewritten in place for each re-route
    const realNow = Date.now;
    let fake = realNow();
    Date.now = () => fake;
    const orc = scene.tokens.get("orc");
    await Patroller.configure(orcAnim, {response: "chase"});
    await Behaviour.forget([...Behaviour.state.keys()]);
    delete orc.flags[KAA]?.playback;
    hero.x = 2400; hero.y = 950;
    await Behaviour.tick();
    let st = Behaviour.state.get("orc");
    ok(st?.mode === "chase" && st.temps?.length === 1 && scene.flags[MOD].temp?.[st.temps[0]] === "orc", "a chase walk is recorded on the scene with the animation");
    fake += 1600; hero.x = 2200; hero.y = 950;
    await Behaviour.tick();
    st = Behaviour.state.get("orc");
    ok(st.temps.length === 2 && st.temps.every(id => scene.flags[MOD].temp?.[id] === "orc"), "a chase keeps two walks: the one walked and the next stretch");
    const walked = orc.flags[KAA].playback.anim;
    const walkedBefore = JSON.stringify(anims.get(walked));
    const w0 = {...writes};
    fake += 1600; hero.x = 2400; hero.y = 1000;
    await Behaviour.tick();
    ok((writes.scene - w0.scene === 1) && (writes.token - w0.token === 1), `a chase re-route is one scene update and one token update (${writes.scene - w0.scene} + ${writes.token - w0.token})`);
    ok(JSON.stringify(anims.get(walked)) === walkedBefore && orc.flags[KAA].playback.anim !== walked && st.temps.length === 2,
      "the walk being walked is never changed under the NPC (the other one is rewritten and played)");

    // (4) The planner isn't redrawn by chases; it waits while a dropdown is open
    const base = foundry.applications.api.ApplicationV2.prototype;
    const baseRender = base.render;
    let renders = 0;
    base.render = function(...a) { renders++; return baseRender.apply(this, a); };
    const pl = PatrolPlanner.open();
    const listeners = {};
    pl.element = {addEventListener: (t, fn) => (listeners[t] ??= []).push(fn)};
    await pl._onFirstRender({}, {});
    await wait(150);
    renders = 0;
    fake += 1600; hero.x = 2200; hero.y = 1000;
    await Behaviour.tick();
    fake += 1600; hero.x = 2400; hero.y = 950;
    await Behaviour.tick();
    await wait(160);
    ok(renders === 0, "chase re-routes don't redraw the planner");
    await Patroller.configure(orcAnim, {range: 12});
    await wait(160);
    ok(renders === 1, "a patrol change redraws it (once)");
    for ( const f of listeners.pointerdown ) f({target: {closest: s => (s === "select" ? {} : null)}});
    renders = 0;
    pl.render();
    await Patroller.configure(orcAnim, {range: 12, cone: 360});
    await wait(160);
    ok(renders === 0, "nothing redraws it while one of its dropdowns is open");
    for ( const f of listeners.change ) f({target: {tagName: "SELECT", name: ""}});
    await wait(160);
    ok(renders === 1, "and it is redrawn once the dropdown closes");
    pl._onClose({});
    base.render = baseRender;

    // (8) Removing a patrol ends its NPCs' walks; a walk being set up when the NPC is forgotten never plays
    const temps = [...Behaviour.state.get("orc").temps];
    await KAP.remove(["orc"]);
    ok(!Behaviour.state.has("orc") && temps.every(id => !anims.has(id) && !scene.flags[MOD].temp?.[id]),
      "removing a patrol ends its NPCs' chases and deletes their walks (and their record on the scene)");
    await history.undo();
    await Behaviour.forget(["orc", "orc2"]);
    const orcAnim2 = orcP().animId;
    await Patroller.configure(orcAnim2, {response: "chase", range: 12, cone: 360});
    await Behaviour.forget([...Behaviour.state.keys()]);
    delete orc.flags[KAA]?.playback;
    const realCreate = kaaApi.createAnimation;
    kaaApi.createAnimation = async (data, o) => {
      const a = await realCreate(data, o);
      if ( /^(Chase|Investigate|Back to route): /.test(data.name) ) await Behaviour.forget(["orc"]);
      return a;
    };
    plays.length = 0;
    fake += 2000;
    await Behaviour.tick();
    kaaApi.createAnimation = realCreate;
    ok(!plays.some(p => p.tokens.includes("orc")) && ![...anims.values()].some(a => /Chase: orc$/.test(a.name)) && !Object.values(scene.flags[MOD].temp ?? {}).includes("orc"),
      "a walk being set up when the NPC is stopped or removed never plays, and its animation goes");

    // (2) Pausing the game holds every walking patrol NPC, and resuming lets those (only those) carry on
    await Behaviour.forget([...Behaviour.state.keys()]);
    hero.x = 650; hero.y = 350;
    for ( const id of ["goblin", "wolf", "orc", "orc2"] ) delete scene.tokens.get(id).flags[KAA]?.playback;
    for ( const p of Patroller.list(scene) ) await kaaApi.play(p.animId, p.tokens);
    scene.tokens.get("goblin").flags[KAA].playback.paused = true;
    game.togglePause(true);
    await wait(20);
    const held = Object.keys(scene.flags[MOD].pauseHeld ?? {});
    ok(["wolf", "orc", "orc2"].every(id => held.includes(id) && scene.tokens.get(id).flags[KAA].playback.paused) && !held.includes("goblin"),
      "pausing the game pauses every walking patrol NPC (not one paused already)");
    hero.x = 2400; hero.y = 950;
    plays.length = 0;
    await Behaviour.tick();
    ok(!Behaviour.state.size && !plays.length, "while the game is paused patrols neither react nor set off");
    await Patroller.start([orcAnim2], {walkHome: false});
    ok(scene.tokens.get("orc").flags[KAA].playback.paused, "a patrol started while the game is paused waits for it to resume");
    Behaviour.state.set("wolf", {mode: "alert", since: fake, lastSeen: fake, patrol: Patroller.of("wolf").animId, sceneId: "S1"});
    fake += 20000;
    game.togglePause(false);
    await wait(20);
    ok(!scene.flags[MOD].pauseHeld && ["wolf", "orc", "orc2"].every(id => !scene.tokens.get(id).flags[KAA].playback.paused)
      && scene.tokens.get("goblin").flags[KAA].playback.paused, "resuming the game lets the NPCs it held carry on, and only those");
    ok(Behaviour.state.get("wolf").lastSeen === fake, "an alert NPC's time doesn't run while the game is paused");
    // A sighting that pauses the game: the NPC turns to look, and the chase starts when the game resumes
    await Behaviour.forget([...Behaviour.state.keys()]);
    settings.set(`${MOD}.pauseOnSpot`, true);
    delete orc.flags[KAA]?.playback;
    hero.x = 2400; hero.y = 950;
    plays.length = 0;
    const nAnims = anims.size;
    await Behaviour.tick();
    ok(game.paused && Behaviour.state.get("orc")?.mode === "chase" && anims.size === nAnims && !plays.length, "a sighting that pauses the game: no chase while it is paused");
    game.togglePause(false);
    await wait(20);
    fake += 400;
    await Behaviour.tick();
    ok([...anims.values()].some(a => /Chase: orc$/.test(a.name)) && plays.some(p => p.tokens.includes("orc")), "the chase starts when the game resumes");
    settings.set(`${MOD}.pauseOnSpot`, false);
    await Behaviour.forget(["orc", "orc2", "wolf", "goblin"]);
    Date.now = realNow;

    // (3) Levels: scans per level, a level switch keeps walks going, patrols are handled on their own level's map
    Scanner.clear();
    canvas.level = {id: "L1"};
    const r1 = await Scanner.scan({image});
    canvas.level = {id: "L2"};
    ok(!Scanner.current && Scanner.get(scene, "L1") === r1, "scans are kept per level");
    canvas.level = {id: "L1"};
    Behaviour.state.set("wolf", {mode: "chase", since: Date.now(), lastSeen: Date.now(), temps: [], sceneId: "S1", patrol: Patroller.of("wolf").animId});
    Behaviour.canvasReady(scene);
    ok(Behaviour.state.has("wolf"), "switching levels doesn't abort chases or walks back");
    Behaviour.canvasReady({id: "S2"});
    ok(!Behaviour.state.has("wolf"), "opening another scene starts afresh");
    Behaviour.canvasReady(scene);
    for ( const id of ["orc", "orc2"] ) scene.tokens.get(id).level = "L2";
    const orcRoute = routeSig(orcAnim2);
    const shut2 = (await scene.createEmbeddedDocuments("Wall", [doorAcross(orcAnim2)], {}))[0];
    await wait(40);
    ok(routeSig(orcAnim2) === orcRoute && !orcP().rerouted, "patrols on another level aren't re-routed with this level's map");
    delete orc.flags[KAA]?.playback;
    hero.x = 2400; hero.y = 950;
    const chasesBefore = [...anims.values()].filter(a => /^Chase: orc$/.test(a.name)).length;
    await Behaviour.tick();
    ok(Behaviour.state.has("orc") && ([...anims.values()].filter(a => /^Chase: orc$/.test(a.name)).length === chasesBefore),
      "on a level that was never scanned they still keep watch and react, but don't chase (no floor to route on)");
    await Behaviour.forget(["orc", "orc2"]);
    for ( const id of ["orc", "orc2"] ) scene.tokens.get(id).level = "L1";
    await Patroller.replan(scene, r1);
    ok(orcP().rerouted && !crossesDoor(orcAnim2, shut2.c), "on their own level they are");
    await scene.deleteEmbeddedDocuments("Wall", [shut2.id], {});
    await wait(40);
    for ( const id of ["orc", "orc2"] ) delete scene.tokens.get(id).level;
    delete canvas.level;
    await Behaviour.forget([...Behaviour.state.keys()]);
    Scanner.clear();
    await Scanner.scan({image});
    hero.x = 650; hero.y = 350;

    // (5) Blocked steps are worked out once per wall change: searches test bits, not walls
    {
      const withDoor = [...sceneWalls, [15 * grid, 5 * grid, 15 * grid, 7 * grid], [700, 300, 760, 420]];
      const g = NavGrid.fromMask(vis, {sceneX: 0, sceneY: 0, grid, cellsPerSquare: 2, walls: withDoor});
      let same = true;
      for ( let i = 0; (i < g.cols * g.rows) && same; i++ ) {
        if ( !g.isWalkable(i) ) continue;
        const c = i % g.cols;
        const rr = (i - c) / g.cols;
        for ( const [dc, dr] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]] ) {
          const nc = c + dc;
          const nr = rr + dr;
          if ( (nc < 0) || (nr < 0) || (nc >= g.cols) || (nr >= g.rows) ) continue;
          const j = (nr * g.cols) + nc;
          let want = g.isWalkable(j);
          if ( want && dc && dr ) want = g.isWalkable(g.index(c + dc, rr)) && g.isWalkable(g.index(c, rr + dr));
          if ( want ) { const a = g.center(i); const b = g.center(j); want = !g.crossesWall(a.x, a.y, b.x, b.y); }
          if ( g.canStep(i, j, dc, dr) !== want ) { same = false; break; }
        }
      }
      ok(same, "the blocked steps worked out once match testing every wall");
      const tests0 = g.wallTests;
      findRooms(g, {cellsPerSquare: 2});
      g.reachable(g.cellAt(400, 800));
      g.findPath(g.cellAt(400, 800), g.cellAt(700, 300));
      ok(g.wallTests === tests0, "finding rooms and routes tests no walls");
      // A big map (80×80 squares) with many walls
      const n = 160;
      const walk = new Uint8Array(n * n).fill(1);
      const walls = [];
      for ( let k = 0; k < 400; k++ ) {
        const x = ((k * 7919) % 7800) + 100;
        const y = ((k * 104729) % 7800) + 100;
        walls.push([x, y, x + ((k % 2) ? 300 : 0), y + ((k % 2) ? 0 : 300)]);
      }
      const t0 = performance.now();
      const bigNav = new NavGrid({cols: n, rows: n, cell: 50, x: 0, y: 0, walkable: walk, walls});
      const tBuild = performance.now() - t0;
      const t1 = performance.now();
      findRooms(bigNav, {cellsPerSquare: 2});
      const tRooms = performance.now() - t1;
      ok(tRooms < 250 && tBuild < 1500, `rooms on an 80×80 map with 400 walls: ${Math.round(tRooms)} ms (grid ${Math.round(tBuild)} ms)`);
    }

    // (6) The brushes have guides (every click, drag and key, with buttons), draw the stroke while it is dragged,
    //     and quick clicks are one undo step. (7) The overlay shows while a brush is in use.
    {
      const tools = {};
      Hooks.callAll("kostisFlyingPaths.register", {registerSubmodule: () => {}, registerTool: t => { tools[t.name] = t; }});
      const brushes = ["kapFloor", "kapWall", "kapErase"].map(n => tools[n]);
      ok(brushes.every(t => {
        const h = typeof t?.help === "function" ? t.help() : null;
        const how = (h?.lines ?? []).map(l => l.how).join(" ");
        const labels = (h?.actions ?? []).map(a => a.label).join(" ");
        return h.intro && /Click/.test(how) && /Drag/.test(how) && /Right-click/.test(how) && /Ctrl\+Z/.test(how)
          && /Scan/.test(labels) && /Undo/.test(labels) && /Clear hints/.test(labels) && /Planner/.test(labels);
      }), "each brush has a guide: click, drag, right-click and Ctrl+Z explained, with Scan, Undo, Clear hints and Planner buttons");
      const floorTool = tools.kapFloor;
      Overlay.planning = false;
      Overlay.draw();
      ok(overlayRoot.children.length === 0, "(no overlay without the planner or a brush)");
      floorTool.canvas.activate();
      const shown = overlayRoot.children.length;
      ok(Overlay.enabled && shown > 0, "the map overlay shows while a brush is in use");
      floorTool.canvas.dragStart({}, {x: 300, y: 600});
      floorTool.canvas.dragMove({}, {x: 400, y: 600});
      ok(overlayRoot.children.length === shown + 1, "the stroke shows while it is being dragged");
      await floorTool.canvas.dragDrop({}, {x: 500, y: 600});
      ok(overlayRoot.children.length === shown, "and is painted when it is let go");
      PatrolPlanner.open();
      PatrolPlanner.instance._onClose({});
      ok(Overlay.enabled && overlayRoot.children.length > 0, "closing the planner while a brush is in use keeps the overlay");
      floorTool.canvas.deactivate();
      ok(!Overlay.enabled && overlayRoot.children.length === 0, "putting the brush away hides it");
      await Hints.clear();
      UndoStack.clear();
      await floorTool.canvas.click({}, {x: 100, y: 100});
      await floorTool.canvas.click({}, {x: 900, y: 900});
      await floorTool.canvas.click({}, {x: 1700, y: 300});
      ok(UndoStack.list().length === 1 && /×3/.test(UndoStack.peek().label), "quick brush clicks are one undo step");
      await history.undo();
      ok(!Hints.get(scene).floor.length, "which undoes them all");
      UndoStack.clear();
    }

    // (11) The hub's maths, no copies; the hub version the guides need
    {
      const src = read(ROOT + "scripts/patrols.js", "utf8") + read(ROOT + "scripts/vision.js", "utf8");
      ok(!/function mulberry32|function seedOf/.test(src), "the hub's seeded randomness and hash are used (no copies)");
      const fnv = s => { let h = 0x811c9dc5; for ( let i = 0; i < s.length; i++ ) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); } return h >>> 0; };
      ok(["goblin", "orc", "xYz123"].every(s => hubRng.hash32(s) === fnv(s)), "plans stay as they were (the hub's hash is the same)");
      const manifest = JSON.parse(read(ROOT + "module.json", "utf8"));
      ok(manifest.relationships.requires.find(r => r.id === "kostis-flying-paths")?.compatibility?.minimum === "1.4.0", "needs the hub 1.4.0 (tool guides, history merging)");
    }
  }

  /* ---------------- 1.3.0 review: pause, other GMs, levels, speed, walls, the planner, hosted maps ---------------- */
  {
    const {readFileSync: read} = await import("node:fs");
    const wait = ms => new Promise(r => setTimeout(r, ms));
    const {RELAY_PATROLS} = await imp("const.js");
    const {actorSpeed} = await imp("patroller.js");
    const {PatrolPlanner} = await imp("planner.js");
    let sub = null;
    Hooks.callAll("kostisFlyingPaths.register", {registerSubmodule: d => { sub = d; }, registerTool: () => {}, relay});
    await Behaviour.forget([...Behaviour.state.keys()]);
    hero.x = 650; hero.y = 350;
    const restart = async () => {
      for ( const id of ["goblin", "wolf", "orc", "orc2"] ) delete scene.tokens.get(id).flags[KAA]?.playback;
      for ( const p of Patroller.list(scene) ) await kaaApi.play(p.animId, p.tokens);
    };
    await restart();

    // (P1) Pause: holds made at the same moment add up; a quick pause and resume leaves nobody frozen
    game.paused = true;
    await Promise.all([Behaviour.hold(scene, ["wolf"]), Behaviour.hold(scene, ["orc"])]);
    const held = Object.keys(scene.flags[MOD].pauseHeld ?? {});
    ok(held.includes("wolf") && held.includes("orc"), "two holds at the same moment both count (each NPC is a key of its own, which Foundry merges)");
    game.paused = false;
    await Behaviour.releaseAll();
    ok(!scene.flags[MOD].pauseHeld && ["wolf", "orc"].every(id => !scene.tokens.get(id).flags[KAA].playback.paused), "(let go)");
    game.togglePause(true);
    game.togglePause(false);
    await wait(60);
    ok(!scene.flags[MOD].pauseHeld && ["goblin", "wolf", "orc", "orc2"].every(id => !scene.tokens.get(id).flags[KAA].playback.paused),
      "a quick pause and resume leaves no NPC frozen");
    game.paused = true;
    const late = Behaviour.hold(scene, ["wolf"]);
    game.paused = false;
    await late;
    ok(!scene.tokens.get("wolf").flags[KAA].playback.paused && !scene.flags[MOD].pauseHeld, "a hold that finishes after the game resumed lets its NPC go again");
    // Opening a scene doesn't let held NPCs go a second time (the GM taking over does it, once)
    game.paused = true;
    await Behaviour.hold(scene, ["wolf"]);
    game.paused = false;
    const releases = () => sceneUpdates.filter(u => u.changes.flags?.[MOD]?.pauseHeld instanceof ForcedDeletion).length;
    const r0 = releases();
    Hooks.callAll("canvasReady");
    await wait(30);
    ok((releases() === r0) && scene.flags[MOD].pauseHeld?.wolf, "drawing the scene doesn't release NPCs held for a pause (it was done twice on load)");

    // (P3) Another GM: it is the active GM while it is here; this one takes over (once) when it leaves
    gmUser.role = 3;
    gm2.active = true;
    Hooks.callAll("userConnected", gm2, true);
    ok(game.users.activeGM === gm2 && scene.flags[MOD].pauseHeld?.wolf, "(the other GM joined and is the active GM: nothing to take over here)");
    // (P2) Meanwhile this GM's Start and Stop are done by the active GM, who looks after patrol NPCs
    queries.length = 0;
    const wolfPatrol = Patroller.of("wolf").animId;
    await Patroller.stop([wolfPatrol]);
    ok(queries.some(q => (q.to === "gm2") && (q.data.name === RELAY_PATROLS) && (q.data.payload.action === "stop")) && (Patroller.of("wolf").active === false),
      "a GM who isn't the active GM stops a patrol through the active GM (the hub's relay)");
    plays.length = 0;
    await Patroller.start([wolfPatrol], {walkHome: false});
    ok(queries.some(q => q.data.payload?.action === "start") && (Patroller.of("wolf").active === true) && plays.some(p => p.tokens.includes("wolf")),
      "and starts it the same way");
    await Behaviour.forget(["goblin"]);
    ok(queries.some(q => q.data.payload?.action === "forget" && q.data.payload.tokenIds.includes("goblin")), "removing a patrol has the active GM forget its NPCs (their chases and walks)");
    const refused = await Patroller.onRelay({action: "stop", sceneId: scene.id}, {id: "p1", isGM: false}).then(() => "done", () => "refused");
    ok(refused === "refused", "(only GMs may ask)");
    gm2.active = false;
    Hooks.callAll("userConnected", gm2, false);
    await wait(40);
    ok((game.users.activeGM === gmUser) && (releases() === r0 + 1) && !scene.flags[MOD].pauseHeld, "when the active GM leaves, this GM takes over: it lets go of NPCs held for a pause that ended");
    Hooks.callAll("userConnected", {id: "p2", isGM: false}, true);
    await wait(30);
    ok(releases() === r0 + 1, "(and other people connecting don't make it do that again)");
    gmUser.role = 4;

    // (P2) Walking an NPC home while it is busy: it goes as soon as it is free
    await Behaviour.forget([...Behaviour.state.keys()]);
    const orcNow = scene.tokens.get("orc");
    const home0 = {x: orcNow.x, y: orcNow.y};
    orcNow.x += 300;
    const both = await Promise.all([Behaviour.sendHome(orcNow, Patroller.of("orc")), Behaviour.sendHome(orcNow, Patroller.of("orc"))]);
    ok((both[0] === true) && (both[1] === false), "asked to walk home while it is busy, an NPC waits its turn (it isn't dropped)");
    plays.length = 0;
    await Behaviour.tick();
    ok(plays.some(p => p.tokens.includes("orc") && /^Back to route: /.test(anims.get(p.id)?.name ?? "")), "and walks home on the next round");
    await Behaviour.forget([...Behaviour.state.keys()]);
    Object.assign(orcNow, home0);
    await restart();

    // (P4) Sight on the NPC's own level (its walls) and at its elevation
    {
      canvas.level = scene.levels.get("L1");
      const orc2 = scene.tokens.get("orc");
      const keep = {x: hero.x, y: hero.y};
      Object.assign(orc2, {level: "L2", elevation: 20});
      Object.assign(hero, {level: "L2", elevation: 20, x: orc2.x - 200, y: orc2.y});
      const between = [orc2.x - 50, orc2.y - 100, orc2.x - 50, orc2.y + 200];
      const upstairs = (await scene.createEmbeddedDocuments("Wall", [{c: between, move: 0, sight: 20, levels: ["L2"]}], {}))[0];
      sightTests.length = 0;
      const seen = Behaviour.spot(orc2, {range: 12, cone: 360}, [hero]);
      const t = sightTests.at(-1);
      ok(!seen && (t?.level === "L2") && (t.a.elevation === 20) && (t.b.elevation === 20),
        "an NPC on a level that isn't viewed sees with its own level's walls, at its elevation (not the viewed level's)");
      await scene.deleteEmbeddedDocuments("Wall", [upstairs.id], {});
      ok(!!Behaviour.spot(orc2, {range: 12, cone: 360}, [hero]), "(and sees the hero once that wall is gone)");
      delete orc2.level; delete orc2.elevation; delete hero.level; delete hero.elevation;
      Object.assign(hero, keep);
    }
    // A scan whose view moves to another level meanwhile uses the walls of the level it started on
    {
      const L2wall = {id: "W2", move: 20, sight: 20, c: [1400, 400, 1400, 800], flags: {}, includedInLevel: l => l.id === "L2"};
      scene.walls.set("W2", L2wall);
      canvas.level = scene.levels.get("L1");
      const capture = Scanner.capture;
      Scanner.capture = async () => {
        canvas.level = scene.levels.get("L2");
        return {...img, S, sceneX: 0, sceneY: 0, grid: 100};
      };
      const r1 = await Scanner.scan();
      Scanner.capture = capture;
      ok((r1.levelId === "L1") && !r1.nav.crossesWall(1300, 600, 1500, 600), "a scan started on one level uses that level's walls, even if the view moves to another meanwhile");
      scene.walls.delete("W2");
      // Scans of levels where NPCs are chasing or walking back are kept
      Scanner.clear();
      const keep0 = Scanner.KEEP;
      Scanner.KEEP = 2;
      canvas.level = scene.levels.get("L2");
      await Scanner.scan({image: {...img, S, sceneX: 0, sceneY: 0, grid: 100}}, {remember: false});
      Object.assign(scene.tokens.get("wolf"), {level: "L2"});
      Behaviour.state.set("wolf", {mode: "chase", since: Date.now(), lastSeen: Date.now(), temps: [], sceneId: "S1", patrol: Patroller.of("wolf").animId});
      for ( const id of ["L3", "L4", "L5"] ) {
        canvas.level = {id, elevation: {base: 0}};
        await Scanner.scan({image: {...img, S, sceneX: 0, sceneY: 0, grid: 100}}, {remember: false});
      }
      ok(!!Scanner.get(scene, "L2") && !Scanner.get(scene, "L3"), "the scan of a level where an NPC is chasing is kept (the oldest other one goes)");
      Scanner.KEEP = keep0;
      Behaviour.state.delete("wolf");
      delete scene.tokens.get("wolf").level;
      delete canvas.level;
      Scanner.clear();
      await Scanner.scan({image: {...img, S, sceneX: 0, sceneY: 0, grid: 100}});
    }

    // (P5) Speed from each system's own fields, on the scene's grid
    {
      const speed = (actor, grid) => {
        const keep = scene.grid;
        scene.grid = grid ?? keep;
        const v = Patroller.speedOf({parent: scene, actor});
        scene.grid = keep;
        return v;
      };
      const near = (a, b) => Math.abs(a - b) < 1e-6;
      game.system = {id: "pf2e"};
      const pf = speed({system: {attributes: {speed: {value: 25, total: 25}}}});
      game.system = {id: "dnd5e"};
      const ft = speed({system: {attributes: {movement: {walk: 30, units: "ft"}}}});
      const onMetres = speed({system: {attributes: {movement: {walk: 30, units: "ft"}}}}, {distance: 1.5, units: "m"});
      const metric = speed({system: {attributes: {movement: {walk: 9, units: "m"}}}}, {distance: 1.5, units: "m"});
      const big = speed({system: {attributes: {movement: {walk: 30, units: "ft"}}}}, {distance: 10, units: "ft"});
      game.system = {id: "some-system"};
      const other = speed({system: {movement: {walk: 40}}});
      const none = speed({system: {}});
      delete game.system;
      ok(near(pf, 25 / 30) && near(ft, 1) && near(onMetres, (30 * 0.3048) / 1.5 / 6) && near(metric, 1) && near(big, 0.5) && near(other, 40 / 30) && near(none, 1),
        `speed comes from dnd5e, pf2e or the usual fields, on the scene's grid distance and units (pf2e ${pf.toFixed(2)}, 1.5 m squares ${onMetres.toFixed(2)}, 10 ft squares ${big.toFixed(2)})`);
      ok(actorSpeed({system: {attributes: {movement: {walk: 35}}}}).value === 35, "(read straight off the actor)");
    }

    // (P6) Watching someone: turning to them is a token update, so it is done at most once a second, by 15° or more
    {
      const realNow = Date.now;
      let fake = realNow();
      Date.now = () => fake;
      await Patroller.configure(Patroller.of("orc").animId, {response: "alert", range: 12, cone: 360});
      await Behaviour.forget([...Behaviour.state.keys()]);
      const npc = scene.tokens.get("orc");
      let turns = 0;
      const realUpdate = npc.update;
      npc.update = function(changes, options) { if ( "rotation" in changes ) turns++; return realUpdate.call(this, changes, options); };
      hero.x = npc.x - 250; hero.y = npc.y;
      await Behaviour.tick();
      ok((Behaviour.state.get("orc")?.mode === "alert") && (turns === 1), "(the NPC that spots someone turns to look)");
      for ( let i = 0; i < 3; i++ ) {
        fake += 300;
        hero.y -= 60;
        await Behaviour.tick();
      }
      const quick = turns;
      fake += 1200;
      hero.y -= 200;
      await Behaviour.tick();
      const later = turns;
      fake += 1200;
      hero.y -= 2;
      await Behaviour.tick();
      ok((quick === 1) && (later === 2) && (turns === 2), `while it watches, it turns at most once a second and only by 15° or more (${quick}, ${later}, ${turns} turns)`);
      npc.update = realUpdate;
      Date.now = realNow;
      await Behaviour.forget([...Behaviour.state.keys()]);
      hero.x = 650; hero.y = 350;
      await restart();
    }

    // (P7) Navigation is rebuilt only for wall changes that change where you can walk; the particle module's walls
    //      at most once a second. Searches reuse their arrays; chases look less far.
    {
      const rev = () => Scanner.current.rev;
      const w = (await scene.createEmbeddedDocuments("Wall", [{c: [2600, 1500, 2700, 1500], move: 20, sight: 20, light: 20}], {}))[0];
      await wait(30);
      let r = rev();
      await w.update({sight: 0});
      await w.update({light: 0});
      await wait(30);
      ok(rev() === r, "a wall's sight or light changing doesn't rebuild navigation");
      await w.update({c: [2600, 1500, 2750, 1500]});
      await wait(30);
      ok(rev() === r + 1, "moving it does");
      r = rev();
      const glass = (await scene.createEmbeddedDocuments("Wall", [{c: [2600, 1600, 2700, 1600], move: 0, sight: 20}], {}))[0];
      await glass.update({c: [2600, 1650, 2700, 1650]});
      await wait(30);
      ok(rev() === r, "nor do walls that don't block movement (sight-only)");
      r = rev();
      const pe = {"kostis-particle-effects": {obstacle: {token: "orb", key: "k"}}};
      const obstacles = await scene.createEmbeddedDocuments("Wall", [0, 1, 2].map(k => ({c: [2600 + (k * 10), 1700, 2650 + (k * 10), 1700], move: 20, sight: 20, flags: pe})), {});
      for ( const o of obstacles ) await o.update({c: o.c.map(v => v + 1)});
      await wait(100);
      const first = rev() - r;
      for ( const o of obstacles ) await o.update({c: o.c.map(v => v + 1)});
      await wait(100);
      const soon = rev() - r;
      await wait(1000);
      ok((first === 1) && (soon === 1) && (rev() - r === 2), `the particle module's obstacle walls still rebuild it, at most once a second (${first}, ${soon}, then ${rev() - r})`);
      await scene.deleteEmbeddedDocuments("Wall", [w.id, glass.id, ...obstacles.map(o => o.id)], {});
      await wait(1100);
      const nav = Scanner.current.nav;
      const a = nav.nearestWalkable(400, 800);
      const b = nav.nearestWalkable(2300, 900);
      const p1 = nav.findPath(a, b);
      const arrays = nav.searchArrays;
      const p2 = nav.findPath(a, b);
      ok(p1 && arrays && (nav.searchArrays === arrays) && (JSON.stringify(p1) === JSON.stringify(p2)), "route searches reuse their arrays (and find the same way)");
      ok(!nav.route({x: 400, y: 800}, {x: 2300, y: 900}, {maxNodes: 20}) && nav.route({x: 400, y: 800}, {x: 2300, y: 900}), "(a search can be told how far to look)");
      ok(/route\(from, to, st\.mode === "chase" \? \{maxNodes: CHASE_SEARCH\}/.test(read(ROOT + "scripts/behaviour.js", "utf8")), "chases look less far");
    }

    // (P9) The planner: GM only, out of the way while you paint, its settings kept from other GMs' and automatic scans
    {
      const player = {id: "p1", isGM: false};
      game.user = player;
      const forPlayer = {canOpen: sub.canOpen(), open: PatrolPlanner.open()};
      game.user = gmUser;
      ok((forPlayer.canOpen === false) && (forPlayer.open === null) && sub.canOpen(), "players aren't offered the planner (the launcher's canOpen), and it doesn't open for them");
      const pl = PatrolPlanner.open({tab: "scan"});
      await wait(10);
      ok(pl.rendered, "(the planner is open)");
      await PatrolPlanner.DEFAULT_OPTIONS.actions.paintFloor.call(pl);
      await wait(10);
      ok(!pl.rendered && (PatrolPlanner.instance === pl), "Paint floor closes the planner while you paint (the map is free)");
      PatrolPlanner.open({tab: "scan"});
      await wait(10);
      ok(pl.rendered && (PatrolPlanner.instance === pl), "and the brush's Planner button opens the same one again");
      const tools = {};
      Hooks.callAll("kostisFlyingPaths.register", {registerSubmodule: () => {}, registerTool: t => { tools[t.name] = t; }});
      tools.kapWall.canvas.activate();
      await wait(10);
      ok(!pl.rendered, "picking a brush in the controls closes it too");
      tools.kapWall.canvas.deactivate();
      // Automatic scans use a copy of the level's options; the planner's sliders stay as the GM left them
      PatrolPlanner.open({tab: "scan"});
      await wait(10);
      const listeners = {};
      pl.element = {addEventListener: (t, fn) => (listeners[t] ??= []).push(fn)};
      await pl._onFirstRender({}, {});
      for ( const f of listeners.change ) await f({target: {name: "scan.sensitivity", type: "range", value: "0.4"}});
      ok(Scanner.options.sensitivity === 0.4 && Scanner.optionsEdited, "(the GM moves a slider)");
      Scanner.clear();
      const auto = await Scanner.ensure();
      ok(auto && (auto.options.sensitivity !== 0.4) && (Scanner.options.sensitivity === 0.4), "an automatic scan uses the level's own options, and doesn't move the planner's sliders");
      const other = {...scene.flags[MOD].scanOptions._, sensitivity: 0.7};
      await scene.update({flags: {[MOD]: {scanOptions: {_: other}}}}, {test: true});
      Hooks.callAll("updateScene", scene, {flags: {[MOD]: {scanOptions: {_: other}}}}, {}, "gm2");
      ok(Scanner.options.sensitivity === 0.4, "another GM's scan doesn't reset sliders being changed");
      await Scanner.scan({image: {...img, S, sceneX: 0, sceneY: 0, grid: 100}});
      await scene.update({flags: {[MOD]: {scanOptions: {_: other}}}}, {test: true});
      Hooks.callAll("updateScene", scene, {flags: {[MOD]: {scanOptions: {_: other}}}}, {}, "gm2");
      ok(!Scanner.optionsEdited && (Scanner.options.sensitivity === 0.7), "(once scanned with, another GM's options are shown)");
      // Rooms are worked out only for the tab that shows them
      await Scanner.ensure();
      Scanner.current.dropRooms();
      PatrolPlanner.DEFAULT_OPTIONS.actions.switchTab.call(pl, {}, {dataset: {tab: "patrols"}});
      await pl._prepareContext({});
      ok(!Scanner.current.hasRooms, "the planner's Patrols tab doesn't work out the rooms");
      PatrolPlanner.DEFAULT_OPTIONS.actions.switchTab.call(pl, {}, {dataset: {tab: "scan"}});
      await pl._prepareContext({});
      ok(Scanner.current.hasRooms, "(the Map tab, which shows them, does)");
      // What it shows
      const tpl2 = Handlebars.compile(read(ROOT + "templates/planner.hbs", "utf8"));
      let html2 = "";
      for ( const tab of ["scan", "patrols", "behaviour"] ) {
        PatrolPlanner.DEFAULT_OPTIONS.actions.switchTab.call(pl, {}, {dataset: {tab}});
        html2 += tpl2(await pl._prepareContext({}));
      }
      ok(/Group NPCs closer than \(squares\)/.test(html2) && !/Squads within/.test(html2), "the squad slider says what it does: Group NPCs closer than (squares)");
      ok(/<button[^>]*data-action="panTo"[^>]*data-tooltip="Show on the map[^"]*"[^>]*aria-label="Show [^"]+ on the map"/.test(html2) && /<img[^>]*data-action="panTo"[^>]*data-tooltip=/.test(html2),
        "each NPC has a visible Show on the map button (and its picture says what a click does)");
      ok(/every scene a player is viewing, and on the one the active GM is viewing/.test(html2) && !/Only the scene the active GM is viewing/.test(html2),
        "the Behaviour tab says patrols are watched on every scene a player is viewing and on the active GM's");
      ok(/data-action="removePatrol"[^>]*aria-label="Remove /.test(html2), "icon-only buttons have a label for screen readers");
      ok(["themed", "theme-dark"].every(c => PatrolPlanner.DEFAULT_OPTIONS.classes.includes(c)), "the planner is always dark (its colours are made for it), whatever the interface theme");
      await pl.close();
      ok(!PatrolPlanner.instance, "(closed for good: let go)");
      const readme = read(ROOT + "README.md", "utf8");
      ok(/every scene a player is viewing/i.test(readme) && !/Only the scene the active GM is viewing is watched/i.test(readme), "the README says which scenes are watched");
    }

    // (P11) A map hosted on another website (no CORS): loaded again asking to read it; a clear message if that fails
    {
      const {captureScene} = await imp("capture.js");
      const loads = [];
      globalThis.Image = class {
        set src(v) { this._src = v; loads.push(v); setTimeout(() => (/nocors/.test(v) ? this.onerror?.() : this.onload?.()), 0); }
        get src() { return this._src; }
      };
      const hosted = {src: "https://cdn.example/map.webp"};
      const mesh = {texture: {valid: true, frame: {x: 0, y: 0, width: 10, height: 10}, baseTexture: {resource: {source: hosted}}}, x: 0, y: 0,
        rotation: 0, scale: {x: 1, y: 1}, anchor: {x: 0, y: 0}, alpha: 1};
      const realDocument = globalThis.document;
      let reads = 0;
      const crossOrigin = [];
      globalThis.document = {createElement: () => {
        let tainted = false;
        return {width: 0, height: 0, getContext: () => ({
          save() {}, restore() {}, translate() {}, rotate() {}, scale() {}, fillRect() {},
          drawImage(el) { if ( el === hosted ) tainted = true; else crossOrigin.push(el.crossOrigin); },
          getImageData: (x, y, w, h) => {
            reads++;
            if ( tainted ) throw new DOMException("The canvas has been tainted by cross-origin data.", "SecurityError");
            return {data: new Uint8ClampedArray(w * h * 4)};
          }
        })};
      }};
      canvas.primary = {background: mesh};
      canvas.tiles = {placeables: []};
      const shot = await captureScene({samples: 2});
      ok(shot?.data && loads.includes(hosted.src) && (reads === 2) && (crossOrigin[0] === "anonymous"),
        "a map image hosted elsewhere is loaded again asking to read it (crossOrigin anonymous), and the scan goes on");
      hosted.src = "https://cdn.example/nocors.webp";
      const realWarn = console.warn;
      console.warn = () => {};
      const failed = await captureScene({samples: 2}).then(() => null, err => err);
      console.warn = realWarn;
      const text = JSON.parse(read(ROOT + "lang/en.json", "utf8")).KAP.Error.Tainted;
      ok(failed?.message === text && /CORS/.test(text) && /upload/i.test(text), "if it still can't be read, the message says why (CORS) and what to do");
      ok(!/scene\.background/.test(read(ROOT + "scripts/capture.js", "utf8")), "(the old Scene#background fallback is gone)");
      globalThis.document = realDocument;
      delete canvas.primary;
      delete canvas.tiles;
      delete globalThis.Image;
    }
  }

  /* ---------------- Patrols on every scene players are on (no canvas there) ---------------- */
  {
    const wait = ms => new Promise(r => setTimeout(r, ms));
    const until = async (fn, ms = 4000) => { const t0 = Date.now(); while ( !fn() && (Date.now() - t0 < ms) ) await wait(10); return fn(); };
    const {Sight} = await imp("sight.js");
    const {encodeCells, decodeCells} = await imp("floor.js");
    const {setPose} = await imp("pose.js");
    const {PatrolPlanner} = await imp("planner.js");
    await Behaviour.forget([...Behaviour.state.keys()]);
    hero.x = 650; hero.y = 350;

    // Run-length encoding of the floor: exact, and small for real floors
    {
      let rs2 = 11;
      const rnd2 = () => ((rs2 = (rs2 * 16807) % 2147483647) / 2147483647);
      const noisy = Uint8Array.from({length: 5000}, () => (rnd2() > 0.5 ? 1 : 0));
      const back = decodeCells(encodeCells(noisy), noisy.length);
      const walk = Scanner.current.nav.walkable;
      const text = encodeCells(walk);
      ok(back && back.every((v, i) => v === noisy[i]) && decodeCells(encodeCells(walk), walk.length).every((v, i) => v === walk[i])
        && (text.length < walk.length / 8) && (decodeCells(text, walk.length + 1) === null),
      `the floor is kept run-length encoded, exactly (${walk.length} cells in ${text.length} characters; the wrong size is refused)`);
    }

    // A second scene ("Crypt", the same map), with its own walls: opened once by the GM, who made a patrol there
    const scene2 = {
      id: "S2", name: "Crypt", flags: {}, tokens: new Collection(), walls: new Collection(), tiles: new Collection(),
      dimensions: {...scene.dimensions}, grid: {...scene.grid}, levels: new Collection(),
      getFlag: scene.getFlag, update: scene.update,
      createEmbeddedDocuments: scene.createEmbeddedDocuments, deleteEmbeddedDocuments: scene.deleteEmbeddedDocuments
    };
    const getScene = game.scenes.get;
    game.scenes.push(scene2);
    game.scenes.get = id => (id === "S2" ? scene2 : getScene(id));
    const tok2 = (id, sx, sy, extra = {}) => { const t = new TokenD(scene2, {_id: id, name: id, x: (sx * 100) - 50, y: (sy * 100) - 50, ...extra}); scene2.tokens.set(id, t); return t; };
    const ghoul = tok2("ghoul", 4, 8, {actor: {hasPlayerOwner: false, system: {attributes: {movement: {walk: 30}}}}});
    // (Within its sight range, but outside room A's walls)
    const rogue = tok2("rogue", 13.5, 8.5, {disposition: 1, actor: {hasPlayerOwner: true}});
    await scene2.createEmbeddedDocuments("Wall", proposed.map(c => ({c: c.map(Math.round), move: 20, sight: 20})), {});
    const view = sc => {
      canvas.scene = sc;
      canvas.dimensions = sc.dimensions;
      Behaviour.canvasReady(sc);
    };
    view(scene2);
    await Scanner.scan({image});
    const made2 = await KAP.generate([ghoul], {strategy: "rounds", response: "chase", range: 12, cone: 360});
    const ghoulAnim = made2[0]?.animId;
    view(scene);
    const rec = scene2.flags[MOD].floor?._;
    ok(ghoulAnim && rec?.data && !rec.file && (rec.cols * rec.rows === Scanner.get(scene2, null)?.nav.walkable.length),
      "a scan keeps the floor it found with the scene (small: in the scene's flag)");
    ok(sceneUpdates.filter(u => u.changes.flags?.[MOD]?.floor).every(u => u.options.render === false), "(without redrawing the Scenes sidebar)");
    Scanner.clear(scene2);
    Sight.invalidate();
    const chases2 = () => [...anims.values()].filter(a => a.name === "Chase: ghoul" && (animScene.get(a.id) === "S2"));

    // Nobody there: nothing is done there, nothing is held for it
    await Behaviour.tick();
    ok(!Behaviour.watchedScenes().includes(scene2) && !Behaviour.state.has("ghoul") && !Scanner.get(scene2, null) && !Sight.has("S2"),
      "a scene nobody is on isn't watched (and nothing is kept in memory for it)");

    // A player views it: its patrols are watched, on the floor kept with it and its wall documents
    const player = {id: "pl", name: "Player", role: 1, isGM: false, isSelf: false, active: true, viewedScene: "S2", can: () => false};
    game.users.push(player);
    await Behaviour.tick();
    ok(Behaviour.watchedScenes().includes(scene2) && Scanner.get(scene2, null)?.stored && !Scanner.get(scene2, null).vision,
      "once a player views it, its patrols are watched: the floor kept with the scene is loaded to route on");
    ok(Sight.has("S2") && !Behaviour.state.has("ghoul"), "an intruder behind the walls (read off the wall documents) isn't seen");
    ok(!scene2.tokens.get("ghoul").object && (canvas.scene === scene), "(the scene isn't on the canvas: its tokens have no placeables)");

    // A door closing on its route there sends it around (and back when it opens)
    {
      let seg = null;
      for ( const st of anims.get(ghoulAnim).steps ) {
        const n = st.shape.nodes ?? [];
        for ( let k = 1; k < n.length; k++ ) {
          const len = Math.hypot(n[k].x - n[k - 1].x, n[k].y - n[k - 1].y);
          if ( !seg || (len > seg.len) ) seg = {a: n[k - 1], b: n[k], len};
        }
      }
      const mid = {x: (seg.a.x + seg.b.x) / 2, y: (seg.a.y + seg.b.y) / 2};
      const nx = -(seg.b.y - seg.a.y) / seg.len;
      const ny = (seg.b.x - seg.a.x) / seg.len;
      const c = [mid.x - (nx * 60), mid.y - (ny * 60), mid.x + (nx * 60), mid.y + (ny * 60)].map(Math.round);
      const sig = () => JSON.stringify(anims.get(ghoulAnim).steps.map(st => st.shape.nodes?.map(q => [Math.round(q.x), Math.round(q.y)])));
      const crossing = () => anims.get(ghoulAnim).steps.some(st => st.shape.type === "path" && (() => {
        const lut = realBuild(st.shape).lut;
        for ( let i = 1; i < lut.count; i++ ) if ( segmentsIntersect(lut.xs[i - 1], lut.ys[i - 1], lut.xs[i], lut.ys[i], ...c) ) return true;
        return false;
      })());
      const usual = sig();
      const door = (await scene2.createEmbeddedDocuments("Wall", [{c, move: 20, sight: 20, door: 1, ds: 0}], {}))[0];
      await until(() => Patroller.of("ghoul", scene2)?.rerouted);
      ok(Patroller.of("ghoul", scene2).rerouted && !crossing(), "a door closing on a route there sends the patrol around it (navigation from the kept floor and the wall documents)");
      // (Along the route, across the door)
      ok(Sight.blocked(scene2, {x: mid.x - (ny * 40), y: mid.y + (nx * 40)}, {x: mid.x + (ny * 40), y: mid.y - (nx * 40)}), "(the closed door blocks sight)");
      await door.update({ds: 1});
      await until(() => !Patroller.of("ghoul", scene2)?.rerouted);
      ok(sig() === usual && !Sight.blocked(scene2, {x: mid.x - (ny * 40), y: mid.y + (nx * 40)}, {x: mid.x + (ny * 40), y: mid.y - (nx * 40)}),
        "and back once it opens (an open door doesn't block sight either)");
      await scene2.deleteEmbeddedDocuments("Wall", [door.id], {});
      await wait(20);
    }

    // Sight from wall documents, as Foundry's sight test treats each kind of wall
    {
      const sc = {id: "SX", dimensions: {size: 100, distance: 5, distancePixels: 20}, walls: [
        new WallD(null, {c: [100, 0, 100, 200], sight: 20, levels: ["L2"]}),
        new WallD(null, {c: [300, 0, 300, 200], sight: 20, dir: 1}),
        new WallD(null, {c: [500, 0, 500, 200], sight: 10}),
        new WallD(null, {c: [550, 0, 550, 200], sight: 10}),
        new WallD(null, {c: [700, 0, 700, 200], sight: 30, threshold: {sight: 10}}),
        new WallD(null, {c: [900, 0, 900, 200], sight: 20, door: 1, ds: 1}),
        new WallD(null, {c: [1100, 0, 1100, 200], sight: 0, move: 20})
      ]};
      const B = (x0, x1, level = null) => Sight.blocked(sc, {x: x0, y: 100}, {x: x1, y: 100}, level);
      ok(!B(50, 150, "L1") && B(50, 150, "L2"), "a wall of another level doesn't block (one of the watcher's level does)");
      ok(B(250, 350) !== B(350, 250), "a one-way wall blocks from one side only");
      ok(!B(450, 520) && B(450, 600), "a limited (terrain) wall blocks only when a second one is crossed");
      ok(!B(650, 750) && B(400, 750), "a proximity window is seen through from close by, not from far away");
      ok(!B(850, 950) && !B(1050, 1150), "open doors and walls that don't block sight are seen through");
      Sight.invalidate("SX");
    }

    // Where a walking NPC is off the canvas comes from the animator's playback (its document keeps where the walk began)
    {
      const p = {range: 30, cone: 360};
      Object.assign(rogue, {x: 2400 - 50, y: 900 - 50});
      ok(!Behaviour.spot(ghoul, p, [rogue]), "(from where its document stands, it doesn't see the intruder in the other room)");
      setPose((doc, pb) => (doc.id === "ghoul" && pb ? {x: 2150 - 50, y: 850 - 50, rotation: 0} : null));
      ok(!!Behaviour.spot(ghoul, p, [rogue]), "an NPC walking off the canvas sees from where the animator has walked it");
      setPose(null);
      Object.assign(rogue, {x: 1350 - 50, y: 850 - 50});
    }

    // The intruder steps into view: the patrol there chases, on the kept floor, around the walls
    const realNow = Date.now;
    let fake = realNow();
    Date.now = () => fake;
    Object.assign(rogue, {x: 750 - 50, y: 800 - 50});
    plays.length = 0;
    await Behaviour.tick();
    const chase = chases2()[0];
    const pts = chase?.steps[0].shape.nodes ?? [];
    ok(Behaviour.state.get("ghoul")?.mode === "chase" && chase && plays.some(pl => pl.id === chase.id && pl.scene === "S2")
      && scene2.flags[MOD].temp?.[chase.id] === "ghoul" && !scene.flags[MOD].temp?.[chase.id],
    "a patrol there spots a player character and chases (its walk is played and recorded on that scene)");
    ok(pts.length >= 2 && pts.every((q, i) => !i || !scene2.walls.some(w => segmentsIntersect(pts[i - 1].x, pts[i - 1].y, q.x, q.y, ...w.c))),
      "the chase is routed around that scene's walls");
    ok(chats.some(cm => /ghoul/.test(cm.content) && /rogue/.test(cm.content)), "the GM is told");

    // A fight on that scene holds its patrols, not the other scene's
    {
      Behaviour.state.set("wolf", {mode: "alert", since: fake, lastSeen: fake, patrol: Patroller.of("wolf").animId, sceneId: "S1"});
      game.combats = [{started: true, scene: {id: "S2"}, combatants: []}];
      await Behaviour.tick();
      ok(Array.isArray(scene2.flags[MOD].combatPaused) && !Behaviour.state.has("ghoul") && Behaviour.state.has("wolf") && !scene.flags[MOD].combatPaused,
        "combat on a scene players are on holds its patrols (only those)");
      game.combats = [];
      await Behaviour.tick();
      ok(!scene2.flags[MOD].combatPaused, "(and lets them go when it ends)");
      await Behaviour.forget(["wolf", "ghoul"]);
      delete ghoul.flags[KAA]?.playback;
      await Behaviour.tick();
    }

    // Everyone leaves: what was kept for that scene goes; the walk left there is tidied up when someone is back
    ok(Behaviour.state.get("ghoul")?.mode === "chase", "(chasing again)");
    const left = Behaviour.state.get("ghoul").temps[0];
    player.viewedScene = null;
    await Behaviour.tick();
    ok(!Behaviour.state.has("ghoul") && !Scanner.get(scene2, null) && !Sight.has("S2") && scene2.flags[MOD].temp?.[left] === "ghoul",
      "when nobody is on it any more, nothing is kept for it (its NPC finishes the walk it was on)");
    player.viewedScene = "S2";
    Object.assign(rogue, {x: 2400 - 50, y: 900 - 50});
    plays.length = 0;
    await Behaviour.tick();
    ok(!scene2.flags[MOD].temp?.[left] && !chases2().some(a => a.id === left) && Behaviour.state.get("ghoul")?.mode === "return"
      && plays.some(pl => pl.scene === "S2" && /^Back to route: ghoul$/.test(anims.get(pl.id)?.name ?? "")),
    "when someone is back, the walk left there is deleted and the NPC walks back to its route");
    await Behaviour.forget(["ghoul"]);

    // The map changed since its scan (or it was never scanned): no routes there, but patrols still watch and walk
    await scene2.update({flags: {[MOD]: {hints: {floor: [{x: 500, y: 500}], wall: []}}}}, {test: true});
    Scanner.clear(scene2);
    ok(Scanner.floorState(scene2, null) === "stale" && (await Scanner.load(scene2, null)) === null, "a floor kept from a map that has changed since isn't used");
    let ctx = null;
    {
      const pl = PatrolPlanner.open({tab: "behaviour"});
      PatrolPlanner.DEFAULT_OPTIONS.actions.switchTab.call(pl, {}, {dataset: {tab: "behaviour"}});
      ctx = await pl._prepareContext({});
      const html3 = Handlebars.compile(readFileSync(ROOT + "templates/planner.hbs", "utf8"))(ctx);
      ok(/Not scanned yet[^<]*\(open each once\): Crypt/.test(html3), "the planner names the scenes that need a scan (opening one once is enough)");
      await pl.close();
    }
    delete ghoul.flags[KAA]?.playback;
    Object.assign(rogue, {x: 750 - 50, y: 800 - 50});
    const rot0 = ghoul.rotation;
    const nChase = chases2().length;
    await Behaviour.tick();
    ok(Behaviour.state.get("ghoul")?.mode === "chase" && chases2().length === nChase && ghoul.rotation !== rot0,
      "without a floor to route on, a chaser stops and stares instead (sight still comes from the wall documents)");
    // Lost sight of them: back along its own route (it never crosses a wall)
    const route = anims.get(ghoulAnim).steps.flatMap(st => (st.shape.type === "path" ? st.shape.nodes : [st.shape]));
    const at = route[Math.floor(route.length / 2)];
    Object.assign(ghoul, {x: at.x - 50, y: at.y - 50});
    Object.assign(rogue, {x: 1350 - 50, y: 850 - 50});
    fake += 13000;
    plays.length = 0;
    await Behaviour.tick();
    const home = [...anims.values()].find(a => a.name === "Back to route: ghoul" && animScene.get(a.id) === "S2");
    const way = home?.steps[0].shape.nodes ?? [];
    const start = route[0];
    ok(Behaviour.state.get("ghoul")?.mode === "return" && home && (way.length >= 2) && (Math.hypot(way.at(-1).x - start.x, way.at(-1).y - start.y) < 1)
      && way.every((q, i) => !i || !scene2.walls.some(w => segmentsIntersect(way[i - 1].x, way[i - 1].y, q.x, q.y, ...w.c))),
    "and walks back along its own route, around every wall");
    Date.now = realNow;
    await Behaviour.forget(["ghoul"]);

    // A big floor goes in a file (the hub's storage), and is read back from it
    {
      const files = new Map();
      hubApi.storage = {dir: a => `worlds/w/kostis-flying-paths/${a}`, canUpload: () => true,
        upload: async (dir, name, blob) => { files.set(`${dir}/${name}`, await blob.text()); return `${dir}/${name}`; }};
      const realFetch = globalThis.fetch;
      globalThis.fetch = async path => ({ok: files.has(path), json: async () => JSON.parse(files.get(path))});
      const keep = Scanner.INLINE;
      Scanner.INLINE = 50;
      view(scene2);
      const scanned = await Scanner.scan({image});
      view(scene);
      Scanner.INLINE = keep;
      const big = scene2.flags[MOD].floor._;
      Scanner.clear(scene2);
      const loaded = await Scanner.load(scene2, null);
      ok(big.file && !("data" in big) && files.has(big.file) && loaded?.nav.walkable.every((v, i) => v === scanned.nav.walkable[i]),
        "a big floor is kept in a file in the hub's storage (the flag says where) and read back from it");
      globalThis.fetch = realFetch;
      delete hubApi.storage;
    }

    // Tidy up: the second scene and its player go
    view(scene2);
    await KAP.remove();
    view(scene);
    game.users.splice(game.users.indexOf(player), 1);
    game.scenes.splice(game.scenes.indexOf(scene2), 1);
    game.scenes.get = getScene;
    Scanner.clear(scene2);
    await Behaviour.tick();
  }

  /* ---------------- Translation: every text from lang/en.json ---------------- */
  {
    const {readdirSync} = await import("node:fs");
    const flat = (o, pre = "") => Object.entries(o).flatMap(([k, v]) => (typeof v === "string" ? [[pre + k, v]] : flat(v, `${pre}${k}.`)));
    const strings = new Map(flat(LANG));
    const read = f => readFileSync(ROOT + f, "utf8");
    const files = [...readdirSync(ROOT + "scripts").map(f => `scripts/${f}`), ...readdirSync(ROOT + "templates").map(f => `templates/${f}`)];
    const used = new Set(files.flatMap(f => [...read(f).matchAll(/["'`](KAP\.[A-Za-z0-9_.]*[A-Za-z0-9_])["'`]/g)].map(m => m[1])));
    const unknown = [...used].filter(k => !strings.has(k));
    ok(used.size > 100 && !unknown.length, `every text key the scripts and templates use is in lang/en.json (${used.size} keys${unknown.length ? `; missing: ${unknown.join(", ")}` : ""})`);
    ok(!i18nMissing.size, `and every key looked up while the tests ran is there too${i18nMissing.size ? `: ${[...i18nMissing].join(", ")}` : ""}`);
    // Templates: no English outside {{localize}} (text between tags, and the attributes people read)
    const ALLOW = new Set([]);
    const leftovers = [];
    for ( const f of files.filter(x => x.endsWith(".hbs")) ) {
      const src = read(f).replace(/{{!--[\s\S]*?--}}/g, "").replace(/{{[\s\S]*?}}/g, "");
      const texts = [...src.matchAll(/>([^<>]+)</g)].map(m => m[1]);
      const attrs = [...src.matchAll(/\s(?:data-tooltip|aria-label|alt|title|placeholder|label)="([^"]*)"/g)].map(m => m[1]);
      for ( const t of [...texts, ...attrs] ) {
        const words = t.replace(/&[a-z]+;/g, " ").trim();
        if ( /[A-Za-z]{2,}/.test(words) && !ALLOW.has(words) ) leftovers.push(`${f}: "${words}"`);
      }
    }
    ok(!leftovers.length, `templates have no hard-coded English outside {{localize}}${leftovers.length ? `: ${leftovers.slice(0, 5).join("; ")}` : ""}`);
    // Scripts: labels, titles, hints and notifications are keys, not English
    const literal = [];
    for ( const f of files.filter(x => x.endsWith(".js")) ) {
      const src = read(f);
      for ( const m of src.matchAll(/\b(?:label|title|hint|intro|content|status):\s*"([^"]*)"/g) ) if ( / /.test(m[1]) && !/^KAP\./.test(m[1]) ) literal.push(`${f}: ${m[0]}`);
      for ( const m of src.matchAll(/notifications\.(?:info|warn|error)\(\s*"([^"]*)"/g) ) if ( !/^KAP\./.test(m[1]) ) literal.push(`${f}: ${m[0]}`);
    }
    ok(!literal.length, `the scripts' labels, titles and notifications come from lang/en.json${literal.length ? `: ${literal.slice(0, 5).join("; ")}` : ""}`);
    const tpl3 = Handlebars.compile(read("templates/planner.hbs"));
    const {PatrolPlanner} = await imp("planner.js");
    const pl = new PatrolPlanner();
    pl.render = function() { return this; };
    let all = "";
    for ( const tab of ["scan", "patrols", "behaviour"] ) {
      PatrolPlanner.DEFAULT_OPTIONS.actions.switchTab.call(pl, {}, {dataset: {tab}});
      all += tpl3(await pl._prepareContext({}));
    }
    ok(/Scan again|Scan the map/.test(all) && /Generate patrols/.test(all) && /Stay alert for \(s\)/.test(all) && /Rounds \(visit nearby rooms\)/.test(all)
      && /Stop and stare/.test(all) && !/KAP\./.test(all), "the planner shows its English text (no key shows through)");
  }

  /* ---------------- The guide: this module's chapter of the family's manual ---------------- */
  {
    const {readdirSync, existsSync} = await import("node:fs");
    const {CHAPTER, SECTIONS, TAB_SECTIONS} = await imp("manual.js");
    const read = f => readFileSync(ROOT + f, "utf8");
    const flat = (o, pre = "") => Object.entries(o).flatMap(([k, v]) => (typeof v === "string" ? [[pre + k, v]] : flat(v, `${pre}${k}.`)));
    const strings = new Map(flat(LANG));
    const ids = new Set(SECTIONS.map(s => s.id));
    // Registered with the hub's guide in kostisFlyingPaths.register (a hub without the guide is passed over)
    const chapters = [];
    const tools = {};
    Hooks.callAll("kostisFlyingPaths.register", {registerSubmodule: () => {}, registerTool: t => { tools[t.name] = t; }, manual: {register: c => chapters.push(c)}});
    const ours = chapters.filter(c => c.module === MOD);
    ok(ours.length === 1 && (ours[0] === CHAPTER) && strings.has(CHAPTER.title) && /^fa-/.test(CHAPTER.icon) && Number.isFinite(CHAPTER.order),
      "the module registers its chapter of the guide (title, icon, order) in kostisFlyingPaths.register");
    let threw = null;
    try { Hooks.callAll("kostisFlyingPaths.register", {registerSubmodule: () => {}, registerTool: () => {}}); } catch(err) { threw = err; }
    ok(!threw, "a hub without the guide (older than 1.4.1) is no trouble");
    ok((SECTIONS.length >= 12) && (SECTIONS.length <= 20) && (ids.size === SECTIONS.length) && SECTIONS.every(s => /^[a-z][a-z0-9-]*$/.test(s.id)),
      `the chapter has ${SECTIONS.length} sections, each with its own id`);
    // Every section's page is there, and every page is a section
    const pages = readdirSync(ROOT + "manual/en").filter(f => f.endsWith(".html"));
    const noFile = SECTIONS.filter(s => !s.file || !existsSync(ROOT + "manual/en/" + s.file)).map(s => s.id);
    const orphans = pages.filter(f => !SECTIONS.some(s => s.file === f));
    ok(!noFile.length && !orphans.length, `every section has its page in manual/en, and every page is a section${noFile.length ? `; missing: ${noFile.join(", ")}` : ""}${orphans.length ? `; not a section: ${orphans.join(", ")}` : ""}`);
    const noTitle = SECTIONS.filter(s => !/^KAP\.Manual\./.test(s.title) || !strings.has(s.title)).map(s => s.id);
    ok(!noTitle.length && strings.has("KAP.Manual.Open") && strings.has("KAP.Manual.OpenHint"),
      `section titles (and the Guide button) are KAP.Manual keys in lang/en.json${noTitle.length ? `; not: ${noTitle.join(", ")}` : ""}`);
    // Links go to sections that exist: this chapter's, the hub's (its ids read off its own registration), or the
    // other members' chapters (their section ids aren't fixed: chapter links only)
    const hubSrc = readFileSync(MODS + "kostis-flying-paths/scripts/hub.js", "utf8");
    const from = hubSrc.indexOf("Manual.register({");
    const hubIds = new Set([...hubSrc.slice(from, hubSrc.indexOf("]", from)).matchAll(/\{id: "([^"]+)"/g)].map(m => m[1]));
    ok(["start", "controls", "undo", "permissions", "launcher", "settings", "trouble"].every(id => hubIds.has(id)), `(the hub's chapter has the sections linked to: ${[...hubIds].join(", ")})`);
    const CHAPTER_ONLY = new Set(["kostis-actual-animator", "kostis-particle-effects"]);
    const badLinks = [];
    let links = 0;
    const VOID = new Set(["br", "hr", "img", "input", "wbr"]);
    const malformed = [];
    for ( const s of SECTIONS ) {
      const html = read("manual/en/" + s.file);
      for ( const a of html.matchAll(/<a\b([^>]*)>/g) ) {
        links++;
        const target = /data-manual="([^"]*)"/.exec(a[1])?.[1];
        const [mod, sec] = (target ?? "").split("#");
        const good = (mod === MOD) ? ids.has(sec)
          : (mod === "kostis-flying-paths") ? (!sec || hubIds.has(sec))
            : CHAPTER_ONLY.has(mod) && (sec === undefined);
        if ( !target || !good || /\shref=/.test(a[1]) ) badLinks.push(`${s.file}: ${a[0]}`);
      }
      // Well-formed: tags close in order, attributes quoted, no stray < > or &, no paragraph holding a block, no
      // headings above <h3> (the window shows the title), no scripts
      const stack = [];
      let fine = true;
      for ( const m of html.matchAll(/<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b([^<>]*?)(\/?)>/g) ) {
        const tag = m[2].toLowerCase();
        if ( !m[1] && /=(?!")/.test(m[3].replace(/="[^"]*"/g, "")) ) fine = false;
        if ( VOID.has(tag) || m[4] ) continue;
        if ( !m[1] ) stack.push(tag);
        else if ( stack.pop() !== tag ) fine = false;
      }
      const rest = html.replace(/<\/?[a-zA-Z][a-zA-Z0-9]*\b[^<>]*>/g, "");
      if ( stack.length || /[<>]/.test(rest) || /&(?![a-z]+;|#\d+;)/.test(html) ) fine = false;
      if ( /<p\b[^>]*>(?:(?!<\/p>)[\s\S])*<(?:p|ul|ol|table|h\d|div|pre)\b/.test(html) ) fine = false;
      if ( /<(?:h1|h2|script|style|iframe)\b/i.test(html) || !/<p\b/.test(html) ) fine = false;
      if ( !fine ) malformed.push(s.file);
    }
    ok(links > 20 && !badLinks.length, `every link in the pages opens a section that exists (${links} links${badLinks.length ? `; bad: ${badLinks.slice(0, 4).join("; ")}` : ""})`);
    ok(!malformed.length, `the pages are well-formed HTML fragments${malformed.length ? `: ${malformed.join(", ")}` : ""}`);
    // Each section is reached from the planner, a tool or another page (none is left unlinked)
    const linked = new Set([...SECTIONS.flatMap(s => [...read("manual/en/" + s.file).matchAll(/data-manual="kostis-auto-patrol#([^"]+)"/g)].map(m => m[1])),
      ...Object.values(TAB_SECTIONS), ...Object.values(tools).map(t => t.manual?.section)]);
    const unlinked = SECTIONS.filter(s => (s.id !== SECTIONS[0].id) && !linked.has(s.id)).map(s => s.id);
    ok(!unlinked.length, `every section is linked from somewhere${unlinked.length ? `; not: ${unlinked.join(", ")}` : ""}`);

    // The planner's Guide button opens the guide at the section for the tab in front
    const {PatrolPlanner} = await imp("planner.js");
    const tplG = Handlebars.compile(read("templates/planner.hbs"));
    const opened = [];
    hubApi.manual = {register: () => {}, open: o => { opened.push(o); return {}; }};
    const pl = new PatrolPlanner();
    pl.render = function() { return this; };
    const want = {scan: "scanning", patrols: "patrols", behaviour: "behaviour"};
    let right = true;
    let shown = true;
    for ( const tab of ["scan", "patrols", "behaviour"] ) {
      PatrolPlanner.DEFAULT_OPTIONS.actions.switchTab.call(pl, {}, {dataset: {tab}});
      const html = tplG(await pl._prepareContext({}));
      if ( !/<button[^>]*data-action="manual"[^>]*data-tooltip="How this tab works[^"]*"[^>]*>[\s\S]*?Guide<\/button>/.test(html) ) shown = false;
      // (Next to Undo, in the planner's header)
      if ( !/data-action="undo"[^]*?<\/button>\s*<button[^>]*data-action="manual"[^]*?<\/nav>/.test(html) ) shown = false;
      await PatrolPlanner.DEFAULT_OPTIONS.actions.manual.call(pl, {}, {dataset: {}});
      const o = opened.at(-1);
      if ( !o || (o.module !== MOD) || (o.section !== want[tab]) || (TAB_SECTIONS[tab] !== want[tab]) || !ids.has(o.section) ) right = false;
    }
    ok(shown, "the planner has a Guide button next to Undo, on every tab");
    ok(right && (opened.length === 3), `it opens the guide at the section for the tab in front (${opened.map(o => o.section).join(", ")})`);
    delete hubApi.manual;
    const without = tplG(await pl._prepareContext({}));
    ok(!/data-action="manual"/.test(without), "without the hub's guide (an older hub) there is no Guide button");
    let pressed = null;
    try { PatrolPlanner.DEFAULT_OPTIONS.actions.manual.call(pl, {}, {dataset: {}}); } catch(err) { pressed = err; }
    ok(!pressed, "(and nothing breaks if it is pressed anyway)");

    // The brushes (and the planner's tool) say where the guide explains them: the ? in their tool guide opens it
    const refs = ["kapFloor", "kapWall", "kapErase"].map(n => tools[n]?.manual);
    ok(refs.every(r => r && (r.module === MOD) && (r.section === "hints")), "each hint brush's guide ? opens the section on hint brushes");
    ok((tools.kapPlanner?.manual?.module === MOD) && ids.has(tools.kapPlanner.manual.section), "the planner's tool has its section too");
  }

  // Removing
  const removed = await KAP.remove();
  ok(removed === 3 && !Object.keys(scene.flags[MOD].patrols ?? {}).length && ![...anims.values()].some(a => /Patrol/.test(a.name)), "removing patrols deletes their animations and records");
  const nw = await removeGeneratedWalls(scene);
  ok(nw === made.length && scene.walls.size === 0, "generated walls can be removed in one go");
  // (9) Combat on a scene without patrols writes nothing to it
  {
    const w0 = writes.scene;
    game.combats = [{started: true, scene: {id: "S1"}, combatants: []}];
    await Behaviour.tick();
    game.combats = [];
    await Behaviour.tick();
    ok(!("combatPaused" in (scene.flags[MOD] ?? {})) && (writes.scene === w0), "combat on a scene without patrols writes nothing to it");
  }
  // (P8) The module's flag updates don't redraw the Scenes sidebar on every client
  {
    const ours = sceneUpdates.filter(u => !u.options?.test && u.changes.flags?.[MOD] && Object.keys(u.changes).every(k => k === "flags"));
    const loud = ours.filter(u => u.options?.render !== false);
    ok((ours.length > 20) && !loud.length, `every flags-only scene update passes render: false (${ours.length} updates${loud.length ? `; not: ${JSON.stringify(loud[0].changes).slice(0, 120)}` : ""})`);
  }
}

/* ---------------- Visual check (written only when KAP_PREVIEW is set) ---------------- */
if ( process.env.KAP_PREVIEW ) {
  const {writeFileSync} = await import("node:fs");
  const b64 = Buffer.from(data.buffer).toString("base64");
  const mask64 = Buffer.from(vis.mask.buffer).toString("base64");
  const colors = ["#3fa7ff", "#3ddc84", "#f78c40", "#c56cf0", "#ff5d6c"];
  const roomCells = rooms.rooms.map((r, i) => r.cells.map(c => { const p = nav.center(c); return [p.x / grid * S, p.y / grid * S, colors[i % colors.length]]; })).flat();
  const routes = Object.entries(results).filter(([k]) => ["rounds", "perimeter", "pace", "wander"].includes(k)).map(([k, r]) => ({k, pts: r.allPts.map(p => [p.x / grid * S, p.y / grid * S]), color: r.anim.color}));
  const html = `<!doctype html><html><body style="margin:0;background:#111"><canvas id="c" width="${W * 3}" height="${H * 3}"></canvas><script>
const W=${W},H=${H},Z=3;const raw=Uint8ClampedArray.from(atob("${b64}"),c=>c.charCodeAt(0));const mask=Uint8Array.from(atob("${mask64}"),c=>c.charCodeAt(0));
const c=document.getElementById("c").getContext("2d");const tmp=document.createElement("canvas");tmp.width=W;tmp.height=H;tmp.getContext("2d").putImageData(new ImageData(raw,W,H),0,0);
c.imageSmoothingEnabled=false;c.drawImage(tmp,0,0,W*Z,H*Z);
const rc=${JSON.stringify(roomCells)};c.globalAlpha=0.28;for(const [x,y,col] of rc){c.fillStyle=col;c.fillRect((x-2.5)*Z,(y-2.5)*Z,5*Z,5*Z);}c.globalAlpha=1;
for(let y=0;y<H;y++)for(let x=0;x<W;x++)if(!mask[y*W+x]){c.fillStyle="rgba(255,40,40,0.18)";c.fillRect(x*Z,y*Z,Z,Z);}
const segs=${JSON.stringify(segs)};c.strokeStyle="#ffe14d";c.lineWidth=3;for(const s of segs){c.beginPath();c.moveTo(s[0]*Z,s[1]*Z);c.lineTo(s[2]*Z,s[3]*Z);c.stroke();}
c.fillStyle="#ffe14d";for(const s of segs){c.beginPath();c.arc(s[0]*Z,s[1]*Z,3,0,7);c.fill();}
const routes=${JSON.stringify(routes)};for(const r of routes){c.strokeStyle=r.color;c.lineWidth=2.5;c.setLineDash([8,5]);c.beginPath();r.pts.forEach((p,i)=>i?c.lineTo(p[0]*Z,p[1]*Z):c.moveTo(p[0]*Z,p[1]*Z));c.stroke();}
c.setLineDash([]);const doors=${JSON.stringify(rooms.doorways.map(d => [d.point.x / grid * S, d.point.y / grid * S]))};for(const d of doors){c.fillStyle="#fff";c.beginPath();c.arc(d[0]*Z,d[1]*Z,6,0,7);c.fill();}
const toks=${JSON.stringify(tokens.map(t => [t.at.x, t.at.y]))};for(const t of toks){c.fillStyle="#000";c.strokeStyle="#fff";c.lineWidth=2;c.beginPath();c.arc(t[0]*Z,t[1]*Z,9,0,7);c.fill();c.stroke();}
</script></body></html>`;
  writeFileSync(process.env.KAP_PREVIEW + "pipeline.html", html);
  console.log("preview written");
}

console.log(fails ? `\n${fails} FAILURE(S)` : "\nALL PASSED");
process.exit(fails ? 1 : 0);
