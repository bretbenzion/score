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

// Ink colours (a small fixed set) and line widths (fractions of the page width).
const COLORS = ['#000000', '#e02020', '#1e5fd8', '#18963a', '#f08a00', '#8a3fc8'];
const WIDTHS = [0.0013, 0.0024, 0.0045];
const DEFAULT_LAYERS = [
  { color: 0, width: 1, visible: true },
  { color: 1, width: 1, visible: true },
  { color: 2, width: 1, visible: true },
];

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
const menu = $('menu'), layersPanel = $('layers'), gotoPanel = $('goto-panel');
const gotoInput = $('goto-n'), askDialog = $('ask');
const fileInput = $('file'), importInput = $('import-file');

// ---- Storage (IndexedDB) ---------------------------------------------------
// files:  sha256 -> {name, blob}            copy of every opened PDF
// scores: sha256 -> {hash, name, opened}    the list in the file menu
// ink:    [sha256, page] -> {page, strokes}
// meta:   'last' -> sha256, 'page:<sha256>' -> page, 'layers' -> layer settings
const db = await new Promise(resolve => {
  const req = indexedDB.open('score-reader', 2);
  req.onupgradeneeded = e => {
    const d = req.result, t = req.transaction;
    for (const s of ['files', 'scores', 'ink', 'meta']) if (!d.objectStoreNames.contains(s)) d.createObjectStore(s);
    if (e.oldVersion === 1) {
      // List scores stored by the previous version.
      t.objectStore('files').openCursor().onsuccess = ev => {
        const c = ev.target.result;
        if (!c) return;
        t.objectStore('scores').put({ hash: c.key, name: c.value.name, opened: 0 }, c.key);
        c.continue();
      };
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
let score = null;                               // {hash, name}
let vw = 1, vh = 1, vx = 0, vy = 0, dpr = 1;   // view size/position in CSS px
let z = 1, tx0 = 0, ty0 = 0;                    // zoom relative to fit; page offset in view
const dims = new Map();    // page -> {w, h} in PDF points
const pages = new Map();   // page -> Promise<PDFPageProxy>, only near the current page
const cache = new Map();   // page -> {canvas, key}
const ink = new Map();     // page -> [{layer, pts:[u,v,...]}] in page-width units
const undoStacks = new Map(); // page -> [{t:'add', s} | {t:'erase', items:[{s, i}]}]
let rendering = null;      // {n, task}
let tool = null;           // null | 'pen' | 'eraser'
let layers = structuredClone(DEFAULT_LAYERS);
let curLayer = 0;

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const fitOf = n => { const d = dims.get(n); return Math.min(vw / d.w, vh / d.h); };
const pageScale = () => fitOf(cur) * z * dims.get(cur).w; // CSS px per page-width unit
function baseKey(n) {
  const d = dims.get(n);
  let s = fitOf(n) * dpr;
  if (d.w * d.h * s * s > MAX_CANVAS_AREA) s = Math.sqrt(MAX_CANVAS_AREA / (d.w * d.h));
  return Math.round(s * 1e4) / 1e4;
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
    if (!dims.has(n)) return n;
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
    if (Math.abs(n - cur) > KEEP && rendering?.n !== n) {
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
    const page = await getPage(n);
    if (id !== loadId || Math.abs(n - cur) > KEEP) return;
    const key = baseKey(n);
    if (cache.get(n)?.key === key) return;
    const viewport = page.getViewport({ scale: key });
    canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.floor(viewport.width));
    canvas.height = Math.max(1, Math.floor(viewport.height));
    const task = page.render({ canvasContext: canvas.getContext('2d', { alpha: false }), viewport });
    rendering = { n, task };
    try {
      await task.promise;
    } finally {
      if (rendering?.task === task) rendering = null;
    }
    if (id !== loadId || Math.abs(n - cur) > KEEP) { freeCanvas(canvas); return; }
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
    const blank = document.createElement('canvas');
    blank.width = blank.height = 1;
    cache.set(n, { canvas: blank, key: baseKey(n) });
    if (n === cur) mountBase();
  }
}

function mountBase() {
  const d = dims.get(cur);
  if (!d) return;
  const f = fitOf(cur);
  pageEl.style.width = d.w * f + 'px';
  pageEl.style.height = d.h * f + 'px';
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
  const n = cur, d = dims.get(n), base = cache.get(n);
  if (!d || !base) return;
  const S = fitOf(n) * z;
  if (S * dpr <= base.key * 1.05) { clearDetail(); return; }
  if (detail && detail.S === S && detail.tx === tx0 && detail.ty === ty0) return;
  const x0 = Math.floor(Math.max(0, tx0) * dpr) / dpr;
  const y0 = Math.floor(Math.max(0, ty0) * dpr) / dpr;
  const x1 = Math.min(vw, tx0 + d.w * S), y1 = Math.min(vh, ty0 + d.h * S);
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
    transform: [1, 0, 0, 1, -(x0 - tx0) * dpr, -(y0 - ty0) * dpr],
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
  if (dims.has(cur)) pageEl.style.transform = `translate(${tx0}px,${ty0}px) scale(${z})`;
  applyDetailTransform();
  drawInk();
}

function setInkTransform(ctx) {
  const m = pageScale() * dpr;
  ctx.setTransform(m, 0, 0, m, tx0 * dpr, ty0 * dpr);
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
  if (!strokes?.length || !dims.has(cur)) return;
  setInkTransform(inkCtx);
  layers.forEach((L, i) => {
    if (!L.visible) return;
    inkCtx.strokeStyle = COLORS[L.color];
    inkCtx.lineWidth = WIDTHS[L.width];
    for (const s of strokes) if (s.layer === i) inkCtx.stroke(pathOf(s));
  });
}

// ---- Placement -------------------------------------------------------------
function clampPan() {
  const d = dims.get(cur);
  if (!d) return;
  const S = fitOf(cur) * z, W = d.w * S, H = d.h * S;
  tx0 = W <= vw ? (vw - W) / 2 : clamp(tx0, vw - W, 0);
  ty0 = H <= vh ? (vh - H) / 2 : clamp(ty0, vh - H, 0);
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
let pageSaveTimer = 0;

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
  if (!dims.has(n)) {
    pageEl.replaceChildren();
    drawInk();
    const id = loadId;
    try { await getPage(n); } catch { dims.set(n, { w: 612, h: 792 }); }
    if (id !== loadId || cur !== n) return;
  }
  if (first) z = 1;
  ty0 = Infinity; // clamps to the top of the new page when zoomed
  clampPan();
  mountBase();
  draw();
  pump();
  scheduleDetail();
  if (score) {
    const key = 'page:' + score.hash;
    clearTimeout(pageSaveTimer);
    pageSaveTimer = setTimeout(() => setMeta(key, n), 300);
  }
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
  for (const act of ['export', 'import']) menu.querySelector(`[data-act="${act}"]`).disabled = !doc;
  if (!layersPanel.hidden) buildLayersPanel();
}

// ---- Opening scores --------------------------------------------------------
async function openFromFile(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const hash = await sha256(bytes);
  if (score?.hash === hash) return;
  const name = file.name;
  try {
    const known = await tx('files', 'readonly', s => s.count(hash));
    if (!known) await tx('files', 'readwrite', s => s.put({ name, blob: new Blob([bytes], { type: 'application/pdf' }) }, hash));
    await markOpened(hash, name);
  } catch (err) {
    console.error(err);
    alert('Not enough storage to keep a copy of this file.');
  }
  navigator.storage?.persist?.().catch(() => {});
  await openPdf(bytes, { hash, name, page: (await getMeta('page:' + hash)) || 1 });
}

async function markOpened(hash, name) {
  await tx('scores', 'readwrite', s => s.put({ hash, name, opened: Date.now() }, hash));
  await setMeta('last', hash);
}

async function openStored(hash) {
  if (score?.hash === hash) return;
  const rec = await tx('files', 'readonly', s => s.get(hash)).catch(() => null);
  if (!rec) return;
  await markOpened(hash, rec.name).catch(console.error);
  const page = (await getMeta('page:' + hash)) || 1;
  await openPdf(new Uint8Array(await rec.blob.arrayBuffer()), { hash, name: rec.name, page });
}

async function restoreLast() {
  const hash = await getMeta('last');
  if (hash) await openStored(hash);
}

// Closes the current score. With discard, unsaved changes are dropped (the score is being deleted).
async function closeScore(discard) {
  const id = ++loadId;
  if (discard) {
    live = erasing = null;
    drawLive();
    dirty.clear();
    clearTimeout(inkSaveTimer);
    clearTimeout(pageSaveTimer);
  } else {
    finishPenAction();
    await flushInk();
  }
  clearDetail();
  rendering?.task.cancel();
  for (const e of cache.values()) freeCanvas(e.canvas);
  cache.clear(); pages.clear(); dims.clear(); ink.clear(); undoStacks.clear();
  pageEl.replaceChildren();
  pageEl.hidden = true;
  const old = doc;
  doc = null; total = 0; cur = 0; score = null;
  updateUI(); draw();
  old?.loadingTask.destroy().catch(() => {});
  wakeLock?.release().catch(() => {});
  return id;
}

async function openPdf(data, info) {
  const id = await closeScore(false);
  if (id !== loadId) return;
  // Character maps are served by the service worker; on a first visit, give it a moment to start.
  if ('serviceWorker' in navigator) await Promise.race([navigator.serviceWorker.ready, new Promise(r => setTimeout(r, 3000))]);
  const [d, records] = await Promise.all([
    pdfjs.getDocument({ ...DOC_OPTIONS, data }).promise,
    tx('ink', 'readonly', s => s.getAll(IDBKeyRange.bound([info.hash, 0], [info.hash, Infinity]))).catch(() => []),
  ]);
  if (id !== loadId) { d.loadingTask.destroy().catch(() => {}); return; }
  for (const r of records || []) ink.set(r.page, r.strokes);
  doc = d;
  total = d.numPages;
  score = { hash: info.hash, name: info.name };
  await goTo(clamp(info.page || 1, 1, total));
  keepAwake();
}

// ---- Saving annotations ----------------------------------------------------
const dirty = new Set();
let inkSaveTimer = 0;

function markDirty(n) {
  dirty.add(n);
  clearTimeout(inkSaveTimer);
  inkSaveTimer = setTimeout(flushInk, 400);
}

async function flushInk() {
  clearTimeout(inkSaveTimer);
  if (!score || !dirty.size) return;
  const hash = score.hash, list = [...dirty];
  dirty.clear();
  const records = list.map(n => [n, (ink.get(n) || []).map(({ layer, pts }) => ({ layer, pts }))]);
  await tx('ink', 'readwrite', s => {
    for (const [n, strokes] of records) {
      if (strokes.length) s.put({ page: n, strokes }, [hash, n]);
      else s.delete([hash, n]);
    }
  }).catch(console.error);
}

function saveLayers() { setMeta('layers', layers); }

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
  markDirty(cur);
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
  if (changed && doc && dims.has(cur)) {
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
  if (!a || !gesture || !dims.has(cur)) return;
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

const toPage = (cx, cy, m) => [(cx - vx - tx0) / m, (cy - vy - ty0) / m];

function startStroke(e) {
  if (!dims.has(cur)) return;
  view.setPointerCapture(e.pointerId);
  clearTimeout(detailTimer);
  if (!layers[curLayer].visible) { layers[curLayer].visible = true; saveLayers(); drawInk(); }
  const m = pageScale();
  const [u, v] = toPage(e.clientX, e.clientY, m);
  live = { id: e.pointerId, n: cur, layer: curLayer, m, eps: 0.35 / m, pts: [u, v], sx: u, sy: v, rx: u, ry: v };
  drawLive();
}

function addPoint(cx, cy) {
  const L = live;
  const [u, v] = toPage(cx, cy, L.m);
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
  markDirty(L.n);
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
  if (!dims.has(cur)) return;
  view.setPointerCapture(e.pointerId);
  clearTimeout(detailTimer);
  const m = pageScale();
  const [u, v] = toPage(e.clientX, e.clientY, m);
  erasing = { id: e.pointerId, n: cur, m, u, v, cx: e.clientX, cy: e.clientY, items: [] };
  eraseAt(u, v);
  drawLive();
}

function eraseAt(u, v) {
  const E = erasing;
  const strokes = ink.get(E.n);
  if (!strokes?.length || !layers[curLayer].visible) return;
  const r = ERASER_PX / E.m + WIDTHS[layers[curLayer].width] / 2;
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
  if (E.items.length) { pushUndo(E.n, { t: 'erase', items: E.items }); markDirty(E.n); }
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
    for (const c of events) eraseAt(...toPage(c.clientX, c.clientY, erasing.m));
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
  if (!doc || live || erasing || !dims.has(cur)) return;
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

// File menu: open, stored scores (most recent first), export, import, full screen
const scoreList = $('scores');
const TRASH = '<svg viewBox="0 0 24 24"><path d="M4 7h16 M9 7V4.5h6V7 M6.5 7l1 13h9l1-13 M10 11v5.5 M14 11v5.5"/></svg>';

async function renderScoreList() {
  const list = ((await tx('scores', 'readonly', s => s.getAll()).catch(() => [])) || [])
    .sort((a, b) => b.opened - a.opened);
  scoreList.replaceChildren(...list.map(rec => {
    const row = document.createElement('div');
    row.className = 'score';
    const open = document.createElement('button');
    open.className = 'score-open';
    open.dataset.hash = rec.hash;
    open.textContent = rec.name;
    if (rec.hash === score?.hash) open.setAttribute('aria-current', 'true');
    const del = document.createElement('button');
    del.className = 'score-del';
    del.dataset.hash = rec.hash;
    del.setAttribute('aria-label', 'Delete');
    del.innerHTML = TRASH;
    row.append(open, del);
    return row;
  }));
}

btn.open.addEventListener('click', async () => {
  if (openPanel === menu) { closePanel(); return; }
  updateFullscreenLabel();
  await renderScoreList();
  togglePanel(menu, btn.open);
});

menu.addEventListener('click', e => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.classList.contains('score-del')) { deleteScore(b.dataset.hash); return; }
  closePanel();
  if (b.classList.contains('score-open')) {
    openStored(b.dataset.hash).catch(err => { console.error(err); alert('This file could not be opened.'); });
    return;
  }
  const act = b.dataset.act;
  if (act === 'open') fileInput.click();
  else if (act === 'export') exportInk();
  else if (act === 'import') importInput.click();
  else if (act === 'fullscreen') toggleFullscreen();
});

async function deleteScore(hash) {
  const rec = await tx('scores', 'readonly', s => s.get(hash)).catch(() => null);
  const choice = await ask(`Delete “${rec?.name ?? 'this score'}” and its annotations?`, '', [['delete', 'Delete'], ['cancel', 'Cancel']]);
  if (choice !== 'delete') return;
  if (score?.hash === hash) await closeScore(true);
  if (db) {
    await new Promise(resolve => {
      const t = db.transaction(['files', 'scores', 'ink', 'meta'], 'readwrite');
      t.objectStore('files').delete(hash);
      t.objectStore('scores').delete(hash);
      t.objectStore('ink').delete(IDBKeyRange.bound([hash, 0], [hash, Infinity]));
      const meta = t.objectStore('meta');
      meta.delete('page:' + hash);
      meta.get('last').onsuccess = ev => { if (ev.target.result === hash) meta.delete('last'); };
      t.oncomplete = t.onerror = t.onabort = resolve;
    });
  }
  await renderScoreList();
}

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

fileInput.addEventListener('change', async () => {
  const f = fileInput.files[0];
  fileInput.value = '';
  if (!f) return;
  try {
    await openFromFile(f);
  } catch (err) {
    console.error(err);
    alert('This file could not be opened.');
  }
});

// ---- Export / import -------------------------------------------------------
const FORMAT = 'score-reader-annotations';

async function exportInk() {
  if (!score) return;
  finishPenAction();
  await flushInk();
  const out = {};
  for (const [n, list] of [...ink].sort((a, b) => a[0] - b[0])) {
    if (list.length) out[n] = list.map(({ layer, pts }) => ({ layer, pts }));
  }
  const text = JSON.stringify({ format: FORMAT, version: 1, file: { name: score.name, sha256: score.hash }, pages: out });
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

const validStroke = s => s && Number.isInteger(s.layer) && s.layer >= 0 && s.layer < layers.length
  && Array.isArray(s.pts) && s.pts.length >= 2 && s.pts.length % 2 === 0 && s.pts.every(Number.isFinite);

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
  if (data?.format !== FORMAT || !data.pages || typeof data.pages !== 'object') {
    alert('This is not an annotations file.');
    return;
  }
  const otherFile = !!data.file?.sha256 && data.file.sha256 !== score.hash;
  const choice = await ask('Import annotations', otherFile ? 'These were made for a different file.' : '',
    [['merge', 'Merge'], ['replace', 'Replace'], ['cancel', 'Cancel']]);
  if (choice !== 'merge' && choice !== 'replace' || !score) return;
  finishPenAction();
  if (choice === 'replace') {
    for (const n of ink.keys()) dirty.add(n);
    ink.clear();
  }
  const sig = s => s.layer + ':' + s.pts.join(',');
  for (const [key, list] of Object.entries(data.pages)) {
    const n = Number(key);
    if (!Number.isInteger(n) || n < 1 || n > total || !Array.isArray(list)) continue;
    const strokes = ink.get(n) || [];
    const seen = new Set(strokes.map(sig));
    for (const s of list.filter(validStroke)) {
      const t = { layer: s.layer, pts: s.pts.map(Number) };
      if (!seen.has(sig(t))) { strokes.push(t); seen.add(sig(t)); }
    }
    ink.set(n, strokes);
    dirty.add(n);
  }
  undoStacks.clear();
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
const fullscreenItem = menu.querySelector('[data-act="fullscreen"]');
if (!document.fullscreenEnabled) fullscreenItem.hidden = true;
function updateFullscreenLabel() {
  fullscreenItem.textContent = document.fullscreenElement ? 'Exit full screen' : 'Full screen';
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
  else { finishPenAction(); flushInk(); }
});
window.addEventListener('pagehide', () => { finishPenAction(); flushInk(); });

// ---- Start -----------------------------------------------------------------
if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js');
navigator.storage?.persisted?.().then(p => { if (!p) navigator.storage.persist().catch(() => {}); });
const savedLayers = await getMeta('layers');
if (Array.isArray(savedLayers) && savedLayers.length === DEFAULT_LAYERS.length) layers = savedLayers;
updateUI();
restoreLast().catch(err => console.error('Could not reopen the last score:', err));

// Exposed for testing in the browser console.
window.scoreReader = {
  goTo, undo,
  state: () => ({
    cur, total, z, tx: tx0, ty: ty0, tool, curLayer, penNear, score: score?.name,
    cached: [...cache.keys()].sort((a, b) => a - b),
    strokes: (ink.get(cur) || []).map(s => s.layer),
    detail: !!detail, layers: structuredClone(layers),
  }),
};
