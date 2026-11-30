// Kostis's Auto-Patrol System — entry point. Part of the Kostis's Flying Paths family (requires the hub and the
// animator).

import {ANIMATOR_ID, FLAG_FLOOR, FLAG_GENERATED, FLAG_HINTS, FLAG_PATROLS, FLAG_SCAN, HUB_ID, MODULE_ID, RELAY_PATROLS} from "./const.js";
import {Scanner} from "./scanner.js";
import {Patroller} from "./patroller.js";
import {Behaviour} from "./behaviour.js";
import {Overlay} from "./overlay.js";
import {Hints} from "./hints.js";
import {PatrolPlanner} from "./planner.js";
import {createWalls, removeGeneratedWalls} from "./walls.js";
import {STRATEGIES} from "./patrols.js";
import {Sight} from "./sight.js";
import {CHAPTER, manualAt} from "./manual.js";

const kfp = () => game.modules.get(HUB_ID)?.api ?? null;

/** Something the map overlay, the planner and the brushes' guide show has changed. */
const redraw = () => {
  Overlay.draw();
  PatrolPlanner.refresh();
  kfp()?.guide?.refresh?.();
};

/** Run something once the browser has a moment (not while the canvas is being drawn). */
const whenIdle = fn => {
  if ( typeof globalThis.requestIdleCallback === "function" ) globalThis.requestIdleCallback(() => fn(), {timeout: 4000});
  else setTimeout(fn, 1500);
};

const api = {
  STRATEGIES,
  openPlanner: options => PatrolPlanner.open(options),
  /** Scan the viewed scene's level. Resolves with {vision, proposed, nav, rooms}. */
  scan: options => Scanner.scan(options),
  get result() {
    return Scanner.current;
  },
  /** Create the walls the last scan proposed. */
  createWalls: async () => {
    const r = await Scanner.ensure();
    const made = await createWalls(r?.proposed ?? []);
    Scanner.refreshNav();
    return made;
  },
  removeGeneratedWalls: () => removeGeneratedWalls(),
  /**
   * Generate patrols for tokens (all hostile NPCs on the scene when none are given).
   * @example KAP.generate(canvas.tokens.controlled, {strategy: "rounds", response: "chase"})
   */
  generate: (tokens, options) => {
    const docs = tokens ? [...tokens].map(t => t.document ?? t) : Patroller.candidates();
    return Patroller.generate(docs, options);
  },
  start: ids => Patroller.start(ids),
  stop: ids => Patroller.stop(ids),
  remove: tokenIds => Patroller.remove(tokenIds),
  patrols: () => Patroller.list(),
  /** A walkable route between two points (needs a scan). */
  route: (from, to) => Scanner.current?.nav.route(from, to) ?? null
};

Hooks.once("init", () => {
  game.modules.get(MODULE_ID).api = api;
  globalThis.KAP = api;
  const reg = (key, type, def, extra={}) => game.settings.register(MODULE_ID, key, {
    name: `KAP.Settings.${key}.Name`, hint: `KAP.Settings.${key}.Hint`, scope: "world", config: true, type, default: def, ...extra
  });
  reg("watch", Boolean, true);
  reg("alertSeconds", Number, 12, {range: {min: 2, max: 120, step: 1}});
  reg("chaseSpeed", Number, 1.8, {range: {min: 1, max: 5, step: 0.1}});
  reg("alarmRadius", Number, 12, {range: {min: 1, max: 60, step: 1}});
  reg("whisper", Boolean, true);
  reg("pauseOnSpot", Boolean, false);
  reg("pauseInCombat", Boolean, true);
  game.keybindings.register(MODULE_ID, "openPlanner", {
    name: "KAP.Keybindings.OpenPlanner", editable: [], restricted: true,
    onDown: () => {
      PatrolPlanner.open();
      return true;
    }
  });
  foundry.applications.handlebars.loadTemplates([`modules/${MODULE_ID}/templates/planner.hbs`]);
});

/* -------------------------------------------- */
/*  Hint brushes                                */
/* -------------------------------------------- */

/** The hint brushes in the family's map controls. */
const BRUSHES = {
  kapFloor: {kind: "floor", order: 31, section: "Floor", title: "KAP.Tools.Floor", icon: "fa-solid fa-paintbrush"},
  kapWall: {kind: "wall", order: 32, section: "Wall", title: "KAP.Tools.Wall", icon: "fa-solid fa-paint-roller"},
  kapErase: {kind: "erase", order: 33, section: "Erase", title: "KAP.Tools.Erase", icon: "fa-solid fa-eraser"}
};

/** A scan started from a brush's guide. */
let scanning = false;

async function scanAgain() {
  if ( scanning ) return;
  scanning = true;
  kfp()?.guide?.refresh?.();
  try {
    const r = await Scanner.scan();
    if ( r ) ui.notifications.info(game.i18n.format("KAP.Info.Scanned", {floor: Math.round(r.vision.floorShare * 100), walls: r.proposed.length, rooms: r.rooms.rooms.length}));
  } catch(err) {
    console.error(`${MODULE_ID} |`, err);
    ui.notifications.error(err.message);
  } finally {
    scanning = false;
    redraw();
  }
}

/** What a brush's guide shows (and its hover card in the scene controls). */
function brushHelp(name) {
  const b = BRUSHES[name];
  const loc = k => game.i18n.localize(`KAP.Guide.${k}`);
  const hints = Hints.get();
  const count = hints.floor.length + hints.wall.length;
  const step = kfp()?.history?.peek?.();
  const toggle = key => ({checked: !!Overlay.show[key], onChange: on => {
    Overlay.show[key] = on;
    redraw();
  }});
  return {
    title: game.i18n.localize(`KAP.Guide.${b.section}.Title`),
    icon: b.icon,
    intro: loc(`${b.section}.Intro`),
    status: scanning ? loc("Scanning") : game.i18n.format("KAP.Guide.Status", {floor: hints.floor.length, wall: hints.wall.length}),
    lines: [
      {how: loc("How.Click"), what: loc(`${b.section}.Click`)},
      {how: loc("How.Drag"), what: loc(`${b.section}.Drag`)},
      {how: loc("How.RightClick"), what: loc("RightClick")},
      {how: loc("How.Undo"), what: loc("UndoLine")}
    ],
    actions: [
      {label: loc(Scanner.current ? "ScanAgain" : "Scan"), icon: "fa-solid fa-satellite-dish", primary: true, disabled: scanning,
        hint: loc("ScanHint"), run: scanAgain},
      {label: loc("Undo"), icon: "fa-solid fa-rotate-left", disabled: !step,
        hint: step ? game.i18n.format("KAP.Guide.UndoHint", {label: step.label}) : loc("NothingToUndo"),
        run: async () => {
          await kfp()?.history?.undo?.();
          redraw();
        }},
      {label: loc("Clear"), icon: "fa-solid fa-trash", danger: true, disabled: !count, hint: loc("ClearHint"),
        run: async () => {
          await Hints.clear();
          redraw();
        }},
      {label: loc("Planner"), icon: "fa-solid fa-person-military-pointing", hint: loc("PlannerHint"),
        run: () => PatrolPlanner.open({tab: "scan"})}
    ],
    options: [
      {label: loc("ShowFloor"), hint: loc("ShowFloorHint"), ...toggle("mask")},
      {label: loc("ShowWalls"), hint: loc("ShowWallsHint"), ...toggle("walls")},
      {label: loc("ShowRoutes"), hint: loc("ShowRoutesHint"), ...toggle("routes")}
    ]
  };
}

Hooks.once("kostisFlyingPaths.register", hub => {
  // This module's chapter of the family's guide (a hub older than the guide has none)
  hub.manual?.register?.(CHAPTER);
  hub.registerSubmodule({
    id: MODULE_ID,
    open: () => PatrolPlanner.open(),
    // The planner is for the GM: players aren't offered it
    canOpen: () => game.user.isGM,
    // (Labels are read when the launcher is drawn: in the language in use then)
    actions: [
      {get label() {
        return game.i18n.localize("KAP.Launcher.Scan");
      }, icon: "fa-solid fa-satellite-dish", visible: () => game.user.isGM, run: async () => {
        PatrolPlanner.open({tab: "scan"});
      }},
      {get label() {
        return game.i18n.localize("KAP.Launcher.Patrols");
      }, icon: "fa-solid fa-route", visible: () => game.user.isGM, run: () => PatrolPlanner.open({tab: "patrols"})}
    ]
  });
  // Another GM's Start, Stop and Remove are carried out by the active GM, who looks after patrol NPCs
  hub.relay?.register?.(RELAY_PATROLS, (request, user) => Patroller.onRelay(request, user));
  const gm = () => game.user.isGM;
  hub.registerTool({
    name: "kapPlanner", submodule: MODULE_ID, order: 30, button: true, visible: gm,
    title: "KAP.Tools.Planner", icon: "fa-solid fa-person-military-pointing", manual: manualAt("planner"),
    onChange: () => PatrolPlanner.open()
  });
  for ( const [name, b] of Object.entries(BRUSHES) ) {
    hub.registerTool({
      name, submodule: MODULE_ID, order: b.order, visible: gm, title: b.title, icon: b.icon,
      help: () => brushHelp(name),
      // (The ? of the brush's guide opens the guide here)
      manual: manualAt("hints"),
      canvas: {
        ...Hints.brush(b.kind, redraw, (points, kind, radius) => Overlay.stroke(points, kind, radius)),
        // The map overlay shows while a brush is in use (or the planner is open)
        activate: () => {
          Overlay.brush = true;
          // The planner steps aside while you paint (the guide's Planner button opens it again)
          PatrolPlanner.closeForMapWork();
          Overlay.draw();
        },
        deactivate: () => {
          Overlay.brush = false;
          Overlay.stroke(null);
          Overlay.draw();
        }
      }
    });
  }
});

/* -------------------------------------------- */
/*  Lifecycle                                   */
/* -------------------------------------------- */

/** Was this client the active GM the last time that was checked (it then looks after patrol NPCs)? */
let wasActiveGM = false;

/**
 * This client has just become the active GM (at load, or when the GM before it left): tidy up the walks left behind
 * on the viewed scene and let go of NPCs held for a pause that ended meanwhile.
 * @param {object} [options]
 * @param {boolean} [options.sweep=true]   (At load the canvas has just been drawn and swept already)
 */
function takeOver({sweep=true}={}) {
  if ( sweep && canvas?.scene ) Behaviour.sweep().catch(err => console.error(`${MODULE_ID} | sweep`, err));
  if ( !game.paused ) Behaviour.releaseAll().catch(err => console.error(`${MODULE_ID} | pause`, err));
}

Hooks.once("ready", () => {
  if ( !game.modules.get(HUB_ID)?.active ) ui.notifications.error("KAP.Error.NoHub", {localize: true, permanent: true});
  if ( !game.modules.get(ANIMATOR_ID)?.active ) ui.notifications.warn("KAP.Error.NoAnimator", {localize: true});
  Behaviour.start();
  wasActiveGM = !!game.users.activeGM?.isSelf;
  // NPCs held for a pause that ended while no GM was here (once: the canvas was drawn and swept just before)
  if ( wasActiveGM ) takeOver({sweep: false});
});

// The active GM changes when a GM joins or leaves: the one it is now takes over (only when that changed)
Hooks.on("userConnected", () => {
  const now = !!game.users.activeGM?.isSelf;
  const became = now && !wasActiveGM;
  wasActiveGM = now;
  if ( became && game.ready ) takeOver();
});

Hooks.on("canvasReady", () => {
  const scene = canvas.scene;
  // A new scene starts afresh; another level of the same scene keeps chases and walks back going
  Behaviour.canvasReady(scene);
  Scanner.loadOptions(scene);
  Overlay.planning = !!PatrolPlanner.instance?.rendered;
  Overlay.draw();
  PatrolPlanner.refresh();
  if ( !scene || !game.users.activeGM?.isSelf ) return;
  // Walks interrupted by a reload or a scene change
  Behaviour.sweep().catch(err => console.error(`${MODULE_ID} | sweep`, err));
  // Patrols here: scan the map once the browser has a moment, so routes are ready when a door closes or someone is
  // spotted (and any door closed meanwhile is routed around)
  if ( Patroller.hasActive(scene) ) whenIdle(() => prepareRoutes(scene));
});

async function prepareRoutes(scene) {
  if ( (canvas.scene !== scene) || !game.users.activeGM?.isSelf || Scanner.current ) return;
  try {
    const r = await Scanner.ensure();
    if ( !r ) return;
    redraw();
    await Patroller.replan(scene, r);
  } catch(err) {
    console.error(`${MODULE_ID} | scanning for routes`, err);
  }
}

Hooks.on("canvasTearDown", () => Overlay.dispose());

// The game paused or resumed: patrol NPCs hold still meanwhile (active GM)
Hooks.on("pauseGame", paused => {
  Behaviour.onPause(!!paused).catch(err => console.error(`${MODULE_ID} | pause`, err));
});

// Walls changed: navigation must know (patrols route around every movement wall, and a door that closes on a route
// sends that patrol around it), on the viewed scene and on scenes players are on. Many walls change at once when
// they are generated: handle them together. Changes that don't touch movement (a wall's sight or light, a sight-only
// wall) are left alone, and walls the particle module keeps moving with its particles (obstacles, effect walls)
// rebuild navigation at most once a second.

/** Scenes whose walls changed since navigation was last rebuilt. */
const navPending = new Set();

const navChanged = foundry.utils.debounce(async () => {
  const ids = [...navPending];
  navPending.clear();
  for ( const id of ids ) {
    const scene = game.scenes?.get?.(id);
    if ( scene ) await rebuildNav(scene);
  }
}, 250);

/** Rebuild a scene's navigation and re-route the patrols a wall change got in the way of. */
async function rebuildNav(scene) {
  let scans = Scanner.ofScene(scene);
  if ( scans.length ) for ( const r of scans ) Scanner.refreshNav(r);
  else {
    // Nothing in memory yet: the active GM scans the viewed scene, or loads the floor kept with a scene players are
    // on, when patrols there need their routes checked
    if ( !game.users.activeGM?.isSelf || !Patroller.hasActive(scene) ) return;
    if ( scene === canvas.scene ) {
      const r = await Scanner.ensure();
      scans = r ? [r] : [];
    } else if ( Behaviour.watching(scene) ) {
      scans = (await Promise.all(Patroller.levels(scene).map(level => Scanner.ensure(scene, level)))).filter(Boolean);
    }
  }
  if ( scene === canvas.scene ) redraw();
  for ( const r of scans ) {
    try {
      await Patroller.replan(scene, r);
    } catch(err) {
      console.error(`${MODULE_ID} | re-routing patrols`, err);
    }
  }
}

/** Wall fields that change where you can walk. */
const MOVEMENT_FIELDS = ["c", "move", "door", "ds", "levels"];

/** Does a wall block movement (when shut)? */
const blocksMovement = doc => (doc?.move ?? 0) !== (CONST.WALL_MOVEMENT_TYPES?.NONE ?? 0);

/** A wall the particle module keeps in step with its particles (they can move every few moments). */
const isParticleWall = doc => {
  const f = doc?.flags?.["kostis-particle-effects"];
  return !!(f?.obstacle || f?.effectWall);
};

/** Navigation rebuilds for particle walls: at most one a second. */
const PARTICLE_GAP = 1000;
let particleTimer = null;
let particleLast = 0;
function particleWallsChanged(scene) {
  navPending.add(scene.id);
  if ( particleTimer ) return;
  const wait = Math.max(0, PARTICLE_GAP - (Date.now() - particleLast));
  particleTimer = setTimeout(() => {
    particleTimer = null;
    particleLast = Date.now();
    navChanged();
  }, wait);
}

/** Wall fields that change what can be seen through it. */
const SIGHT_FIELDS = ["c", "sight", "dir", "door", "ds", "threshold", "levels"];

/** A wall was created, changed or deleted: do line of sight and navigation need to know? */
function wallsChanged(doc, changed) {
  const scene = doc.parent;
  if ( !scene ) return;
  // (Sight off the canvas is read off the wall documents again)
  if ( !changed || SIGHT_FIELDS.some(k => k in changed) ) Sight.invalidate(scene.id);
  // Navigation is only kept for the viewed scene and scenes with scans in memory or players on them
  if ( (scene !== canvas.scene) && !Scanner.ofScene(scene).length && !Behaviour.watching(scene) ) return;
  if ( changed ) {
    if ( !MOVEMENT_FIELDS.some(k => k in changed) ) return;
    // (A sight-only wall that stays one: nothing to walk around)
    if ( !("move" in changed) && !blocksMovement(doc) ) return;
  } else if ( !blocksMovement(doc) ) return;
  if ( isParticleWall(doc) ) particleWallsChanged(scene);
  else {
    navPending.add(scene.id);
    navChanged();
  }
}
Hooks.on("createWall", doc => wallsChanged(doc, null));
Hooks.on("updateWall", (doc, changed) => wallsChanged(doc, changed ?? {}));
Hooks.on("deleteWall", doc => wallsChanged(doc, null));

Hooks.on("updateScene", (scene, changed, _options, userId) => {
  const ours = foundry.utils.hasProperty(changed, `flags.${MODULE_ID}`) ? changed.flags[MODULE_ID] : null;
  if ( !ours ) return;
  // Another GM kept a new floor for some levels (they scanned): it is loaded again when needed
  if ( (FLAG_FLOOR in ours) && (userId !== game.user.id) ) Scanner.floorChanged(scene, Object.keys(ours[FLAG_FLOOR] ?? {}));
  if ( scene !== canvas.scene ) return;
  // Another GM scanned a level with other options: scan it again with those when it's next needed. The planner
  // shows them too, unless its scan settings are being changed right now (not scanned with yet).
  if ( (FLAG_SCAN in ours) && (userId !== game.user.id) ) {
    for ( const level of Object.keys(ours[FLAG_SCAN] ?? {}) ) Scanner.drop(scene, level === "_" ? null : level);
    if ( !Scanner.optionsEdited ) Scanner.loadOptions(scene);
  }
  // (Walks starting and ending, NPCs held for a pause: nothing the planner or the map shows)
  if ( [FLAG_HINTS, FLAG_PATROLS, FLAG_SCAN].some(k => k in ours) ) redraw();
});

// Patrols started or stopped: keep the overlay and planner in step (not for every stretch of a chase)
Hooks.on(`${ANIMATOR_ID}.started`, (scene, anim) => {
  if ( (scene === canvas.scene) && Patroller.list(scene).some(p => p.animId === anim?.id) ) PatrolPlanner.refresh();
});
Hooks.on(`${ANIMATOR_ID}.stopped`, (scene, ids) => {
  if ( (scene === canvas.scene) && (ids ?? []).some(id => !Behaviour.state.has(id)) ) PatrolPlanner.refresh();
});

Hooks.on("kostisFlyingPaths.history", () => {
  PatrolPlanner.refresh();
  kfp()?.guide?.refresh?.();
});

// Combat: Behaviour checks for it on every tick (combat can be started by any GM, on any client)

export {api, FLAG_GENERATED, FLAG_HINTS, FLAG_PATROLS};
