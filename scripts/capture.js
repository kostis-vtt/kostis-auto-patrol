// Capture the map art of the viewed scene (its level background and the floor tiles on it, not roofs) into a
// pixel buffer at a few samples per grid square, ready for the vision pass.
//
// Images hosted on another website (a CDN, S3, The Forge's asset library…) can only be read if that website allows it
// (CORS). Foundry may have loaded them without asking: then they are loaded again, asking for that permission.

/** Draw one sprite mesh (background or tile) into the 2D context, mapping scene pixels to samples. */
function drawMesh(ctx, mesh, origin, k, swap) {
  const tex = mesh?.texture;
  const loaded = tex?.baseTexture?.resource?.source;
  const src = (loaded && swap?.get(loaded)) || loaded;
  if ( !src || !tex.valid ) return false;
  const f = tex.frame;
  ctx.save();
  ctx.translate((mesh.x - origin.x) * k, (mesh.y - origin.y) * k);
  ctx.rotate(mesh.rotation || 0);
  ctx.scale(mesh.scale.x * k, mesh.scale.y * k);
  ctx.globalAlpha = Math.max(0, Math.min(1, mesh.alpha ?? 1));
  try {
    ctx.drawImage(src, f.x, f.y, f.width, f.height, -mesh.anchor.x * f.width, -mesh.anchor.y * f.height, f.width, f.height);
  } finally {
    ctx.restore();
  }
  return true;
}

/** Is a tile overhead (a roof or canopy that fades when tokens walk under it)? */
function isOverhead(tile) {
  const modes = tile.document.occlusion?.modes;
  const set = modes instanceof Set ? modes : new Set(modes ?? []);
  return [...set].some(m => m !== CONST.OCCLUSION_MODES.NONE);
}

/** The address an image or video was loaded from. */
const urlOf = el => el?.currentSrc || el?.src || null;

/** Load an image again, asking its website for permission to read its pixels (CORS). */
function loadWithCors(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.decoding = "async";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`could not load ${url} for reading`));
    img.src = url;
  });
}

/** The canvas's pixels, or null when an image on it came from a website that doesn't allow reading it. */
function readPixels(ctx, W, H) {
  try {
    return ctx.getImageData(0, 0, W, H).data;
  } catch(err) {
    return null;
  }
}

/**
 * @param {object} [options]
 * @param {number} [options.samples=10]        Samples per grid square
 * @param {number} [options.maxPixels=2500000] Larger maps are sampled more coarsely
 * @returns {Promise<{width:number, height:number, data:Uint8ClampedArray, S:number, sceneX:number, sceneY:number, grid:number}>}
 */
export async function captureScene({samples=10, maxPixels=2_500_000}={}) {
  const d = canvas.dimensions;
  let S = samples;
  let W = Math.max(1, Math.round((d.sceneWidth / d.size) * S));
  let H = Math.max(1, Math.round((d.sceneHeight / d.size) * S));
  if ( W * H > maxPixels ) {
    S *= Math.sqrt(maxPixels / (W * H));
    W = Math.max(1, Math.round((d.sceneWidth / d.size) * S));
    H = Math.max(1, Math.round((d.sceneHeight / d.size) * S));
  }
  const k = S / d.size;
  // v14: the background colour belongs to the level
  const bg = canvas.level?.background?.color ?? null;
  const origin = {x: d.sceneX, y: d.sceneY};
  const meshes = [canvas.primary.background, ...(canvas.tiles?.placeables ?? [])
    .filter(t => !t.document.hidden && !isOverhead(t) && t.mesh)
    .filter(t => !canvas.level || !t.document.includedInLevel || t.document.includedInLevel(canvas.level))
    .sort((a, b) => (a.document.elevation - b.document.elevation) || (a.document.sort - b.document.sort))
    .map(t => t.mesh)];
  // (A canvas an unreadable image was drawn on stays unreadable: each try draws on a new one)
  const paint = swap => {
    const cv = document.createElement("canvas");
    cv.width = W;
    cv.height = H;
    const ctx = cv.getContext("2d", {willReadFrequently: true});
    ctx.imageSmoothingQuality = "high";
    ctx.fillStyle = bg ? (foundry.utils.Color.from(bg).css ?? "#000000") : "#000000";
    ctx.fillRect(0, 0, W, H);
    let n = 0;
    for ( const mesh of meshes ) if ( drawMesh(ctx, mesh, origin, k, swap) ) n++;
    return {n, data: readPixels(ctx, W, H)};
  };
  let {n: drawn, data} = paint(null);
  if ( !data ) {
    // Hosted elsewhere and loaded without asking: load each image again, asking its website to allow reading it
    const swap = new Map();
    for ( const mesh of meshes ) {
      const el = mesh?.texture?.baseTexture?.resource?.source;
      const url = urlOf(el);
      if ( !url || swap.has(el) || /^(data|blob):/.test(url) ) continue;
      try {
        swap.set(el, await loadWithCors(url));
      } catch(err) {
        console.warn("kostis-auto-patrol | map image", err);
      }
    }
    if ( swap.size ) ({n: drawn, data} = paint(swap));
  }
  if ( !data ) throw new Error(game.i18n.localize("KAP.Error.Tainted"));
  return {width: W, height: H, data, S, sceneX: d.sceneX, sceneY: d.sceneY, grid: d.size, drawn};
}
