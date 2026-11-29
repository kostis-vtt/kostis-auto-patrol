// Behaviour: patrolling NPCs keep watch. On the active GM's client, every few hundred milliseconds each patroller
// looks for player characters inside its view cone and range, with a real line of sight through walls. Then it
// reacts (stop and stare, chase, raise the alarm), and once the intruder has been out of sight for a while it walks
// back to its route (around walls) and carries on. Patrols hold still while there is combat on the scene, and while
// the game is paused (they carry on when it resumes).
//
// Patrols are watched on the scene the active GM is viewing and on every scene a player is viewing. The viewed
// scene uses the canvas (its sight test, its map for scans). Elsewhere there is no canvas: sight is tested against
// the scene's wall documents (sight.js), routes run on the floor its last scan kept with the scene and on its walls
// and doors as they are now, and tokens are where the animator's playback puts them. A scene that was never scanned
// still has its patrols walked and watched: an NPC there stops and stares instead of chasing, and walks back along
// its own route. Scenes nobody is on are left alone (their walks are tidied up when someone is back), and what was
// held in memory for them goes.
//
// Walks (a chase, a look at an alarm, the way back) are temporary animator animations, two per NPC at most: the
// one it is walking stays as it is while the other is rewritten for the next stretch (a chase re-routes every
// second or so), so the NPC never jumps.

import {ANIMATOR_ID, DEL, FLAGS_ONLY, FLAG_HELD, FLAG_PAUSED, FLAG_TEMP, HUB_ID, MODULE_ID, NO_HISTORY, RELAY_PATROLS,
  REPLACE} from "./const.js";
import {Patroller} from "./patroller.js";
import {Scanner, levelDoc, movementWalls} from "./scanner.js";
import {Sight} from "./sight.js";
import {centerOf, loadPose, poseOf} from "./pose.js";
import {segmentsIntersect} from "./nav.js";

const kaa = () => (game.modules.get(ANIMATOR_ID)?.active ? game.modules.get(ANIMATOR_ID).api : null);
const setting = k => game.settings.get(MODULE_ID, k);
const now = () => Date.now();

/** The level a token stands on (v14 scene levels), or null. */
export const levelOf = doc => doc?._source?.level ?? doc?.level ?? null;

/**
 * The level whose elevation range holds an elevation, for a token without a level of its own on a scene with
 * levels (null when none does, or the scene has none).
 */
export function levelAt(scene, elevation) {
  for ( const l of scene?.levels ?? [] ) {
    const e = l?.elevation;
    if ( Number.isFinite(e?.bottom) && Number.isFinite(e?.top) && (elevation >= e.bottom) && (elevation < e.top) ) return l.id;
  }
  return null;
}

/** The level a token sees on: its own, else the one its elevation is in. */
const sightLevel = doc => levelOf(doc) ?? levelAt(doc.parent, Number(doc.elevation) || 0);

/** Is a token on a level (tokens and scans without a level go with every level)? */
export function onLevel(doc, levelId) {
  const level = levelOf(doc);
  return !levelId || !level || (level === levelId);
}

/** The direction a token looks, in radians (token art faces down at rotation 0). */
export function lookDirection(doc) {
  return Math.toRadians((doc.rotation ?? 0) + 90);
}

/**
 * Can `watcher` see `target`? Range in squares, cone in degrees, plus a sight-blocking line test.
 * @param {object} w          {x, y, dir} watcher centre and look direction (radians)
 * @param {{x:number,y:number}} t
 * @param {object} o          {range (px), cone (deg), blocked: (a, b) => boolean}
 */
export function canSee(w, t, {range, cone, blocked}) {
  const dx = t.x - w.x;
  const dy = t.y - w.y;
  const d = Math.hypot(dx, dy);
  if ( d > range ) return false;
  if ( cone < 360 ) {
    const diff = Math.abs(Math.atan2(Math.sin(Math.atan2(dy, dx) - w.dir), Math.cos(Math.atan2(dy, dx) - w.dir)));
    if ( Math.toDegrees(diff) > (cone / 2) ) return false;
  }
  return !blocked(w, t);
}

/** The NPCs held for a pause on a scene (the flag is {[tokenId]: true}; an array in earlier builds). */
export function heldOf(scene) {
  const held = scene?.getFlag?.(MODULE_ID, FLAG_HELD);
  if ( Array.isArray(held) ) return new Set(held);
  if ( held && (typeof held === "object") ) return new Set(Object.keys(held).filter(k => held[k]));
  return new Set();
}

/** The smallest turn between two rotations (degrees). */
const turnBetween = (a, b) => Math.abs(((((a - b) % 360) + 540) % 360) - 180);

/** Chases look for a way no further than this many navigation cells (a lost intruder isn't searched for forever). */
const CHASE_SEARCH = 25000;

/** Is a combat running on this scene? */
export function combatOn(scene) {
  return !!game.combats?.some(c => c.started && (c.scene ? (c.scene.id === scene.id)
    : c.combatants?.some(cb => cb.sceneId === scene.id)));
}

export class Behaviour {
  static #timer = null;

  /**
   * tokenId → {mode, since, lastSeen, intruder, temps, temp, walking, patrol, sceneId, chasedTo, routed, deferred, goal}
   * `temps` are its walk animations, `temp` the one it was last sent on; `deferred` marks a walk waiting for the
   * game to resume.
   */
  static state = new Map();

  /** Tokens being handled right now (a tick, a walk home): never two things at once for one NPC. */
  static #busy = new Set();

  /** NPCs to walk back to their routes once they are free (asked while they were busy): tokenId → sceneId. */
  static #homeQueue = new Map();

  /** When each NPC last turned to look at someone (turning is a token update: not many a second). */
  static #faced = new Map();

  /** Scenes being paused for or resumed after combat. */
  static #combatBusy = new Set();

  /** NPCs that could not find their way back (told once). */
  static #lostTold = new Set();

  /** When the game was paused (the time an NPC stays alert doesn't run meanwhile). */
  static #pausedAt = null;

  /** The scene the canvas shows (a level switch keeps everything). */
  static #sceneId = null;

  /** The scenes watched at the last tick (by id). */
  static #watched = new Set();

  static start() {
    if ( this.#timer ) return;
    // (Where walking NPCs are on scenes off the canvas)
    loadPose().catch(() => null);
    this.#timer = setInterval(() => this.tick().catch(err => console.error(`${MODULE_ID} | behaviour`, err)), 300);
  }

  static stop() {
    clearInterval(this.#timer);
    this.#timer = null;
  }

  /** A new scene: nothing carries over (temporary walks left behind are cleaned by sweep()). */
  static reset() {
    this.state.clear();
    this.#lostTold.clear();
    this.#homeQueue.clear();
    this.#faced.clear();
  }

  /**
   * The scans walks are being routed on right now (NPCs chasing, looking or walking back), as Scanner keys: they are
   * never let go to make room for another level's scan.
   */
  static scansInUse() {
    const out = [];
    for ( const [id, st] of this.state ) {
      if ( !st || (st.mode === "patrol") ) continue;
      const doc = game.scenes?.get?.(st.sceneId)?.tokens?.get(id);
      if ( doc ) out.push(Scanner.keyOf(st.sceneId, levelOf(doc)));
    }
    return out;
  }

  /**
   * The scenes whose patrols are watched: the one the canvas shows (the active GM's, also while it is being drawn:
   * a level switch keeps everything going), and every scene a player is viewing.
   * @param {Scene|null} [viewed]   The scene on the canvas
   */
  static watchedScenes(viewed=(globalThis.canvas?.scene ?? null)) {
    const out = new Map();
    if ( viewed ) out.set(viewed.id, viewed);
    for ( const u of game.users ?? [] ) {
      if ( !u?.active || u.isGM || !u.viewedScene ) continue;
      const scene = game.scenes?.get?.(u.viewedScene);
      if ( scene && !out.has(scene.id) ) out.set(scene.id, scene);
    }
    return [...out.values()];
  }

  /** Is a scene watched (as of the last tick)? */
  static watching(scene) {
    return !!scene && ((scene === globalThis.canvas?.scene) || this.#watched.has(scene.id));
  }

  /**
   * Nobody is on some scenes any more: what was held for them goes (their NPCs finish the walk they are on, and the
   * walks are tidied up when someone is back), with the floors and walls kept in memory for them.
   * @param {Set<string>} ids   The scenes still watched
   */
  static #letGo(ids) {
    for ( const [id, st] of [...this.state] ) {
      if ( st?.sceneId && ids.has(st.sceneId) ) continue;
      this.state.delete(id);
      this.#lostTold.delete(id);
      this.#homeQueue.delete(id);
      this.#faced.delete(id);
    }
    Scanner.keepOnly(ids);
    Sight.keepOnly(ids);
  }

  /** The canvas was drawn: another level of the same scene keeps every walk going, and so do scenes players are on. */
  static canvasReady(scene) {
    if ( (scene?.id ?? null) === this.#sceneId ) return;
    this.#sceneId = scene?.id ?? null;
    this.#letGo(new Set(this.watchedScenes(scene ?? null).map(s => s.id)));
  }

  /**
   * Does a wall block the line of sight between two points (with their elevations)? Tested with the walls of the
   * watcher's own level: on the viewed scene with v14's sight test (it uses the viewed level's walls unless it is
   * given one), on other scenes with their wall documents.
   * @param {Scene} scene
   * @param {{x:number, y:number, elevation:number}} a
   * @param {{x:number, y:number, elevation:number}} b
   * @param {string|null} levelId
   */
  static #blocked(scene, a, b, levelId) {
    if ( (scene !== globalThis.canvas?.scene) || !canvas.ready ) return Sight.blocked(scene, a, b, levelDoc(scene, levelId));
    const backend = CONFIG.Canvas.polygonBackends?.sight;
    if ( !backend?.testCollision ) return false;
    const config = {type: "sight", mode: "any"};
    const level = levelId ? (scene.levels?.get?.(levelId) ?? null) : null;
    if ( level ) config.level = level;
    return backend.testCollision({x: a.x, y: a.y, elevation: a.elevation}, {x: b.x, y: b.y, elevation: b.elevation}, config);
  }

  /** The nearest player character this NPC can see (on its own level), or null. */
  static spot(doc, patrol, intruders) {
    const scene = doc.parent;
    const grid = scene.dimensions.size;
    const pose = poseOf(doc);
    const w = {x: pose.x, y: pose.y, dir: lookDirection(pose), elevation: Number(doc.elevation) || 0};
    const level = sightLevel(doc);
    let best = null;
    let bd = Infinity;
    for ( const t of intruders ) {
      const tl = sightLevel(t);
      if ( level && tl && (tl !== level) ) continue;
      const center = centerOf(t);
      const tc = {x: center.x, y: center.y, elevation: Number(t.elevation) || 0};
      if ( !canSee(w, tc, {range: patrol.range * grid, cone: patrol.cone, blocked: (a, b) => this.#blocked(scene, a, b, level)}) ) continue;
      const d = Math.hypot(tc.x - w.x, tc.y - w.y);
      if ( d < bd ) {
        bd = d;
        best = {doc: t, at: tc, distance: d};
      }
    }
    return best;
  }

  /** One round of watching, on every scene watched (active GM). */
  static async tick() {
    if ( !game.users.activeGM?.isSelf ) return;
    const scenes = this.watchedScenes();
    const ids = new Set(scenes.map(s => s.id));
    const arrived = scenes.filter(s => !this.#watched.has(s.id));
    if ( arrived.length || (ids.size !== this.#watched.size) ) {
      this.#watched = ids;
      this.#letGo(ids);
      // Someone is on a scene off the canvas: walks left there are tidied up and routes checked (the viewed scene
      // has that done when it is drawn)
      for ( const scene of arrived ) if ( scene !== globalThis.canvas?.scene ) await this.#arrive(scene);
    }
    for ( const scene of scenes ) {
      // (The canvas is being drawn: its scene waits until it is ready)
      if ( (scene === globalThis.canvas?.scene) && !canvas.ready ) continue;
      await this.#tickScene(scene);
    }
  }

  /**
   * Someone is on a scene off the canvas: walks a reload or an earlier visit left behind are tidied up, and its
   * patrols are routed around any door closed meanwhile (on the floor its last scan kept).
   */
  static async #arrive(scene) {
    if ( !Patroller.hasActive(scene) ) return;
    try {
      await this.sweep(scene);
      for ( const level of Patroller.levels(scene) ) {
        const r = await Scanner.ensure(scene, level);
        if ( r ) await Patroller.replan(scene, r);
      }
    } catch(err) {
      console.error(`${MODULE_ID} | ${scene.name ?? scene.id}`, err);
    }
  }

  /** One round of watching on a scene. */
  static async #tickScene(scene) {
    const all = Patroller.list(scene);
    // A scene without patrols has nothing to hold for combat (and nothing is written to it)
    if ( !all.length && !Array.isArray(scene.getFlag(MODULE_ID, FLAG_PAUSED)) ) return;
    if ( await this.#combat(scene) ) return;
    if ( game.paused ) return;
    const watching = setting("watch");
    const patrols = all.filter(p => p.exists && Patroller.isActive(p, scene));
    if ( !patrols.length ) return;
    // Player characters (not the particles a player controls: those have the shared particle actor)
    const intruders = watching
      ? scene.tokens.filter(t => t.actor?.hasPlayerOwner && !t.hidden && !t.getFlag("kostis-particle-effects", "particle"))
      : [];
    for ( const p of patrols ) {
      const looks = watching && (p.response !== "ignore");
      for ( const id of p.tokens ) {
        if ( this.#busy.has(id) ) continue;
        const doc = scene.tokens.get(id);
        if ( !doc ) continue;
        // Asked to walk back while it was busy: now it does
        if ( this.#homeQueue.get(id) === scene.id ) {
          this.#homeQueue.delete(id);
          await this.sendHome(doc, p);
          continue;
        }
        const st = this.state.get(id) ?? {mode: "patrol"};
        // Not watching: only NPCs on their way somewhere need looking after
        if ( !looks && (st.mode === "patrol") ) continue;
        const seen = looks && intruders.length ? this.spot(doc, p, intruders) : null;
        this.#busy.add(id);
        try {
          await this.#step(doc, p, st, seen);
        } finally {
          this.#busy.delete(id);
        }
        // A sighting paused the game: everyone else waits too
        if ( game.paused ) return;
      }
    }
  }

  static async #step(doc, p, st, seen) {
    const t = now();
    switch ( st.mode ) {
      case "patrol":
        if ( seen ) await this.react(doc, p, seen);
        break;
      case "investigate":
        // Came to look and found someone: react as this patrol does
        if ( seen ) await this.react(doc, p, seen);
        else if ( st.deferred ) await this.#investigate(doc, p, st);
        else if ( t - (st.lastSeen ?? st.since) > setting("alertSeconds") * 1000 ) await this.#returnToRoute(doc, p, st);
        break;
      case "alert":
      case "chase":
        if ( seen ) {
          st.lastSeen = t;
          st.intruder = seen.doc.id;
          if ( (st.mode === "chase") && (t - (st.routed ?? 0) > 1500) ) {
            const moved = !st.chasedTo || (Math.hypot(seen.at.x - st.chasedTo.x, seen.at.y - st.chasedTo.y) > doc.parent.dimensions.size * 1.5);
            // (No way there, or no floor to route on: it keeps an eye on them)
            if ( moved && (await this.#chase(doc, p, seen.at, st) === false) && !st.walking ) await this.#face(doc, seen.at, {throttle: true});
          } else if ( st.mode === "alert" ) await this.#face(doc, seen.at, {throttle: true});
        } else if ( t - (st.lastSeen ?? st.since) > setting("alertSeconds") * 1000 ) {
          await this.#returnToRoute(doc, p, st);
        }
        break;
      case "return":
        if ( seen ) await this.react(doc, p, seen);
        // The walk back waited for the game to resume
        else if ( st.deferred ) await this.#returnToRoute(doc, p, st);
        // Back on the route once the walk back has finished
        else if ( st.walking && !doc.getFlag(ANIMATOR_ID, "playback") ) await this.#resume(doc, p, st);
        break;
      case "lost":
        // No way back (a door closed behind it?): try again now and then
        if ( seen ) await this.react(doc, p, seen);
        else if ( t - st.since > 5000 ) await this.#returnToRoute(doc, p, st);
        break;
    }
  }

  /** Spotted someone. */
  static async react(doc, p, seen) {
    const api = kaa();
    if ( !api ) return;
    const prev = this.state.get(doc.id);
    const chase = p.response === "chase";
    const st = {mode: chase ? "chase" : "alert", since: now(), lastSeen: now(), intruder: seen.doc.id,
      patrol: p.animId, sceneId: doc.parent.id};
    // A chase goes on with the walks it had (rewritten for the chase); otherwise the walk it was on is over
    if ( chase && prev?.temps?.length ) Object.assign(st, {temps: prev.temps, temp: prev.temp});
    else await this.#cleanupTemp(prev);
    this.state.set(doc.id, st);
    this.#exclaim(doc, "!");
    if ( setting("whisper") ) {
      ChatMessage.create({
        content: game.i18n.format("KAP.Chat.Spotted", {npc: doc.name, pc: seen.doc.name}),
        whisper: game.users.filter(u => u.isGM).map(u => u.id),
        speaker: {alias: game.i18n.localize("KAP.Chat.Speaker")}
      });
    }
    if ( setting("pauseOnSpot") && !game.paused ) game.togglePause(true, {broadcast: true});
    // While the game is paused the NPC only turns to look (the chase starts when it resumes)
    const chasing = chase && !game.paused;
    if ( !chasing ) await api.stop([doc.id], {mode: "here", scene: doc.parent});
    if ( this.state.get(doc.id) !== st ) return;
    if ( chasing ) {
      // (No way there, or a scene never scanned: it stops and stares instead)
      if ( !await this.#chase(doc, p, seen.at, st) && (this.state.get(doc.id) === st) ) {
        await api.stop([doc.id], {mode: "here", scene: doc.parent});
        await this.#face(doc, seen.at);
      }
    } else await this.#face(doc, seen.at);
    if ( p.response === "alarm" ) await this.#alarm(doc, seen.at);
  }

  /** Nearby patrollers (on the same level) come to have a look. */
  static async #alarm(caller, at) {
    const scene = caller.parent;
    const grid = scene.dimensions.size;
    const radius = setting("alarmRadius") * grid;
    const level = levelOf(caller);
    for ( const p of Patroller.list(scene) ) {
      if ( !Patroller.isActive(p, scene) ) continue;
      for ( const id of p.tokens ) {
        if ( (id === caller.id) || this.#busy.has(id) ) continue;
        const doc = scene.tokens.get(id);
        const st = this.state.get(id);
        if ( !doc || (st && (st.mode !== "patrol")) || !onLevel(doc, level) ) continue;
        const c = centerOf(doc);
        if ( Math.hypot(c.x - at.x, c.y - at.y) > radius ) continue;
        this.#busy.add(id);
        try {
          const s = {mode: "investigate", since: now(), lastSeen: now(), patrol: p.animId, sceneId: scene.id, goal: {x: at.x, y: at.y}};
          this.state.set(id, s);
          await kaa()?.stop([id], {mode: "here", scene});
          this.#exclaim(doc, "?");
          await this.#investigate(doc, p, s);
        } finally {
          this.#busy.delete(id);
        }
      }
    }
  }

  static async #investigate(doc, p, st) {
    if ( !st.goal ) return;
    const started = await this.#walk(doc, p, st.goal, st, {speed: 1.5, stopShort: 1.5, label: "KAP.Temp.Investigate"});
    // (No way there, or no floor to route on: it looks that way)
    if ( (started === false) && (this.state.get(doc.id) === st) ) await this.#face(doc, st.goal);
  }

  /** @returns {Promise<boolean|null>}  As #walk */
  static async #chase(doc, p, at, st) {
    st.chasedTo = {x: at.x, y: at.y};
    st.routed = now();
    const started = await this.#walk(doc, p, at, st, {speed: setting("chaseSpeed"), stopShort: 1, label: "KAP.Temp.Chase"});
    // Waiting for the game to resume: the chase sets off then
    if ( started === null ) Object.assign(st, {chasedTo: null, routed: 0});
    return started;
  }

  /**
   * Walk along a navigable route to a point (a temporary animation).
   * @returns {Promise<boolean|null>}  Whether the walk started (null: it waits for the game to resume)
   */
  static async #walk(doc, p, to, st, {speed=1, stopShort=0, label}) {
    const api = kaa();
    if ( !api ) return false;
    if ( game.paused ) {
      st.deferred = true;
      return null;
    }
    st.deferred = false;
    const scene = doc.parent;
    const scan = await Scanner.forToken(doc);
    // (Stopped, removed or handled otherwise while the map was being scanned)
    if ( !scan || (this.state.get(doc.id) !== st) ) return false;
    const nav = scan.nav;
    const from = centerOf(doc);
    // (A chase searches a limited area: an intruder far away is given up on rather than searched for at length)
    const pts = nav.route(from, to, st.mode === "chase" ? {maxNodes: CHASE_SEARCH} : {});
    if ( !pts?.length ) return false;
    // Routes run between cell centres: start where the NPC stands and end on the target where the line is clear
    nav.joinEnds(pts, from, to);
    if ( pts.length < 2 ) return false;
    // Stop a little short of the target
    if ( stopShort > 0 ) {
      const grid = scene.dimensions.size;
      let cut = stopShort * grid;
      while ( (pts.length > 1) && cut > 0 ) {
        const a = pts.at(-2);
        const b = pts.at(-1);
        const L = Math.hypot(b.x - a.x, b.y - a.y);
        if ( L > cut ) {
          pts[pts.length - 1] = {x: b.x - (((b.x - a.x) / L) * cut), y: b.y - (((b.y - a.y) / L) * cut)};
          cut = 0;
        } else {
          pts.pop();
          cut -= L;
        }
      }
      if ( pts.length < 2 ) return false;
    }
    return this.#walkPath(doc, p, st, pts, {speed, label});
  }

  /**
   * Walk along points (a temporary animation).
   * @returns {Promise<boolean>}  Whether the walk started
   */
  static async #walkPath(doc, p, st, pts, {speed=1, label}) {
    const api = kaa();
    if ( !api ) return false;
    const scene = doc.parent;
    const base = api.getAnimation(p.animId, scene)?.motion.speed ?? 1;
    const data = {
      name: `${game.i18n.localize(label)}: ${doc.name}`,
      color: "#ff5d6c",
      tokens: [doc.id],
      steps: [{shape: {type: "path", closed: false, nodes: pts.map((q, i) => ({x: q.x, y: q.y, smooth: (i && (i < pts.length - 1)) ? 0.35 : 0}))}}],
      motion: {speed: base * speed, speedUnit: "grid", loop: "none", easeIn: 150, easeOut: 300, anchor: "absolute", finish: "stay"},
      facing: {mode: "path", smoothing: 0.3 * scene.dimensions.size}
    };
    const anim = await this.#walkAnimation(doc, st, data);
    if ( !anim ) return false;
    if ( this.state.get(doc.id) !== st ) {
      await this.#deleteWalk(scene, anim.id);
      return false;
    }
    await api.play(anim.id, [doc.id], {scene});
    st.temp = anim.id;
    // Stopped or removed meanwhile: that walk is over before it began
    if ( this.state.get(doc.id) !== st ) {
      await this.#deleteWalk(scene, anim.id);
      return false;
    }
    // Paused while it was being set going: it waits for the game to resume
    if ( game.paused ) await this.hold(scene, [doc.id]);
    st.walking = true;
    return true;
  }

  /**
   * The animation for an NPC's next walk: the one of its two walks it isn't walking now, rewritten in place (one
   * scene update), or a new one (remembered on the scene in the same update, so a reload can't leave it behind).
   */
  static async #walkAnimation(doc, st, data) {
    const api = kaa();
    const scene = doc.parent;
    st.temps = (st.temps ?? []).filter(id => api.getAnimation(id, scene));
    const walking = doc.getFlag(ANIMATOR_ID, "playback")?.anim;
    const spare = st.temps.find(id => id !== walking);
    if ( spare ) {
      return api.updateAnimation(spare, a => Object.assign(a, data, {id: spare}), {scene, undo: false});
    }
    const id = foundry.utils.randomID(16);
    const flags = {[MODULE_ID]: {[FLAG_TEMP]: {[id]: doc.id}}};
    st.temps.push(id);
    const anim = await api.createAnimation({...data, id}, {scene, sceneFlags: flags});
    if ( !anim ) {
      st.temps = st.temps.filter(t => t !== id);
      return null;
    }
    // (An animator older than 1.6 writes the animation on its own)
    if ( (this.state.get(doc.id) === st) && !scene.getFlag(MODULE_ID, FLAG_TEMP)?.[anim.id] ) await scene.update({flags}, FLAGS_ONLY);
    return anim;
  }

  /**
   * The way back to the start of a patrol's own route, along that route (it never crosses a wall), for a scene with
   * no floor to route on. From where the NPC stands to the nearest point of the route it can walk to straight, then
   * along the route whichever way is shorter. Null when the route is out of reach.
   */
  static #alongRoute(doc, anim) {
    const scene = doc.parent;
    const nodes = [];
    for ( const st of anim?.steps ?? [] ) {
      const s = st.shape;
      for ( const q of (s?.type === "path" ? (s.nodes ?? []) : [s]) ) {
        if ( !Number.isFinite(q?.x) || !Number.isFinite(q?.y) ) continue;
        const last = nodes.at(-1);
        if ( !last || (Math.hypot(last.x - q.x, last.y - q.y) > 0.5) ) nodes.push({x: q.x, y: q.y});
      }
    }
    if ( !nodes.length ) return null;
    const from = centerOf(doc);
    const walls = movementWalls(scene, levelDoc(scene, levelOf(doc)));
    const clear = q => !walls.some(w => segmentsIntersect(from.x, from.y, q.x, q.y, w[0], w[1], w[2], w[3]));
    const reach = scene.dimensions.size * 3;
    let k = -1;
    let bd = Infinity;
    nodes.forEach((q, i) => {
      const d = Math.hypot(q.x - from.x, q.y - from.y);
      if ( (d < bd) && (d <= reach) && clear(q) ) {
        bd = d;
        k = i;
      }
    });
    if ( k < 0 ) return null;
    const length = list => list.reduce((sum, q, i) => (i ? sum + Math.hypot(q.x - list[i - 1].x, q.y - list[i - 1].y) : 0), 0);
    // (A route is a closed tour: its end is its start, so going on ahead gets there too)
    const ahead = nodes.slice(k);
    const back = nodes.slice(0, k + 1).reverse();
    const closed = Math.hypot(nodes.at(-1).x - nodes[0].x, nodes.at(-1).y - nodes[0].y) < 1;
    const way = closed && (nodes.length > 1) && (length(ahead) < length(back)) ? ahead : back;
    const pts = [{x: from.x, y: from.y}, ...way];
    if ( (pts.length > 1) && (Math.hypot(pts[1].x - from.x, pts[1].y - from.y) < 0.5) ) pts.splice(1, 1);
    return pts.length > 1 ? pts : null;
  }

  /** Lost them: walk back to the start of the route. */
  static async #returnToRoute(doc, p, st) {
    const api = kaa();
    const anim = api?.getAnimation(p.animId, doc.parent);
    if ( !anim ) {
      await this.#cleanupTemp(st);
      this.state.delete(doc.id);
      return;
    }
    const home = Patroller.routeStart(anim);
    st.mode = "return";
    st.since = now();
    st.walking = false;
    if ( !home ) return;
    if ( game.paused ) {
      st.deferred = true;
      return;
    }
    const c = centerOf(doc);
    if ( Math.hypot(c.x - home.x, c.y - home.y) < 2 ) {
      st.deferred = false;
      await api.stop([doc.id], {mode: "here", scene: doc.parent});
      st.walking = true;
      return;
    }
    // The walk back takes over from whatever it was doing (no stop first: one update fewer). Without a floor to
    // route on (a scene never scanned) it goes back along its own route.
    const scan = await Scanner.forToken(doc);
    if ( this.state.get(doc.id) !== st ) return;
    st.deferred = false;
    const along = scan ? null : this.#alongRoute(doc, anim);
    const started = scan ? await this.#walk(doc, p, home, st, {speed: 1, stopShort: 0, label: "KAP.Temp.Return"})
      : (along ? await this.#walkPath(doc, p, st, along, {speed: 1, label: "KAP.Temp.Return"}) : false);
    if ( started ) {
      this.#lostTold.delete(doc.id);
      return;
    }
    if ( (started === null) || (this.state.get(doc.id) !== st) ) return;
    // No way back: stay put (never cut through walls) and tell the GM once
    await api.stop([doc.id], {mode: "here", scene: doc.parent});
    st.mode = "lost";
    st.since = now();
    if ( !this.#lostTold.has(doc.id) ) {
      this.#lostTold.add(doc.id);
      const why = scan ? "KAP.Warn.NoWayBack" : "KAP.Warn.NoWayBackNoScan";
      ui.notifications.warn(game.i18n.format(why, {name: doc.name, scene: doc.parent.name ?? ""}));
    }
  }

  /**
   * Walk an NPC back to the start of its route (around walls), then let it carry on patrolling.
   * Used when patrols start while NPCs are elsewhere, and after combat. An NPC busy right now (being looked after
   * this moment) walks back as soon as it is free.
   * @returns {Promise<boolean>}  Whether it set off now (false: it will, once free)
   */
  static async sendHome(doc, p) {
    if ( this.#busy.has(doc.id) ) {
      this.#homeQueue.set(doc.id, doc.parent.id);
      return false;
    }
    this.#homeQueue.delete(doc.id);
    this.#busy.add(doc.id);
    try {
      await this.#cleanupTemp(this.state.get(doc.id));
      const st = {mode: "return", since: now(), lastSeen: 0, patrol: p.animId, sceneId: doc.parent.id};
      this.state.set(doc.id, st);
      await this.#returnToRoute(doc, p, st);
    } finally {
      this.#busy.delete(doc.id);
    }
    return true;
  }

  /** Back on the route: carry on patrolling. */
  static async #resume(doc, p, st) {
    await this.#cleanupTemp(st);
    if ( this.state.get(doc.id) !== st ) return;
    this.state.delete(doc.id);
    await kaa()?.play(p.animId, [doc.id], {scene: doc.parent});
    if ( game.paused ) await this.hold(doc.parent, [doc.id]);
  }

  /**
   * Forget NPCs (their patrol was stopped or removed): any walk they were on is deleted. The active GM looks after
   * patrol NPCs, so another GM asks it to forget them too.
   */
  static async forget(tokenIds) {
    for ( const id of tokenIds ) {
      const st = this.state.get(id);
      this.state.delete(id);
      this.#lostTold.delete(id);
      this.#homeQueue.delete(id);
      this.#faced.delete(id);
      await this.#cleanupTemp(st);
    }
    const relay = game.users.activeGM?.isSelf ? null : game.modules.get(HUB_ID)?.api?.relay;
    if ( tokenIds.length && game.users.activeGM && (typeof relay?.call === "function") ) {
      await relay.call(RELAY_PATROLS, {action: "forget", tokenIds: [...tokenIds]});
    }
  }

  static async #cleanupTemp(st) {
    const ids = [...new Set([...(st?.temps ?? []), st?.temp].filter(Boolean))];
    if ( !ids.length ) return;
    st.temps = [];
    st.temp = null;
    st.walking = false;
    const scene = game.scenes.get(st.sceneId) ?? canvas.scene;
    for ( const id of ids ) await this.#deleteWalk(scene, id);
  }

  /** Delete a walk animation and its record on the scene (in one update). */
  static async #deleteWalk(scene, id) {
    const api = kaa();
    const flags = {[MODULE_ID]: {[FLAG_TEMP]: {[id]: DEL()}}};
    if ( api?.getAnimation(id, scene) ) await api.deleteAnimation(id, {scene, sceneFlags: flags});
    if ( scene?.getFlag(MODULE_ID, FLAG_TEMP)?.[id] ) await scene.update({flags}, FLAGS_ONLY);
  }

  /**
   * Temporary walks left on a scene by a reload, a scene change or everyone leaving it: delete them, and send their
   * NPCs (if their patrol is on) back to their routes.
   */
  static async sweep(scene=canvas.scene) {
    if ( !scene || !game.users.activeGM?.isSelf ) return;
    const temps = scene.getFlag(MODULE_ID, FLAG_TEMP) ?? {};
    const live = new Set([...this.state.values()].flatMap(s => [...(s.temps ?? []), s.temp]).filter(Boolean));
    const stale = Object.entries(temps).filter(([animId]) => !live.has(animId));
    if ( !stale.length ) return;
    const api = kaa();
    const tokens = [...new Set(stale.map(([, tokenId]) => tokenId))].filter(id => scene.tokens.has(id));
    if ( api && tokens.length ) await api.stop(tokens, {mode: "here", scene});
    for ( const [animId] of stale ) if ( api?.getAnimation(animId, scene) ) await api.deleteAnimation(animId, {scene});
    await scene.update({flags: {[MODULE_ID]: {[FLAG_TEMP]: Object.fromEntries(stale.map(([id]) => [id, DEL()]))}}}, FLAGS_ONLY);
    // (Nobody is there: they walk home when someone is)
    if ( !this.watching(scene) ) return;
    for ( const id of tokens ) {
      const p = Patroller.of(id, scene);
      const doc = scene.tokens.get(id);
      if ( p?.exists && doc && Patroller.isActive(p, scene) ) await this.sendHome(doc, p);
    }
  }

  /**
   * Turn to face a point (outside Ctrl+Z: the GM didn't do it). Each turn is a token update every client gets, so
   * while it keeps watching someone (`throttle`) it turns at most once a second, and only for a turn of 15° or more.
   */
  static async #face(doc, at, {throttle=false}={}) {
    const c = centerOf(doc);
    const deg = Math.toDegrees(Math.atan2(at.y - c.y, at.x - c.x)) - 90;
    const rotation = ((deg % 360) + 360) % 360;
    const turn = turnBetween(rotation, doc.rotation ?? 0);
    if ( turn <= 2 ) return;
    const last = this.#faced.get(doc.id) ?? 0;
    if ( throttle && ((turn < 15) || (now() - last < 1000)) ) return;
    this.#faced.set(doc.id, now());
    await doc.update({rotation}, {animate: true, [NO_HISTORY]: true});
  }

  /** A floating "!" above the NPC (GM only). */
  static #exclaim(doc, text) {
    const obj = doc.object;
    if ( !obj || !canvas.interface?.createScrollingText ) return;
    canvas.interface.createScrollingText(obj.center, text, {
      anchor: CONST.TEXT_ANCHOR_POINTS.TOP, fontSize: 52, fill: text === "!" ? "#ff3b3b" : "#ffd23b",
      stroke: 0x000000, strokeThickness: 5, jitter: 0, duration: 1600
    });
  }

  /* -------------------------------------------- */
  /*  Pause                                       */
  /* -------------------------------------------- */

  /** Pausing, holding and letting go run one after another: a quick pause and resume can't cross each other. */
  static #pauseQueue = Promise.resolve();

  static #queued(fn) {
    const run = this.#pauseQueue.then(fn);
    this.#pauseQueue = run.catch(err => console.error(`${MODULE_ID} | pause`, err));
    return run;
  }

  /**
   * The game was paused or resumed (active GM). Paused: every patrol NPC that is walking stops where it is (its
   * animator playback pauses). Resumed: those NPCs, and only those, carry on; alert NPCs had no time running out.
   * @param {boolean} paused
   */
  static onPause(paused) {
    if ( !game.users.activeGM?.isSelf ) return Promise.resolve();
    return this.#queued(async () => {
      if ( paused ) {
        this.#pausedAt ??= now();
        for ( const scene of game.scenes ) {
          const ids = Patroller.list(scene).flatMap(p => p.tokens).filter(id => {
            const pb = scene.tokens.get(id)?.getFlag(ANIMATOR_ID, "playback");
            return pb && !pb.paused;
          });
          if ( ids.length ) await this.#hold(scene, ids);
        }
        return;
      }
      if ( this.#pausedAt !== null ) {
        const d = now() - this.#pausedAt;
        for ( const st of this.state.values() ) {
          for ( const k of ["since", "lastSeen", "routed"] ) if ( st[k] ) st[k] += d;
        }
      }
      this.#pausedAt = null;
      for ( const scene of game.scenes ) await this.#release(scene);
    });
  }

  /**
   * Hold patrol NPCs while the game is paused (their playback pauses), remembered on the scene so they carry on
   * when it resumes, even after a reload. Resumed in the meantime: they carry on straight away.
   * @param {Scene} scene
   * @param {string[]} ids    Token ids
   */
  static hold(scene, ids) {
    return this.#queued(async () => {
      await this.#hold(scene, ids);
      if ( !game.paused ) await this.#release(scene);
    });
  }

  static async #hold(scene, ids) {
    const api = kaa();
    if ( !api || !ids?.length ) return;
    await api.pause(ids, {scene});
    const held = heldOf(scene);
    const fresh = ids.filter(id => !held.has(id));
    if ( !fresh.length ) return;
    // Each id is a key of its own: holds made at the same moment (another client, another scene) add up
    const legacy = Array.isArray(scene.getFlag(MODULE_ID, FLAG_HELD));
    const flag = legacy ? REPLACE(Object.fromEntries([...held, ...fresh].map(id => [id, true])))
      : Object.fromEntries(fresh.map(id => [id, true]));
    await scene.update({flags: {[MODULE_ID]: {[FLAG_HELD]: flag}}}, FLAGS_ONLY);
  }

  /** Let the NPCs held for a pause carry on (the ones still paused where they were left). */
  static release(scene) {
    return this.#queued(() => this.#release(scene));
  }

  /** Let the NPCs held for a pause carry on, on every scene. */
  static releaseAll() {
    return this.#queued(async () => {
      for ( const scene of game.scenes ) await this.#release(scene);
    });
  }

  static async #release(scene) {
    if ( !scene?.getFlag?.(MODULE_ID, FLAG_HELD) ) return;
    const held = [...heldOf(scene)];
    await scene.update({flags: {[MODULE_ID]: {[FLAG_HELD]: DEL()}}}, FLAGS_ONLY);
    const ids = held.filter(id => scene.tokens.get(id)?.getFlag(ANIMATOR_ID, "playback")?.paused);
    if ( ids.length ) await kaa()?.resume(ids, {scene});
  }

  /* -------------------------------------------- */
  /*  Combat                                      */
  /* -------------------------------------------- */

  /**
   * Hold patrols while the scene is in combat, and let them carry on afterwards. Checked every tick (combat can be
   * started by any GM, on any client) and remembered on the scene (survives reloads and scene changes).
   * @returns {Promise<boolean>}  Whether the scene is in combat (no watching)
   */
  static async #combat(scene) {
    if ( this.#combatBusy.has(scene.id) ) return true;
    const fighting = setting("pauseInCombat") && combatOn(scene);
    // An empty list still means "held for combat" (nothing was running)
    const paused = scene.getFlag(MODULE_ID, FLAG_PAUSED);
    if ( fighting === Array.isArray(paused) ) return fighting;
    // Nothing to hold on a scene without patrols
    if ( fighting && !Patroller.list(scene).length ) return true;
    this.#combatBusy.add(scene.id);
    try {
      if ( fighting ) await this.#pauseForCombat(scene);
      else await this.#resumeAfterCombat(scene, paused);
    } catch(err) {
      console.error(`${MODULE_ID} | combat`, err);
    } finally {
      this.#combatBusy.delete(scene.id);
    }
    return fighting;
  }

  static async #pauseForCombat(scene) {
    const api = kaa();
    // The patrols that were on (and NPCs on their way back to one) carry on after the fight
    const running = Patroller.list(scene).filter(p => p.exists && Patroller.isActive(p, scene)).map(p => p.animId);
    await scene.update({flags: {[MODULE_ID]: {[FLAG_PAUSED]: running}}}, FLAGS_ONLY);
    const tokens = Patroller.list(scene).flatMap(p => p.tokens).filter(id => scene.tokens.has(id));
    // (The NPCs of this scene: other scenes carry on)
    await this.forget([...this.state].filter(([id, st]) => (st?.sceneId === scene.id) || tokens.includes(id)).map(([id]) => id));
    if ( api && tokens.length ) await api.stop(tokens, {mode: "here", scene});
  }

  static async #resumeAfterCombat(scene, paused) {
    await scene.update({flags: {[MODULE_ID]: {[FLAG_PAUSED]: DEL()}}}, FLAGS_ONLY);
    const ids = (Array.isArray(paused) ? paused : []).filter(id => id && Patroller.list(scene).some(p => (p.animId === id) && p.exists && (p.active !== false)));
    // Everyone walks back to their route (around walls) before carrying on
    if ( ids.length ) await Patroller.start(ids, {walkHome: true, scene});
  }
}

// The scans NPCs are walking on are kept in memory (not let go for another level's)
Scanner.inUse = () => Behaviour.scansInUse();
