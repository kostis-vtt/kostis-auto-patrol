// Kostis's Auto-Patrol System — entry point. Part of the Kostis's Flying Paths family (requires the hub and the
// animator).

import {ANIMATOR_ID, FLAG_GENERATED, FLAG_HINTS, FLAG_PATROLS, FLAG_SCAN, HUB_ID, MODULE_ID} from "./const.js";
import {Scanner} from "./scanner.js";
import {Patroller} from "./patroller.js";
import {Behaviour} from "./behaviour.js";
import {Overlay} from "./overlay.js";
import {Hints} from "./hints.js";
import {PatrolPlanner} from "./planner.js";
import {createWalls, removeGeneratedWalls} from "./walls.js";
import {STRATEGIES} from "./patrols.js";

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
    name: "KAP.Keybindings.OpenPlanner", editable: [],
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
  hub.registerSubmodule({
    id: MODULE_ID,
    open: () => PatrolPlanner.open(),
    actions: [
      {label: "Scan this map", icon: "fa-solid fa-satellite-dish", visible: () => game.user.isGM, run: async () => {
        PatrolPlanner.open({tab: "scan"});
      }},
      {label: "Patrols", icon: "fa-solid fa-route", visible: () => game.user.isGM, run: () => PatrolPlanner.open({tab: "patrols"})}
    ]
  });
  const gm = () => game.user.isGM;
  hub.registerTool({
    name: "kapPlanner", submodule: MODULE_ID, order: 30, button: true, visible: gm,
    title: "KAP.Tools.Planner", icon: "fa-solid fa-person-military-pointing",
    onChange: () => PatrolPlanner.open()
  });
  for ( const [name, b] of Object.entries(BRUSHES) ) {
    hub.registerTool({
      name, submodule: MODULE_ID, order: b.order, visible: gm, title: b.title, icon: b.icon,
      help: () => brushHelp(name),
      canvas: {
        ...Hints.brush(b.kind, redraw, (points, kind, radius) => Overlay.stroke(points, kind, radius)),
        // The map overlay shows while a brush is in use (or the planner is open)
        activate: () => {
          Overlay.brush = true;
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

Hooks.once("ready", () => {
  if ( !game.modules.get(HUB_ID)?.active ) ui.notifications.error("KAP.Error.NoHub", {localize: true, permanent: true});
  if ( !game.modules.get(ANIMATOR_ID)?.active ) ui.notifications.warn("KAP.Error.NoAnimator", {localize: true});
  Behaviour.start();
  // NPCs held for a pause that ended while this GM was away
  if ( game.users.activeGM?.isSelf && !game.paused ) {
    for ( const scene of game.scenes ) Behaviour.release(scene).catch(err => console.error(`${MODULE_ID} | pause`, err));
  }
});

Hooks.on("canvasReady", () => {
  const scene = canvas.scene;
  // A new scene starts afresh; another level of the same scene keeps chases and walks back going
  Behaviour.canvasReady(scene);
  Scanner.loadOptions(scene);
  Overlay.planning = !!PatrolPlanner.instance;
  Overlay.draw();
  PatrolPlanner.refresh();
  if ( !scene || !game.users.activeGM?.isSelf ) return;
  // Walks interrupted by a reload or a scene change
  Behaviour.sweep().catch(err => console.error(`${MODULE_ID} | sweep`, err));
  if ( !game.paused ) Behaviour.release(scene).catch(err => console.error(`${MODULE_ID} | pause`, err));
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
// sends that patrol around it). Many walls change at once when they are generated: handle them together.
const navChanged = foundry.utils.debounce(async () => {
  const scene = canvas.scene;
  if ( !scene ) return;
  let scans = Scanner.ofScene(scene);
  if ( scans.length ) for ( const r of scans ) Scanner.refreshNav(r);
  else {
    // No scan yet: the active GM scans when patrols need their routes checked
    if ( !game.users.activeGM?.isSelf || !Patroller.hasActive(scene) ) return;
    const r = await Scanner.ensure();
    scans = r ? [r] : [];
  }
  redraw();
  for ( const r of scans ) {
    try {
      await Patroller.replan(scene, r);
    } catch(err) {
      console.error(`${MODULE_ID} | re-routing patrols`, err);
    }
  }
}, 250);
const wallsChanged = doc => {
  if ( doc.parent === canvas.scene ) navChanged();
};
Hooks.on("createWall", wallsChanged);
Hooks.on("updateWall", wallsChanged);
Hooks.on("deleteWall", wallsChanged);

Hooks.on("updateScene", (scene, changed, _options, userId) => {
  if ( scene !== canvas.scene ) return;
  const ours = foundry.utils.hasProperty(changed, `flags.${MODULE_ID}`) ? changed.flags[MODULE_ID] : null;
  if ( !ours ) return;
  // Another GM scanned a level with other options: scan it again with those when it's next needed
  if ( (FLAG_SCAN in ours) && (userId !== game.user.id) ) {
    for ( const level of Object.keys(ours[FLAG_SCAN] ?? {}) ) Scanner.drop(scene, level === "_" ? null : level);
    Scanner.loadOptions(scene);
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
