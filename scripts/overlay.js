// What the planner and the hint brushes show on the map: the floor the scan found, rooms and doorways, proposed
// walls, painted hints (and the stroke being painted) and every patrol's route. Drawn into the hub layer's overlay
// for this module, while the planner is open or a brush is in use.

import {ANIMATOR_ID, FLAG_HINTS, HUB_ID, MODULE_ID} from "./const.js";
import {Scanner} from "./scanner.js";
import {Patroller} from "./patroller.js";
import {STRATEGIES} from "./patrols.js";

const ROOM_COLORS = [[63, 167, 255], [61, 220, 132], [247, 140, 64], [197, 108, 240], [255, 93, 108], [242, 193, 78], [46, 211, 198], [154, 160, 255]];

export class Overlay {
  /** What to draw. */
  static show = {mask: true, rooms: false, walls: true, routes: true, hints: true};

  /** The planner is open. */
  static planning = false;

  /** A hint brush is in use. */
  static brush = false;

  /** Drawn while planning or painting hints. */
  static get enabled() {
    return this.planning || this.brush;
  }

  /** (Setting it says whether the planner is open.) */
  static set enabled(value) {
    this.planning = !!value;
  }

  /** Textures made from the scan, kept while it doesn't change. */
  static #cache = {key: null, mask: null, rooms: null};

  /** The stroke being painted with a brush: {points, kind}. */
  static #stroke = null;

  static #strokeGfx = null;

  static get root() {
    return game.modules.get(HUB_ID)?.api?.layer?.overlay(MODULE_ID) ?? null;
  }

  static clear() {
    const root = this.root;
    if ( root ) for ( const c of root.removeChildren() ) c.destroy({children: true});
    this.#strokeGfx = null;
  }

  /** Let go of the textures made from the scan (the canvas is going away). */
  static dispose() {
    this.clear();
    this.#cache.mask?.destroy(true);
    this.#cache.rooms?.destroy(true);
    this.#cache = {key: null, mask: null, rooms: null};
    this.#stroke = null;
  }

  static draw() {
    const root = this.root;
    if ( !root ) return;
    this.clear();
    if ( !this.enabled || !canvas.ready ) return;
    const r = Scanner.current;
    const scene = canvas.scene;
    const grid = scene.dimensions.size;
    if ( r ) {
      const key = `${r.sceneId}:${r.levelId ?? ""}:${r.at}:${r.rev ?? 0}`;
      if ( this.#cache.key !== key ) {
        this.#cache.mask?.destroy(true);
        this.#cache.rooms?.destroy(true);
        this.#cache = {key, mask: null, rooms: null};
      }
      if ( this.show.mask ) {
        this.#cache.mask ??= this.#maskTexture(r);
        const s = root.addChild(new PIXI.Sprite(this.#cache.mask));
        s.position.set(r.image.sceneX, r.image.sceneY);
        s.width = (r.vision.W / r.image.S) * r.image.grid;
        s.height = (r.vision.H / r.image.S) * r.image.grid;
      }
      if ( this.show.rooms ) {
        // (Rooms are only worked out when they are shown, or patrols are generated)
        this.#cache.rooms ??= this.#roomTexture(r);
        const s = root.addChild(new PIXI.Sprite(this.#cache.rooms));
        s.position.set(r.nav.x, r.nav.y);
        s.width = r.nav.cols * r.nav.cell;
        s.height = r.nav.rows * r.nav.cell;
        const g = root.addChild(new PIXI.Graphics());
        for ( const d of r.rooms.doorways ) {
          g.lineStyle(3, 0x000000, 0.8).beginFill(0xffffff, 0.95).drawCircle(d.point.x, d.point.y, grid * 0.14).endFill();
        }
      }
      if ( this.show.walls && r.proposed.length ) {
        const g = root.addChild(new PIXI.Graphics());
        g.lineStyle({width: Math.max(3, grid * 0.05), color: 0xffe14d, alpha: 0.95, cap: PIXI.LINE_CAP.ROUND});
        for ( const [x0, y0, x1, y1] of r.proposed ) {
          g.moveTo(x0, y0);
          g.lineTo(x1, y1);
        }
        g.lineStyle(0);
        for ( const [x0, y0] of r.proposed ) g.beginFill(0xffe14d, 1).drawCircle(x0, y0, grid * 0.05).endFill();
      }
    }
    if ( this.show.hints || this.brush ) {
      const hints = scene.getFlag(MODULE_ID, FLAG_HINTS) ?? {};
      const g = root.addChild(new PIXI.Graphics());
      for ( const p of hints.floor ?? [] ) this.#floorDot(g, p, grid, 0.75);
      for ( const p of hints.wall ?? [] ) this.#wallDot(g, p, grid, 0.75);
    }
    if ( this.show.routes ) this.#drawRoutes(root, grid);
    this.#drawStroke();
  }

  static #floorDot(g, p, grid, alpha) {
    g.beginFill(0x3ddc84, alpha).drawCircle(p.x, p.y, grid * 0.12).endFill();
  }

  static #wallDot(g, p, grid, alpha) {
    g.beginFill(0xff5d6c, alpha).drawRect(p.x - (grid * 0.11), p.y - (grid * 0.11), grid * 0.22, grid * 0.22).endFill();
  }

  /**
   * Show the stroke being painted with a brush (null: it is done). Drawn on top, without redrawing the rest.
   * @param {{x:number,y:number}[]|null} points
   * @param {"floor"|"wall"|"erase"} [kind]
   * @param {number} [radius]      The eraser's reach, in pixels
   */
  static stroke(points, kind, radius) {
    this.#stroke = points?.length ? {points, kind, radius} : null;
    this.#drawStroke();
  }

  static #drawStroke() {
    if ( this.#strokeGfx && !this.#strokeGfx.destroyed ) {
      this.#strokeGfx.parent?.removeChild?.(this.#strokeGfx);
      this.#strokeGfx.destroy();
    }
    this.#strokeGfx = null;
    const s = this.#stroke;
    const root = this.root;
    if ( !s || !root || !canvas.ready ) return;
    const grid = canvas.scene.dimensions.size;
    const g = this.#strokeGfx = root.addChild(new PIXI.Graphics());
    const color = {floor: 0x3ddc84, wall: 0xff5d6c, erase: 0xffffff}[s.kind] ?? 0xffffff;
    g.lineStyle({width: Math.max(2, grid * 0.03), color, alpha: 0.6});
    s.points.forEach((p, i) => (i ? g.lineTo(p.x, p.y) : g.moveTo(p.x, p.y)));
    g.lineStyle(0);
    for ( const p of s.points ) {
      if ( s.kind === "floor" ) this.#floorDot(g, p, grid, 0.95);
      else if ( s.kind === "wall" ) this.#wallDot(g, p, grid, 0.95);
      else g.lineStyle(2, 0xffffff, 0.8).drawCircle(p.x, p.y, s.radius ?? (grid * 0.45)).lineStyle(0);
    }
  }

  static #maskTexture(r) {
    const {W, H, mask} = r.vision;
    const cv = document.createElement("canvas");
    cv.width = W;
    cv.height = H;
    const ctx = cv.getContext("2d");
    const img = ctx.createImageData(W, H);
    for ( let i = 0, j = 0; i < W * H; i++, j += 4 ) {
      if ( mask[i] ) {
        img.data[j] = 61; img.data[j + 1] = 220; img.data[j + 2] = 132; img.data[j + 3] = 55;
      } else {
        img.data[j] = 255; img.data[j + 1] = 60; img.data[j + 2] = 70; img.data[j + 3] = 95;
      }
    }
    ctx.putImageData(img, 0, 0);
    return PIXI.Texture.from(cv);
  }

  static #roomTexture(r) {
    const {cols, rows} = r.nav;
    const cv = document.createElement("canvas");
    cv.width = cols;
    cv.height = rows;
    const ctx = cv.getContext("2d");
    const img = ctx.createImageData(cols, rows);
    const roomOf = r.rooms.roomOf;
    for ( let i = 0, j = 0; i < cols * rows; i++, j += 4 ) {
      const id = roomOf[i];
      if ( id < 0 ) continue;
      const c = ROOM_COLORS[id % ROOM_COLORS.length];
      img.data[j] = c[0]; img.data[j + 1] = c[1]; img.data[j + 2] = c[2]; img.data[j + 3] = 80;
    }
    ctx.putImageData(img, 0, 0);
    const tex = PIXI.Texture.from(cv);
    tex.baseTexture.scaleMode = PIXI.SCALE_MODES.NEAREST;
    return tex;
  }

  static #drawRoutes(root, grid) {
    const api = game.modules.get(ANIMATOR_ID)?.active ? game.modules.get(ANIMATOR_ID).api : null;
    const build = api?.internals?.buildShape;
    if ( !build ) return;
    const g = root.addChild(new PIXI.Graphics());
    for ( const p of Patroller.list() ) {
      const anim = api.getAnimation(p.animId);
      if ( !anim ) continue;
      const color = Number(foundry.utils.Color.from(STRATEGIES[p.strategy]?.color ?? anim.color));
      for ( const st of anim.steps ) {
        if ( st.shape.type === "point" ) {
          g.lineStyle(3, color, 0.9).drawCircle(st.shape.x, st.shape.y, grid * 0.35);
          continue;
        }
        const lut = build(st.shape).lut;
        // Dashed line along the route
        const dash = grid * 0.18;
        g.lineStyle({width: Math.max(2, grid * 0.04), color, alpha: 0.9});
        for ( let d = 0; d < lut.length; d += dash * 1.8 ) {
          const a = lut.pointAt(d);
          const b = lut.pointAt(Math.min(lut.length, d + dash));
          g.moveTo(a.x, a.y);
          g.lineTo(b.x, b.y);
        }
        if ( st.wait > 0 ) {
          const e = lut.pointAt(lut.length);
          g.lineStyle(0).beginFill(color, 0.9).drawCircle(e.x, e.y, grid * 0.09).endFill();
        }
      }
    }
  }
}
