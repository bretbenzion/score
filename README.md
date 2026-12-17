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

- **Pages:** each page is shown cropped to its music. The crop removes white margins and any dark scanner edges, keeps a thin border, and always includes your annotations. Cropping enlarges a page by at most 1.6×, so a near-empty last page is not blown up. Pages are centred across and aligned to the top, with no frame around them. Cropping can be turned off in the File menu. The current page and 2 pages on each side are rendered and kept ready, and all other pages are freed. Pinch to zoom (up to 8×) and drag to pan with fingers. After zooming, the visible area is re-rendered at full resolution.
- **Pen:** tapping Pen selects layer 1 and shows it. The pen draws with an even line width and mild smoothing. Fingers still zoom and pan. Coming from the eraser keeps the current layer.
- **Layers:** the layers button shows the current layer. Its panel has 3 layers, each with 6 colours, 3 widths and show/hide. Changing a colour or width restyles the existing marks on that layer. Tapping a layer number draws on that layer. Layer settings apply to all scores.
- **Eraser:** removes whole strokes on the selected layer only. The pen's eraser end always erases.
- **Undo:** use the undo button, a two-finger tap or Ctrl+Z. Undo works per page and lasts until the app closes.
- **Palm rejection:** while the pen hovers near the screen, and for 350 ms after it leaves, touches on the page are ignored. If a palm started a zoom or pan less than 0.6 s before the pen arrived, that zoom or pan is undone. All buttons, including the page arrows, ignore touch while the pen is near and for 1 s after it leaves. A touch that began before the pen arrived is ignored too. Tapping a button with the pen still works.
- **Library:** your own folder on the tablet is the library, chosen once from the File menu. Organise it in File Explorer: folders, names, moving and deleting are all yours, and the app shows what is there. Folders come first, then PDFs, both in natural order ("2" before "10"), so number prefixes control the order. Other file types and folders starting with "." are hidden. The installed app keeps access to the folder. If access is ever lost, the menu shows "Allow access to library folder".
- **Annotations:** they are saved inside the library, in `.annotations/<fingerprint of the PDF>.json`, one file per score. They are tied to each PDF's contents, so renaming or moving a PDF keeps them. Windows shows the `.annotations` folder; leave it in place. On launch, the last score reopens at the last page viewed.
- **File menu:** the library browser (tap a folder to enter it, the top row to go back up; the open score is bold), then export annotations, import annotations, crop margins on/off, full screen and change library folder. Export writes the same file format the library uses. Import asks each time whether to merge or replace, and says so if the file was made for a different PDF. Merging skips strokes that are already present.
- **Upgrading from an earlier version:** when you choose the library, annotations kept inside the app are moved into it. PDF copies the app kept are written to a "From app storage" folder in your library, which you can then sort or delete.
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
| `CROP_DARK` | 200 | How dark (0–255) a pixel must be to count as music when cropping |
| `CROP_PAD` | 0.015 | White space kept around the music, as a fraction of the page width |
| `MAX_CROP_GAIN` | 1.6 | The most cropping may enlarge a page |
| `COLORS`, `WIDTHS` | | The colour set and the 3 line widths (fractions of the page width) |
