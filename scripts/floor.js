// The floor a scan found, kept with the scene so patrols can be routed where nobody has the map on the canvas: the
// walkable navigation cells, run-length encoded (runs of blocked and walkable cells, as variable-length numbers),
// in base64. A key says what the floor was made from (the level's background, its floor tiles, the hints, the scene's
// size and the scan options): when one of them changes, the stored floor isn't used and the level needs a new scan.

import {FLAG_HINTS, MODULE_ID} from "./const.js";

/** Encode walkable cells (1 = floor) as base64 run lengths, starting with a run of blocked cells. */
export function encodeCells(cells) {
  const bytes = [];
  const put = n => {
    while ( n >= 0x80 ) {
      bytes.push((n & 0x7F) | 0x80);
      n >>>= 7;
    }
    bytes.push(n);
  };
  let value = 0;
  let run = 0;
  for ( let i = 0; i < cells.length; i++ ) {
    const v = cells[i] ? 1 : 0;
    if ( v === value ) run++;
    else {
      put(run);
      value = v;
      run = 1;
    }
  }
  put(run);
  let bin = "";
  for ( let i = 0; i < bytes.length; i += 0x4000 ) bin += String.fromCharCode(...bytes.slice(i, i + 0x4000));
  return btoa(bin);
}

/**
 * Decode cells encoded by encodeCells.
 * @param {string} text
 * @param {number} n      How many cells there are
 * @returns {Uint8Array|null}  Null when the data doesn't describe exactly n cells
 */
export function decodeCells(text, n) {
  let bin;
  try {
    bin = atob(String(text ?? ""));
  } catch(err) {
    return null;
  }
  const out = new Uint8Array(n);
  let value = 0;
  let at = 0;
  let i = 0;
  while ( i < bin.length ) {
    let run = 0;
    let shift = 0;
    let b;
    do {
      b = bin.charCodeAt(i++);
      run += (b & 0x7F) * (2 ** shift);
      shift += 7;
    } while ( (b & 0x80) && (i < bin.length) );
    if ( at + run > n ) return null;
    if ( value ) out.fill(1, at, at + run);
    at += run;
    value ^= 1;
  }
  return at === n ? out : null;
}

/** Is a tile a roof or canopy (it fades when tokens walk under it)? Those aren't floor. */
function overhead(tile) {
  const modes = tile.occlusion?.modes;
  const set = modes instanceof Set ? modes : new Set(modes ?? []);
  const NONE = globalThis.CONST?.OCCLUSION_MODES?.NONE ?? 0;
  return [...set].some(m => m !== NONE);
}

/** Is a document on a level (no level: every document is)? Works with Foundry's documents and plain data. */
export function inLevel(doc, level) {
  if ( !level ) return true;
  if ( typeof doc?.includedInLevel === "function" ) return doc.includedInLevel(level);
  const levels = doc?.levels;
  const size = levels?.size ?? levels?.length ?? 0;
  if ( !size ) return true;
  const id = typeof level === "string" ? level : level.id;
  return typeof levels.has === "function" ? levels.has(id) : levels.includes(id);
}

/**
 * What a level's floor is made from, as text to hash: the scene's size and grid, the level's background, the floor
 * tiles on it, the painted hints and the scan options. Read from the documents, so it is the same on the canvas and
 * off it.
 * @param {Scene} scene
 * @param {string|null} levelId
 * @param {object} options     The scan options ({samples, sensitivity, …})
 * @param {string[]} keys      Which options count
 */
export function floorSource(scene, levelId, options, keys) {
  const d = scene.dimensions ?? {};
  const level = levelId ? (scene.levels?.get?.(levelId) ?? null) : null;
  const background = level?.background?.src ?? null;
  const tiles = [];
  for ( const t of scene.tiles ?? [] ) {
    if ( t.hidden || overhead(t) || !inLevel(t, level ?? levelId) ) continue;
    tiles.push([t.texture?.src ?? null, t.x, t.y, t.width, t.height, t.rotation ?? 0, t.elevation ?? 0, t.sort ?? 0]);
  }
  tiles.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  const hints = scene.getFlag?.(MODULE_ID, FLAG_HINTS) ?? {};
  return JSON.stringify({
    v: 1,
    level: levelId ?? null,
    scene: [d.sceneX, d.sceneY, d.sceneWidth, d.sceneHeight, d.size],
    background,
    tiles,
    hints: [hints.floor ?? [], hints.wall ?? []],
    options: keys.map(k => options?.[k] ?? null)
  });
}
