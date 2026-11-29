// Where a token is right now. On the viewed scene that is its token on the canvas. On a scene nobody has on this
// client's canvas there is only the document, and while the animator walks a token its document keeps the position
// the walk started from: the animator works out where the token is from its playback (the same maths every client
// draws it with).

import {ANIMATOR_ID} from "./const.js";

/** The animator's pose of a playing token ((doc, playback, animation) => {x, y, rotation}), once loaded. */
let poseAt = null;

/** The animator's pose maths, from its API (animator 1.6.0: KAA.poseAt). */
export async function loadPose() {
  if ( poseAt ) return poseAt;
  const api = globalThis.game?.modules?.get(ANIMATOR_ID)?.api;
  if ( typeof api?.poseAt === "function" ) poseAt = api.poseAt;
  else console.warn("kostis-auto-patrol | the animator has no poseAt: positions of walking NPCs off the canvas are where their walks began");
  return poseAt;
}

/** (For tests: the pose function used.) */
export function setPose(fn) {
  poseAt = fn;
}

/** Offset from a token's top-left corner to its centre. */
function pivot(doc) {
  if ( typeof doc.getCenterPoint === "function" ) {
    const c = doc.getCenterPoint({x: 0, y: 0, elevation: 0});
    if ( Number.isFinite(c?.x) ) return {x: c.x, y: c.y};
  }
  const g = doc.parent?.dimensions?.size ?? 100;
  return {x: ((doc.width ?? 1) * g) / 2, y: ((doc.height ?? 1) * g) / 2};
}

/**
 * A token's centre and rotation now.
 * @param {TokenDocument} doc
 * @returns {{x:number, y:number, rotation:number}}
 */
export function poseOf(doc) {
  const obj = doc.object;
  if ( obj?.center ) return {x: obj.center.x, y: obj.center.y, rotation: doc.rotation ?? 0};
  const p = pivot(doc);
  const pb = doc.getFlag?.(ANIMATOR_ID, "playback");
  if ( pb && poseAt ) {
    const anim = globalThis.game?.modules?.get(ANIMATOR_ID)?.api?.getAnimation?.(pb.anim, doc.parent);
    if ( anim ) {
      try {
        const pose = poseAt(doc, pb, anim);
        if ( Number.isFinite(pose?.x) && Number.isFinite(pose?.y) ) {
          return {x: pose.x + p.x, y: pose.y + p.y, rotation: pose.rotation ?? doc.rotation ?? 0};
        }
      } catch(err) {
        // (Its animation changed under it: where the document says)
      }
    }
  }
  return {x: doc.x + p.x, y: doc.y + p.y, rotation: doc.rotation ?? 0};
}

/** A token's centre now. */
export function centerOf(doc) {
  const {x, y} = poseOf(doc);
  return {x, y};
}
