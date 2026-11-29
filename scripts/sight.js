// Line of sight from the scene's wall documents, for scenes that aren't on the canvas (Foundry only builds the
// polygons and edges it tests sight with for the viewed scene). Each wall is tested as a segment, the way Foundry's
// sight test treats its edge: walls that don't block sight, open doors and walls of other levels are left out;
// one-way walls block only from their blocking side; a limited (terrain) wall blocks when a second one is crossed;
// proximity and distance windows apply their threshold from the watcher's position, as a token's vision does.

import {inLevel} from "./floor.js";

const SENSE = () => ({NONE: 0, LIMITED: 10, NORMAL: 20, PROXIMITY: 30, DISTANCE: 40, ...globalThis.CONST?.EDGE_SENSE_TYPES});

/** Where point p is from the line a→b: as Foundry's orient2dFast (negative: left, positive: right, 0: on it). */
const orient = (ax, ay, bx, by, px, py) => ((ay - py) * (bx - px)) - ((ax - px) * (by - py));

/** Do segments ab and cd cross (touching counts)? */
function crosses(ax, ay, bx, by, cx, cy, dx, dy) {
  const d1 = orient(cx, cy, dx, dy, ax, ay);
  const d2 = orient(cx, cy, dx, dy, bx, by);
  if ( (d1 > 0 && d2 > 0) || (d1 < 0 && d2 < 0) ) return false;
  const d3 = orient(ax, ay, bx, by, cx, cy);
  const d4 = orient(ax, ay, bx, by, dx, dy);
  if ( (d3 > 0 && d4 > 0) || (d3 < 0 && d4 < 0) ) return false;
  // (Collinear: no crossing, as Foundry ignores edges collinear with the origin)
  return !((d1 === 0) && (d2 === 0));
}

/** Distance from a point to a segment. */
function toSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const L2 = (dx * dx) + (dy * dy) || 1;
  const t = Math.max(0, Math.min(1, (((px - ax) * dx) + ((py - ay) * dy)) / L2));
  return Math.hypot(px - (ax + (t * dx)), py - (ay + (t * dy)));
}

export class Sight {
  /** Sight walls per scene and level: sceneId → Map(levelId → walls). */
  static #cache = new Map();

  /** Walls of a scene changed (created, moved, a door opened…): its walls are read again when next needed. */
  static invalidate(sceneId) {
    if ( sceneId ) this.#cache.delete(sceneId);
    else this.#cache.clear();
  }

  /** Forget the walls of scenes not in a list (nobody is watching there). */
  static keepOnly(sceneIds) {
    for ( const id of [...this.#cache.keys()] ) if ( !sceneIds.has(id) ) this.#cache.delete(id);
  }

  /** (For tests: whether a scene's walls are held.) */
  static has(sceneId) {
    return this.#cache.has(sceneId);
  }

  /**
   * The walls that can block sight on a level of a scene, read off the wall documents.
   * @param {Scene} scene
   * @param {Level|string|null} level
   */
  static walls(scene, level) {
    const id = (typeof level === "string" ? level : level?.id) ?? "";
    let byLevel = this.#cache.get(scene.id);
    if ( !byLevel ) this.#cache.set(scene.id, byLevel = new Map());
    let list = byLevel.get(id);
    if ( list ) return list;
    const S = SENSE();
    const OPEN = globalThis.CONST?.WALL_DOOR_STATES?.OPEN ?? 1;
    const px = scene.dimensions?.distancePixels
      ?? ((scene.dimensions?.size ?? 100) / (scene.dimensions?.distance || scene.grid?.distance || 1));
    list = [];
    for ( const w of scene.walls ?? [] ) {
      const sight = w.sight ?? S.NORMAL;
      if ( sight === S.NONE ) continue;
      if ( w.door && (w.ds === OPEN) ) continue;
      if ( !inLevel(w, level) ) continue;
      const c = w.c;
      if ( !c || (c.length < 4) ) continue;
      const t = Number(w.threshold?.sight);
      list.push({
        c: [c[0], c[1], c[2], c[3]],
        sight,
        dir: w.dir ?? 0,
        threshold: (sight >= S.PROXIMITY) && (t > 0) ? t * px : 0,
        box: [Math.min(c[0], c[2]), Math.min(c[1], c[3]), Math.max(c[0], c[2]), Math.max(c[1], c[3])]
      });
    }
    byLevel.set(id, list);
    return list;
  }

  /**
   * Does a wall block the line of sight from a watcher to a point?
   * @param {Scene} scene
   * @param {{x:number, y:number}} a     The watcher
   * @param {{x:number, y:number}} b     What it looks at
   * @param {Level|string|null} [level]  The watcher's level (its walls only)
   */
  static blocked(scene, a, b, level=null) {
    const S = SENSE();
    const x0 = Math.min(a.x, b.x);
    const y0 = Math.min(a.y, b.y);
    const x1 = Math.max(a.x, b.x);
    const y1 = Math.max(a.y, b.y);
    let limited = 0;
    for ( const w of this.walls(scene, level) ) {
      const [bx0, by0, bx1, by1] = w.box;
      if ( (bx1 < x0) || (bx0 > x1) || (by1 < y0) || (by0 > y1) ) continue;
      const [wx0, wy0, wx1, wy1] = w.c;
      if ( !crosses(a.x, a.y, b.x, b.y, wx0, wy0, wx1, wy1) ) continue;
      // One-way walls: no effect from the side they face away from (as Foundry's sight polygons)
      if ( w.dir ) {
        const o = orient(wx0, wy0, wx1, wy1, a.x, a.y);
        if ( !o ) continue;
        const side = o < 0 ? 1 : 2;
        if ( side === w.dir ) continue;
      }
      // Windows: a proximity wall is seen through from close by, a distance wall from far away
      if ( w.threshold ) {
        const d = toSegment(a.x, a.y, wx0, wy0, wx1, wy1);
        if ( (w.sight === S.PROXIMITY) ? (d < w.threshold) : (d > w.threshold) ) continue;
      }
      if ( w.sight === S.LIMITED ) {
        if ( ++limited >= 2 ) return true;
        continue;
      }
      return true;
    }
    return false;
  }
}
