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
const PEN_GRACE_MS = 350;          // keep ignoring touch this long after the pen leaves
const PEN_TIMEOUT_MS = 4000;       // forget the pen if no pen event arrives for this long
const PALM_REVERT_MS = 600;        // undo a zoom/pan a palm started this recently before the pen arrived
const INK = { color: '#000000', width: 0.0024 }; // width is a fraction of the page width

// ---- Elements --------------------------------------------------------------
const $ = id => document.getElementById(id);
const view = $('view'), pageEl = $('page'), hi = $('hi'), countEl = $('count');
const inkCanvas = $('ink'), wetCanvas = $('wet');
const inkCtx = inkCanvas.getContext('2d');
const wetCtx = wetCanvas.getContext('2d', { desynchronized: true });
const btn = { prev: $('prev'), open: $('open'), pen: $('pen'), next: $('next') };
const fileInput = $('file');

// ---- State -----------------------------------------------------------------
let doc = null, total = 0, cur = 0, loadId = 0;
let vw = 1, vh = 1, vx = 0, vy = 0, dpr = 1;   // view size/position in CSS px
let z = 1, tx = 0, ty = 0;                      // zoom relative to fit; page offset in view
const dims = new Map();    // page -> {w, h} in PDF points
const pages = new Map();   // page -> Promise<PDFPageProxy>, only near the current page
const cache = new Map();   // page -> {canvas, key}
const ink = new Map();     // page -> [{layer, pts:[u,v,...]}] in page-width units
let rendering = null;      // {n, task}
let penMode = false;

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const fitOf = n => { const d = dims.get(n); return Math.min(vw / d.w, vh / d.h); };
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
  if (!doc || touches.size || live) return; // retried when the gesture or stroke ends
  const n = cur, d = dims.get(n), base = cache.get(n);
  if (!d || !base) return;
  const S = fitOf(n) * z;
  if (S * dpr <= base.key * 1.05) { clearDetail(); return; }
  if (detail && detail.S === S && detail.tx === tx && detail.ty === ty) return;
  const x0 = Math.floor(Math.max(0, tx) * dpr) / dpr;
  const y0 = Math.floor(Math.max(0, ty) * dpr) / dpr;
  const x1 = Math.min(vw, tx + d.w * S), y1 = Math.min(vh, ty + d.h * S);
  if (x1 <= x0 || y1 <= y0) return;
  const id = loadId, snapTx = tx, snapTy = ty;
  const page = await getPage(n);
  if (id !== loadId || n !== cur || tx !== snapTx || ty !== snapTy || fitOf(n) * z !== S) return;

  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil((x1 - x0) * dpr);
  canvas.height = Math.ceil((y1 - y0) * dpr);
  if (detailTask) detailTask.cancel();
  const task = page.render({
    canvasContext: canvas.getContext('2d', { alpha: false }),
    viewport: page.getViewport({ scale: S * dpr }),
    transform: [1, 0, 0, 1, -(x0 - tx) * dpr, -(y0 - ty) * dpr],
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
  hi.style.transform = `matrix(${k},0,0,${k},${tx - k * detail.tx},${ty - k * detail.ty})`;
}

// ---- Drawing the view ------------------------------------------------------
let raf = 0;
function requestDraw() { if (!raf) raf = requestAnimationFrame(draw); }

function draw() {
  raf = 0;
  if (dims.has(cur)) pageEl.style.transform = `translate(${tx}px,${ty}px) scale(${z})`;
  applyDetailTransform();
  drawInk();
}

function setInkTransform(ctx) {
  const m = fitOf(cur) * z * dims.get(cur).w * dpr;
  ctx.setTransform(m, 0, 0, m, tx * dpr, ty * dpr);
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

function strokePath(s) {
  if (!s.path) { s.path = new Path2D(); tracePath(s.path, s.pts); }
  return s.path;
}

function drawStroke(ctx, s) {
  ctx.strokeStyle = INK.color;
  ctx.lineWidth = INK.width;
  ctx.stroke(strokePath(s));
}

function drawInk() {
  inkCtx.setTransform(1, 0, 0, 1, 0, 0);
  inkCtx.clearRect(0, 0, inkCanvas.width, inkCanvas.height);
  const strokes = ink.get(cur);
  if (!strokes?.length || !dims.has(cur)) return;
  setInkTransform(inkCtx);
  for (const s of strokes) drawStroke(inkCtx, s);
}

// ---- Placement -------------------------------------------------------------
function clampPan() {
  const d = dims.get(cur);
  if (!d) return;
  const S = fitOf(cur) * z, W = d.w * S, H = d.h * S;
  tx = W <= vw ? (vw - W) / 2 : clamp(tx, vw - W, 0);
  ty = H <= vh ? (vh - H) / 2 : clamp(ty, vh - H, 0);
}

function zoomAt(px, py, nz) {
  nz = clamp(nz, 1, MAX_ZOOM);
  const k = nz / z;
  tx = px - (px - tx) * k;
  ty = py - (py - ty) * k;
  z = nz;
  clampPan();
}

// ---- Navigation ------------------------------------------------------------
async function goTo(n) {
  if (!doc) return;
  n = clamp(n, 1, total);
  if (n === cur) return;
  const first = cur === 0;
  if (live) cancelStroke();
  cur = n;
  updateUI();
  clearDetail();
  if (rendering && rendering.n !== cur && !cache.has(cur)) rendering.task.cancel();
  evict();
  if (!dims.has(n)) {
    pageEl.replaceChildren();
    const id = loadId;
    try { await getPage(n); } catch { dims.set(n, { w: 612, h: 792 }); }
    if (id !== loadId || cur !== n) return;
  }
  if (first) z = 1;
  ty = Infinity; // clamps to the top of the new page when zoomed
  clampPan();
  mountBase();
  draw();
  pump();
  scheduleDetail();
}

function updateUI() {
  countEl.textContent = doc ? `${cur} / ${total}` : '';
  btn.prev.disabled = !doc || cur <= 1;
  btn.next.disabled = !doc || cur >= total;
  btn.pen.disabled = !doc;
  btn.pen.setAttribute('aria-pressed', String(penMode && !!doc));
}

async function openPdf(data) {
  const id = ++loadId;
  if (live) cancelStroke();
  clearDetail();
  rendering?.task.cancel();
  for (const e of cache.values()) freeCanvas(e.canvas);
  cache.clear(); pages.clear(); dims.clear(); ink.clear();
  pageEl.replaceChildren();
  pageEl.hidden = true;
  const old = doc;
  doc = null; total = 0; cur = 0;
  updateUI(); draw();
  old?.destroy();
  // Character maps are served by the service worker; on a first visit, give it a moment to start.
  if ('serviceWorker' in navigator) await Promise.race([navigator.serviceWorker.ready, new Promise(r => setTimeout(r, 3000))]);
  const d = await pdfjs.getDocument({ ...DOC_OPTIONS, data }).promise;
  if (id !== loadId) { d.destroy(); return; }
  doc = d;
  total = d.numPages;
  await goTo(1);
}

// ---- Layout ----------------------------------------------------------------
function layout() {
  const r = view.getBoundingClientRect();
  vx = r.left; vy = r.top;
  const nd = window.devicePixelRatio || 1;
  const changed = r.width !== vw || r.height !== vh || nd !== dpr;
  vw = r.width || 1; vh = r.height || 1; dpr = nd;
  for (const c of [inkCanvas, wetCanvas]) {
    c.width = Math.round(vw * dpr);
    c.height = Math.round(vh * dpr);
  }
  if (live) cancelStroke();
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
// While a pen is hovering or touching, all finger/palm input is ignored.
let penNear = false, penGoneAt = -1e9, penTimer = 0;
const blockedTouches = new Set();

function penSeen() {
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

// A palm resting on the bar must not press buttons.
window.addEventListener('pointerdown', e => {
  if (e.pointerType === 'touch' && palmBlocked()) {
    blockedTouches.add(e.pointerId);
    setTimeout(() => blockedTouches.delete(e.pointerId), 5000);
  }
}, true);
window.addEventListener('click', e => {
  if (e.pointerType === 'touch' && (blockedTouches.has(e.pointerId) || palmBlocked())) {
    e.preventDefault();
    e.stopImmediatePropagation();
  }
}, true);

// ---- Zoom and pan (fingers; pen/mouse when pen mode is off) ----------------
const touches = new Map(); // pointerId -> {x, y, touch}
let gesture = null, gestureStart = null;

function rebase() {
  const p = [...touches.values()];
  if (!p.length) { gesture = null; return; }
  const [a, b] = p;
  gesture = {
    cx: b ? (a.x + b.x) / 2 : a.x,
    cy: b ? (a.y + b.y) / 2 : a.y,
    d: b ? Math.hypot(a.x - b.x, a.y - b.y) : 0,
    z, tx, ty,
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
  tx = cx - (g.cx - g.tx) * k;
  ty = cy - (g.cy - g.ty) * k;
  clampPan();
  requestDraw();
}

function addTouch(e, isTouch) {
  if (!touches.size) gestureStart = { z, tx, ty, t: performance.now() };
  touches.set(e.pointerId, { x: e.clientX - vx, y: e.clientY - vy, touch: isTouch });
  rebase();
  clearTimeout(detailTimer);
}

function removeTouch(id) {
  if (!touches.delete(id)) return;
  rebase();
  if (!touches.size) { gestureStart = null; scheduleDetail(); }
}

// Called when the pen arrives: drop finger contacts (likely a palm) and undo what they just did.
function dropTouches() {
  let dropped = false;
  for (const [id, t] of touches) if (t.touch) { touches.delete(id); dropped = true; }
  if (!dropped) return;
  if (gestureStart && performance.now() - gestureStart.t < PALM_REVERT_MS) {
    ({ z, tx, ty } = gestureStart);
    clampPan();
    requestDraw();
  }
  rebase();
  if (!touches.size) { gestureStart = null; scheduleDetail(); }
}

// ---- Pen strokes -----------------------------------------------------------
let live = null;
const RAW = 'onpointerrawupdate' in window; // lowest-latency pen events (Chromium)

function startStroke(e) {
  const d = dims.get(cur);
  if (!d) return;
  view.setPointerCapture(e.pointerId);
  clearTimeout(detailTimer);
  const m = fitOf(cur) * z * d.w; // CSS px per page-width unit
  const u = (e.clientX - vx - tx) / m, v = (e.clientY - vy - ty) / m;
  live = { id: e.pointerId, n: cur, m, eps: 0.35 / m, pts: [u, v], sx: u, sy: v, rx: u, ry: v };
  drawLive();
}

function addPoint(cx, cy) {
  const L = live;
  const u = (cx - vx - tx) / L.m, v = (cy - vy - ty) / L.m;
  L.rx = u; L.ry = v;
  L.sx += (u - L.sx) * (1 - SMOOTHING);
  L.sy += (v - L.sy) * (1 - SMOOTHING);
  const n = L.pts.length;
  if (Math.hypot(L.sx - L.pts[n - 2], L.sy - L.pts[n - 1]) >= L.eps) L.pts.push(L.sx, L.sy);
}

function penMove(e) {
  if (!live || e.pointerId !== live.id) return;
  const list = e.getCoalescedEvents?.();
  if (list?.length) for (const c of list) addPoint(c.clientX, c.clientY);
  else addPoint(e.clientX, e.clientY);
  drawLive();
}

function drawLive() {
  wetCtx.setTransform(1, 0, 0, 1, 0, 0);
  wetCtx.clearRect(0, 0, wetCanvas.width, wetCanvas.height);
  if (!live) return;
  setInkTransform(wetCtx);
  wetCtx.strokeStyle = INK.color;
  wetCtx.lineWidth = INK.width;
  wetCtx.beginPath();
  tracePath(wetCtx, live.pts);
  wetCtx.lineTo(live.rx, live.ry); // reach the pen tip; the smoothed path trails slightly
  wetCtx.stroke();
}

function endStroke(e) {
  const L = live;
  addPoint(e.clientX, e.clientY);
  const n = L.pts.length;
  if (L.rx !== L.pts[n - 2] || L.ry !== L.pts[n - 1]) L.pts.push(L.rx, L.ry);
  live = null;
  const s = { layer: 0, pts: L.pts.map(x => Math.round(x * 1e5) / 1e5) };
  let list = ink.get(L.n);
  if (!list) ink.set(L.n, list = []);
  list.push(s);
  if (L.n === cur) { setInkTransform(inkCtx); drawStroke(inkCtx, s); }
  clearWetSoon();
  scheduleDetail();
}

function cancelStroke() {
  live = null;
  drawLive();
}

// The wet layer is low-latency and can show before the ink layer; clear it a frame later.
function clearWetSoon() {
  requestAnimationFrame(() => requestAnimationFrame(() => { if (!live) drawLive(); }));
}

// ---- Pointer routing -------------------------------------------------------
view.addEventListener('pointerdown', e => {
  if (!doc) return;
  if (e.pointerType === 'touch') {
    if (!palmBlocked()) addTouch(e, true);
    return;
  }
  if (e.button !== 0) return;
  // Pen tip (or mouse) draws in pen mode; otherwise it pans like a finger.
  if (penMode && !(e.buttons & 32)) { startStroke(e); return; }
  view.setPointerCapture(e.pointerId);
  addTouch(e, false);
});

view.addEventListener(RAW ? 'pointerrawupdate' : 'pointermove', penMove);

view.addEventListener('pointermove', e => {
  const t = touches.get(e.pointerId);
  if (!t) return;
  t.x = e.clientX - vx;
  t.y = e.clientY - vy;
  gestureMove();
});

for (const type of ['pointerup', 'pointercancel']) {
  view.addEventListener(type, e => {
    if (live && e.pointerId === live.id) {
      if (type === 'pointerup') endStroke(e); else cancelStroke();
      return;
    }
    removeTouch(e.pointerId);
  });
}

view.addEventListener('wheel', e => {
  e.preventDefault();
  if (!doc || live || !dims.has(cur)) return;
  if (e.ctrlKey) zoomAt(e.clientX - vx, e.clientY - vy, z * Math.exp(-e.deltaY * 0.01));
  else { tx -= e.deltaX; ty -= e.deltaY; clampPan(); }
  requestDraw();
  scheduleDetail();
}, { passive: false });

for (const type of ['contextmenu', 'selectstart', 'dragstart']) {
  window.addEventListener(type, e => e.preventDefault());
}

// ---- Bar -------------------------------------------------------------------
btn.prev.addEventListener('click', () => goTo(cur - 1));
btn.next.addEventListener('click', () => goTo(cur + 1));
btn.open.addEventListener('click', () => fileInput.click());
btn.pen.addEventListener('click', () => { penMode = !penMode; updateUI(); });

fileInput.addEventListener('change', async () => {
  const f = fileInput.files[0];
  fileInput.value = '';
  if (!f) return;
  try {
    await openPdf(new Uint8Array(await f.arrayBuffer()));
  } catch (err) {
    console.error(err);
    alert('This file could not be opened.');
  }
});

updateUI();

if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js');

// Exposed for testing in the browser console.
window.scoreReader = { openPdf, goTo, state: () => ({ cur, total, z, tx, ty, penMode, penNear, cached: [...cache.keys()].sort((a, b) => a - b), strokes: ink.get(cur)?.length || 0, detail: !!detail }) };
