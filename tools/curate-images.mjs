#!/usr/bin/env node
// Curated gallery photos: Wikimedia Commons featured pictures -> index.html's own
// photo editor (driven headlessly, so the dither and the PNG are exactly what a
// person pressing "send" would make) -> the worker's curated gallery.
//
//   node tools/curate-images.mjs                 # 40 new photos, uploaded
//   node tools/curate-images.mjs --count 80      # more
//   node tools/curate-images.mjs --dry           # make the PNGs in tools/data/curated/ but upload nothing
//   node tools/curate-images.mjs --look plain    # plain floyd–steinberg, softest tone, no filter or sliders
//   node tools/curate-images.mjs --rerender      # give every curated photo a fresh random look, replace the set
//                                                # on the worker (then reseed: seed-gallery.mjs --clear)
//   node tools/curate-images.mjs --clear         # first delete everything in the worker's curated gallery
//   node tools/curate-images.mjs --reupload      # clear the worker's curated gallery and upload tools/data/curated/
//                                                # again from curated.json (after removing entries you don't want)
//
// Only freely licensed files are used (public domain, CC0, CC BY, CC BY-SA), and
// each keeps its credit line (author · licence · Wikimedia Commons), which the
// Gallery card prints under the photo. tools/data/curated.json remembers what was
// already done, so a rerun only adds new pictures.
//
// Needs: cd tools && npm install && npx playwright-core install chromium
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const DATA = path.join(HERE, 'data');
const CACHE = path.join(DATA, 'cache');          // downloaded originals (gitignored)
const OUTDIR = path.join(DATA, 'curated');       // finished lamp PNGs (gitignored)
const MANIFEST = path.join(DATA, 'curated.json');
const WORKER = process.env.WORKER_BASE_URL || 'https://candlelight.daniloinfinite.workers.dev';
// admin actions (clearing, seeding, the place pool) need the worker's ADMIN_KEY once it's set: ADMIN_KEY=… node …
const ADMIN_HEADERS = process.env.ADMIN_KEY ? { 'X-Admin-Key': process.env.ADMIN_KEY } : {};
const GALLERY = 'curated';
const UA = 'candlelight-gallery-curator/0.1 (dev tool; https://github.com)';

const args = process.argv.slice(2);
const flag = (n) => args.includes('--' + n);
const opt = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d; };
const COUNT = parseInt(opt('count', '40'), 10);
const LOOK = opt('look', 'varied');
const DRY = flag('dry');
const upload = async (png, meta) => {
  const res = await fetch(`${WORKER}/gallery/${GALLERY}/upload`, {
    method: 'POST', headers: { 'Content-Type': 'image/png', 'X-Image-Meta': encodeURIComponent(JSON.stringify(meta)) }, body: png,
  });
  const r = await res.json().catch(() => ({}));
  if (!res.ok || !r.itemId) throw new Error('upload ' + res.status + ' ' + JSON.stringify(r));
  return r.itemId;
};

// where the pictures come from, and roughly how many of each (weights)
const CATEGORIES = [
  ['Featured_pictures_of_landscapes', 4],
  ['Featured_pictures_of_architecture', 1.5],
  ['Featured_pictures_of_people', 1.2],
  ['Featured_pictures_of_mammals', 1],
  ['Featured_pictures_of_birds', 1],
  ['Featured_pictures_of_plants', 1],
  ['Featured_pictures_of_objects', 0.8],
  ['Featured_pictures_of_astronomy', 0.5],
];
// subjects that don't belong on someone's lamp, whatever category they're filed under
const BLOCK = /x-?ray|radiograph|polydactyl|surgery|surgical|autopsy|corpse|cadaver|dead|wound|lesion|disease|tumou?r|skull|skeleton|execution|war|weapon|gun|rifle|nude|naked|slaughter|flood|disaster|stranded|carcass|injur|victim|refugee|funeral/i;
const FREE = /^(public domain|pd\b|cc0|cc by(-sa)? ?\d|cc-by(-sa)?-\d)/i;

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const shuffle = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const stripHtml = (s) => String(s || '').replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/\s+/g, ' ').trim();

async function commons(params) {
  const u = new URL('https://commons.wikimedia.org/w/api.php');
  for (const [k, v] of Object.entries({ format: 'json', formatversion: '2', ...params })) u.searchParams.set(k, v);
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await fetch(u, { headers: { 'User-Agent': UA } });
    if (res.status === 429 || res.status >= 500) { await sleep(5000 * (attempt + 1)); continue; }
    if (!res.ok) throw new Error(`commons ${res.status}`);
    await sleep(600); // be polite
    return res.json();
  }
  throw new Error('commons kept refusing');
}

async function categoryFiles(cat) {
  const titles = [];
  let cont = {};
  do {
    const d = await commons({ action: 'query', list: 'categorymembers', cmtitle: 'Category:' + cat, cmtype: 'file', cmlimit: '500', ...cont });
    titles.push(...(d.query?.categorymembers || []).map(m => m.title));
    cont = d.continue || null;
  } while (cont && titles.length < 2000);
  return titles.filter(t => /\.(jpe?g|png|tiff?)$/i.test(t));
}

async function fileInfo(titles) {
  const d = await commons({ action: 'query', prop: 'imageinfo', titles: titles.join('|'), iiprop: 'url|size|mime|extmetadata', iiurlwidth: '1280' });
  return (d.query?.pages || []).map(p => {
    const ii = p.imageinfo?.[0]; if (!ii) return null;
    const m = ii.extmetadata || {}, v = (k) => stripHtml(m[k]?.value);
    return {
      source: p.title, page: ii.descriptionurl, thumb: ii.thumburl || ii.url, w: ii.width, h: ii.height,
      license: v('LicenseShortName'), artist: v('Artist').slice(0, 80) || 'unknown', title: (v('ObjectName') || p.title.replace(/^File:|\.[a-z]+$/gi, '')).slice(0, 100),
    };
  }).filter(Boolean);
}

// The random look (tone curve, colour filter, dither, sliders leaning to 0 and gentle) is picked by
// index.html itself in curator mode (curatorPickLook), so this tool and the Gallery page's live curation
// share one set of rules.
const lookText = (l) => `tone ${l.tone} · ${l.filter} · ${l.pattern}${Object.keys(l.sliders).length ? ' · ' + Object.entries(l.sliders).map(([k, v]) => k.replace('Slider', '') + ' ' + v).join(', ') : ''}`;

let browser = null, page = null;
const INDEX = 'file://' + path.join(ROOT, 'index.html');
async function openEditor() {
  browser = await chromium.launch();
  page = await browser.newPage({ viewport: { width: 420, height: 900 }, deviceScaleFactor: 2 });
  page.on('pageerror', e => console.log('  page error:', e.message));
  // the editor must not talk to the real worker or count as a lamp send
  await page.route('**/*workers.dev/**', r => r.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
}
// one photo through index.html (curator mode: no worker calls, no storage) with a look applied, exactly
// as a person would: returns the lamp PNG and the look used (a fresh random one unless given)
async function renderInEditor(src, look = null) {
  await page.goto(INDEX + '?curator=1');
  await page.waitForFunction(() => typeof curatorRender === 'function');
  await page.setInputFiles('#fileInput', src);
  await page.waitForFunction(() => hasPhoto && liveCanvas._grayCache, null, { timeout: 15000 });
  look = look || await page.evaluate((plain) => curatorPickLook(plain), LOOK === 'plain');
  await page.evaluate((l) => curatorApplyLook(l), look);
  await page.waitForTimeout(300);
  const b64 = await page.evaluate(async () => {
    render();
    const u8 = new Uint8Array(await (await buildChunkedPNG()).arrayBuffer());
    let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
    return btoa(s);
  });
  return { png: Buffer.from(b64, 'base64'), look };
}
const slugOf = (source) => source.replace(/^File:/, '').replace(/[^\w.-]+/g, '_').slice(0, 80);
const cachePathOf = (source) => path.join(CACHE, slugOf(source).replace(/\.(tiff?|png)$/i, '.jpg'));
const outPathOf = (source) => path.join(OUTDIR, slugOf(source).replace(/\.[a-z]+$/i, '') + '.png');

// ---- 1. choose pictures ----
const manifest = fs.existsSync(MANIFEST) ? JSON.parse(fs.readFileSync(MANIFEST, 'utf8')) : [];
if (flag('reupload')) {
  const missing = manifest.filter(m => !fs.existsSync(path.join(HERE, m.file)));
  if (!manifest.length || missing.length) { console.log(`${missing.length} of ${manifest.length} files missing: nothing changed`, missing.map(m => m.file)); process.exit(1); }
  console.log('cleared curated gallery:', await (await fetch(`${WORKER}/gallery/${GALLERY}/images`, { method: 'DELETE', headers: ADMIN_HEADERS })).text());
  const keep = [];
  for (const m of manifest) {
    const file = path.join(HERE, m.file);
    if (!fs.existsSync(file)) { console.log('missing, dropped:', m.file); continue; }
    const { source, category, file: _f, itemId: _i, ...meta } = m;
    m.itemId = await upload(fs.readFileSync(file), meta);
    keep.push(m); console.log('→', m.itemId, m.title.slice(0, 50));
  }
  fs.writeFileSync(MANIFEST, JSON.stringify(keep, null, 1));
  console.log(`${keep.length} curated photos re-uploaded`);
  process.exit(0);
}
// --rerender: every photo already curated gets a fresh random look (from the cached original), then the
// worker's curated gallery is replaced with the new set. Reseed afterwards: seeded lights point at the old ids.
if (flag('rerender')) {
  await openEditor();
  const out = [];
  for (const [i, m] of manifest.entries()) {
    const src = cachePathOf(m.source);
    if (!fs.existsSync(src)) { console.log('no cached original, dropped:', m.source); continue; }
    try {
      const { png, look } = await renderInEditor(src);
      fs.writeFileSync(path.join(HERE, m.file), png);
      out.push({ ...m, look, png });
      console.log(`[${i + 1}/${manifest.length}] ${m.title.slice(0, 40)} — ${lookText(look)}`);
    } catch (e) { console.log(`[${i + 1}/${manifest.length}] failed, kept old look: ${e.message}`); out.push({ ...m, png: fs.readFileSync(path.join(HERE, m.file)) }); }
  }
  await browser.close();
  // never replace the worker's set unless every photo made it through (a half-done run keeps the old set)
  if (out.length !== manifest.length || !out.length) { console.log(`only ${out.length} of ${manifest.length} rendered: worker and curated.json left as they were`); process.exit(1); }
  if (!DRY) {
    console.log('cleared curated gallery:', await (await fetch(`${WORKER}/gallery/${GALLERY}/images`, { method: 'DELETE', headers: ADMIN_HEADERS })).text());
    for (const m of out) { const { source, category, file, itemId, png, ...meta } = m; m.itemId = await upload(png, meta); }
  }
  fs.writeFileSync(MANIFEST, JSON.stringify(out.map(({ png, ...m }) => m), null, 1));
  console.log(`${out.length} photos re-rendered${DRY ? ' (dry run: nothing uploaded)' : ' and uploaded — now run seed-gallery.mjs --clear'}`);
  process.exit(0);
}
if (flag('clear') && !DRY) {
  const res = await fetch(`${WORKER}/gallery/${GALLERY}/images`, { method: 'DELETE', headers: ADMIN_HEADERS });
  console.log('cleared curated gallery:', await res.text());
  manifest.length = 0;
}
if (!DRY) for (let i = manifest.length - 1; i >= 0; i--) if (!manifest[i].itemId) manifest.splice(i, 1); // dry-run leftovers get redone for real
const done = new Set(manifest.map(m => m.source));
fs.mkdirSync(CACHE, { recursive: true }); fs.mkdirSync(OUTDIR, { recursive: true });

const totalW = CATEGORIES.reduce((n, c) => n + c[1], 0);
const picks = [];
for (const [cat, w] of CATEGORIES) {
  const want = Math.max(1, Math.round(COUNT * w / totalW));
  const titles = shuffle((await categoryFiles(cat)).filter(t => !done.has(t)));
  let got = 0;
  for (let i = 0; i < titles.length && got < want; i += 40) {
    for (const f of await fileInfo(titles.slice(i, i + 40))) {
      if (got >= want) break;
      const ratio = f.w / f.h;
      if (!FREE.test(f.license)) continue;          // freely licensed only
      if (BLOCK.test(f.title + ' ' + f.source)) continue;
      if (ratio > 2.1 || ratio < 0.66) continue;   // panoramas / tall strips crop badly to 4:3
      picks.push({ ...f, category: cat }); got++;
    }
  }
  console.log(`${cat}: ${got} picked`);
}
shuffle(picks);
picks.length = Math.min(picks.length, COUNT);

// ---- 2. run each through index.html ----
await openEditor();
let n = 0;
for (const p of picks) {
  n++;
  const src = cachePathOf(p.source);
  try {
    if (!fs.existsSync(src)) {
      const res = await fetch(p.thumb, { headers: { 'User-Agent': UA } });
      if (!res.ok) throw new Error('download ' + res.status);
      fs.writeFileSync(src, Buffer.from(await res.arrayBuffer()));
      await sleep(400);
    }
    const { png, look } = await renderInEditor(src);
    const out = outPathOf(p.source);
    fs.writeFileSync(out, png);

    const credit = `${p.artist} · ${p.license} · Wikimedia Commons`.slice(0, 150);
    const meta = { title: p.title, artist: p.artist, license: p.license, page: p.page, credit, look };
    let itemId = null;
    if (!DRY) itemId = await upload(png, meta);
    manifest.push({ source: p.source, category: p.category, file: path.relative(HERE, out), itemId, ...meta });
    fs.writeFileSync(MANIFEST, JSON.stringify(manifest, null, 1));
    console.log(`[${n}/${picks.length}] ${p.title.slice(0, 50)} — ${lookText(look)}${itemId ? ' → ' + itemId : ''}`);
  } catch (e) {
    console.log(`[${n}/${picks.length}] skipped ${p.source}: ${e.message}`);
  }
}
await browser.close();
console.log(`${manifest.length} curated photos in ${path.relative(process.cwd(), MANIFEST)}${DRY ? ' (dry run: nothing uploaded)' : ''}`);
