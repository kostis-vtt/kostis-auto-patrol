// Scanning: capture the map, find the floor, propose walls, build the navigation grid and the rooms. Results are
// kept in memory, one per scene level (they are quick to recompute); the options each level was scanned with are
// kept in the scene's flags, so after a reload, a level switch or another GM's scan it is scanned the same way.
//
// Only the map on the canvas can be read, so the floor a scan found is kept with the scene too (floor.js): on a
// scene nobody has on the canvas, patrols are routed on that floor and the scene's walls and doors, read off their
// documents. A scene that was never scanned (or whose map changed since) has no floor to route on until it is
// opened once.

import {FLAGS_ONLY, FLAG_FLOOR, FLAG_GENERATED, FLAG_HINTS, FLAG_PATROLS, FLAG_SCAN, HUB_ID, MODULE_ID, REPLACE,
  hubMath} from "./const.js";
import {captureScene} from "./capture.js";
import {decodeCells, encodeCells, floorSource, inLevel} from "./floor.js";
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

/** The hub's storage folder for floors. */
const FLOOR_DIR = "auto-patrol";

/** A level of a scene, as walls are tested against it (its document when there is one, else its id). */
export function levelDoc(scene, levelId) {
  if ( !levelId ) return null;
  const doc = scene?.levels?.get?.(levelId);
  if ( doc ) return doc;
  if ( (scene === globalThis.canvas?.scene) && (canvas.level?.id === levelId) ) return canvas.level;
  return levelId;
}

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
    if ( !inLevel(w, level) ) continue;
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
  /**
   * @param {object} data   {sceneId, levelId, vision, image, proposed, nav, options, at, stored}: `stored` scans are
   *                         the floor kept with the scene (no vision, nothing proposed)
   */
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

  /** Floors up to this size (base64 characters) are kept in the scene's flag; bigger ones in a file (hub storage). */
  static INLINE = 24000;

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

  /** Floors being loaded (everything waiting for one shares it), by key. */
  static #loading = new Map();

  /** Levels found without a floor to use: {sig, at}, so they aren't looked up again every moment. */
  static #missing = new Map();

  /** Scenes being watched off the canvas: their floors are kept in memory (see keepOnly). */
  static #watched = new Set();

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

  /** The scan of the level being viewed (made from the map on the canvas, not a floor kept with the scene). */
  static get current() {
    const r = this.get();
    return r?.vision ? r : null;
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
   * Only the level being viewed can be scanned (its map is the one drawn): other levels and scenes are routed on the
   * floor their last scan kept with the scene. Null when there is no scan and there can't be one.
   * @param {Scene} [scene]
   * @param {string|null} [levelId]
   */
  static async ensure(scene=canvas?.scene, levelId=viewedLevel()) {
    if ( !scene ) return null;
    const have = this.get(scene, levelId);
    const viewed = viewedLevel();
    const onCanvas = (scene === canvas?.scene) && !!canvas.ready && (!levelId || !viewed || (levelId === viewed));
    if ( have && (have.vision || !onCanvas) ) return have;
    // Not on the canvas: the floor kept with the scene (when there is one)
    if ( !onCanvas ) return this.load(scene, levelId);
    const r = await this.#scanViewed(scene, levelId);
    // (The map can't be read: the floor kept with the scene, when there is one)
    return r ?? have ?? this.load(scene, levelId ?? viewed);
  }

  /** Scan the level being viewed with the options it was last scanned with (automatic scans share one run). */
  static async #scanViewed(scene, levelId) {
    const viewed = viewedLevel();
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

  /**
   * The scan a token's walks are routed on: its level's (the viewed level is scanned when needed, other levels and
   * scenes use the floor kept with the scene).
   */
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
    // Kept with the scene, so patrols can be routed here when nobody has this map on the canvas
    try {
      await this.#saveFloor(scene, levelId, result, opts, {force: remember});
    } catch(err) {
      console.warn(`${MODULE_ID} | the floor could not be kept with the scene`, err);
    }
    Hooks.callAll(`${MODULE_ID}.scanned`, result);
    return result;
  }

  static #keep(result) {
    const key = this.#key(result.sceneId, result.levelId);
    this.#results.delete(key);
    this.#results.set(key, result);
    this.#missing.delete(key);
    if ( this.#results.size <= this.KEEP ) return;
    // The oldest go first, except scans NPCs are walking on (a chase or a walk back on another level) and the
    // floors of scenes watched off the canvas (players are there)
    let pinned;
    try {
      pinned = new Set(this.inUse?.() ?? []);
    } catch(err) {
      pinned = new Set();
    }
    pinned.add(key);
    const viewed = globalThis.canvas?.scene?.id;
    for ( const [k, r] of [...this.#results] ) {
      if ( this.#results.size <= this.KEEP ) break;
      if ( pinned.has(k) || ((r.sceneId !== viewed) && this.#watched.has(r.sceneId)) ) continue;
      this.#results.delete(k);
    }
  }

  /* -------------------------------------------- */
  /*  The floor kept with the scene               */
  /* -------------------------------------------- */

  /** What a level's floor is made from, hashed (with the scan options it was made with). */
  static #floorKey(scene, levelId, options) {
    return `${hubMath().hash32(floorSource(scene, levelId, options, SCAN_KEYS)).toString(36)}.${CELLS_PER_SQUARE}`;
  }

  /** A level's kept floor record (a token without a level: the scene's only one). */
  static #record(scene, levelId) {
    const all = scene?.getFlag?.(MODULE_ID, FLAG_FLOOR) ?? {};
    const rec = all[levelKey(levelId)];
    if ( rec || levelId ) return {rec: rec ?? null, levelId};
    const keys = Object.keys(all).filter(k => all[k]);
    if ( keys.length === 1 ) return {rec: all[keys[0]], levelId: keys[0] === "_" ? null : keys[0]};
    return {rec: null, levelId};
  }

  /** Is a kept record still the floor of the level as it is now (same map, tiles, hints and scan options)? */
  static #current(scene, levelId, rec) {
    if ( !rec || (rec.v !== 1) || !rec.key || !rec.options ) return false;
    const stored = scene.getFlag?.(MODULE_ID, FLAG_SCAN)?.[levelKey(levelId)];
    if ( stored && SCAN_KEYS.some(k => (k in stored) && (stored[k] !== rec.options[k])) ) return false;
    return rec.key === this.#floorKey(scene, levelId, rec.options);
  }

  /**
   * Can patrols be routed on a level of a scene without its map on the canvas?
   * @returns {"ok"|"stale"|"none"}  A floor kept for it (or a scan in memory); one made from a map that has
   *                                  changed since; none
   */
  static floorState(scene, levelId=null) {
    const have = this.get(scene, levelId);
    if ( have && (have.sceneId === scene?.id) ) return "ok";
    const {rec, levelId: level} = this.#record(scene, levelId);
    if ( !rec ) return "none";
    return this.#current(scene, level, rec) ? "ok" : "stale";
  }

  /** Keep a scan's floor with the scene (GM; when it changed, or the GM scanned it again). */
  static async #saveFloor(scene, levelId, result, opts, {force=false}={}) {
    if ( !game.user?.isGM || !result?.nav?.walkable ) return;
    const lk = levelKey(levelId);
    const options = Object.fromEntries(SCAN_KEYS.map(k => [k, opts[k]]));
    const key = this.#floorKey(scene, levelId, options);
    const data = encodeCells(result.nav.walkable);
    const hash = hubMath().hash32(data);
    const before = scene.getFlag(MODULE_ID, FLAG_FLOOR)?.[lk];
    // (An automatic scan of the same map: what is kept is good, tokens standing elsewhere make no difference)
    if ( (before?.key === key) && ((before.hash === hash) || !force) ) return;
    const {cols, rows, cell, x, y} = result.nav;
    const rec = {v: 1, key, hash, options, cols, rows, cell, x, y, grid: result.image?.grid ?? scene.dimensions?.size};
    if ( data.length <= this.INLINE ) rec.data = data;
    else {
      rec.file = await this.#upload(scene, lk, {v: 1, key, hash, data});
      if ( !rec.file ) return;
    }
    await scene.update({flags: {[MODULE_ID]: {[FLAG_FLOOR]: {[lk]: REPLACE(rec)}}}}, FLAGS_ONLY);
  }

  /** Put a big floor in a file in the hub's storage. Its path, or null. */
  static async #upload(scene, lk, payload) {
    const storage = game.modules.get(HUB_ID)?.api?.storage;
    if ( !storage?.upload || (storage.canUpload && !storage.canUpload()) ) return null;
    const blob = new Blob([JSON.stringify(payload)], {type: "application/json"});
    try {
      return await storage.upload(storage.dir(FLOOR_DIR), `${scene.id}-${lk}.json`, blob);
    } catch(err) {
      console.warn(`${MODULE_ID} | the floor could not be uploaded`, err);
      return null;
    }
  }

  /** The cells of a kept floor record (from the flag, or its file), or null. */
  static async #readFloor(rec) {
    let data = rec.data;
    if ( (data === undefined) && rec.file ) {
      const res = await fetch(rec.file, {cache: "no-store"});
      if ( !res.ok ) return null;
      const json = await res.json();
      if ( (json?.key !== rec.key) || (json.hash !== rec.hash) ) return null;
      data = json.data;
    }
    if ( typeof data !== "string" ) return null;
    if ( hubMath().hash32(data) !== rec.hash ) return null;
    return decodeCells(data, rec.cols * rec.rows);
  }

  /**
   * The floor kept with a scene for a level, as a scan to route on (with the walls and doors as they are now).
   * Null when there is none, or it was made from a map that has changed since.
   * @param {Scene} scene
   * @param {string|null} [levelId]
   * @returns {Promise<ScanResult|null>}
   */
  static load(scene, levelId=null) {
    if ( !scene ) return Promise.resolve(null);
    const {rec, levelId: level} = this.#record(scene, levelId);
    const key = this.#key(scene.id, level);
    const have = this.#results.get(key);
    if ( have ) return Promise.resolve(have);
    if ( this.#loading.has(key) ) return this.#loading.get(key);
    const miss = this.#missing.get(key);
    const sig = rec?.key ?? null;
    if ( miss && (miss.sig === sig) && (Date.now() - miss.at < 60000) ) return Promise.resolve(null);
    const promise = (async () => {
      // (Registered below before anything here runs, so it is let go only once it is done)
      await null;
      try {
        const cells = this.#current(scene, level, rec) ? await this.#readFloor(rec) : null;
        if ( !cells ) {
          this.#missing.set(key, {sig, at: Date.now()});
          return null;
        }
        // (Scanned on the canvas meanwhile: that scan it is)
        const now = this.#results.get(key);
        if ( now ) return now;
        const nav = new NavGrid({cols: rec.cols, rows: rec.rows, cell: rec.cell, x: rec.x, y: rec.y, walkable: cells,
          walls: movementWalls(scene, levelDoc(scene, level))});
        const result = new ScanResult({sceneId: scene.id, levelId: level, vision: null, stored: true,
          image: {S: null, sceneX: rec.x, sceneY: rec.y, grid: rec.grid ?? scene.dimensions?.size}, proposed: [], nav,
          options: {...this.options, ...rec.options}, at: Date.now(), rev: 0});
        this.#keep(result);
        return result;
      } catch(err) {
        console.warn(`${MODULE_ID} | the floor kept with ${scene.name ?? scene.id} could not be read`, err);
        this.#missing.set(key, {sig, at: Date.now()});
        return null;
      } finally {
        this.#loading.delete(key);
      }
    })();
    this.#loading.set(key, promise);
    return promise;
  }

  /**
   * Which scenes are watched off the canvas (players are there): their floors stay in memory. Floors loaded for
   * other scenes (not the viewed one) are let go.
   * @param {Set<string>} sceneIds
   */
  static keepOnly(sceneIds) {
    this.#watched = new Set(sceneIds);
    const viewed = globalThis.canvas?.scene?.id;
    for ( const [k, r] of [...this.#results] ) {
      if ( r.stored && (r.sceneId !== viewed) && !sceneIds.has(r.sceneId) ) this.#results.delete(k);
    }
    for ( const k of [...this.#missing.keys()] ) if ( !sceneIds.has(k.split(":")[0]) ) this.#missing.delete(k);
  }

  /** A new floor was kept for some levels of a scene (another GM scanned): what was loaded from the old one goes. */
  static floorChanged(scene, levels) {
    for ( const lk of levels ) {
      const key = this.#key(scene.id, lk === "_" ? null : lk);
      this.#missing.delete(key);
      if ( this.#results.get(key)?.stored ) this.#results.delete(key);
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
    const walls = movementWalls(scene, r.levelId ? levelDoc(scene, r.levelId) : undefined);
    // (The floor stays as it was: only the walls are new)
    const {cols, rows, cell, x, y, walkable} = r.nav;
    r.nav = new NavGrid({cols, rows, cell, x, y, walkable, walls});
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
    if ( !scene ) {
      this.#results.clear();
      this.#missing.clear();
    } else for ( const r of this.ofScene(scene) ) this.#results.delete(this.#key(r.sceneId, r.levelId));
  }
}

export {FLAG_GENERATED};
