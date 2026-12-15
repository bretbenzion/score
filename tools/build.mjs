// Usage:
//   node tools/build.mjs [path/to/node_modules/pdfjs-dist]
// With a path: copies PDF.js (legacy build, worker, cmaps, fonts, wasm decoders,
// ICC profiles) into vendor/pdfjs/. Always: regenerates the precache list and
// cache version in sw.js. Run it after every change to the app's files.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const vendor = path.join(root, 'vendor', 'pdfjs');
const src = process.argv[2];

if (src) {
  fs.rmSync(vendor, { recursive: true, force: true });
  for (const d of ['standard_fonts', 'wasm', 'iccs']) fs.mkdirSync(path.join(vendor, d), { recursive: true });
  const from = (...p) => path.join(src, ...p);
  const cp = (a, b) => fs.copyFileSync(from(a), path.join(vendor, b));
  const isLicense = f => f.startsWith('LICENSE');

  // .mjs renamed to .js so every static host serves them as JavaScript.
  cp('legacy/build/pdf.min.mjs', 'pdf.min.js');
  cp('legacy/build/pdf.worker.min.mjs', 'pdf.worker.min.js');

  // Fonts used when a PDF does not embed its standard fonts (Helvetica, Times...).
  for (const f of fs.readdirSync(from('standard_fonts')).filter(f => !isLicense(f))) cp(`standard_fonts/${f}`, `standard_fonts/${f}`);
  // Image decoders for scanned scores (JBIG2, JPEG 2000) and colour profiles.
  // Skipped: the no-WebAssembly fallbacks and QuickJS (PDF form scripting).
  for (const f of ['jbig2.wasm', 'openjpeg.wasm', 'qcms_bg.wasm']) cp(`wasm/${f}`, `wasm/${f}`);
  for (const f of fs.readdirSync(from('iccs')).filter(f => !isLicense(f))) cp(`iccs/${f}`, `iccs/${f}`);

  // Character maps (for PDFs with non-embedded Chinese/Japanese/Korean fonts):
  // 169 small files packed into one. sw.js serves them back at vendor/pdfjs/cmaps/<name>.
  // Layout: uint32 LE header length, JSON {name: [offset, length]}, then the data.
  const names = fs.readdirSync(from('cmaps')).filter(f => f.endsWith('.bcmap')).sort();
  const blobs = names.map(n => fs.readFileSync(from('cmaps', n)));
  const index = {};
  let offset = 0;
  names.forEach((n, i) => { index[n] = [offset, blobs[i].length]; offset += blobs[i].length; });
  const header = Buffer.from(JSON.stringify(index));
  const len = Buffer.alloc(4);
  len.writeUInt32LE(header.length);
  fs.writeFileSync(path.join(vendor, 'cmaps.pack'), Buffer.concat([len, header, ...blobs]));

  // All third-party licences in one file.
  const version = JSON.parse(fs.readFileSync(from('package.json'), 'utf8')).version;
  const licenses = [['PDF.js ' + version, 'LICENSE']];
  for (const d of ['cmaps', 'standard_fonts', 'wasm', 'iccs']) {
    for (const f of fs.readdirSync(from(d)).filter(isLicense).sort()) licenses.push([`${d}/${f}`, `${d}/${f}`]);
  }
  fs.writeFileSync(path.join(vendor, 'LICENSES.txt'), licenses
    .map(([title, f]) => `==== ${title} ====\n\n${fs.readFileSync(from(f), 'utf8').trim()}\n`).join('\n'));
}

const include = ['index.html', 'style.css', 'app.js', 'manifest.webmanifest', 'icons', 'vendor'];
const files = [];
const walk = rel => {
  const abs = path.join(root, rel);
  if (fs.statSync(abs).isDirectory()) {
    for (const name of fs.readdirSync(abs).sort()) walk(path.posix.join(rel, name));
  } else if (!/(^|\/)LICENSE[^/]*$/.test(rel)) {
    files.push(rel);
  }
};
include.forEach(walk);

const hash = crypto.createHash('sha256');
for (const f of files) hash.update(f).update(fs.readFileSync(path.join(root, f)));
const version = hash.digest('hex').slice(0, 12);

const swPath = path.join(root, 'sw.js');
const sw = fs.readFileSync(swPath, 'utf8');
const list = ['./', ...files.map(f => './' + f)].map(f => `  '${f}',`).join('\n');
const out = sw.replace(/\/\/ @precache-start[\s\S]*?\/\/ @precache-end/,
  `// @precache-start\nconst VERSION = '${version}';\nconst FILES = [\n${list}\n];\n// @precache-end`);
fs.writeFileSync(swPath, out);
console.log(`sw.js: ${files.length + 1} files, version ${version}`);
