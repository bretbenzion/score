# Score Reader

Offline PDF reader for piano scores, with pen annotation. Static PWA for GitHub Pages; no build step and no CDN. PDF.js 6.2 is bundled in `vendor/pdfjs/`.

## What's in vendor/pdfjs (22 files)

| File | Purpose |
|---|---|
| `pdf.min.js`, `pdf.worker.min.js` | PDF.js itself; the worker parses and draws pages off the main thread |
| `standard_fonts/` (14) | Stand-ins for Helvetica, Times, Courier, Symbol and Dingbats, used when a PDF does not embed them (common for titles and tempo marks) |
| `wasm/jbig2.wasm`, `wasm/openjpeg.wasm` | Decoders for scanned pages (JBIG2 black-and-white, JPEG 2000) |
| `wasm/qcms_bg.wasm`, `iccs/` | Colour profiles in scanned images |
| `cmaps.pack` | 169 character maps for PDFs whose Chinese, Japanese or Korean fonts are not embedded, packed into one file that `sw.js` unpacks |
| `LICENSES.txt` | Licences for all of the above |

## Deploy to GitHub Pages

1. Put the contents of this folder at the root of a repository and push.
2. Go to **Settings → Pages → Build and deployment**, set the source to **Deploy from a branch**, and choose `main` / `(root)`.
3. Open `https://<user>.github.io/<repo>/` in Edge or Chrome on the tablet, then choose **Install** in the address bar.

`.gitignore` blocks `*.pdf`, so sheet music cannot be committed by accident.

## After changing any file

Run `node tools/build.mjs`. This updates the service worker's file list and cache version. If you skip it, installed copies keep the old cached files.

To update PDF.js, run `npm i pdfjs-dist`, then `node tools/build.mjs node_modules/pdfjs-dist`.

## Phase 1 (this version)

- Single-page view that fits the page to the screen. The current page and 2 pages on each side are rendered and kept ready. All other pages are freed.
- Pinch to zoom (up to 8×) and drag to pan with fingers. After zooming, the visible area is re-rendered at full resolution.
- Pen mode: the pen draws in black with an even line width and mild smoothing. Fingers still zoom and pan.
- Palm rejection: while the pen hovers near the screen, and for 350 ms after it leaves, all touch input is ignored. That includes the buttons. If a palm started a zoom or pan less than 0.6 s before the pen arrived, that zoom or pan is undone.
- Works offline once loaded. Marks are kept in memory only for now. Saving, layers, eraser and undo come in phase 2.

## Tuning

The constants at the top of `app.js`:

| Constant | Default | Effect |
|---|---|---|
| `SMOOTHING` | 0.45 | 0 = raw pen; higher = smoother but more lag |
| `PEN_GRACE_MS` | 350 | How long touch stays ignored after the pen leaves |
| `PEN_TIMEOUT_MS` | 4000 | How long without any pen event before the pen counts as gone |
| `PALM_REVERT_MS` | 600 | How recent a palm zoom or pan must be to get undone |
| `INK.width` | 0.0024 | Line width as a fraction of the page width |
