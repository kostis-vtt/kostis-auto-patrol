// Scanning: capture the map, find the floor, propose walls, build the navigation grid and the rooms. Results are
// kept in memory, one per scene level (they are quick to recompute); the options each level was scanned with are
// kept in the scene's flags, so after a reload, a level switch or another GM's scan it is scanned the same way.

import {FLAGS_ONLY, FLAG_GENERATED, FLAG_HINTS, FLAG_PATROLS, FLAG_SCAN, MODULE_ID} from "./const.js";
import {captureScene} from "./capture.js";
import {analyzeMap} from "./vision.js";
import {wallSegments} from "./contours.js";
import {NavGrid} from "./nav.js";
import {findRooms} from "./rooms.js";

export const CELLS_PER_SQUARE = 2;

/** The scan settings (kept per level; nothing else in Scanner.options is). */
const SCAN_KEYS = ["samples", "sensitivity", "darkness", "edgeCut", "minIsland", "includeEdges", "clusters"];

const DEFAULTS = {samples: 10, sensitivity: 0.5, darkness: 0.22, edgeCut: 0.7, minIsland: 1.5, includeEdges: true, clusters: 8};

/** A level as a flag key. */
const levelKey = levelId => levelId || "_";

/** The viewed level's id (null on a scene without levels). */
const viewedLevel = () => globalThis.canvas?.level?.id ?? null;

/**
 * Movement-blocking walls of a scene as [x0, y0, x1, y1] (open doors let you through), on the level being viewed
 * (v14 scene levels: walls of other levels don't block this one).
 */
export function movementWalls(scene, level=(scene === canvas?.scene ? canvas.level : null)) {
  const out = [];
  const NONE = CONST.WALL_MOVEMENT_TYPES?.NONE ?? 0;
  const OPEN = CONST.WALL_DOOR_STATES?.OPEN ?? 1;
  // Effect walls (Kostis's Particle Effects) painted along a patrol's own route don't block it: routing around them
  // would move the route, and the effect wall with it, again and again
  const patrols = new Set(Object.keys(scene.getFlag?.(MODULE_ID, FLAG_PATROLS) ?? {}));
  for ( const w of scene.walls ) {
    if ( w.move === NONE ) continue;
    if ( w.door && (w.ds === OPEN) ) continue;
    if ( level && w.includedInLevel && !w.includedInLevel(level) ) continue;
    const along = w.flags?.["kostis-particle-effects"]?.effectWall?.animId;
    if ( along && patrols.has(along) ) continue;
    out.push([...w.c]);
  }
  return out;
}

/**
 * What a scan found. Only what is used afterwards is kept (the floor mask, not the captured pixels). Rooms are
 * worked out when first asked for (the planner, generating patrols), not every time walls change.
 */
export class ScanResult {
  /** @param {object} data   {sceneId, levelId, vision, image, proposed, nav, options, at} */
  constructor(data) {
    Object.assign(this, data);
    this.rev ??= 0;
  }

  #rooms = null;

  /** Rooms and doorways ({roomOf, rooms, doorways}). */
  get rooms() {
    this.#rooms ??= findRooms(this.nav, {cellsPerSquare: CELLS_PER_SQUARE});
    return this.#rooms;
  }

  /** Have the rooms been worked out for the current walls? */
  get hasRooms() {
    return !!this.#rooms;
  }

  /** The walls changed: rooms are worked out again when next needed. */
  dropRooms() {
    this.#rooms = null;
  }
}

export class Scanner {
  /** Scans kept in memory, by "sceneId:levelId" (most recently made last). */
  static #results = new Map();

  /** How many scans are kept (the viewed scene's levels, and a few more). Scans NPCs are walking on are kept too. */
  static KEEP = 6;

  /** The keys (keyOf) of scans in use right now: never let go to make room (set by Behaviour). */
  static inUse = () => [];

  /**
   * The planner's scan settings (also the defaults for the next scan the GM starts). Automatic scans use a copy of
   * a level's own options and leave these alone.
   */
  static options = {...DEFAULTS};

  /** The planner's scan settings were changed and not scanned with yet: other GMs' scans don't overwrite them. */
  static optionsEdited = false;

  /** How the map is read into pixels (replaceable, e.g. by tests). */
  static capture = options => captureScene(options);

  static #key(sceneId, levelId) {
    return `${sceneId}:${levelId ?? ""}`;
  }

  /** The key a scan is kept under. */
  static keyOf(sceneId, levelId) {
    return this.#key(sceneId, levelId);
  }

  /**
   * The scan of a scene's level, if there is one in memory.
   * @param {Scene} [scene]          Defaults to the viewed scene
   * @param {string|null} [levelId]  Defaults to the viewed level
   */
  static get(scene=canvas?.scene, levelId=viewedLevel()) {
    if ( !scene ) return null;
    const exact = this.#results.get(this.#key(scene.id, levelId));
    if ( exact ) return exact;
    // A token without a level goes with the viewed level's scan
    if ( !levelId && (scene === canvas?.scene) ) return this.#results.get(this.#key(scene.id, viewedLevel())) ?? null;
    return null;
  }

  /** The scan of the level being viewed. */
  static get current() {
    return this.get();
  }

  /** (The scan of the level being viewed.) */
  static get result() {
    return this.current;
  }

  /** Every scan of a scene in memory. */
  static ofScene(scene) {
    return [...this.#results.values()].filter(r => r.sceneId === scene?.id);
  }

  /** Scenes (and levels) whose automatic scan failed this session: not tried again every tick. */
  static #failed = new Set();

  /** An automatic scan under way (everything waiting for one shares it). */
  static #scanning = null;

  /** Is an automatic scan under way? */
  static get busy() {
    return !!this.#scanning;
  }

  /** The options a level was last scanned with (from the scene's flags), else the current ones. */
  static optionsFor(scene=canvas?.scene, levelId=viewedLevel()) {
    const stored = scene?.getFlag?.(MODULE_ID, FLAG_SCAN)?.[levelKey(levelId)];
    const out = {...this.options};
    if ( stored && (typeof stored === "object") ) for ( const k of SCAN_KEYS ) if ( k in stored ) out[k] = stored[k];
    return out;
  }

  /** A level was opened: the options it was last scanned with become the defaults (the planner's sliders show them). */
  static loadOptions(scene=canvas?.scene) {
    this.optionsEdited = false;
    this.options = {...DEFAULTS};
    const stored = scene?.getFlag?.(MODULE_ID, FLAG_SCAN)?.[levelKey(viewedLevel())];
    if ( stored && (typeof stored === "object") ) for ( const k of SCAN_KEYS ) if ( k in stored ) this.options[k] = stored[k];
  }

  /**
   * The scan of a scene's level, scanning it first if there is none (with the options it was last scanned with).
   * Only the level being viewed can be scanned (its map is the one drawn): null when there is no scan and there
   * can't be one.
   * @param {Scene} [scene]
   * @param {string|null} [levelId]
   */
  static async ensure(scene=canvas?.scene, levelId=viewedLevel()) {
    const have = this.get(scene, levelId);
    if ( have ) return have;
    if ( !scene || (scene !== canvas?.scene) || !canvas.ready ) return null;
    const viewed = viewedLevel();
    if ( levelId && viewed && (levelId !== viewed) ) return null;
    const key = this.#key(scene.id, viewed);
    if ( this.#failed.has(key) ) return null;
    if ( this.#scanning ) {
      if ( this.#scanning.key === key ) return this.#scanning.promise;
      // (Another level's scan is under way: wait for it, then scan this one)
      await this.#scanning.promise;
      return this.ensure(scene, levelId);
    }
    const promise = (async () => {
      try {
        return await this.scan(this.optionsFor(scene, viewed), {remember: false});
      } catch(err) {
        this.#failed.add(key);
        console.warn(`${MODULE_ID} | automatic scan failed`, err);
        return null;
      } finally {
        this.#scanning = null;
      }
    })();
    this.#scanning = {key, promise};
    return promise;
  }

  /** The scan a token's walks are routed on: its level's (the viewed level is scanned when needed). */
  static forToken(doc) {
    const level = doc?._source?.level ?? doc?.level ?? null;
    return this.ensure(doc?.parent, level);
  }

  /** Points (scene pixels) where tokens stand: floor, for sure. */
  static #seeds(scene) {
    return scene.tokens.filter(t => !t.hidden).map(t => {
      const g = scene.dimensions.size;
      return {x: t.x + ((t.width * g) / 2), y: t.y + ((t.height * g) / 2)};
    });
  }

  /**
   * Run the whole scan on the viewed scene's level.
   * @param {object} [options]          Overrides of Scanner.options
   * @param {object} [options.image]    A ready pixel buffer (otherwise the map is captured)
   * @param {object} [how]
   * @param {boolean} [how.remember=true]   Keep the options in the scene's flags for this level (GM)
   * @returns {Promise<ScanResult|null>}
   */
  static async scan({image, ...options}={}, {remember=true}={}) {
    const scene = canvas.scene;
    if ( !scene ) return null;
    // The level it starts on: its walls are used even if the view moves to another level meanwhile
    const level = canvas.level ?? null;
    const levelId = level?.id ?? null;
    // A scan the GM starts uses (and keeps) the planner's settings; an automatic one a copy of its level's own
    const opts = remember ? Object.assign(this.options, options) : {...this.options, ...options};
    image ??= await this.capture({samples: opts.samples});
    const toSample = p => ({x: (p.x - image.sceneX) / image.grid * image.S, y: (p.y - image.sceneY) / image.grid * image.S});
    const hints = scene.getFlag(MODULE_ID, FLAG_HINTS) ?? {};
    // Let the browser breathe before the heavy part
    await new Promise(r => setTimeout(r, 0));
    const vision = analyzeMap(image, {
      S: image.S,
      seeds: this.#seeds(scene).map(toSample),
      floorHints: (hints.floor ?? []).map(toSample),
      wallHints: (hints.wall ?? []).map(toSample),
      sensitivity: opts.sensitivity,
      darkness: opts.darkness,
      edgeCut: opts.edgeCut,
      minIsland: opts.minIsland,
      clusters: opts.clusters,
      seed: 1
    });
    const toScene = ([x0, y0, x1, y1]) => [
      image.sceneX + ((x0 / image.S) * image.grid), image.sceneY + ((y0 / image.S) * image.grid),
      image.sceneX + ((x1 / image.S) * image.grid), image.sceneY + ((y1 / image.S) * image.grid)
    ];
    const existing = movementWalls(scene, level);
    const proposed = wallSegments(vision.mask, vision.W, vision.H, {S: image.S, edges: opts.includeEdges})
      .map(toScene)
      .filter(w => !this.#covered(w, existing, image.grid * 0.3));
    // Keep the mask and what describes it: the captured pixels, colour labels and edge map (tens of MB) go
    const slim = {W: vision.W, H: vision.H, S: vision.S, mask: vision.mask, clusters: vision.clusters, floorShare: vision.floorShare};
    const frame = {S: image.S, sceneX: image.sceneX, sceneY: image.sceneY, grid: image.grid, width: image.width, height: image.height};
    // The floor mask already blocks what proposed walls would; existing walls (and doors) are added on top
    const nav = this.#buildNav(slim, frame, existing);
    const result = new ScanResult({sceneId: scene.id, levelId, vision: slim, image: frame, proposed, nav,
      options: {...opts}, at: Date.now(), rev: 0});
    this.#keep(result);
    this.#failed.delete(this.#key(scene.id, levelId));
    if ( remember ) {
      this.optionsEdited = false;
      await this.#rememberOptions(scene, levelId, opts);
    }
    Hooks.callAll(`${MODULE_ID}.scanned`, result);
    return result;
  }

  static #keep(result) {
    const key = this.#key(result.sceneId, result.levelId);
    this.#results.delete(key);
    this.#results.set(key, result);
    if ( this.#results.size <= this.KEEP ) return;
    // The oldest go first, except scans NPCs are walking on (a chase or a walk back on another level)
    let pinned;
    try {
      pinned = new Set(this.inUse?.() ?? []);
    } catch(err) {
      pinned = new Set();
    }
    pinned.add(key);
    for ( const k of [...this.#results.keys()] ) {
      if ( this.#results.size <= this.KEEP ) break;
      if ( !pinned.has(k) ) this.#results.delete(k);
    }
  }

  /** Keep a level's scan options in the scene's flags (when they changed). */
  static async #rememberOptions(scene, levelId, opts) {
    if ( !game.user?.isGM ) return;
    const stored = scene.getFlag(MODULE_ID, FLAG_SCAN)?.[levelKey(levelId)] ?? {};
    const next = Object.fromEntries(SCAN_KEYS.map(k => [k, opts[k]]));
    if ( SCAN_KEYS.every(k => stored[k] === next[k]) ) return;
    await scene.update({flags: {[MODULE_ID]: {[FLAG_SCAN]: {[levelKey(levelId)]: next}}}}, FLAGS_ONLY);
  }

  /**
   * Rebuild navigation (after walls changed) without re-reading the map.
   * @param {ScanResult} [r]   Defaults to the viewed level's scan
   */
  static refreshNav(r=this.current) {
    if ( !r ) return null;
    const scene = game.scenes?.get?.(r.sceneId) ?? canvas.scene;
    if ( !scene ) return null;
    const level = r.levelId ? (scene.levels?.get?.(r.levelId) ?? ((canvas.level?.id === r.levelId) ? canvas.level : null)) : null;
    const walls = movementWalls(scene, level ?? undefined);
    r.nav = this.#buildNav(r.vision, r.image, walls);
    r.dropRooms();
    r.proposed = r.proposed.filter(w => !this.#covered(w, walls, r.image.grid * 0.3));
    r.rev = (r.rev ?? 0) + 1;
    Hooks.callAll(`${MODULE_ID}.scanned`, r);
    return r;
  }

  static #buildNav(vision, image, walls) {
    return NavGrid.fromMask(vision, {
      sceneX: image.sceneX, sceneY: image.sceneY, grid: image.grid, cellsPerSquare: CELLS_PER_SQUARE, walls
    });
  }

  /** Is a proposed wall already covered by an existing one (both ends within `tol` of it)? */
  static #covered(w, existing, tol) {
    const near = (px, py, e) => {
      const dx = e[2] - e[0];
      const dy = e[3] - e[1];
      const L2 = (dx * dx) + (dy * dy) || 1;
      const t = Math.max(0, Math.min(1, (((px - e[0]) * dx) + ((py - e[1]) * dy)) / L2));
      return Math.hypot(px - (e[0] + (t * dx)), py - (e[1] + (t * dy))) <= tol;
    };
    return existing.some(e => near(w[0], w[1], e) && near(w[2], w[3], e) && near((w[0] + w[2]) / 2, (w[1] + w[3]) / 2, e));
  }

  /** Forget the scan of one level of a scene (it is made again when next needed). */
  static drop(scene, levelId) {
    if ( scene ) this.#results.delete(this.#key(scene.id, levelId));
  }

  /** Forget every scan (or a scene's). */
  static clear(scene) {
    if ( !scene ) this.#results.clear();
    else for ( const r of this.ofScene(scene) ) this.#results.delete(this.#key(r.sceneId, r.levelId));
  }
}

export {FLAG_GENERATED};
