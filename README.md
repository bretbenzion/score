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

## How it works

**Bar, left to right:** previous page, file menu, pen, eraser, undo, layers, go to page, next page.

- **Pages:** the page is fitted to the screen. The current page and 2 pages on each side are rendered and kept ready, and all other pages are freed. Pinch to zoom (up to 8×) and drag to pan with fingers. After zooming, the visible area is re-rendered at full resolution.
- **Pen:** tapping Pen selects layer 1 and shows it. The pen draws with an even line width and mild smoothing. Fingers still zoom and pan. Coming from the eraser keeps the current layer.
- **Layers:** the layers button shows the current layer. Its panel has 3 layers, each with 6 colours, 3 widths and show/hide. Changing a colour or width restyles the existing marks on that layer. Tapping a layer number draws on that layer. Layer settings apply to all scores.
- **Eraser:** removes whole strokes on the selected layer only. The pen's eraser end always erases.
- **Undo:** use the undo button, a two-finger tap or Ctrl+Z. Undo works per page and lasts until the app closes.
- **Palm rejection:** while the pen hovers near the screen, and for 350 ms after it leaves, touches on the page are ignored. If a palm started a zoom or pan less than 0.6 s before the pen arrived, that zoom or pan is undone. All buttons, including the page arrows, ignore touch while the pen is near and for 1 s after it leaves. A touch that began before the pen arrived is ignored too. Tapping a button with the pen still works.
- **Files:** every opened PDF is copied into the app's storage, identified by its contents rather than its name. Annotations are saved per page, and the last page viewed is saved per score. On launch, the last score reopens at the last page. The app asks the browser to keep this storage permanently.
- **File menu:** open file, then the stored scores with the most recent first and the open one in bold, then export annotations, import annotations and full screen. Tap a score to open it at its last page. The bin icon deletes a score's PDF copy and its annotations, after asking. Export writes a `.json` file. Import asks each time whether to merge or replace, and says so if the file was made for a different PDF. Merging skips strokes that are already present.
- **Pedals:** Page Down, Right arrow, Down arrow and Space go to the next page. Page Up, Left arrow and Up arrow go to the previous page. Holding a key down repeats nothing.
- **Screen:** the screen stays awake while a score is open.

## Tuning

The constants at the top of `app.js`:

| Constant | Default | Effect |
|---|---|---|
| `SMOOTHING` | 0.45 | 0 = raw pen; higher = smoother but more lag |
| `PEN_GRACE_MS` | 350 | How long touches on the page stay ignored after the pen leaves |
| `BUTTON_LOCK_MS` | 1000 | How long buttons ignore touch after the pen leaves |
| `PEN_TIMEOUT_MS` | 4000 | How long without any pen event before the pen counts as gone |
| `PALM_REVERT_MS` | 600 | How recent a palm zoom or pan must be to get undone |
| `ERASER_PX` | 9 | Eraser radius on screen |
| `COLORS`, `WIDTHS` | | The colour set and the 3 line widths (fractions of the page width) |
