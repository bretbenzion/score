import * as pdfjs from './vendor/pdfjs/pdf.min.js';

const PDFJS = new URL('./vendor/pdfjs/', import.meta.url).href;
pdfjs.GlobalWorkerOptions.workerSrc = PDFJS + 'pdf.worker.min.js';
const DOC_OPTIONS = {
  cMapUrl: PDFJS + 'cmaps/',
  cMapPacked: true,
  standardFontDataUrl: PDFJS + 'standard_fonts/',
  wasmUrl: PDFJS + 'wasm/',
  iccUrl: PDFJS + 'iccs/',
};

// ---- Tuning ----------------------------------------------------------------
const KEEP = 2;                    // pages rendered on each side of the current one
const MAX_ZOOM = 8;
const MAX_CANVAS_AREA = 16777216;  // pixels; safety cap for one canvas
const DETAIL_DELAY_MS = 120;       // wait after zoom/pan before sharpening
const SMOOTHING = 0.45;            // 0 = raw pen input, higher = smoother (more lag)
const PEN_GRACE_MS = 350;          // keep ignoring touch on the page this long after the pen leaves
const BUTTON_LOCK_MS = 1000;       // keep ignoring touch on buttons this long after the pen leaves
const PEN_TIMEOUT_MS = 4000;       // forget the pen if no pen event arrives for this long
const PALM_REVERT_MS = 600;        // undo a zoom/pan a palm started this recently before the pen arrived
const ERASER_PX = 9;               // eraser radius on screen
const TAP_MS = 350, TAP_SLOP = 12; // two-finger tap: max duration (ms) and movement (px)
const UNDO_LIMIT = 200;            // undo steps kept per page
// Margin cropping
const CROP_SIZE = 500;             // px, longest side of the image used to find the music
const CROP_DARK = 200;             // pixels darker than this (0-255) count as ink
const CROP_PAD = 0.015;            // white space kept around the music, as a fraction of the page width
const MAX_CROP_GAIN = 1.6;         // cropping enlarges a page by at most this much

// Ink colours (a small fixed set) and line widths (fractions of the page width).
const COLORS = ['#000000', '#e02020', '#1e5fd8', '#18963a', '#f08a00', '#8a3fc8'];
const WIDTHS = [0.0013, 0.0024, 0.0045];
const DEFAULT_LAYERS = [
  { color: 0, width: 1, visible: true },
  { color: 1, width: 1, visible: true },
  { color: 2, width: 1, visible: true },
];
const FORMAT = 'score-reader-annotations';
const ANNOTATION_DIR = '.annotations';

// ---- Elements --------------------------------------------------------------
const $ = id => document.getElementById(id);
const view = $('view'), pageEl = $('page'), hi = $('hi'), countEl = $('count');
const inkCanvas = $('ink'), wetCanvas = $('wet');
const inkCtx = inkCanvas.getContext('2d');
const wetCtx = wetCanvas.getContext('2d', { desynchronized: true });
const btn = {
  prev: $('prev'), open: $('open'), pen: $('pen'), eraser: $('eraser'),
  undo: $('undo'), layer: $('layer'), goto: $('goto'), next: $('next'),
};
const menu = $('menu'), libEl = $('lib'), layersPanel = $('layers'), gotoPanel = $('goto-panel');
const gotoInput = $('goto-n'), askDialog = $('ask'), importInput = $('import-file');
const menuItem = act => menu.querySelector(`[data-act="${act}"]`);

// ---- App storage (IndexedDB): settings and handles only ---------------------
// meta: 'library' -> folder handle, 'lastFile' -> file handle, 'lastDir' -> [folder names],
//       'page:<sha256>' -> last page, 'layers' -> layer settings, 'crop' -> bool
// files / scores / ink: used by earlier versions; moved into the library folder on first use
// (PDF copies go to a "From app storage" folder there, annotations to .annotations).
const db = await new Promise(resolve => {
  const req = indexedDB.open('score-reader', 2);
  req.onupgradeneeded = () => {
    for (const s of ['files', 'scores', 'ink', 'meta']) {
      if (!req.result.objectStoreNames.contains(s)) req.result.createObjectStore(s);
    }
  };
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => { console.error(req.error); resolve(null); };
});

function tx(store, mode, fn) {
  if (!db) return Promise.resolve(undefined);
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const req = fn(t.objectStore(store));
    t.oncomplete = () => resolve(req?.result);
    t.onerror = t.onabort = () => reject(t.error);
  });
}
const getMeta = key => tx('meta', 'readonly', s => s.get(key)).catch(() => undefined);
const setMeta = (key, value) => tx('meta', 'readwrite', s => s.put(value, key)).catch(console.error);

async function sha256(bytes) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(d, b => b.toString(16).padStart(2, '0')).join('');
}

// ---- State -----------------------------------------------------------------
let doc = null, total = 0, cur = 0, loadId = 0;
let score = null;                               // {hash, name, path}
let library = null;                             // FileSystemDirectoryHandle
let vw = 1, vh = 1, vx = 0, vy = 0, dpr = 1;   // view size/position in CSS px
let z = 1, tx0 = 0, ty0 = 0;                    // zoom relative to fit; screen position of the shown area
const dims = new Map();    // page -> {w, h} in PDF points
const crops = new Map();   // page -> {x, y, w, h} in points, or null for no crop
const cropJobs = new Map();
const pages = new Map();   // page -> Promise<PDFPageProxy>, only near the current page
const cache = new Map();   // page -> {canvas, key}
const ink = new Map();     // page -> [{layer, pts:[u,v,...]}] in page-width units, from the page's top-left
const undoStacks = new Map(); // page -> [{t:'add', s} | {t:'erase', items:[{s, i}]}]
let rendering = null;      // {n, task}
let tool = null;           // null | 'pen' | 'eraser'
let layers = structuredClone(DEFAULT_LAYERS);
let curLayer = 0;
let cropOn = true;

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

// The part of page n that is shown: the cropped area, or the whole page.
function box(n) {
  const d = dims.get(n);
  return (cropOn && crops.get(n)) || { x: 0, y: 0, w: d.w, h: d.h };
}
function fitOf(n) {
  const d = dims.get(n), b = box(n);
  const f = Math.min(vw / b.w, vh / b.h);
  return b.w < d.w || b.h < d.h ? Math.min(f, Math.min(vw / d.w, vh / d.h) * MAX_CROP_GAIN) : f;
}
const ready = n => dims.has(n) && (!cropOn || crops.has(n));
function baseKey(n) {
  const b = box(n);
  let s = fitOf(n) * dpr;
  if (b.w * b.h * s * s > MAX_CANVAS_AREA) s = Math.sqrt(MAX_CANVAS_AREA / (b.w * b.h));
  return Math.round(s * 1e4) / 1e4;
}
// Ink coordinates -> screen: screen = origin + m * (u, v)
function inkOrigin() {
  const b = box(cur), S = fitOf(cur) * z;
  return { m: S * dims.get(cur).w, ox: tx0 - S * b.x, oy: ty0 - S * b.y };
}

async function getPage(n) {
  let p = pages.get(n);
  if (!p) { p = doc.getPage(n); pages.set(n, p); }
  const page = await p;
  if (!dims.has(n)) {
    const v = page.getViewport({ scale: 1 });
    dims.set(n, { w: v.width, h: v.height });
  }
  return page;
}

// Loads a page and, when cropping is on, finds its crop.
async function ensure(n) {
  const page = await getPage(n);
  if (cropOn && !crops.has(n)) {
    let job = cropJobs.get(n);
    if (!job) {
      job = detectCrop(n, page).catch(err => { console.warn(`Crop page ${n}:`, err); return null; });
      cropJobs.set(n, job);
    }
    const c = await job;
    if (cropJobs.get(n) === job) { crops.set(n, c); cropJobs.delete(n); }
  }
  return page;
}

// ---- Margin cropping -------------------------------------------------------
// Renders a small image of the page and finds the rows/columns that contain ink.
// Dark bands along the edges (scanner shadows) are ignored. Annotations are kept inside the crop.
async function detectCrop(n, page) {
  const d = dims.get(n);
  const s = CROP_SIZE / Math.max(d.w, d.h);
  const viewport = page.getViewport({ scale: s });
  const W = Math.max(1, Math.floor(viewport.width)), H = Math.max(1, Math.floor(viewport.height));
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d', { alpha: false, willReadFrequently: true });
  await page.render({ canvasContext: ctx, viewport }).promise;
  const px = ctx.getImageData(0, 0, W, H).data;
  freeCanvas(canvas);
  const dark = new Uint8Array(W * H);
  for (let i = 0, j = 0; j < dark.length; i += 4, j++) {
    dark[j] = (px[i] * 299 + px[i + 1] * 587 + px[i + 2] * 114) / 1000 < CROP_DARK ? 1 : 0;
  }
  const cols = (y0, y1) => { const c = new Uint32Array(W); for (let y = y0; y < y1; y++) for (let x = 0, o = y * W; x < W; x++) c[x] += dark[o + x]; return c; };
  const rows = (x0, x1) => { const r = new Uint32Array(H); for (let y = 0; y < H; y++) { let t = 0; for (let x = x0, o = y * W; x < x1; x++) t += dark[o + x]; r[y] = t; } return r; };
  const trim = (counts, len, across) => {
    const noise = Math.max(1, Math.round(across * 0.004)), band = Math.ceil(len * 0.06), border = across * 0.5;
    const hasInk = i => counts[i] > noise && !((i < band || i >= len - band) && counts[i] > border);
    let lo = 0;
    while (lo < len && !hasInk(lo)) lo++;
    if (lo === len) return null;
    let hi = len - 1;
    while (hi > lo && !hasInk(hi)) hi--;
    return [lo, hi + 1];
  };
  let [x0, x1] = trim(cols(0, H), W, H) || [0, W];
  const r = trim(rows(x0, x1), H, x1 - x0);
  if (!r) return null;
  const [y0, y1] = r;
  const c = trim(cols(y0, y1), W, y1 - y0);
  if (c) [x0, x1] = c;

  // In points, padded, and grown to include any annotations on the page.
  const pad = CROP_PAD * d.w;
  let bx0 = x0 / s - pad, by0 = y0 / s - pad, bx1 = x1 / s + pad, by1 = y1 / s + pad;
  const half = WIDTHS[WIDTHS.length - 1] * d.w / 2;
  for (const st of ink.get(n) || []) {
    for (let i = 0; i < st.pts.length; i += 2) {
      const x = st.pts[i] * d.w, y = st.pts[i + 1] * d.w;
      bx0 = Math.min(bx0, x - half); by0 = Math.min(by0, y - half);
      bx1 = Math.max(bx1, x + half); by1 = Math.max(by1, y + half);
    }
  }
  bx0 = Math.max(0, bx0); by0 = Math.max(0, by0);
  bx1 = Math.min(d.w, bx1); by1 = Math.min(d.h, by1);
  if (bx1 - bx0 > d.w * 0.98 && by1 - by0 > d.h * 0.98) return null;
  return { x: bx0, y: by0, w: bx1 - bx0, h: by1 - by0 };
}

// ---- Base rendering: current page ± KEEP, everything else freed ------------
function wanted() {
  const out = [];
  for (const d of [0, 1, -1, 2, -2]) {
    const n = cur + d;
    if (Math.abs(d) <= KEEP && n >= 1 && n <= total) out.push(n);
  }
  return out;
}

function nextNeeded() {
  for (const n of wanted()) {
    if (!ready(n)) return n;
    const e = cache.get(n);
    if (!e || e.key !== baseKey(n)) return n;
  }
  return 0;
}

function freeCanvas(c) { c.width = 0; c.height = 0; }

function evict() {
  for (const [n, e] of cache) {
    if (Math.abs(n - cur) > KEEP) { freeCanvas(e.canvas); cache.delete(n); }
  }
  for (const [n, p] of pages) {
    if (Math.abs(n - cur) > KEEP && rendering?.n !== n && !cropJobs.has(n)) {
      pages.delete(n);
      p.then(pg => pg.cleanup()).catch(() => {});
    }
  }
  if (rendering && Math.abs(rendering.n - cur) > KEEP) rendering.task.cancel();
}

let pumping = false;
async function pump() {
  if (pumping || !doc) return;
  pumping = true;
  const id = loadId;
  try {
    for (;;) {
      if (id !== loadId) break;
      evict();
      const n = nextNeeded();
      if (!n) break;
      await renderBase(n, id);
    }
  } finally {
    pumping = false;
  }
  if (id !== loadId) pump();
}

async function renderBase(n, id) {
  let canvas = null;
  try {
    const page = await ensure(n);
    if (id !== loadId || Math.abs(n - cur) > KEEP || !ready(n)) return;
    const key = baseKey(n), b = box(n);
    if (cache.get(n)?.key === key) return;
    canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.floor(b.w * key));
    canvas.height = Math.max(1, Math.floor(b.h * key));
    const task = page.render({
      canvasContext: canvas.getContext('2d', { alpha: false }),
      viewport: page.getViewport({ scale: key }),
      transform: [1, 0, 0, 1, -b.x * key, -b.y * key],
    });
    rendering = { n, task };
    try {
      await task.promise;
    } finally {
      if (rendering?.task === task) rendering = null;
    }
    if (id !== loadId || Math.abs(n - cur) > KEEP || baseKey(n) !== key) { freeCanvas(canvas); return; }
    const old = cache.get(n);
    cache.set(n, { canvas, key });
    if (n === cur) { mountBase(); scheduleDetail(); }
    if (old) freeCanvas(old.canvas);
  } catch (err) {
    if (canvas) freeCanvas(canvas);
    if (err?.name === 'RenderingCancelledException' || id !== loadId) return;
    console.error(`Page ${n}:`, err);
    // Keep a blank page so a broken page is not retried forever.
    if (!dims.has(n)) dims.set(n, { w: 612, h: 792 });
    if (!crops.has(n)) crops.set(n, null);
    const blank = document.createElement('canvas');
    blank.width = blank.height = 1;
    cache.set(n, { canvas: blank, key: baseKey(n) });
    if (n === cur) mountBase();
  }
}

function mountBase() {
  if (!ready(cur)) return;
  const b = box(cur), f = fitOf(cur);
  pageEl.style.width = b.w * f + 'px';
  pageEl.style.height = b.h * f + 'px';
  const c = cache.get(cur)?.canvas;
  if (!c) pageEl.replaceChildren();
  else if (pageEl.firstChild !== c) pageEl.replaceChildren(c);
  pageEl.hidden = false;
}

// ---- Sharp detail: when zoomed, re-render only the visible part ------------
let detail = null, detailTask = null, detailTimer = 0;

function clearDetail() {
  clearTimeout(detailTimer);
  if (detailTask) { detailTask.cancel(); detailTask = null; }
  if (detail) { freeCanvas(detail.canvas); detail = null; }
  hi.replaceChildren();
}

function scheduleDetail() {
  clearTimeout(detailTimer);
  detailTimer = setTimeout(renderDetail, DETAIL_DELAY_MS);
}

async function renderDetail() {
  if (!doc || touches.size || live || erasing) return; // retried when the gesture or stroke ends
  const n = cur, base = cache.get(n);
  if (!ready(n) || !base) return;
  const b = box(n), S = fitOf(n) * z;
  if (S * dpr <= base.key * 1.05) { clearDetail(); return; }
  if (detail && detail.S === S && detail.tx === tx0 && detail.ty === ty0) return;
  const x0 = Math.floor(Math.max(0, tx0) * dpr) / dpr;
  const y0 = Math.floor(Math.max(0, ty0) * dpr) / dpr;
  const x1 = Math.min(vw, tx0 + b.w * S), y1 = Math.min(vh, ty0 + b.h * S);
  if (x1 <= x0 || y1 <= y0) return;
  const id = loadId, snapTx = tx0, snapTy = ty0;
  const page = await getPage(n);
  if (id !== loadId || n !== cur || tx0 !== snapTx || ty0 !== snapTy || fitOf(n) * z !== S) return;

  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil((x1 - x0) * dpr);
  canvas.height = Math.ceil((y1 - y0) * dpr);
  if (detailTask) detailTask.cancel();
  const task = page.render({
    canvasContext: canvas.getContext('2d', { alpha: false }),
    viewport: page.getViewport({ scale: S * dpr }),
    transform: [1, 0, 0, 1, (tx0 - x0 - S * b.x) * dpr, (ty0 - y0 - S * b.y) * dpr],
  });
  detailTask = task;
  try { await task.promise; } catch { freeCanvas(canvas); return; }
  if (detailTask !== task) { freeCanvas(canvas); return; }
  detailTask = null;
  if (id !== loadId || n !== cur) { freeCanvas(canvas); return; }

  canvas.style.left = x0 + 'px';
  canvas.style.top = y0 + 'px';
  canvas.style.width = canvas.width / dpr + 'px';
  canvas.style.height = canvas.height / dpr + 'px';
  const old = detail;
  detail = { canvas, S, tx: snapTx, ty: snapTy };
  hi.replaceChildren(canvas);
  if (old) freeCanvas(old.canvas);
  applyDetailTransform();
}

// The detail canvas was drawn for one zoom/pan; follow the current one until re-rendered.
function applyDetailTransform() {
  if (!detail) return;
  const k = (fitOf(cur) * z) / detail.S;
  hi.style.transform = `matrix(${k},0,0,${k},${tx0 - k * detail.tx},${ty0 - k * detail.ty})`;
}

// ---- Drawing the view ------------------------------------------------------
let raf = 0;
function requestDraw() { if (!raf) raf = requestAnimationFrame(draw); }

function draw() {
  raf = 0;
  if (ready(cur)) pageEl.style.transform = `translate(${tx0}px,${ty0}px) scale(${z})`;
  applyDetailTransform();
  drawInk();
}

function setInkTransform(ctx) {
  const { m, ox, oy } = inkOrigin();
  ctx.setTransform(m * dpr, 0, 0, m * dpr, ox * dpr, oy * dpr);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
}

// Points are [u0, v0, u1, v1, ...]; curves pass through the midpoints for smooth joins.
function tracePath(p, pts) {
  const n = pts.length >> 1;
  p.moveTo(pts[0], pts[1]);
  if (n === 1) { p.lineTo(pts[0] + 1e-6, pts[1]); return; }
  for (let i = 1; i < n - 1; i++) {
    const x = pts[2 * i], y = pts[2 * i + 1];
    p.quadraticCurveTo(x, y, (x + pts[2 * i + 2]) / 2, (y + pts[2 * i + 3]) / 2);
  }
  p.lineTo(pts[2 * n - 2], pts[2 * n - 1]);
}

const paths = new WeakMap(), boxes = new WeakMap();
function pathOf(s) {
  let p = paths.get(s);
  if (!p) { p = new Path2D(); tracePath(p, s.pts); paths.set(s, p); }
  return p;
}

// Colour and width come from the layer, so changing a layer restyles its existing marks.
function drawInk() {
  inkCtx.setTransform(1, 0, 0, 1, 0, 0);
  inkCtx.clearRect(0, 0, inkCanvas.width, inkCanvas.height);
  const strokes = ink.get(cur);
  if (!strokes?.length || !ready(cur)) return;
  setInkTransform(inkCtx);
  layers.forEach((L, i) => {
    if (!L.visible) return;
    inkCtx.strokeStyle = COLORS[L.color];
    inkCtx.lineWidth = WIDTHS[L.width];
    for (const s of strokes) if (s.layer === i) inkCtx.stroke(pathOf(s));
  });
}

// ---- Placement -------------------------------------------------------------
// Centred across, top-aligned when shorter than the screen.
function clampPan() {
  if (!ready(cur)) return;
  const b = box(cur), S = fitOf(cur) * z, W = b.w * S, H = b.h * S;
  tx0 = W <= vw ? (vw - W) / 2 : clamp(tx0, vw - W, 0);
  ty0 = H <= vh ? 0 : clamp(ty0, vh - H, 0);
}

function zoomAt(px, py, nz) {
  nz = clamp(nz, 1, MAX_ZOOM);
  const k = nz / z;
  tx0 = px - (px - tx0) * k;
  ty0 = py - (py - ty0) * k;
  z = nz;
  clampPan();
}

// ---- Navigation ------------------------------------------------------------
async function goTo(n) {
  if (!doc) return;
  n = clamp(n, 1, total);
  if (n === cur) return;
  const first = cur === 0;
  finishPenAction();
  cur = n;
  updateUI();
  clearDetail();
  if (rendering && rendering.n !== cur && !cache.has(cur)) rendering.task.cancel();
  evict();
  if (!ready(n)) {
    pageEl.replaceChildren();
    drawInk();
    const id = loadId;
    try { await ensure(n); } catch { dims.set(n, { w: 612, h: 792 }); crops.set(n, null); }
    if (id !== loadId || cur !== n) return;
  }
  if (first) z = 1;
  ty0 = Infinity; // clamps to the top of the new page when zoomed
  clampPan();
  mountBase();
  draw();
  pump();
  scheduleDetail();
  savePage();
}

function savePage() {
  if (score && cur) setMeta('page:' + score.hash, cur);
}

function updateUI() {
  countEl.textContent = doc ? `${cur} / ${total}` : '';
  btn.prev.disabled = !doc || cur <= 1;
  btn.next.disabled = !doc || cur >= total;
  for (const b of [btn.pen, btn.eraser, btn.layer, btn.goto]) b.disabled = !doc;
  btn.undo.disabled = !doc || !undoStacks.get(cur)?.length;
  btn.pen.setAttribute('aria-pressed', String(!!doc && tool === 'pen'));
  btn.eraser.setAttribute('aria-pressed', String(!!doc && tool === 'eraser'));
  $('layer-n').textContent = curLayer + 1;
  btn.layer.style.setProperty('--c', COLORS[layers[curLayer].color]);
  menuItem('export').disabled = menuItem('import').disabled = !doc;
  menuItem('crop').textContent = cropOn ? 'Crop margins: on' : 'Crop margins: off';
  menuItem('library').hidden = !library;
  if (!layersPanel.hidden) buildLayersPanel();
}

// ---- Library folder ----------------------------------------------------------
// The user's own folder is the library. Annotations are saved inside it, in
// .annotations/<sha256 of the PDF>.json, so renaming or moving a PDF keeps them.
async function hasAccess(ask) {
  if (!library) return false;
  const opts = { mode: 'readwrite' };
  try {
    if (await library.queryPermission(opts) === 'granted') return true;
    return ask && await library.requestPermission(opts) === 'granted';
  } catch {
    return false;
  }
}

async function chooseLibrary() {
  if (!window.showDirectoryPicker) { alert('This browser cannot open folders. Use Edge or Chrome.'); return; }
  let handle;
  try {
    handle = await window.showDirectoryPicker({ id: 'score-library', mode: 'readwrite' });
  } catch (err) {
    if (err.name !== 'AbortError') { console.error(err); alert('This folder could not be opened.'); }
    return;
  }
  library = handle;
  browsePath = [];
  if (score) score.path = null;
  await setMeta('library', handle);
  await migrateOldStorage();
  if (score) await flushInk(true);
  updateUI();
}

async function dirAt(path) {
  let d = library;
  for (const name of path) d = await d.getDirectoryHandle(name);
  return d;
}

function serialize(name, hash, pagesMap) {
  const out = {};
  for (const [n, list] of [...pagesMap].sort((a, b) => a[0] - b[0])) {
    if (list.length) out[n] = list.map(({ layer, pts }) => ({ layer, pts }));
  }
  return { format: FORMAT, version: 1, file: { name, sha256: hash }, pages: out };
}

const validStroke = s => s && Number.isInteger(s.layer) && s.layer >= 0 && s.layer < DEFAULT_LAYERS.length
  && Array.isArray(s.pts) && s.pts.length >= 2 && s.pts.length % 2 === 0 && s.pts.every(Number.isFinite);

// Annotation file contents -> Map(page -> strokes). maxPage drops pages that do not exist.
function parsePages(data, maxPage = Infinity) {
  const out = new Map();
  if (data?.format !== FORMAT || !data.pages || typeof data.pages !== 'object') return null;
  for (const [key, list] of Object.entries(data.pages)) {
    const n = Number(key);
    if (!Number.isInteger(n) || n < 1 || n > maxPage || !Array.isArray(list)) continue;
    const strokes = list.filter(validStroke).map(s => ({ layer: s.layer, pts: s.pts.map(Number) }));
    if (strokes.length) out.set(n, strokes);
  }
  return out;
}

function mergeInto(target, incoming) {
  const sig = s => s.layer + ':' + s.pts.join(',');
  for (const [n, list] of incoming) {
    const strokes = target.get(n) || [];
    const seen = new Set(strokes.map(sig));
    for (const s of list) if (!seen.has(sig(s))) { strokes.push(s); seen.add(sig(s)); }
    target.set(n, strokes);
  }
}

async function readAnnotations(hash) {
  try {
    const dir = await library.getDirectoryHandle(ANNOTATION_DIR);
    const file = await (await dir.getFileHandle(hash + '.json')).getFile();
    return parsePages(JSON.parse(await file.text())) || new Map();
  } catch (err) {
    if (err.name !== 'NotFoundError') console.error('Reading annotations:', err);
    return new Map();
  }
}

async function writeAnnotations(hash, data) {
  const empty = !Object.keys(data.pages).length;
  const dir = await library.getDirectoryHandle(ANNOTATION_DIR, { create: !empty }).catch(err => {
    if (err.name === 'NotFoundError') return null;
    throw err;
  });
  if (!dir) return;
  if (empty) {
    await dir.removeEntry(hash + '.json').catch(() => {});
    return;
  }
  const w = await (await dir.getFileHandle(hash + '.json', { create: true })).createWritable();
  await w.write(JSON.stringify(data));
  await w.close();
}

// Annotations saved by earlier versions inside the app are moved into the library once.
async function migrateOldStorage() {
  if (!db || !(await hasAccess(false))) return;
  const old = new Map(); // hash -> Map(page -> strokes)
  await new Promise(resolve => {
    const t = db.transaction('ink', 'readonly');
    t.objectStore('ink').openCursor().onsuccess = e => {
      const c = e.target.result;
      if (!c) return;
      const [hash, page] = c.key;
      if (!old.has(hash)) old.set(hash, new Map());
      old.get(hash).set(page, c.value.strokes);
      c.continue();
    };
    t.oncomplete = t.onerror = resolve;
  });
  try {
    for (const [hash, pagesMap] of old) {
      const merged = await readAnnotations(hash);
      mergeInto(merged, pagesMap);
      const name = (await tx('files', 'readonly', s => s.get(hash)).catch(() => null))?.name || '';
      await writeAnnotations(hash, serialize(name, hash, merged));
    }
    // PDF copies kept by earlier versions are written into the library before they are removed.
    const copies = await tx('files', 'readonly', s => s.getAll()).catch(() => []) || [];
    if (copies.length) {
      const dir = await library.getDirectoryHandle('From app storage', { create: true });
      for (const { name, blob } of copies) {
        const exists = await dir.getFileHandle(name).then(() => true, () => false);
        if (exists) continue;
        const w = await (await dir.getFileHandle(name, { create: true })).createWritable();
        await w.write(blob);
        await w.close();
      }
    }
    for (const s of ['ink', 'files', 'scores']) await tx(s, 'readwrite', st => st.clear());
    await tx('meta', 'readwrite', s => s.delete('last'));
  } catch (err) {
    console.error('Moving annotations into the library:', err);
  }
}

// ---- File menu: library browser and actions --------------------------------
let browsePath = null;
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const ICON = {
  up: '<svg viewBox="0 0 24 24"><path d="M15 4 7 12l8 8"/></svg>',
  dir: '<svg viewBox="0 0 24 24"><path d="M3 5.5h6l2 2.5h10v11.5H3z"/></svg>',
  file: '<svg viewBox="0 0 24 24"><path d="M6 3h8l4 4v14H6z M14 3v4h4"/></svg>',
};
const samePath = (a, b) => !!a && !!b && a.length === b.length && a.every((x, i) => x === b[i]);

function libButton(cls, icon, text, data) {
  const b = document.createElement('button');
  b.className = cls;
  if (data !== undefined) b.dataset.name = data;
  b.innerHTML = icon;
  const span = document.createElement('span');
  span.textContent = text;
  b.append(span);
  return b;
}

async function renderLibrary() {
  if (!library) { libEl.replaceChildren(libButton('lib-choose', '', 'Choose library folder')); return; }
  if (!(await hasAccess(false))) { libEl.replaceChildren(libButton('lib-allow', '', 'Allow access to library folder')); return; }
  let path = browsePath ?? score?.path ?? (await getMeta('lastDir')) ?? [];
  let dir;
  try { dir = await dirAt(path); } catch { path = []; dir = library; }
  browsePath = path;
  const dirs = [], files = [];
  try {
    for await (const [name, h] of dir.entries()) {
      if (name.startsWith('.')) continue;
      if (h.kind === 'directory') dirs.push(name);
      else if (/\.pdf$/i.test(name)) files.push(name);
    }
  } catch (err) {
    console.error(err);
  }
  dirs.sort(collator.compare);
  files.sort(collator.compare);
  const rows = [];
  if (path.length) rows.push(libButton('lib-up', ICON.up, path[path.length - 1]));
  for (const name of dirs) rows.push(libButton('lib-dir', ICON.dir, name, name));
  for (const name of files) {
    const b = libButton('lib-file', ICON.file, name.replace(/\.pdf$/i, ''), name);
    if (score && samePath(score.path, path) && score.name === name) b.setAttribute('aria-current', 'true');
    rows.push(b);
  }
  libEl.replaceChildren(...rows);
  libEl.scrollTop = 0;
}

btn.open.addEventListener('click', async () => {
  if (openPanel === menu) { closePanel(); return; }
  updateFullscreenLabel();
  updateUI();
  await renderLibrary();
  togglePanel(menu, btn.open);
});

menu.addEventListener('click', async e => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.classList.contains('lib-choose')) { await chooseLibrary(); renderLibrary(); return; }
  if (b.classList.contains('lib-allow')) {
    if (await hasAccess(true)) {
      await migrateOldStorage();
      await renderLibrary();
      if (!doc) restoreLast();
    }
    return;
  }
  if (b.classList.contains('lib-up')) { browsePath = browsePath.slice(0, -1); renderLibrary(); return; }
  if (b.classList.contains('lib-dir')) { browsePath = [...browsePath, b.dataset.name]; renderLibrary(); return; }
  if (b.classList.contains('lib-file')) {
    closePanel();
    const path = browsePath;
    try {
      await openHandle(await (await dirAt(path)).getFileHandle(b.dataset.name), path);
    } catch (err) {
      console.error(err);
      alert('This file could not be opened.');
    }
    return;
  }
  const act = b.dataset.act;
  if (act === 'library') { await chooseLibrary(); renderLibrary(); return; }
  closePanel();
  if (act === 'export') exportInk();
  else if (act === 'import') importInput.click();
  else if (act === 'crop') setCrop(!cropOn);
  else if (act === 'fullscreen') toggleFullscreen();
});

// ---- Opening scores --------------------------------------------------------
async function openHandle(handle, path) {
  const file = await handle.getFile();
  const bytes = new Uint8Array(await file.arrayBuffer());
  const hash = await sha256(bytes);
  if (score?.hash === hash) { score.path = path; return; }
  const [saved, page] = await Promise.all([readAnnotations(hash), getMeta('page:' + hash)]);
  setMeta('lastFile', handle);
  setMeta('lastDir', path);
  await openPdf(bytes, { hash, name: file.name, path, page: page || 1, ink: saved });
}

async function restoreLast() {
  if (!library || !(await hasAccess(false))) return;
  const [handle, path] = await Promise.all([getMeta('lastFile'), getMeta('lastDir')]);
  if (!handle) return;
  try {
    await openHandle(handle, path || []);
  } catch (err) {
    console.warn('The last score was moved or deleted:', err);
  }
}

async function closeScore() {
  const id = ++loadId;
  savePage();
  finishPenAction();
  await flushInk();
  clearDetail();
  rendering?.task.cancel();
  for (const e of cache.values()) freeCanvas(e.canvas);
  cache.clear(); pages.clear(); dims.clear(); crops.clear(); cropJobs.clear(); ink.clear(); undoStacks.clear();
  pageEl.replaceChildren();
  pageEl.hidden = true;
  const old = doc;
  doc = null; total = 0; cur = 0; score = null;
  updateUI(); draw();
  old?.loadingTask.destroy().catch(() => {});
  return id;
}

async function openPdf(data, info) {
  const id = await closeScore();
  if (id !== loadId) return;
  // Character maps are served by the service worker; on a first visit, give it a moment to start.
  if ('serviceWorker' in navigator) await Promise.race([navigator.serviceWorker.ready, new Promise(r => setTimeout(r, 3000))]);
  const d = await pdfjs.getDocument({ ...DOC_OPTIONS, data }).promise;
  if (id !== loadId) { d.loadingTask.destroy().catch(() => {}); return; }
  for (const [n, list] of info.ink) if (n <= d.numPages) ink.set(n, list);
  doc = d;
  total = d.numPages;
  score = { hash: info.hash, name: info.name, path: info.path };
  await goTo(clamp(info.page || 1, 1, total));
  keepAwake();
}

// ---- Saving annotations ----------------------------------------------------
let inkDirty = false, inkSaveTimer = 0, writeChain = Promise.resolve(), saveWarned = false;

function markDirty() {
  inkDirty = true;
  clearTimeout(inkSaveTimer);
  inkSaveTimer = setTimeout(flushInk, 600);
}

function flushInk(force) {
  clearTimeout(inkSaveTimer);
  if (!score || !(inkDirty || force)) return writeChain;
  inkDirty = false;
  const data = serialize(score.name, score.hash, ink);
  writeChain = writeChain
    .then(async () => {
      if (!(await hasAccess(false))) throw new Error('No access to the library folder');
      await writeAnnotations(data.file.sha256, data);
    })
    .catch(err => {
      console.error('Saving annotations:', err);
      if (!saveWarned) { saveWarned = true; alert('Annotations could not be saved to the library folder.'); }
    });
  return writeChain;
}

function saveLayers() { setMeta('layers', layers); }

// ---- Cropping on/off ---------------------------------------------------------
function setCrop(on) {
  cropOn = on;
  setMeta('crop', on);
  updateUI();
  if (!doc) return;
  finishPenAction();
  clearDetail();
  rendering?.task.cancel();
  for (const e of cache.values()) freeCanvas(e.canvas);
  cache.clear();
  z = 1;
  const id = loadId, n = cur;
  ensure(n).then(() => {
    if (id !== loadId || n !== cur) return;
    ty0 = 0;
    clampPan();
    mountBase();
    draw();
    pump();
  }).catch(console.error);
}

// ---- Undo ------------------------------------------------------------------
function pushUndo(n, action) {
  let stack = undoStacks.get(n);
  if (!stack) undoStacks.set(n, stack = []);
  stack.push(action);
  if (stack.length > UNDO_LIMIT) stack.shift();
  updateUI();
}

function undo() {
  finishPenAction();
  const action = undoStacks.get(cur)?.pop();
  if (!action) return;
  const strokes = ink.get(cur) || [];
  if (action.t === 'add') {
    const i = strokes.lastIndexOf(action.s);
    if (i >= 0) strokes.splice(i, 1);
  } else {
    for (let k = action.items.length - 1; k >= 0; k--) strokes.splice(action.items[k].i, 0, action.items[k].s);
  }
  ink.set(cur, strokes);
  markDirty();
  drawInk();
  updateUI();
}

// ---- Layout ----------------------------------------------------------------
function layout() {
  const r = view.getBoundingClientRect();
  vx = r.left; vy = r.top;
  const nd = window.devicePixelRatio || 1;
  const changed = r.width !== vw || r.height !== vh || nd !== dpr;
  finishPenAction();
  vw = r.width || 1; vh = r.height || 1; dpr = nd;
  for (const c of [inkCanvas, wetCanvas]) {
    c.width = Math.round(vw * dpr);
    c.height = Math.round(vh * dpr);
  }
  if (changed && doc && ready(cur)) {
    clearDetail();
    z = 1;
    clampPan();
    mountBase();
    pump();
  }
  draw();
}
new ResizeObserver(layout).observe(view);

// ---- Pen proximity (palm rejection) ----------------------------------------
// While a pen is hovering or touching, finger/palm input is ignored.
let penNear = false, penGoneAt = -1e9, penSeenAt = -1e9, penTimer = 0;

function penSeen() {
  penSeenAt = performance.now();
  if (!penNear) { penNear = true; dropTouches(); }
  clearTimeout(penTimer);
  penTimer = setTimeout(penGone, PEN_TIMEOUT_MS);
}
function penGone() {
  if (!penNear) return;
  penNear = false;
  penGoneAt = performance.now();
  clearTimeout(penTimer);
}
const palmBlocked = () => penNear || performance.now() - penGoneAt < PEN_GRACE_MS;

for (const type of ['pointerover', 'pointerdown', 'pointermove', 'pointerup']) {
  window.addEventListener(type, e => { if (e.pointerType === 'pen') penSeen(); }, { capture: true, passive: true });
}
window.addEventListener('pointerout', e => {
  if (e.pointerType === 'pen' && !e.relatedTarget) penGone();
}, { capture: true, passive: true });

// Buttons ignore touch while the pen is near, for a moment after it leaves, and for any
// touch during which the pen came near, so a palm cannot turn the page or press anything.
// The pen itself can still press buttons.
const touchDownAt = new Map();
const buttonLocked = id => penNear
  || performance.now() - penSeenAt < BUTTON_LOCK_MS
  || penSeenAt >= (touchDownAt.get(id) ?? Infinity);

window.addEventListener('pointerdown', e => {
  const b = e.target.closest?.('button');
  if (e.pointerType === 'touch') {
    touchDownAt.set(e.pointerId, performance.now());
    setTimeout(() => touchDownAt.delete(e.pointerId), 10000);
    if (buttonLocked(e.pointerId)) return;
  }
  if (b && !b.disabled) {
    b.classList.add('down');
    const up = () => { b.classList.remove('down'); window.removeEventListener('pointerup', up, true); window.removeEventListener('pointercancel', up, true); };
    window.addEventListener('pointerup', up, true);
    window.addEventListener('pointercancel', up, true);
  }
}, true);

window.addEventListener('click', e => {
  if (e.pointerType === 'touch' && buttonLocked(e.pointerId)) {
    e.preventDefault();
    e.stopImmediatePropagation();
  }
}, true);
// Buttons never keep focus, so a pedal's Space key cannot press the last-used button.
window.addEventListener('click', e => { if (e.target.closest?.('button')) e.target.closest('button').blur(); });

// ---- Zoom and pan (fingers; pen/mouse when no tool is on) ------------------
const touches = new Map(); // pointerId -> {x, y, sx, sy, touch}
let gesture = null, gestureStart = null;

function rebase() {
  const p = [...touches.values()];
  if (!p.length) { gesture = null; return; }
  const [a, b] = p;
  gesture = {
    cx: b ? (a.x + b.x) / 2 : a.x,
    cy: b ? (a.y + b.y) / 2 : a.y,
    d: b ? Math.hypot(a.x - b.x, a.y - b.y) : 0,
    z, tx: tx0, ty: ty0,
  };
}

function gestureMove() {
  const [a, b] = touches.values();
  if (!a || !gesture || !ready(cur)) return;
  const cx = b ? (a.x + b.x) / 2 : a.x, cy = b ? (a.y + b.y) / 2 : a.y;
  const g = gesture;
  const nz = b && g.d > 0 ? clamp(g.z * Math.hypot(a.x - b.x, a.y - b.y) / g.d, 1, MAX_ZOOM) : g.z;
  const k = nz / g.z;
  z = nz;
  tx0 = cx - (g.cx - g.tx) * k;
  ty0 = cy - (g.cy - g.ty) * k;
  clampPan();
  requestDraw();
}

function addTouch(e, isTouch) {
  const x = e.clientX - vx, y = e.clientY - vy;
  if (!touches.size) gestureStart = { z, tx: tx0, ty: ty0, t: performance.now(), max: 0, moved: false, touch: isTouch };
  touches.set(e.pointerId, { x, y, sx: x, sy: y, touch: isTouch });
  gestureStart.max = Math.max(gestureStart.max, touches.size);
  rebase();
  clearTimeout(detailTimer);
}

function removeTouch(id) {
  if (!touches.delete(id)) return;
  rebase();
  if (touches.size) return;
  const g = gestureStart;
  gestureStart = null;
  // Two-finger tap = undo
  if (g?.touch && g.max === 2 && !g.moved && performance.now() - g.t < TAP_MS) {
    ({ z, tx: tx0, ty: ty0 } = g);
    clampPan();
    requestDraw();
    undo();
  }
  scheduleDetail();
}

// Called when the pen arrives: drop finger contacts (likely a palm) and undo what they just did.
function dropTouches() {
  let dropped = false;
  for (const [id, t] of touches) if (t.touch) { touches.delete(id); dropped = true; }
  if (!dropped) return;
  if (gestureStart && performance.now() - gestureStart.t < PALM_REVERT_MS) {
    ({ z, tx: tx0, ty: ty0 } = gestureStart);
    clampPan();
    requestDraw();
  }
  rebase();
  if (!touches.size) { gestureStart = null; scheduleDetail(); }
}

// ---- Pen strokes -----------------------------------------------------------
let live = null;
const RAW = 'onpointerrawupdate' in window; // lowest-latency pen events (Chromium)

const toPage = (cx, cy, o) => [(cx - vx - o.ox) / o.m, (cy - vy - o.oy) / o.m];

function startStroke(e) {
  if (!ready(cur)) return;
  view.setPointerCapture(e.pointerId);
  clearTimeout(detailTimer);
  if (!layers[curLayer].visible) { layers[curLayer].visible = true; saveLayers(); drawInk(); }
  const o = inkOrigin();
  const [u, v] = toPage(e.clientX, e.clientY, o);
  live = { id: e.pointerId, n: cur, layer: curLayer, o, eps: 0.35 / o.m, pts: [u, v], sx: u, sy: v, rx: u, ry: v };
  drawLive();
}

function addPoint(cx, cy) {
  const L = live;
  const [u, v] = toPage(cx, cy, L.o);
  L.rx = u; L.ry = v;
  L.sx += (u - L.sx) * (1 - SMOOTHING);
  L.sy += (v - L.sy) * (1 - SMOOTHING);
  const n = L.pts.length;
  if (Math.hypot(L.sx - L.pts[n - 2], L.sy - L.pts[n - 1]) >= L.eps) L.pts.push(L.sx, L.sy);
}

function drawLive() {
  wetCtx.setTransform(1, 0, 0, 1, 0, 0);
  wetCtx.clearRect(0, 0, wetCanvas.width, wetCanvas.height);
  if (live) {
    const L = layers[live.layer];
    setInkTransform(wetCtx);
    wetCtx.strokeStyle = COLORS[L.color];
    wetCtx.lineWidth = WIDTHS[L.width];
    wetCtx.beginPath();
    tracePath(wetCtx, live.pts);
    wetCtx.lineTo(live.rx, live.ry); // reach the pen tip; the smoothed path trails slightly
    wetCtx.stroke();
  } else if (erasing) {
    wetCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    wetCtx.strokeStyle = '#000';
    wetCtx.lineWidth = 1;
    wetCtx.beginPath();
    wetCtx.arc(erasing.cx - vx, erasing.cy - vy, ERASER_PX, 0, Math.PI * 2);
    wetCtx.stroke();
  }
}

function commitStroke() {
  const L = live;
  const n = L.pts.length;
  if (L.rx !== L.pts[n - 2] || L.ry !== L.pts[n - 1]) L.pts.push(L.rx, L.ry);
  live = null;
  const s = { layer: L.layer, pts: L.pts.map(x => Math.round(x * 1e5) / 1e5) };
  let list = ink.get(L.n);
  if (!list) ink.set(L.n, list = []);
  list.push(s);
  pushUndo(L.n, { t: 'add', s });
  markDirty();
  if (L.n === cur) drawInk();
  clearWetSoon();
  scheduleDetail();
}

// The wet layer is low-latency and can show before the ink layer; clear it a frame later.
function clearWetSoon() {
  requestAnimationFrame(() => requestAnimationFrame(() => { if (!live && !erasing) drawLive(); }));
}

// ---- Eraser: removes whole strokes of the selected layer --------------------
let erasing = null;

function boxOf(s) {
  let b = boxes.get(s);
  if (!b) {
    b = [Infinity, Infinity, -Infinity, -Infinity];
    for (let i = 0; i < s.pts.length; i += 2) {
      const x = s.pts[i], y = s.pts[i + 1];
      if (x < b[0]) b[0] = x; if (y < b[1]) b[1] = y;
      if (x > b[2]) b[2] = x; if (y > b[3]) b[3] = y;
    }
    boxes.set(s, b);
  }
  return b;
}

function segDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay, l = dx * dx + dy * dy;
  const t = l ? clamp(((px - ax) * dx + (py - ay) * dy) / l, 0, 1) : 0;
  return Math.hypot(px - ax - t * dx, py - ay - t * dy);
}

function hits(s, x, y, r) {
  const b = boxOf(s);
  if (x < b[0] - r || x > b[2] + r || y < b[1] - r || y > b[3] + r) return false;
  const p = s.pts;
  if (p.length === 2) return Math.hypot(x - p[0], y - p[1]) <= r;
  for (let i = 0; i + 3 < p.length; i += 2) if (segDist(x, y, p[i], p[i + 1], p[i + 2], p[i + 3]) <= r) return true;
  return false;
}

function startErase(e) {
  if (!ready(cur)) return;
  view.setPointerCapture(e.pointerId);
  clearTimeout(detailTimer);
  const o = inkOrigin();
  const [u, v] = toPage(e.clientX, e.clientY, o);
  erasing = { id: e.pointerId, n: cur, o, u, v, cx: e.clientX, cy: e.clientY, items: [] };
  eraseAt(u, v);
  drawLive();
}

function eraseAt(u, v) {
  const E = erasing;
  const strokes = ink.get(E.n);
  if (!strokes?.length || !layers[curLayer].visible) return;
  const r = ERASER_PX / E.o.m + WIDTHS[layers[curLayer].width] / 2;
  // Check along the movement so fast swipes do not skip strokes.
  const steps = Math.max(1, Math.ceil(Math.hypot(u - E.u, v - E.v) / (r / 2)));
  let changed = false;
  for (let k = 1; k <= steps; k++) {
    const x = E.u + (u - E.u) * k / steps, y = E.v + (v - E.v) * k / steps;
    for (let i = strokes.length - 1; i >= 0; i--) {
      const s = strokes[i];
      if (s.layer === curLayer && hits(s, x, y, r)) {
        strokes.splice(i, 1);
        E.items.push({ s, i });
        changed = true;
      }
    }
  }
  E.u = u; E.v = v;
  if (changed) drawInk();
}

function endErase() {
  const E = erasing;
  erasing = null;
  if (E.items.length) { pushUndo(E.n, { t: 'erase', items: E.items }); markDirty(); }
  clearWetSoon();
  scheduleDetail();
}

function penMove(e) {
  const id = live?.id ?? erasing?.id;
  if (id === undefined || e.pointerId !== id) return;
  const list = e.getCoalescedEvents?.();
  const events = list?.length ? list : [e];
  if (live) {
    for (const c of events) addPoint(c.clientX, c.clientY);
  } else {
    for (const c of events) eraseAt(...toPage(c.clientX, c.clientY, erasing.o));
    erasing.cx = e.clientX; erasing.cy = e.clientY;
  }
  drawLive();
}

// Ends a stroke or erase in progress, e.g. when a pedal turns the page mid-stroke.
function finishPenAction() {
  if (live) commitStroke();
  if (erasing) endErase();
}

// ---- Pointer routing -------------------------------------------------------
view.addEventListener('pointerdown', e => {
  if (!doc) return;
  if (e.pointerType === 'touch') {
    if (!palmBlocked()) addTouch(e, true);
    return;
  }
  if (live || erasing) return;
  // The pen's eraser end always erases; the tip follows the selected tool.
  if (e.button === 5 || (e.buttons & 32)) { startErase(e); return; }
  if (e.button !== 0) return;
  if (tool === 'pen') { startStroke(e); return; }
  if (tool === 'eraser') { startErase(e); return; }
  view.setPointerCapture(e.pointerId);
  addTouch(e, false);
});

view.addEventListener(RAW ? 'pointerrawupdate' : 'pointermove', penMove);

view.addEventListener('pointermove', e => {
  const t = touches.get(e.pointerId);
  if (!t) return;
  t.x = e.clientX - vx;
  t.y = e.clientY - vy;
  if (gestureStart && Math.hypot(t.x - t.sx, t.y - t.sy) > TAP_SLOP) gestureStart.moved = true;
  gestureMove();
});

for (const type of ['pointerup', 'pointercancel']) {
  view.addEventListener(type, e => {
    if (live && e.pointerId === live.id) {
      if (type === 'pointerup') addPoint(e.clientX, e.clientY);
      commitStroke();
      return;
    }
    if (erasing && e.pointerId === erasing.id) { endErase(); return; }
    removeTouch(e.pointerId);
  });
}

view.addEventListener('wheel', e => {
  e.preventDefault();
  if (!doc || live || erasing || !ready(cur)) return;
  if (e.ctrlKey) zoomAt(e.clientX - vx, e.clientY - vy, z * Math.exp(-e.deltaY * 0.01));
  else { tx0 -= e.deltaX; ty0 -= e.deltaY; clampPan(); }
  requestDraw();
  scheduleDetail();
}, { passive: false });

for (const type of ['contextmenu', 'selectstart', 'dragstart']) {
  window.addEventListener(type, e => { if (!e.target.closest?.('input')) e.preventDefault(); });
}

// ---- Panels ----------------------------------------------------------------
let openPanel = null, panelAnchor = null;

function togglePanel(panel, anchor) {
  if (openPanel === panel) { closePanel(); return; }
  closePanel();
  openPanel = panel; panelAnchor = anchor;
  panel.hidden = false;
  const r = anchor.getBoundingClientRect(), w = panel.offsetWidth;
  panel.style.left = clamp(r.left + r.width / 2 - w / 2, 6, innerWidth - w - 6) + 'px';
}

function closePanel() {
  if (!openPanel) return;
  openPanel.hidden = true;
  openPanel = panelAnchor = null;
  if (document.activeElement === gotoInput) gotoInput.blur();
}

// A tap outside an open panel only closes it; on the page it does not also draw or pan.
window.addEventListener('pointerdown', e => {
  if (!openPanel || openPanel.contains(e.target) || panelAnchor.contains(e.target) || askDialog.open) return;
  closePanel();
  if (view.contains(e.target)) e.stopPropagation();
}, true);

// Layers
const EYE = '<svg viewBox="0 0 24 24"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>';
function buildLayersPanel() {
  layersPanel.replaceChildren(...layers.map((L, i) => {
    const row = document.createElement('div');
    row.className = 'row';
    row.dataset.i = i;
    row.innerHTML =
      `<button class="pick" data-a="pick" aria-pressed="${i === curLayer}" aria-label="Layer ${i + 1}">${i + 1}</button>` +
      COLORS.map((c, k) => `<button class="sw" data-a="color" data-v="${k}" aria-pressed="${L.color === k}" aria-label="Colour"><i style="--c:${c}"></i></button>`).join('') +
      WIDTHS.map((_, k) => `<button class="wd" data-a="width" data-v="${k}" aria-pressed="${L.width === k}" aria-label="Width"><i style="height:${[2, 4, 7][k]}px"></i></button>`).join('') +
      `<button class="eye" data-a="eye" aria-pressed="${L.visible}" aria-label="Show">${EYE}${L.visible ? '' : '<path d="M3 3l18 18"/>'}</svg></button>`;
    return row;
  }));
}

btn.layer.addEventListener('click', () => { buildLayersPanel(); togglePanel(layersPanel, btn.layer); });
layersPanel.addEventListener('click', e => {
  const b = e.target.closest('button');
  if (!b) return;
  const i = +b.closest('.row').dataset.i, L = layers[i];
  switch (b.dataset.a) {
    case 'pick':
      finishPenAction();
      curLayer = i;
      L.visible = true;
      if (tool !== 'eraser') tool = 'pen';
      closePanel();
      break;
    case 'color': L.color = +b.dataset.v; break;
    case 'width': L.width = +b.dataset.v; break;
    case 'eye': L.visible = !L.visible; break;
  }
  saveLayers();
  drawInk();
  updateUI();
});

// Go to page
btn.goto.addEventListener('click', () => {
  gotoInput.value = '';
  gotoInput.max = total;
  $('goto-total').textContent = `/ ${total}`;
  togglePanel(gotoPanel, btn.goto);
  if (openPanel === gotoPanel) gotoInput.focus();
});
gotoPanel.addEventListener('submit', e => {
  e.preventDefault();
  const n = parseInt(gotoInput.value, 10);
  closePanel();
  if (n) goTo(n);
});

// ---- Bar -------------------------------------------------------------------
btn.prev.addEventListener('click', () => goTo(cur - 1));
btn.next.addEventListener('click', () => goTo(cur + 1));
btn.undo.addEventListener('click', undo);

btn.pen.addEventListener('click', () => {
  finishPenAction();
  if (tool === 'pen') tool = null;
  else {
    // Pen mode starts on layer 1, shown. Coming from the eraser keeps the current layer.
    if (tool === null) curLayer = 0;
    layers[curLayer].visible = true;
    saveLayers();
    drawInk();
    tool = 'pen';
  }
  updateUI();
});

btn.eraser.addEventListener('click', () => {
  finishPenAction();
  tool = tool === 'eraser' ? null : 'eraser';
  updateUI();
});

// ---- Export / import -------------------------------------------------------
async function exportInk() {
  if (!score) return;
  finishPenAction();
  const text = JSON.stringify(serialize(score.name, score.hash, ink));
  const name = score.name.replace(/\.pdf$/i, '') + ' annotations.json';
  if (window.showSaveFilePicker) {
    try {
      const handle = await showSaveFilePicker({ suggestedName: name, types: [{ description: 'Annotations', accept: { 'application/json': ['.json'] } }] });
      const w = await handle.createWritable();
      await w.write(text);
      await w.close();
      return;
    } catch (err) {
      if (err.name === 'AbortError') return;
    }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

// Small modal question; resolves to the value of the button pressed ('cancel' on Escape).
function ask(text, note, buttons) {
  $('ask-text').textContent = text;
  $('ask-note').textContent = note;
  $('ask-note').hidden = !note;
  $('ask-buttons').replaceChildren(...buttons.map(([value, label]) => {
    const b = document.createElement('button');
    b.value = value;
    b.textContent = label;
    return b;
  }));
  askDialog.returnValue = '';
  askDialog.showModal();
  return new Promise(resolve => askDialog.addEventListener('close', () => resolve(askDialog.returnValue || 'cancel'), { once: true }));
}

async function importInk(file) {
  let data;
  try { data = JSON.parse(await file.text()); } catch { data = null; }
  const incoming = score && parsePages(data, total);
  if (!incoming) { alert('This is not an annotations file.'); return; }
  const otherFile = !!data.file?.sha256 && data.file.sha256 !== score.hash;
  const choice = await ask('Import annotations', otherFile ? 'These were made for a different file.' : '',
    [['merge', 'Merge'], ['replace', 'Replace'], ['cancel', 'Cancel']]);
  if (choice !== 'merge' && choice !== 'replace' || !score) return;
  finishPenAction();
  if (choice === 'replace') ink.clear();
  mergeInto(ink, incoming);
  undoStacks.clear();
  markDirty();
  await flushInk();
  drawInk();
  updateUI();
}

importInput.addEventListener('change', () => {
  const f = importInput.files[0];
  importInput.value = '';
  if (f) importInk(f);
});

// ---- Pedals (keyboard) -----------------------------------------------------
const NEXT_KEYS = new Set(['ArrowRight', 'ArrowDown', 'PageDown', ' ']);
const PREV_KEYS = new Set(['ArrowLeft', 'ArrowUp', 'PageUp']);
window.addEventListener('keydown', e => {
  if (e.target.closest?.('input') || askDialog.open) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); undo(); return; }
  if (e.ctrlKey || e.altKey || e.metaKey) return;
  const dir = NEXT_KEYS.has(e.key) ? 1 : PREV_KEYS.has(e.key) ? -1 : 0;
  if (!dir) { if (e.key === 'Escape') closePanel(); return; }
  e.preventDefault();
  if (!e.repeat) goTo(cur + dir);
});

// ---- Full screen and screen wake lock --------------------------------------
if (!document.fullscreenEnabled) menuItem('fullscreen').hidden = true;
function updateFullscreenLabel() {
  menuItem('fullscreen').textContent = document.fullscreenElement ? 'Exit full screen' : 'Full screen';
}
function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  else document.documentElement.requestFullscreen({ navigationUI: 'hide' }).catch(() => {});
}

let wakeLock = null;
async function keepAwake() {
  if (!doc || wakeLock || document.visibilityState !== 'visible' || !navigator.wakeLock) return;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => { wakeLock = null; });
  } catch { /* not allowed right now; retried when the app becomes visible */ }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') keepAwake();
  else { finishPenAction(); flushInk(); savePage(); }
});
window.addEventListener('pagehide', () => { finishPenAction(); flushInk(); savePage(); });

// ---- Start -----------------------------------------------------------------
if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js');
navigator.storage?.persisted?.().then(p => { if (!p) navigator.storage.persist().catch(() => {}); });
const [savedLayers, savedCrop, savedLibrary] = await Promise.all([getMeta('layers'), getMeta('crop'), getMeta('library')]);
if (Array.isArray(savedLayers) && savedLayers.length === DEFAULT_LAYERS.length) layers = savedLayers;
if (typeof savedCrop === 'boolean') cropOn = savedCrop;
library = savedLibrary || null;
updateUI();
migrateOldStorage().then(restoreLast).catch(err => console.error('Could not reopen the last score:', err));

// Exposed for testing in the browser console.
window.scoreReader = {
  goTo, undo,
  state: () => ({
    cur, total, z, tx: tx0, ty: ty0, tool, curLayer, penNear, score: score?.name, path: score?.path,
    cached: [...cache.keys()].sort((a, b) => a - b),
    strokes: (ink.get(cur) || []).map(s => s.layer),
    detail: !!detail, layers: structuredClone(layers), cropOn,
    crop: ready(cur) ? box(cur) : null, dims: dims.get(cur) || null,
  }),
};
