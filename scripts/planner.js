// The Patrol Planner: scan the map, check and fix what it found, create walls, generate patrols and set how NPCs
// react. Shows its findings on the map while open. Its text comes from lang/en.json (KAP.Planner…): the context
// gives localization keys, the template localizes them.

import {ANIMATOR_ID, FLAG_PATROLS, HUB_ID, MODULE_ID, MODULE_TITLE, RESPONSES} from "./const.js";
import {Scanner, movementWalls} from "./scanner.js";
import {Patroller} from "./patroller.js";
import {STRATEGIES} from "./patrols.js";
import {Overlay} from "./overlay.js";
import {Hints} from "./hints.js";
import {createWalls, generatedWalls, removeGeneratedWalls} from "./walls.js";
import {TAB_SECTIONS, hasManual, openManual} from "./manual.js";

const {ApplicationV2, HandlebarsApplicationMixin, DialogV2} = foundry.applications.api;
const hub = () => game.modules.get(HUB_ID)?.api;

const SCAN_FIELDS = {
  samples: {label: "KAP.Planner.Map.Samples", min: 6, max: 16, step: 1},
  sensitivity: {label: "KAP.Planner.Map.Sensitivity", min: 0, max: 1, step: 0.05},
  darkness: {label: "KAP.Planner.Map.Darkness", min: 0.05, max: 0.5, step: 0.01},
  edgeCut: {label: "KAP.Planner.Map.EdgeCut", min: 0.3, max: 1, step: 0.05},
  minIsland: {label: "KAP.Planner.Map.MinIsland", min: 0, max: 10, step: 0.5}
};
const SETTINGS = ["watch", "alertSeconds", "chaseSpeed", "alarmRadius", "whisper", "pauseOnSpot", "pauseInCombat"];

export class PatrolPlanner extends HandlebarsApplicationMixin(ApplicationV2) {

  static #instance = null;

  static DEFAULT_OPTIONS = {
    id: "kap-planner",
    // Always dark (its colours are made for it), whatever the interface theme, as the family's tool guide is
    classes: ["kfp-app", "kap-planner", "themed", "theme-dark"],
    window: {title: MODULE_TITLE, icon: "fa-solid fa-person-military-pointing", resizable: true},
    position: {width: 560, height: 760},
    actions: {
      switchTab: PatrolPlanner.#onTab,
      scan: PatrolPlanner.#onScan,
      paintFloor: PatrolPlanner.#onPaintFloor,
      paintWall: PatrolPlanner.#onPaintWall,
      eraseHints: PatrolPlanner.#onEraseHints,
      undo: PatrolPlanner.#onUndo,
      manual: PatrolPlanner.#onManual,
      clearHints: PatrolPlanner.#onClearHints,
      createWalls: PatrolPlanner.#onCreateWalls,
      removeWalls: PatrolPlanner.#onRemoveWalls,
      generateAll: PatrolPlanner.#onGenerateAll,
      generateSelected: PatrolPlanner.#onGenerateSelected,
      startAll: PatrolPlanner.#onStart,
      stopAll: PatrolPlanner.#onStop,
      removeAll: PatrolPlanner.#onRemoveAll,
      removePatrol: PatrolPlanner.#onRemovePatrol,
      panTo: PatrolPlanner.#onPanTo
    }
  };

  static PARTS = {
    main: {template: `modules/${MODULE_ID}/templates/planner.hbs`, scrollable: [".kap-scroll"]}
  };

  /** Open the planner (GM only: players aren't offered it). */
  static open({tab}={}) {
    if ( !game.user?.isGM ) return null;
    this.#instance ??= new this();
    if ( tab ) this.#instance.#tab = tab;
    this.#instance.render({force: true});
    this.#instance.bringToFront?.();
    return this.#instance;
  }

  /**
   * Close the planner while you work on the map (painting hints): the whole map is free. The same planner, with
   * what you chose in it, opens again from the brush's guide (Planner) or the controls.
   */
  static closeForMapWork() {
    const app = this.#instance;
    if ( app?.rendered ) Promise.resolve(app.close({mapWork: true})).catch(() => null);
  }

  static get instance() {
    return this.#instance;
  }

  /** Redraw the open planner soon (many changes in a row make one redraw). */
  static refresh() {
    this.#instance?.requestRender();
  }

  #renderTimer = null;

  /** Redraw shortly (changes often come in bursts: a patrol starting, walls being created). */
  requestRender() {
    if ( !this.rendered ) return;
    clearTimeout(this.#renderTimer);
    this.#renderTimer = setTimeout(() => {
      if ( this.rendered ) this.render();
    }, 120);
  }

  /** A dropdown is open (a redraw would snap it shut): redraws wait until it closes. */
  #selectOpen = false;

  #redrawWaiting = false;

  /** @override */
  render(options, _options) {
    const force = (options === true) || options?.force;
    if ( this.rendered && !force && this.#selectOpen ) {
      this.#redrawWaiting = true;
      return Promise.resolve(this);
    }
    return super.render(options, _options);
  }

  /** Never redraw under an open dropdown: the redraw waits until a choice is made or the dropdown is left. */
  #guardChoices(element) {
    element.addEventListener("pointerdown", event => {
      if ( event.target?.closest?.("select") ) this.#selectOpen = true;
    }, true);
    const closed = () => {
      this.#selectOpen = false;
      if ( !this.#redrawWaiting ) return;
      this.#redrawWaiting = false;
      this.requestRender();
    };
    element.addEventListener("change", event => {
      if ( event.target?.tagName === "SELECT" ) closed();
    }, true);
    element.addEventListener("focusout", event => {
      if ( event.target?.tagName === "SELECT" ) closed();
    }, true);
  }

  #tab = "scan";

  #busy = false;

  /** Patrol choices made in the list before generating. */
  #choices = {};

  #defaults = {strategy: "auto", speed: 1, response: "alert", range: 8, cone: 140, squad: 1.6, hostile: true, neutral: false, friendly: false};

  /* -------------------------------------------- */

  /** @override */
  async _prepareContext(_options) {
    const scene = canvas.scene;
    const r = Scanner.current;
    const color = hub()?.math?.color;
    const ctx = {
      tab: this.#tab,
      tabs: [
        {key: "scan", label: "KAP.Planner.Tabs.Map", icon: "fa-solid fa-map", active: this.#tab === "scan"},
        {key: "patrols", label: "KAP.Planner.Tabs.Patrols", icon: "fa-solid fa-route", active: this.#tab === "patrols"},
        {key: "behaviour", label: "KAP.Planner.Tabs.Behaviour", icon: "fa-solid fa-eye", active: this.#tab === "behaviour"}
      ],
      busy: this.#busy,
      undo: hub()?.history.peek()?.label ?? null,
      // The Guide button opens the guide at this tab's section (a hub older than the guide has none)
      manual: hasManual(),
      scene: !!scene,
      animator: !!game.modules.get(ANIMATOR_ID)?.active,
      overlay: Overlay.show
    };
    if ( !scene ) return ctx;

    // Map tab (rooms are worked out only when it is shown)
    ctx.scanned = !!r;
    ctx.scanFields = Object.entries(SCAN_FIELDS).map(([key, f]) => ({key, ...f, value: Scanner.options[key]}));
    ctx.includeEdges = Scanner.options.includeEdges;
    const hints = Hints.get(scene);
    ctx.hints = hints.floor.length + hints.wall.length;
    ctx.generated = generatedWalls(scene).length;
    ctx.existing = movementWalls(scene).length;
    ctx.createCount = "";
    if ( r && (this.#tab === "scan") ) {
      ctx.stats = {
        floor: Math.round(r.vision.floorShare * 100),
        proposed: r.proposed.length,
        rooms: r.rooms.rooms.length,
        doorways: r.rooms.doorways.length,
        size: `${r.vision.W}×${r.vision.H}`
      };
      ctx.createCount = r.proposed.length;
      ctx.clusters = r.vision.clusters
        .filter(c => c.share > 0.002)
        .sort((a, b) => b.share - a.share)
        .map(c => ({swatch: color ? color.rgbToHex(color.oklabToRgb([c.L, c.a, c.b])) : "#888", floor: c.floor, reason: c.reason,
          share: Math.round(c.share * 100)}));
    }

    // Patrols tab
    const d = this.#defaults;
    const dispositions = [d.hostile && CONST.TOKEN_DISPOSITIONS.HOSTILE, d.neutral && CONST.TOKEN_DISPOSITIONS.NEUTRAL,
      d.friendly && CONST.TOKEN_DISPOSITIONS.FRIENDLY].filter(v => v !== false);
    const patrols = Patroller.list(scene);
    const inPatrol = new Map();
    for ( const p of patrols ) for ( const id of p.tokens ) inPatrol.set(id, p);
    const npcs = [...new Set([...Patroller.candidates(scene, {dispositions}), ...patrols.flatMap(p => p.tokens.map(id => scene.tokens.get(id)).filter(Boolean))])];
    const strategyOptions = (value, withNone) => [
      ...(withNone ? [{value: "none", label: "KAP.Planner.Patrols.NoPatrol", selected: value === "none"}] : []),
      ...Object.entries(STRATEGIES).map(([k, s]) => ({value: k, label: s.label, selected: k === value}))
    ];
    ctx.defaults = d;
    ctx.defaultStrategies = strategyOptions(d.strategy, false);
    ctx.responses = Object.entries(RESPONSES).map(([k, v]) => ({value: k, label: v.label, selected: k === d.response}));
    ctx.npcs = npcs.map(t => {
      const p = inPatrol.get(t.id);
      const disposition = {[-1]: "hostile", 0: "neutral", 1: "friendly"}[t.disposition] ?? "secret";
      return {
        id: t.id, name: t.name, img: t.texture.src,
        disposition, dispositionLabel: `KAP.Disposition.${disposition}`,
        patrol: p ? STRATEGIES[p.strategy]?.label ?? p.strategy : null,
        playing: !!t.getFlag(ANIMATOR_ID, "playback"),
        choices: strategyOptions(this.#choices[t.id] ?? (p ? p.strategy : "auto"), true)
      };
    });
    ctx.patrols = patrols.map(p => ({
      ...p,
      label: STRATEGIES[p.strategy]?.label ?? p.strategy,
      icon: STRATEGIES[p.strategy]?.icon ?? "fa-solid fa-route",
      color: STRATEGIES[p.strategy]?.color ?? "#fff",
      count: p.tokens.length,
      responses: Object.entries(RESPONSES).map(([k, v]) => ({value: k, label: v.label, selected: k === p.response}))
    }));
    ctx.hasPatrols = patrols.length > 0;

    // Behaviour tab
    ctx.settings = Object.fromEntries(SETTINGS.map(k => [k, game.settings.get(MODULE_ID, k)]));
    ctx.isGM = game.user.isGM;
    if ( this.#tab === "behaviour" ) {
      const names = PatrolPlanner.needsScan();
      ctx.needsScan = names.length ? (game.i18n.getListFormatter?.().format(names) ?? names.join(", ")) : "";
    }
    return ctx;
  }

  /**
   * Scenes (and levels) with patrols that are on but no scan to route them on away from the canvas: never scanned,
   * or their map changed since. Opening each once scans it.
   * @returns {string[]}  Their names
   */
  static needsScan() {
    const out = [];
    for ( const scene of game.scenes ?? [] ) {
      if ( !Patroller.hasActive(scene) ) continue;
      const levels = new Set(Patroller.levels(scene));
      const named = (scene.levels?.size ?? 0) > 1;
      for ( const level of levels ) {
        if ( Scanner.floorState(scene, level) === "ok" ) continue;
        const name = named && level ? scene.levels.get(level)?.name : null;
        out.push(name ? `${scene.name} (${name})` : scene.name);
      }
    }
    return [...new Set(out)];
  }

  /** @override */
  async _onFirstRender(context, options) {
    await super._onFirstRender(context, options);
    this.element.addEventListener("change", event => this.#onChange(event));
    this.element.addEventListener("input", event => {
      const out = event.target.closest(".kfp-range")?.querySelector("output");
      if ( out ) out.textContent = event.target.value;
    });
    this.#guardChoices(this.element);
    Overlay.planning = true;
    Overlay.draw();
  }

  /** @override */
  _onClose(options) {
    super._onClose(options);
    clearTimeout(this.#renderTimer);
    // (A brush in use keeps the map overlay)
    Overlay.planning = false;
    Overlay.draw();
    // Closed for map work: the same planner opens again (the patrol choices made in it are kept)
    if ( options?.mapWork ) return;
    PatrolPlanner.#instance = null;
  }

  async #onChange(event) {
    const el = event.target;
    const name = el.name;
    if ( !name ) return;
    const value = el.type === "checkbox" ? el.checked : (el.type === "range" || el.type === "number" ? Number(el.value) : el.value);
    if ( name.startsWith("scan.") ) {
      Scanner.options[name.slice(5)] = value;
      // (Not scanned with yet: another GM's scan won't put other values in its place)
      Scanner.optionsEdited = true;
      return;
    }
    if ( name.startsWith("overlay.") ) {
      Overlay.show[name.slice(8)] = value;
      Overlay.draw();
      return;
    }
    if ( name.startsWith("default.") ) {
      this.#defaults[name.slice(8)] = value;
      if ( ["hostile", "neutral", "friendly"].includes(name.slice(8)) ) this.render();
      return;
    }
    if ( name.startsWith("choice.") ) {
      this.#choices[name.slice(7)] = value;
      return;
    }
    if ( name.startsWith("patrol.") ) {
      const [, animId, key] = name.split(".");
      await Patroller.configure(animId, {[key]: value});
      return;
    }
    if ( name.startsWith("setting.") ) {
      await game.settings.set(MODULE_ID, name.slice(8), value);
    }
  }

  async #run(fn) {
    if ( this.#busy ) return;
    this.#busy = true;
    this.render();
    try {
      await fn();
    } catch(err) {
      console.error(`${MODULE_ID} |`, err);
      ui.notifications.error(err.message);
    } finally {
      this.#busy = false;
      this.render();
      Overlay.draw();
    }
  }

  /* -------------------------------------------- */
  /*  Actions                                     */
  /* -------------------------------------------- */

  static #onTab(_event, target) {
    this.#tab = target.dataset.tab;
    this.render();
  }

  static #onScan() {
    return this.#run(async () => {
      const r = await Scanner.scan();
      if ( r ) ui.notifications.info(game.i18n.format("KAP.Info.Scanned", {floor: Math.round(r.vision.floorShare * 100), walls: r.proposed.length, rooms: r.rooms.rooms.length}));
    });
  }

  static #onPaintFloor() {
    hub()?.activateTool("kapFloor");
    PatrolPlanner.closeForMapWork();
  }

  static #onPaintWall() {
    hub()?.activateTool("kapWall");
    PatrolPlanner.closeForMapWork();
  }

  static #onEraseHints() {
    hub()?.activateTool("kapErase");
    PatrolPlanner.closeForMapWork();
  }

  static async #onUndo() {
    await hub()?.history.undo();
    Scanner.current && Overlay.draw();
    this.render();
  }

  /** The guide, at the section that explains the tab in front. */
  static #onManual() {
    openManual(TAB_SECTIONS[this.#tab] ?? "planner");
  }

  static async #onClearHints() {
    await Hints.clear();
    Overlay.draw();
    this.render();
  }

  static #onCreateWalls() {
    return this.#run(async () => {
      const r = Scanner.current;
      if ( !r?.proposed.length ) return;
      const created = await createWalls(r.proposed, {sight: true});
      Scanner.refreshNav();
      ui.notifications.info(game.i18n.format("KAP.Info.WallsCreated", {count: created.length}));
    });
  }

  static #onRemoveWalls() {
    return this.#run(async () => {
      const n = await removeGeneratedWalls();
      if ( Scanner.current ) await Scanner.scan();
      ui.notifications.info(game.i18n.format("KAP.Info.WallsRemoved", {count: n}));
    });
  }

  #generateOptions() {
    const d = this.#defaults;
    const perToken = {};
    for ( const [id, v] of Object.entries(this.#choices) ) if ( v !== "none" ) perToken[id] = v;
    return {strategy: d.strategy, perToken, speed: d.speed, response: d.response, range: d.range, cone: d.cone, squad: d.squad};
  }

  static #onGenerateAll() {
    return this.#run(async () => {
      const ctx = await this._prepareContext({});
      const ids = ctx.npcs.filter(n => (this.#choices[n.id] ?? "auto") !== "none").map(n => n.id);
      const docs = ids.map(id => canvas.scene.tokens.get(id)).filter(Boolean);
      if ( !docs.length ) return ui.notifications.warn("KAP.Warn.NoNPCs", {localize: true});
      const made = await Patroller.generate(docs, this.#generateOptions());
      ui.notifications.info(game.i18n.format("KAP.Info.Generated", {count: made.length}));
    });
  }

  static #onGenerateSelected() {
    return this.#run(async () => {
      // The hub remembers the selection: switching to the Flying Paths controls makes Foundry release it
      const selected = game.modules.get(HUB_ID)?.api?.selection?.tokens() ?? canvas.tokens.controlled;
      const docs = selected.map(t => t.document);
      if ( !docs.length ) return ui.notifications.warn("KAP.Warn.SelectTokens", {localize: true});
      const made = await Patroller.generate(docs, this.#generateOptions());
      ui.notifications.info(game.i18n.format("KAP.Info.Generated", {count: made.length}));
    });
  }

  static #onStart() {
    return this.#run(() => Patroller.start());
  }

  static #onStop() {
    return this.#run(() => Patroller.stop());
  }

  static async #onRemoveAll() {
    const ok = await DialogV2.confirm({window: {title: "KAP.Planner.Patrols.RemoveAllTitle"},
      content: `<p>${game.i18n.localize("KAP.Planner.Patrols.RemoveAllConfirm")}</p>`});
    if ( ok ) await this.#run(() => Patroller.remove());
  }

  static #onRemovePatrol(_event, target) {
    const animId = target.closest("[data-anim]").dataset.anim;
    const p = Patroller.list().find(x => x.animId === animId);
    if ( p ) return this.#run(() => Patroller.remove(p.tokens));
  }

  static #onPanTo(_event, target) {
    const t = canvas.tokens.get(target.closest("[data-token]").dataset.token);
    if ( !t ) return;
    t.control({releaseOthers: true});
    canvas.animatePan({x: t.center.x, y: t.center.y, duration: 300});
  }
}

export {FLAG_PATROLS};
