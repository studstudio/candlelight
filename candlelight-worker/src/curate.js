// ============================================================
// CURATION — where the Gallery's sample lights get their pictures, and how it learns what's good.
//
//   POOLS: a cron job (wrangler.jsonc) keeps three candidate lists in R2 — photo, gif, video — found on
//     Are.na (random channels, GIF / loop channels) and Wikimedia Commons (featured categories, motion
//     searches). Only links and a little metadata are kept (no media), at most POOL_MAX per kind, newest
//     first. Each cron run tops up one kind, so it stays well inside the per-run request limit.
//   GET  /curate/pick?kind=photo|gif|video&n=6&skip=id-or-fingerprint,…   → n candidates, drawn evenly from the pool
//     (channels / people are noted in the footprint, but don't steer the draw — see CHANNEL_STEER).
//   GET  /curate/media?u=<url>  → passes a picture / GIF / clip through (Are.na + Commons hosts only), with
//     CORS and Range, for when the phone can't fetch it straight. Nothing is stored (the edge cache may keep
//     a copy for a day).
//   POST /curate/verdict  → one judgement: exceptional / ok / underwhelming (from the photo tab), or right /
//     wrong call (from the dull-rejects page), with what it was (source, channel, person), the look it was
//     given (dither, tone, sliders, which moved), and a few numbers measured from the picture. Kept as a
//     small record (curate/verdicts/…, ~1 KB), and folded into the footprint.
//   GET  /curate/footprint → a running tally (for a glance; nothing steers from it yet — the full records are the data).
//   DELETE /curate/verdicts (admin) → wipes the records and the footprint (a fresh start).
//   THE BUCKET (the "collection"): sources hand-picked from the photo tab / dull page to keep — links only, like the
//     pools, but never trimmed by a refresh. POST /curate/bucket {item} adds one · GET /curate/bucket lists them ·
//     DELETE /curate/bucket?id=… takes one out. The Gallery's "collection" samples draw from it.
// ============================================================

const POOL_MAX = 500;
const CHANNEL_STEER = false; // see /curate/pick
const POOL_KEY = (kind) => `curate/pool/${kind}.json`;
const FOOTPRINT_KEY = 'curate/footprint.json';
const BUCKET_KEY = 'curate/bucket.json', BUCKET_MAX = 3000;
const KINDS = ['photo', 'gif', 'video'];
const MEDIA_HOSTS = /(^|\.)(are\.na|cloudfront\.net|wikimedia\.org)$/i;
const UA = { 'User-Agent': 'candlelight-gallery/1.0 (https://studstudio.github.io)' };

const ARENA = 'https://api.are.na/v2/';
const GIF_SEARCHES = ['gif', 'gifs', 'loops', 'animated', 'animation', 'motion', 'moving image', 'cinemagraph', 'pixel animation'];
const COMMONS_PHOTO_CATS = [['Featured_pictures_of_landscapes', 4], ['Featured_pictures_of_architecture', 1.5], ['Featured_pictures_of_people', 1.2],
  ['Featured_pictures_of_mammals', 1], ['Featured_pictures_of_birds', 1], ['Featured_pictures_of_plants', 1], ['Featured_pictures_of_objects', 0.8], ['Featured_pictures_of_astronomy', 0.5]];
const COMMONS_VIDEO_CATS = [['Featured_videos', 3], ['Quality_videos', 2], ['Time-lapse_videos', 2], ['Slow_motion_videos', 1.5], ['Videos_of_animals', 1.5], ['Videos_of_birds', 1], ['Videos_of_water', 1]];
const COMMONS_VIDEO_SEARCHES = ['timelapse', 'slow motion', 'waves ocean', 'city street night', 'clouds', 'train', 'fireworks'];
const COMMONS_FREE = /^(public domain|pd\b|cc0|cc by(-sa)? ?\d|cc-by(-sa)?-\d)/i;
const COMMONS_BLOCK = /x-?ray|radiograph|polydactyl|surgery|surgical|autopsy|corpse|cadaver|dead|wound|lesion|disease|tumou?r|skull|skeleton|execution|war\b|weapon|gun|rifle|nude|naked|slaughter|flood|disaster|stranded|carcass|injur|victim|refugee|funeral/i;

const hashId = (str) => { let h = 0x811c9dc5; for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193); } return (h >>> 0).toString(16).padStart(8, '0'); }; // FNV-1a (the Gallery sends these in place of long ids)
const pickN = (arr, n) => { const a = arr.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.random() * (i + 1) | 0; [a[i], a[j]] = [a[j], a[i]]; } return a.slice(0, n); };
const stripTags = (h) => String(h || '').replace(/<[^>]*>/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/\s+/g, ' ').trim();
const getJson = async (u) => { const r = await fetch(u, { headers: UA }); if (!r.ok) throw new Error(r.status + ' ' + u); return r.json(); };
const commons = (params) => { const u = new URL('https://commons.wikimedia.org/w/api.php'); for (const [k, v] of Object.entries({ format: 'json', formatversion: '2', ...params })) u.searchParams.set(k, v); return getJson(u); };
const randomSince = () => new Date(Date.UTC(2009, 0, 1) + Math.random() * (Date.now() - Date.UTC(2009, 0, 1) - 30 * 864e5)).toISOString().replace(/\.\d+Z$/, 'Z');

async function readJson(env, key, fallback) { const o = await env.LAMP_IMAGES.get(key); if (!o) return fallback; try { return await o.json(); } catch { return fallback; } }
const writeJson = (env, key, v) => env.LAMP_IMAGES.put(key, JSON.stringify(v), { httpMetadata: { contentType: 'application/json' } });

// ---------- finding candidates ----------
const arenaWho = (b) => String((b.user && (b.user.slug || b.user.username)) || b.connected_by_user_slug || '');
const arenaIsGif = (b) => /gif/i.test((b.image && b.image.content_type) || '') || /\.gif(\?|$)/i.test((b.image && b.image.original && b.image.original.url) || '');
function arenaItem(b, slug, kind) {
  const im = b.image || {}, url = kind === 'gif' ? (im.original && im.original.url) : ((im.large && im.large.url) || (im.display && im.display.url) || (im.original && im.original.url));
  if (!url) return null;
  const who = (b.user && (b.user.full_name || b.user.username)) || b.connected_by_username || 'someone';
  return { id: 'arena:' + b.id, kind, url, page: 'https://www.are.na/block/' + b.id, credit: (who + ' · Are.na').slice(0, 150), title: String(b.title || b.generated_title || (kind === 'gif' ? 'Are.na GIF' : 'Are.na image')).slice(0, 60),
    host: 'arena', channel: slug, user: arenaWho(b), at: Date.now() };
}
async function arenaChannelItems(slug, kind, per = 12) {
  const d = await getJson(ARENA + 'channels/' + encodeURIComponent(slug) + '/contents?per=100&page=1');
  const blocks = (d.contents || []).filter(b => b && b.class === 'Image' && b.image && (kind === 'gif' ? arenaIsGif(b) : !arenaIsGif(b)));
  return pickN(blocks, per).map(b => arenaItem(b, slug, kind)).filter(Boolean);
}
async function findArenaPhotos() {
  const d = await getJson(ARENA + 'channels?per=50&page=' + (1 + Math.floor(Math.random() * 6)));
  const slugs = (d.channels || []).filter(c => c && c.status !== 'private' && (c.length || 0) >= 20).map(c => c.slug);
  const out = [];
  for (const slug of pickN(slugs, 6)) { try { out.push(...await arenaChannelItems(slug, 'photo', 10)); } catch {} }
  return out;
}
async function findArenaGifs() {
  const slugs = new Set();
  for (const q of pickN(GIF_SEARCHES, 2)) {
    try { const d = await getJson(ARENA + 'search/channels?q=' + encodeURIComponent(q) + '&per=30'); for (const c of d.channels || []) if (c && c.status !== 'private' && (c.length || 0) >= 10) slugs.add(c.slug); } catch {}
  }
  const out = [];
  for (const slug of pickN([...slugs], 8)) { try { out.push(...await arenaChannelItems(slug, 'gif', 12)); } catch {} }
  return out;
}
async function categoryChunk(cat, filter) {
  const ask = (extra) => commons({ action: 'query', list: 'categorymembers', cmtitle: 'Category:' + cat, cmtype: 'file', cmlimit: '100', ...extra });
  const d = await ask({ cmsort: 'timestamp', cmdir: Math.random() < 0.5 ? 'newer' : 'older', cmstart: randomSince() });
  return (d.query?.categorymembers || []).map(m => m.title).filter(filter);
}
async function findCommonsPhotos() {
  const isPic = t => /\.(jpe?g|png)$/i.test(t) && !COMMONS_BLOCK.test(t);
  const titles = [];
  for (const [cat] of pickN(COMMONS_PHOTO_CATS, 4)) { try { for (const t of pickN(await categoryChunk(cat, isPic), 12)) titles.push([t, cat]); } catch {} }
  const out = [];
  for (let i = 0; i < titles.length; i += 25) {
    const batch = titles.slice(i, i + 25);
    try {
      const d = await commons({ action: 'query', prop: 'imageinfo', titles: batch.map(b => b[0]).join('|'), iiprop: 'url|size|extmetadata', iiurlwidth: '800' });
      for (const p of d.query?.pages || []) {
        const ii = p.imageinfo && p.imageinfo[0]; if (!ii) continue;
        const m = ii.extmetadata || {}, license = stripTags(m.LicenseShortName?.value), ratio = ii.width / ii.height;
        if (!COMMONS_FREE.test(license) || ratio > 2.1 || ratio < 0.66) continue;
        const name = stripTags(m.ObjectName?.value) || p.title.replace(/^File:|\.[a-z]+$/gi, '');
        if (COMMONS_BLOCK.test(name)) continue;
        const artist = (stripTags(m.Artist?.value) || 'unknown').slice(0, 80), cat = (batch.find(b => b[0] === p.title) || [])[1] || '';
        out.push({ id: 'commons:' + p.title, kind: 'photo', url: ii.thumburl || ii.url, page: ii.descriptionurl, credit: `${artist} · ${license} · Wikimedia Commons`.slice(0, 150), title: name.slice(0, 60),
          host: 'commons', channel: cat, user: artist.slice(0, 40), at: Date.now() });
      }
    } catch {}
  }
  return out;
}
async function findCommonsVideos() {
  const isVid = t => /\.(webm|ogv|mpg|mpeg|mp4)$/i.test(t) && !COMMONS_BLOCK.test(t);
  const titles = [];
  for (const [cat] of pickN(COMMONS_VIDEO_CATS, 3)) { try { for (const t of pickN(await categoryChunk(cat, isVid), 10)) titles.push([t, cat]); } catch {} }
  for (const q of pickN(COMMONS_VIDEO_SEARCHES, 2)) {
    try { const d = await commons({ action: 'query', list: 'search', srnamespace: '6', srsearch: 'filetype:video ' + q, srlimit: '50', sroffset: String(Math.floor(Math.random() * 4) * 50) });
      for (const t of pickN((d.query?.search || []).map(m => m.title).filter(isVid), 8)) titles.push([t, 'search:' + q]); } catch {}
  }
  const out = [];
  for (let i = 0; i < titles.length; i += 20) {
    const batch = titles.slice(i, i + 20);
    try {
      const d = await commons({ action: 'query', prop: 'videoinfo', titles: batch.map(b => b[0]).join('|'), viprop: 'url|size|extmetadata|derivatives' });
      for (const p of d.query?.pages || []) {
        const vi = p.videoinfo && p.videoinfo[0]; if (!vi) continue;
        const m = vi.extmetadata || {}, license = stripTags(m.LicenseShortName?.value), dur = +vi.duration || 0;
        if (!COMMONS_FREE.test(license) || (dur && (dur < 0.5 || dur > 180))) continue;
        const name = stripTags(m.ObjectName?.value) || p.title.replace(/^File:|\.[a-z0-9]+$/gi, '');
        if (COMMONS_BLOCK.test(name)) continue;
        const ders = (vi.derivatives || []).filter(x => x.src && /webm|mp4|quicktime/i.test(x.type || x.src) && !/mjpeg|144p/i.test(x.src))
          .map(x => ({ src: x.src, type: x.type || '', h: +x.height || 0, w: +x.width || 0 })).slice(0, 12);
        if (!ders.length) continue;
        const artist = (stripTags(m.Artist?.value) || 'unknown').slice(0, 80), cat = (batch.find(b => b[0] === p.title) || [])[1] || '';
        out.push({ id: 'commons:' + p.title, kind: 'video', url: vi.url, derivatives: ders, duration: dur, page: vi.descriptionurl, credit: `${artist} · ${license} · Wikimedia Commons`.slice(0, 150), title: name.slice(0, 60),
          host: 'commons', channel: cat, user: artist.slice(0, 40), at: Date.now() });
      }
    } catch {}
  }
  return out;
}
const FINDERS = { photo: async () => [...await findArenaPhotos().catch(() => []), ...await findCommonsPhotos().catch(() => [])], gif: findArenaGifs, video: findCommonsVideos };

// tops up one kind's pool (the newest finds first; repeats dropped; the oldest fall off past POOL_MAX)
export async function refreshPool(env, kind) {
  const found = await FINDERS[kind]().catch(() => []);
  const pool = await readJson(env, POOL_KEY(kind), []);
  const have = new Set(pool.map(p => p.id)), fresh = found.filter(f => f && !have.has(f.id));
  const next = [...fresh, ...pool].slice(0, POOL_MAX);
  await writeJson(env, POOL_KEY(kind), next);
  return { kind, found: found.length, added: fresh.length, size: next.length };
}
// the cron: each run tops up one kind, in turn
export async function curateCron(env, when = Date.now()) {
  const kind = KINDS[Math.floor(when / (20 * 60e3)) % KINDS.length];
  return refreshPool(env, kind);
}

// ---------- the footprint ----------
const blankFootprint = () => ({ v: 1, n: 0, updated: 0, hosts: {}, channels: {}, users: {}, kinds: {}, patterns: {}, tones: {}, sliders: {}, moving: {}, stats: {}, rejects: {} });
const bump = (obj, key, g, b) => { if (!key) return; const k = String(key).slice(0, 80); const t = obj[k] || (obj[k] = { g: 0, b: 0 }); t.g = +(t.g + g).toFixed(2); t.b = +(t.b + b).toFixed(2); };
// numbers measured from the picture, kept as coarse bins (0..9) of good / bad counts, so "what good ones look like" emerges
const STAT_KEYS = ['ink', 'edges', 'change', 'srcBright', 'srcContrast', 'srcSat', 'srcEdges'];
function fold(fp, rec, sign = 1) { // (sign -1 takes a verdict back out — an undo)
  // ok = the middle: half good, half bad — it doesn't lean either way, but it does say "this much is known", so
  // one exceptional among many oks counts for less than one exceptional alone
  if (rec.verdict === 'badpick') { // BAD PICK: the source picture / GIF itself wasn't a good choice — whatever the look. Only where it's from and the source's own numbers are tallied (no dither, sliders or how it came out)
    fp.n = Math.max(0, fp.n + sign); fp.updated = Date.now(); const it = rec.item || {};
    bump(fp.hosts, it.host, 0, sign); bump(fp.channels, it.channel, 0, sign); bump(fp.users, it.user, 0, sign); bump(fp.kinds, rec.kind, 0, sign);
    for (const k of ['srcBright', 'srcContrast', 'srcSat', 'srcEdges']) { const v = rec.stats && rec.stats[k]; if (Number.isFinite(v)) { const bins = fp.stats[k] || (fp.stats[k] = Array.from({ length: 10 }, () => ({ g: 0, b: 0 }))); const t = bins[Math.max(0, Math.min(9, Math.floor(v * 10)))]; t.b = +(t.b + sign).toFixed(2); } }
    return fp;
  }
  const good = sign * (rec.verdict === 'exceptional' ? 1 : rec.verdict === 'ok' ? 0.5 : rec.verdict === 'reject-wrong' ? 0.5 : 0);
  const bad = sign * (rec.verdict === 'underwhelming' ? 1 : rec.verdict === 'ok' ? 0.5 : rec.verdict === 'reject-valid' ? 0.5 : 0);
  fp.n = Math.max(0, fp.n + sign); fp.updated = Date.now();
  const it = rec.item || {}, look = rec.look || {};
  bump(fp.hosts, it.host, good, bad); bump(fp.channels, it.channel, good, bad); bump(fp.users, it.user, good, bad); bump(fp.kinds, rec.kind, good, bad);
  bump(fp.patterns, look.pattern, good, bad);
  if (Number.isFinite(look.tone)) bump(fp.tones, String(Math.min(9, Math.floor(look.tone / 4))), good, bad);
  for (const [id, v] of Object.entries(look.sliders || {})) if (+v > 0) bump(fp.sliders, id, good, bad);
  for (const id of look.moving || []) bump(fp.moving, id, good, bad);
  for (const k of STAT_KEYS) { const v = rec.stats && rec.stats[k]; if (Number.isFinite(v)) { const bins = fp.stats[k] || (fp.stats[k] = Array.from({ length: 10 }, () => ({ g: 0, b: 0 }))); const t = bins[Math.max(0, Math.min(9, Math.floor(v * 10)))]; t.g = +(t.g + good).toFixed(2); t.b = +(t.b + bad).toFixed(2); } }
  if (rec.why && (rec.verdict === 'reject-valid' || rec.verdict === 'reject-wrong')) { const t = fp.rejects[rec.why.slice(0, 60)] || (fp.rejects[rec.why.slice(0, 60)] = { valid: 0, wrong: 0 }); t[rec.verdict === 'reject-valid' ? 'valid' : 'wrong'] += sign; }
  return fp;
}
// how much to favour something given its good / bad tally: ¼× … 4×, 1× when unknown or even
const favour = (t) => t ? Math.pow(2, (((t.g + 1) / (t.g + t.b + 2)) - 0.5) * 4) : 1;

function cleanVerdict(body) {
  const V = ['exceptional', 'ok', 'underwhelming', 'reject-valid', 'reject-wrong', 'badpick'];
  if (!body || !V.includes(body.verdict)) return null;
  const s = (v, n = 80) => typeof v === 'string' ? v.slice(0, n) : '';
  const it = body.item || {}, look = body.look || {}, stats = {};
  for (const k of STAT_KEYS) { const v = body.stats && +body.stats[k]; if (Number.isFinite(v)) stats[k] = Math.max(0, Math.min(1, +v.toFixed(3))); }
  const sliders = {}; for (const [k, v] of Object.entries(look.sliders || {}).slice(0, 40)) if (/^[\w-]{1,40}$/.test(k) && Number.isFinite(+v)) sliders[k] = Math.round(+v);
  return {
    at: Date.now(), verdict: body.verdict, kind: s(body.kind, 12), why: s(body.why, 120),
    item: { id: s(it.id, 200), host: s(it.host, 20), channel: s(it.channel), user: s(it.user), page: /^https:\/\//.test(it.page || '') ? s(it.page, 300) : '' },
    look: { pattern: s(look.pattern, 30), tone: Number.isFinite(+look.tone) ? +look.tone : null, filter: s(look.filter, 20), invert: !!look.invert, sliders, moving: (Array.isArray(look.moving) ? look.moving : []).filter(x => /^[\w-]{1,40}$/.test(x)).slice(0, 40), boom: !!look.boom,
      anim: Object.fromEntries(Object.entries(look.anim || {}).filter(([k, v]) => /^[\w-]{1,40}$/.test(k) && Array.isArray(v)).slice(0, 40).map(([k, v]) => [k, v.slice(0, 12).map(x => Number.isFinite(+x) ? Math.round(+x) : null)])),
      ms: Number.isFinite(+look.ms) ? +look.ms : null, frames: Number.isFinite(+look.frames) ? +look.frames : null },
    video: body.video && typeof body.video === 'object' ? { span: s(body.video.span, 40), seconds: +body.video.seconds || null, duration: +body.video.duration || null, start: +body.video.start || 0 } : null,
    stats, light: s(body.light, 120),
    undo: crypto.randomUUID().replace(/-/g, '').slice(0, 16), // (only whoever sent it gets this back — it lets them take it back)
  };
}

// the settings a bucket item was saved with (from the photo tab): each frame's settings in the editor's terms, how it
// plays, and which frames / moments of the source — kept small and only in the expected shape
function cleanSaved(sv) {
  if (!sv || typeof sv !== 'object' || !['still', 'cycle', 'gif', 'video'].includes(sv.kind) || !Array.isArray(sv.frames) || !sv.frames.length) return null;
  const s = (v, n = 30) => typeof v === 'string' ? v.slice(0, n) : '', num = (v) => Number.isFinite(+v) ? +(+v).toFixed(3) : null;
  const frames = sv.frames.slice(0, 16).map(f => {
    const sl = {}; for (const [k, v] of Object.entries((f && f.sliders) || {}).slice(0, 40)) if (/^[\w-]{1,40}$/.test(k) && Number.isFinite(+v)) sl[k] = Math.round(+v * 10) / 10;
    return { tone: Math.max(0, Math.min(20, +f.tone | 0)), filter: s(f.filter), dither: s(f.dither), invert: !!f.invert, sliders: sl };
  });
  const o = { v: 1, kind: sv.kind, frames, boom: !!sv.boom, ms: num(sv.ms) };
  if (Array.isArray(sv.gifIdx)) o.gifIdx = sv.gifIdx.slice(0, 16).map(i => Math.max(0, +i | 0));
  if (sv.gifStart != null) o.gifStart = Math.max(0, +sv.gifStart | 0);
  if (sv.gifStep != null) o.gifStep = sv.gifStep === 'loop' ? 'loop' : Math.max(1, +sv.gifStep | 0);
  if (sv.start != null) o.start = num(sv.start);
  if (sv.dt != null) o.dt = num(sv.dt);
  if (sv.video && typeof sv.video === 'object') o.video = Object.fromEntries(Object.entries(sv.video).slice(0, 12).filter(([k, v]) => /^\w{1,20}$/.test(k) && (typeof v === 'number' || typeof v === 'boolean' || (typeof v === 'string' && v.length <= 40) || v === null)));
  return o;
}
// copies a bucket item's source (its picture / GIF, or the clip it was cut from) into R2 — up to 30 MB
async function copyBucketMedia(env, it) {
  const u = it.kind === 'video' ? ((it.derivatives && it.derivatives[0] && it.derivatives[0].src) || it.url) : it.url;
  if (!u || !/^https:\/\//.test(u)) return false;
  const r = await fetch(u, { headers: UA }); if (!r.ok) return false;
  const len = +r.headers.get('Content-Length') || 0; if (len > 30e6) return false;
  const buf = await r.arrayBuffer(); if (buf.byteLength > 30e6 || buf.byteLength < 200) return false;
  await env.LAMP_IMAGES.put(`curate/bucket-files/${hashId(it.id)}/src`, buf, { httpMetadata: { contentType: r.headers.get('Content-Type') || (it.kind === 'gif' ? 'image/gif' : it.kind === 'video' ? 'video/mp4' : 'image/jpeg') } });
  return true;
}
function cleanBucketItem(it) {
  if (!it || typeof it !== 'object' || !KINDS.includes(it.kind)) return null;
  const s = (v, n = 80) => typeof v === 'string' ? v.slice(0, n) : '', https = (v) => /^https:\/\//.test(v || '') ? s(v, 600) : '';
  const derivatives = (Array.isArray(it.derivatives) ? it.derivatives : []).slice(0, 4).map(d => ({ src: https(d && d.src), type: s(d && d.type, 80), h: +(d && d.h) || 0 })).filter(d => d.src);
  const out = { id: s(it.id, 200), kind: it.kind, url: https(it.url), title: s(it.title, 120), credit: s(it.credit, 150), page: https(it.page), host: s(it.host, 20), channel: s(it.channel), user: s(it.user), duration: +it.duration || 0, addedAt: Date.now() };
  if (derivatives.length) out.derivatives = derivatives;
  const saved = cleanSaved(it.saved); if (saved) out.saved = saved;
  return out.id && (out.url || derivatives.length) ? out : null;
}

// ---------- the routes ----------
export async function handleCurate(request, env, url, parts, { json, CORS_HEADERS, isAdmin, ctx }) {
  const action = parts[1];

  if (action === 'pick' && request.method === 'GET') {
    const kind = KINDS.includes(url.searchParams.get('kind')) ? url.searchParams.get('kind') : 'photo';
    const n = Math.max(1, Math.min(12, +url.searchParams.get('n') || 6));
    const skip = new Set(String(url.searchParams.get('skip') || '').split(',').filter(Boolean).slice(0, 400)); // ids, or their fingerprints (hashId)
    let pool = await readJson(env, POOL_KEY(kind), []);
    if (pool.length < 10) { await refreshPool(env, kind); pool = await readJson(env, POOL_KEY(kind), []); } // (first use: fill it now)
    const fp = await readJson(env, FOOTPRINT_KEY, blankFootprint());
    const cand = pool.filter(p => !skip.has(p.id) && !skip.has(hashId(p.id)));
    // an even draw: channels, people and hosts are only NOTED in the footprint for now, never used to steer —
    // one great GIF says little about the rest of its channel. (CHANNEL_STEER turns it back on, gently, later.)
    const w = cand.map(p => CHANNEL_STEER ? Math.pow(favour(fp.channels[p.channel]), 0.25) : 1);
    const out = [];
    for (let k = 0; k < n && cand.length; k++) {
      let r = Math.random() * w.reduce((a, b) => a + b, 0), i = 0;
      while (i < cand.length - 1 && (r -= w[i]) > 0) i++;
      out.push(cand[i]); cand.splice(i, 1); w.splice(i, 1);
    }
    return new Response(JSON.stringify({ kind, items: out, pool: pool.length }), { headers: { ...CORS_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
  }

  if (action === 'media' && (request.method === 'GET' || request.method === 'HEAD')) {
    let u; try { u = new URL(url.searchParams.get('u') || ''); } catch { return json({ error: 'bad url' }, 400); }
    if (u.protocol !== 'https:' || !MEDIA_HOSTS.test(u.hostname)) return json({ error: 'host not allowed' }, 403);
    const h = { ...UA }; const range = request.headers.get('Range'); if (range) h.Range = range;
    const r = await fetch(u.toString(), { headers: h, cf: { cacheTtl: 86400, cacheEverything: true } });
    const out = new Headers(CORS_HEADERS);
    for (const k of ['Content-Type', 'Content-Length', 'Content-Range', 'Accept-Ranges', 'ETag', 'Last-Modified']) { const v = r.headers.get(k); if (v) out.set(k, v); }
    out.set('Cache-Control', 'public, max-age=86400');
    out.set('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');
    return new Response(request.method === 'HEAD' ? null : r.body, { status: r.status, headers: out });
  }

  if (action === 'verdict' && request.method === 'POST') {
    const rec = cleanVerdict(await request.json().catch(() => null));
    if (!rec) return json({ error: 'expected {verdict: exceptional|ok|underwhelming|reject-valid|reject-wrong, kind, item, look, stats}' }, 400);
    const key = `curate/verdicts/${rec.at}-${crypto.randomUUID().slice(0, 8)}.json`;
    if (rec.verdict === 'badpick') { rec.look = null; for (const k of ['ink', 'edges', 'change']) delete rec.stats[k]; } // (the look doesn't come into it: only the source's own numbers stay)
    const fp = fold(await readJson(env, FOOTPRINT_KEY, blankFootprint()), rec);
    await Promise.all([writeJson(env, key, rec), writeJson(env, FOOTPRINT_KEY, fp)]);
    return json({ ok: true, n: fp.n, id: key.slice('curate/verdicts/'.length, -5), undo: rec.undo });
  }

  // DELETE /curate/verdict?id=…&undo=… → takes one verdict back (changed your mind): the record goes and the footprint is unfolded
  if (action === 'verdict' && request.method === 'DELETE') {
    const id = url.searchParams.get('id') || '', tok = url.searchParams.get('undo') || '';
    if (!/^\d{10,16}-[0-9a-f]{8}$/.test(id) || !tok) return json({ error: 'expected ?id=&undo=' }, 400);
    const key = `curate/verdicts/${id}.json`, rec = await readJson(env, key, null);
    if (!rec) return json({ error: 'not found (already undone?)' }, 404);
    if (rec.undo !== tok) return json({ error: 'wrong undo token' }, 403);
    const fp = fold(await readJson(env, FOOTPRINT_KEY, blankFootprint()), rec, -1);
    await Promise.all([env.LAMP_IMAGES.delete(key), writeJson(env, FOOTPRINT_KEY, fp)]);
    return json({ ok: true, n: fp.n });
  }

  // ---- THE BUCKET ----
  // FILES KEPT FOR IT (so a collection sample doesn't wait on the source, or vanish with it): every item's source
  // picture / GIF / clip is copied here when it's added (curate/bucket-files/<id hash>/src — or on first ask, for
  // older items), and an item saved with settings also keeps the finished frames the first phone made from it
  // (f0.png…, s0.jpg… its source frames, made.json) — the next phone just downloads them, nothing to make.
  //   GET  /curate/bucket/file/<hash>/<src | made.json | fN.png | sN.jpg>
  //   POST /curate/bucket/made?id=…  {frames: [base64 png], srcs: [base64 jpg] | null, meta}  (first one wins)
  const waitUntil = (p) => { try { ctx && ctx.waitUntil ? ctx.waitUntil(p) : null; } catch { } return p; };
  if (action === 'bucket' && parts[2] === 'file' && (request.method === 'GET' || request.method === 'HEAD')) {
    const h = parts[3] || '', name = parts[4] || '';
    if (!/^[0-9a-f]{8}$/.test(h) || !/^(src|made\.json|f\d{1,3}\.png|s\d{1,3}\.jpg)$/.test(name)) return json({ error: 'not found' }, 404);
    let o = await env.LAMP_IMAGES.get(`curate/bucket-files/${h}/${name}`);
    if (!o && name === 'src') { // not copied yet: find the item and copy it now
      const it = (await readJson(env, BUCKET_KEY, [])).find(x => hashId(x.id) === h);
      if (it && await copyBucketMedia(env, it)) o = await env.LAMP_IMAGES.get(`curate/bucket-files/${h}/src`);
    }
    if (!o) return json({ error: 'not found' }, 404);
    const out = new Headers(CORS_HEADERS);
    out.set('Content-Type', (o.httpMetadata && o.httpMetadata.contentType) || 'application/octet-stream'); out.set('Content-Length', String(o.size));
    out.set('Cache-Control', name === 'made.json' ? 'public, max-age=60' : 'public, max-age=604800, immutable');
    return new Response(request.method === 'HEAD' ? null : o.body, { headers: out });
  }
  if (action === 'bucket' && parts[2] === 'made' && request.method === 'POST') {
    const id = url.searchParams.get('id') || '', h = hashId(id);
    const it = (await readJson(env, BUCKET_KEY, [])).find(x => x.id === id);
    if (!it || !it.saved) return json({ error: 'not a bucket item saved with settings' }, 400);
    if (await env.LAMP_IMAGES.head(`curate/bucket-files/${h}/made.json`)) return json({ ok: true, had: true });
    const len = +request.headers.get('Content-Length') || 0; if (len > 12e6) return json({ error: 'too big' }, 413);
    const body = await request.json().catch(() => null);
    const b64 = (x) => { const bin = atob(String(x || '').replace(/^data:[^,]*,/, '')); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; };
    const frames = Array.isArray(body && body.frames) ? body.frames.slice(0, 16) : [], srcs = Array.isArray(body && body.srcs) ? body.srcs.slice(0, 16) : [];
    if (!frames.length) return json({ error: 'expected frames' }, 400);
    await Promise.all([...frames.map((f, i) => env.LAMP_IMAGES.put(`curate/bucket-files/${h}/f${i}.png`, b64(f), { httpMetadata: { contentType: 'image/png' } })),
      ...srcs.map((f, i) => env.LAMP_IMAGES.put(`curate/bucket-files/${h}/s${i}.jpg`, b64(f), { httpMetadata: { contentType: 'image/jpeg' } }))]);
    const meta = body.meta && typeof body.meta === 'object' ? JSON.parse(JSON.stringify(body.meta).slice(0, 20000)) : {};
    await writeJson(env, `curate/bucket-files/${h}/made.json`, { n: frames.length, srcs: srcs.length, meta, at: Date.now() });
    return json({ ok: true, n: frames.length });
  }
  if (action === 'bucket' && request.method === 'GET') return json({ items: await readJson(env, BUCKET_KEY, []) });
  if (action === 'bucket' && request.method === 'POST') {
    const it = cleanBucketItem((await request.json().catch(() => null) || {}).item);
    if (!it) return json({ error: 'expected {item: {id, kind: photo|gif|video, url or derivatives, …}}' }, 400);
    const list = await readJson(env, BUCKET_KEY, []), had = list.findIndex(x => x.id === it.id);
    if (had >= 0) return json({ ok: true, n: list.length, added: false });
    list.unshift(it); if (list.length > BUCKET_MAX) list.length = BUCKET_MAX;
    await writeJson(env, BUCKET_KEY, list);
    waitUntil(copyBucketMedia(env, it).catch(() => false)); // (its source, copied here — after answering)
    return json({ ok: true, n: list.length, added: true });
  }
  if (action === 'bucket' && request.method === 'DELETE') {
    const id = url.searchParams.get('id') || ''; if (!id) return json({ error: 'expected ?id=' }, 400);
    const list = await readJson(env, BUCKET_KEY, []), out = list.filter(x => x.id !== id);
    if (out.length !== list.length) await writeJson(env, BUCKET_KEY, out);
    if (out.length !== list.length) waitUntil((async () => { const pre = `curate/bucket-files/${hashId(id)}/`, ls = await env.LAMP_IMAGES.list({ prefix: pre }); await Promise.all(ls.objects.map(o => env.LAMP_IMAGES.delete(o.key))); })().catch(() => {})); // (its kept files go too)
    return json({ ok: true, n: out.length, removed: list.length - out.length });
  }

  if (action === 'footprint' && request.method === 'GET') {
    const fp = await readJson(env, FOOTPRINT_KEY, blankFootprint());
    return new Response(JSON.stringify(fp), { headers: { ...CORS_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60' } });
  }

  if (action === 'verdicts' && request.method === 'GET') { // the raw records, newest first (for looking at / tuning)
    const limit = Math.min(500, +url.searchParams.get('limit') || 100), list = await env.LAMP_IMAGES.list({ prefix: 'curate/verdicts/', limit: 1000 });
    const keys = list.objects.map(o => o.key).sort().reverse().slice(0, limit);
    const recs = await Promise.all(keys.map(k => readJson(env, k, null)));
    return json({ verdicts: recs.filter(Boolean).map(({ undo, ...r }) => r) }); // (undo tokens stay private)
  }

  if (action === 'verdicts' && request.method === 'DELETE') {
    if (!isAdmin) return json({ error: 'admin key required' }, 401);
    let n = 0, cursor;
    do { const page = await env.LAMP_IMAGES.list({ prefix: 'curate/verdicts/', cursor }); await Promise.all(page.objects.map(o => env.LAMP_IMAGES.delete(o.key))); n += page.objects.length; cursor = page.truncated ? page.cursor : null; } while (cursor);
    await env.LAMP_IMAGES.delete(FOOTPRINT_KEY);
    return json({ ok: true, deleted: n });
  }

  if (action === 'refresh' && request.method === 'POST') { // top a pool up now (admin)
    if (!isAdmin) return json({ error: 'admin key required' }, 401);
    const kind = KINDS.includes(url.searchParams.get('kind')) ? url.searchParams.get('kind') : 'photo';
    return json(await refreshPool(env, kind));
  }

  return json({ error: 'not found' }, 404);
}
