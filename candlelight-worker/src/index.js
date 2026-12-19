// candlelight worker: deployed to Cloudflare automatically from GitHub on every change here (.github/workflows/deploy-worker.yml)
import { handleCurate, curateCron } from './curate.js';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Range, X-Admin-Key, X-Image-Meta',
};

// ============================================================
// PROTECTION
//   Admin key: the actions that wipe or rewrite shared things (clearing a gallery, the sample events, the
//   place pool, a lamp's whole queue, the curation records) need X-Admin-Key = the ADMIN_KEY secret. Until
//   that secret is set they stay open, as before, so nothing breaks before it's in place.
//   Rate limits (per address, Cloudflare's rate limiting): sends and uploads 30 a minute, curation verdicts
//   60 a minute — far above anyone testing by hand, low enough to stop a script flooding the queue or storage.
//   The lamps' own calls (sync, ack, items) and the TEG monitor are never limited.
// ============================================================
const ADMIN_OK = (request, env) => !env.ADMIN_KEY || request.headers.get('X-Admin-Key') === env.ADMIN_KEY;
async function overLimit(limiter, request) {
  if (!limiter || typeof limiter.limit !== 'function') return false; // (no limiter bound: no limit)
  try { const { success } = await limiter.limit({ key: request.headers.get('CF-Connecting-IP') || 'anon' }); return !success; } catch { return false; }
}
const tooMany = () => new Response(JSON.stringify({ error: 'too many requests — wait a minute' }), { status: 429, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json', 'Retry-After': '60' } });


const MAX_QUEUE_DEPTH = 12;
const MAX_TS = 99999999999999; // 14 nines — used to flip timestamp ordering for "most recent first" event listing

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
  });
}

// every queued item for a lamp lives at queue/{lampId}/{itemId}.png, where
// itemId starts with a millisecond timestamp — so a plain lexicographic
// sort on the R2 key doubles as chronological order, oldest first
async function getQueueItems(env, lampId, opts = {}) {
  const listing = await env.LAMP_IMAGES.list({ prefix: `queue/${lampId}/`, ...opts });
  return listing.objects.slice().sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

// same lexicographic-sort-doubles-as-chronological trick, for the public
// image gallery's gallery-images/{galleryId}/{itemId} keys
// (pages through: with metadata included R2 hands back only ~100 per call)
async function getGalleryImageItems(env, galleryId, opts = {}) {
  const objects = [];
  let cursor;
  do {
    const page = await env.LAMP_IMAGES.list({ prefix: `gallery-images/${galleryId}/`, cursor, ...opts });
    objects.push(...page.objects);
    cursor = page.truncated ? page.cursor : null;
  } while (cursor);
  return objects.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}
function extFromContentType(ct) {
  if (!ct) return 'png';
  if (ct.includes('jpeg') || ct.includes('jpg')) return 'jpg';
  if (ct.includes('webp')) return 'webp';
  if (ct.includes('gif')) return 'gif';
  return 'png';
}
function contentTypeFromExt(ext) {
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
  if (ext === 'webp') return 'image/webp';
  if (ext === 'gif') return 'image/gif';
  return 'image/png';
}

// pulls Cloudflare's built-in edge geolocation off any request — no extra
// API call, this data rides along with every request Cloudflare proxies
function geoFromRequest(request) {
  const cf = request.cf || {};
  return {
    lat: cf.latitude ? parseFloat(cf.latitude) : null,
    lon: cf.longitude ? parseFloat(cf.longitude) : null,
    city: cf.city || null,
    region: cf.region || null,
    postalCode: cf.postalCode || null,
    country: cf.country || null,
    timezone: cf.timezone || null,
    colo: cf.colo || null, // which Cloudflare edge datacenter served this — not the visitor's location, but useful context
  };
}

// The lamp's info box (2 s hold on a still) prints where and when an image was
// sent. The lamp's font is plain ASCII and it can't turn an IANA timezone into
// a local time, so the worker does both and hands over ready-to-print strings:
//   place:     "Brooklyn" (the city alone)
//   localTime: "Sun 3:12 PM" in the sender's own timezone (null if that is unknown)
function toAscii(str) {
  return String(str)
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '') // é -> e
    .replace(/[\u00a0\u2000-\u200b\u202f]/g, ' ')     // the odd spaces Intl puts before AM/PM
    .replace(/[^\x20-\x7e]/g, '');
}

function lampGeo(sentAt, geo) {
  if (!geo) return geo;
  const place = geo.city || geo.region;
  let localTime = null;
  if (sentAt && geo.timezone) {
    try {
      localTime = toAscii(new Intl.DateTimeFormat('en-US', {
        weekday: 'short', hour: 'numeric', minute: '2-digit', timeZone: geo.timezone,
      }).format(new Date(sentAt)));
    } catch {} // a timezone Intl doesn't know: no time rather than a wrong one
  }
  return { ...geo, place: place ? toAscii(place) : null, localTime };
}

// ============================================================
// EVENT LOG: one permanent record per delivered item, independent of the
// queue image itself (which gets deleted on ack — this doesn't). Built for
// the Gallery/interaction-map page.
//
// Lives in R2, not KV: KV's free tier allows only 1,000 writes a day, which
// the old KV version (4 writes per send) used up at ~250 sends. R2 allows
// ~1M writes a month. One object per event:
//   events/{reverseTs}:{lampId}:{itemId}
// with the JSON record as its body AND as customMetadata.record, so the feed
// is a single list call (include customMetadata) with no per-event reads.
// reverseTs = MAX_TS - sentAt, zero-padded, so a plain ascending list comes
// back MOST RECENT FIRST. itemId starts with sentAt, so the download side can
// rebuild the key from the itemId alone (no index needed).
// ============================================================
function eventKeyFor(lampId, itemId, sentAt) {
  const reverseTs = String(MAX_TS - sentAt).padStart(14, '0');
  return `events/${reverseTs}:${lampId}:${itemId}`;
}

function putEvent(env, key, record) {
  const body = JSON.stringify(record);
  return env.LAMP_IMAGES.put(key, body, {
    httpMetadata: { contentType: 'application/json' },
    customMetadata: { record: body },
  });
}

// extra = optional {senderId, imageId, imagePath} when the send was shared to
// the gallery: the event then links to the gallery copy of the picture
async function recordSentEvent(env, lampId, itemId, request, sentAt, extra = {}) {
  await putEvent(env, eventKeyFor(lampId, itemId, sentAt), {
    lampId, itemId,
    sentAt, sentGeo: geoFromRequest(request),
    downloadedAt: null, downloadGeo: null,
    deliveryMs: null,
    ...extra,
  });
}

// ============================================================
// GALLERY PHOTOS + PLACES for the Gallery page
//   gallery-images/curated/{itemId}  public-domain / CC photos from Wikimedia
//     Commons, run through index.html's own pipeline by tools/curate-images.mjs.
//     customMetadata.meta = JSON {title, artist, license, source, credit, look}
//   gallery-meta/geo-pool.json  real places, made by tools/build-geo-pool.mjs:
//     random public IP addresses geolocated (ip-api.com) into the same fields
//     request.cf gives us, so mock and seeded lights land where real lamps
//     would show up. Entries {city, region, country, postalCode, timezone, lat, lon, n}
//     (n = how many sampled addresses fell there: a weight)
// An event links to its picture with imagePath (a path on this worker); the
// feed adds imageUrl = origin + imagePath when it's read, so a domain change
// doesn't break old events.
// ============================================================
const CURATED_GALLERY = 'curated';
const GEO_POOL_KEY = 'gallery-meta/geo-pool.json';
const GALLERY_RESERVED = ['events', 'cities', 'seed', 'geo-pool', 'mock-kit'];
const imagePathFor = (galleryId, itemId) => `/gallery/${galleryId}/images/${encodeURIComponent(itemId)}`;
const safeId = (v, max = 64) => (typeof v === 'string' && new RegExp(`^[\\w-]{1,${max}}$`).test(v) ? v : null);
function withImageUrl(origin, record) {
  return record && record.imagePath && !record.imageUrl ? { ...record, imageUrl: origin + record.imagePath } : record;
}
function parseMeta(md) {
  try { return md && md.meta ? JSON.parse(md.meta) : null; } catch { return null; }
}
async function readGeoPool(env) {
  const obj = await env.LAMP_IMAGES.get(GEO_POOL_KEY);
  return obj ? obj.json().catch(() => []) : [];
}
// ============================================================
// TIDYING (daily cron, see wrangler.jsonc): old pictures and records get
// pushed out so the bucket never grows without end. Shared galleries (e.g.
// test-gallery) and the delivery log each keep their newest KEEP_COUNT and
// nothing older than KEEP_DAYS (the Gallery page only ever reads the newest
// 200). The curated set is left alone: it's the fallback photo set that
// tools/curate-images.mjs manages. Cost: a few list calls a day; R2 deletes
// are free.
// ============================================================
const KEEP_COUNT = 500, KEEP_DAYS = 20;
async function listKeys(env, prefix) {
  const out = [];
  let cursor;
  do {
    const page = await env.LAMP_IMAGES.list({ prefix, cursor, limit: 1000 });
    out.push(...page.objects.map(o => o.key));
    cursor = page.truncated ? page.cursor : null;
  } while (cursor);
  return out;
}
async function deleteKeys(env, keys) {
  for (let i = 0; i < keys.length; i += 1000) await env.LAMP_IMAGES.delete(keys.slice(i, i + 1000));
}
async function tidyStorage(env) {
  const cutoff = Date.now() - KEEP_DAYS * 86400e3;
  const byGallery = new Map();
  for (const key of await listKeys(env, 'gallery-images/')) {
    const id = key.split('/')[1];
    if (id === CURATED_GALLERY) continue;
    if (!byGallery.has(id)) byGallery.set(id, []);
    byGallery.get(id).push(key);
  }
  const oldImages = [];
  for (const keys of byGallery.values()) {
    keys.sort().reverse(); // itemIds start with the upload time in ms: newest first
    keys.forEach((key, i) => {
      const at = parseInt(key.split('/')[2], 10);
      if (i >= KEEP_COUNT || (at && at < cutoff)) oldImages.push(key);
    });
  }
  // event keys sort newest first already: events/{MAX_TS - sentAt}:...
  const oldEvents = (await listKeys(env, 'events/')).sort().filter((key, i) => {
    const sentAt = MAX_TS - parseInt(key.slice('events/'.length, 'events/'.length + 14), 10);
    return i >= KEEP_COUNT || sentAt < cutoff;
  });
  await deleteKeys(env, oldImages);
  await deleteKeys(env, oldEvents);
  console.log(`tidy: removed ${oldImages.length} old gallery pictures, ${oldEvents.length} old delivery records`);
  return { images: oldImages.length, events: oldEvents.length };
}

// every event record, with its R2 key (for the seeded-event cleanup)
async function listAllEvents(env) {
  const out = [];
  let cursor;
  do {
    const page = await env.LAMP_IMAGES.list({ prefix: 'events/', cursor, include: ['customMetadata'] });
    for (const o of page.objects) {
      try { out.push({ key: o.key, record: JSON.parse(o.customMetadata?.record) }); } catch {}
    }
    cursor = page.truncated ? page.cursor : null;
  } while (cursor);
  return out;
}

async function recordDownloadEvent(env, lampId, itemId, request) {
  const sentAt = parseInt(itemId, 10);
  if (!sentAt) return;
  const key = eventKeyFor(lampId, itemId, sentAt);
  const head = await env.LAMP_IMAGES.head(key);
  if (!head || !head.customMetadata?.record) return; // sent-event missing (shouldn't happen) — skip rather than throw
  const record = JSON.parse(head.customMetadata.record);
  if (record.downloadedAt) return; // keep the FIRST download, in case of a retry/re-pull before ack
  record.downloadedAt = Date.now();
  record.downloadGeo = geoFromRequest(request);
  record.deliveryMs = record.downloadedAt - record.sentAt;
  await putEvent(env, key, record);
}

// when each lamp last had something sent to it (the frontend's "last seen")
const lampMetaKey = lampId => `lamp-meta/${lampId}`;

// ============================================================
// DEV/TESTING ONLY: real request.cf geo can't be spoofed on a genuine
// upload/download call — it's populated by Cloudflare from the actual
// requester's IP. Rather than fight that, /gallery/seed writes fake event
// records directly, in the exact same shape real ones end up in, using
// these real-world city coordinates. No auth on this yet, same as
// everything else in this Worker right now — fine for now, but this route
// (and the rest) should get some form of access control before this is a
// public-facing product.
// ============================================================
const CITY_PRESETS = {
  'New York': { lat: 40.7128, lon: -74.0060, city: 'New York', region: 'New York', country: 'US', postalCode: '10001', timezone: 'America/New_York' },
  'Los Angeles': { lat: 34.0522, lon: -118.2437, city: 'Los Angeles', region: 'California', country: 'US', postalCode: '90001', timezone: 'America/Los_Angeles' },
  'London': { lat: 51.5072, lon: -0.1276, city: 'London', region: 'England', country: 'GB', postalCode: 'EC1A', timezone: 'Europe/London' },
  'Paris': { lat: 48.8566, lon: 2.3522, city: 'Paris', region: 'Ile-de-France', country: 'FR', postalCode: '75001', timezone: 'Europe/Paris' },
  'Berlin': { lat: 52.5200, lon: 13.4050, city: 'Berlin', region: 'Berlin', country: 'DE', postalCode: '10115', timezone: 'Europe/Berlin' },
  'Tokyo': { lat: 35.6762, lon: 139.6503, city: 'Tokyo', region: 'Tokyo', country: 'JP', postalCode: '100-0001', timezone: 'Asia/Tokyo' },
  'Seoul': { lat: 37.5665, lon: 126.9780, city: 'Seoul', region: 'Seoul', country: 'KR', postalCode: '03000', timezone: 'Asia/Seoul' },
  'Singapore': { lat: 1.3521, lon: 103.8198, city: 'Singapore', region: 'Singapore', country: 'SG', postalCode: '018956', timezone: 'Asia/Singapore' },
  'Mumbai': { lat: 19.0760, lon: 72.8777, city: 'Mumbai', region: 'Maharashtra', country: 'IN', postalCode: '400001', timezone: 'Asia/Kolkata' },
  'Sydney': { lat: -33.8688, lon: 151.2093, city: 'Sydney', region: 'New South Wales', country: 'AU', postalCode: '2000', timezone: 'Australia/Sydney' },
  'Sao Paulo': { lat: -23.5505, lon: -46.6333, city: 'Sao Paulo', region: 'Sao Paulo', country: 'BR', postalCode: '01000-000', timezone: 'America/Sao_Paulo' },
  'Mexico City': { lat: 19.4326, lon: -99.1332, city: 'Mexico City', region: 'CDMX', country: 'MX', postalCode: '01000', timezone: 'America/Mexico_City' },
  'Cairo': { lat: 30.0444, lon: 31.2357, city: 'Cairo', region: 'Cairo', country: 'EG', postalCode: '11511', timezone: 'Africa/Cairo' },
  'Cape Town': { lat: -33.9249, lon: 18.4241, city: 'Cape Town', region: 'Western Cape', country: 'ZA', postalCode: '8000', timezone: 'Africa/Johannesburg' },
  'Toronto': { lat: 43.6532, lon: -79.3832, city: 'Toronto', region: 'Ontario', country: 'CA', postalCode: 'M5H', timezone: 'America/Toronto' },
  "Chicago": { lat: 41.8781, lon: -87.6298, city: "Chicago", region: "Illinois", country: "US", postalCode: "60601", timezone: "America/Chicago" },
  "Houston": { lat: 29.7604, lon: -95.3698, city: "Houston", region: "Texas", country: "US", postalCode: "77001", timezone: "America/Chicago" },
  "San Francisco": { lat: 37.7749, lon: -122.4194, city: "San Francisco", region: "California", country: "US", postalCode: "94102", timezone: "America/Los_Angeles" },
  "Miami": { lat: 25.7617, lon: -80.1918, city: "Miami", region: "Florida", country: "US", postalCode: "33101", timezone: "America/New_York" },
  "Seattle": { lat: 47.6062, lon: -122.3321, city: "Seattle", region: "Washington", country: "US", postalCode: "98101", timezone: "America/Los_Angeles" },
  "Boston": { lat: 42.3601, lon: -71.0589, city: "Boston", region: "Massachusetts", country: "US", postalCode: "02108", timezone: "America/New_York" },
  "Denver": { lat: 39.7392, lon: -104.9903, city: "Denver", region: "Colorado", country: "US", postalCode: "80201", timezone: "America/Denver" },
  "Atlanta": { lat: 33.749, lon: -84.388, city: "Atlanta", region: "Georgia", country: "US", postalCode: "30301", timezone: "America/New_York" },
  "Dallas": { lat: 32.7767, lon: -96.797, city: "Dallas", region: "Texas", country: "US", postalCode: "75201", timezone: "America/Chicago" },
  "Phoenix": { lat: 33.4484, lon: -112.074, city: "Phoenix", region: "Arizona", country: "US", postalCode: "85001", timezone: "America/Phoenix" },
  "Las Vegas": { lat: 36.1699, lon: -115.1398, city: "Las Vegas", region: "Nevada", country: "US", postalCode: "89101", timezone: "America/Los_Angeles" },
  "Washington DC": { lat: 38.9072, lon: -77.0369, city: "Washington DC", region: "District of Columbia", country: "US", postalCode: "20001", timezone: "America/New_York" },
  "Honolulu": { lat: 21.3069, lon: -157.8583, city: "Honolulu", region: "Hawaii", country: "US", postalCode: "96801", timezone: "Pacific/Honolulu" },
  "Anchorage": { lat: 61.2181, lon: -149.9003, city: "Anchorage", region: "Alaska", country: "US", postalCode: "99501", timezone: "America/Anchorage" },
  "Vancouver": { lat: 49.2827, lon: -123.1207, city: "Vancouver", region: "British Columbia", country: "CA", postalCode: "V5K", timezone: "America/Vancouver" },
  "Montreal": { lat: 45.5019, lon: -73.5674, city: "Montreal", region: "Quebec", country: "CA", postalCode: "H1A", timezone: "America/Toronto" },
  "Ottawa": { lat: 45.4215, lon: -75.6972, city: "Ottawa", region: "Ontario", country: "CA", postalCode: "K1A", timezone: "America/Toronto" },
  "Calgary": { lat: 51.0447, lon: -114.0719, city: "Calgary", region: "Alberta", country: "CA", postalCode: "T2P", timezone: "America/Edmonton" },
  "Havana": { lat: 23.1136, lon: -82.3666, city: "Havana", region: "La Habana", country: "CU", postalCode: "10100", timezone: "America/Havana" },
  "Kingston": { lat: 17.9714, lon: -76.7931, city: "Kingston", region: "Kingston", country: "JM", postalCode: "JMAAW01", timezone: "America/Jamaica" },
  "San Jose CR": { lat: 9.9281, lon: -84.0907, city: "San Jose CR", region: "San Jose", country: "CR", postalCode: "10101", timezone: "America/Costa_Rica" },
  "Panama City": { lat: 8.9824, lon: -79.5199, city: "Panama City", region: "Panama", country: "PA", postalCode: "0801", timezone: "America/Panama" },
  "Guatemala City": { lat: 14.6349, lon: -90.5069, city: "Guatemala City", region: "Guatemala", country: "GT", postalCode: "01001", timezone: "America/Guatemala" },
  "Buenos Aires": { lat: -34.6037, lon: -58.3816, city: "Buenos Aires", region: "Buenos Aires", country: "AR", postalCode: "C1001", timezone: "America/Argentina/Buenos_Aires" },
  "Rio de Janeiro": { lat: -22.9068, lon: -43.1729, city: "Rio de Janeiro", region: "Rio de Janeiro", country: "BR", postalCode: "20000-000", timezone: "America/Sao_Paulo" },
  "Lima": { lat: -12.0464, lon: -77.0428, city: "Lima", region: "Lima", country: "PE", postalCode: "15001", timezone: "America/Lima" },
  "Bogota": { lat: 4.711, lon: -74.0721, city: "Bogota", region: "Bogota", country: "CO", postalCode: "110111", timezone: "America/Bogota" },
  "Santiago": { lat: -33.4489, lon: -70.6693, city: "Santiago", region: "Santiago Metropolitan", country: "CL", postalCode: "8320000", timezone: "America/Santiago" },
  "Caracas": { lat: 10.4806, lon: -66.9036, city: "Caracas", region: "Distrito Capital", country: "VE", postalCode: "1010", timezone: "America/Caracas" },
  "Quito": { lat: -0.1807, lon: -78.4678, city: "Quito", region: "Pichincha", country: "EC", postalCode: "170150", timezone: "America/Guayaquil" },
  "Montevideo": { lat: -34.9011, lon: -56.1645, city: "Montevideo", region: "Montevideo", country: "UY", postalCode: "11000", timezone: "America/Montevideo" },
  "La Paz": { lat: -16.4897, lon: -68.1193, city: "La Paz", region: "La Paz", country: "BO", postalCode: "0201", timezone: "America/La_Paz" },
  "Asuncion": { lat: -25.2637, lon: -57.5759, city: "Asuncion", region: "Asuncion", country: "PY", postalCode: "1209", timezone: "America/Asuncion" },
  "Rome": { lat: 41.9028, lon: 12.4964, city: "Rome", region: "Lazio", country: "IT", postalCode: "00100", timezone: "Europe/Rome" },
  "Madrid": { lat: 40.4168, lon: -3.7038, city: "Madrid", region: "Madrid", country: "ES", postalCode: "28001", timezone: "Europe/Madrid" },
  "Barcelona": { lat: 41.3874, lon: 2.1686, city: "Barcelona", region: "Catalonia", country: "ES", postalCode: "08001", timezone: "Europe/Madrid" },
  "Amsterdam": { lat: 52.3676, lon: 4.9041, city: "Amsterdam", region: "North Holland", country: "NL", postalCode: "1011", timezone: "Europe/Amsterdam" },
  "Brussels": { lat: 50.8503, lon: 4.3517, city: "Brussels", region: "Brussels", country: "BE", postalCode: "1000", timezone: "Europe/Brussels" },
  "Vienna": { lat: 48.2082, lon: 16.3738, city: "Vienna", region: "Vienna", country: "AT", postalCode: "1010", timezone: "Europe/Vienna" },
  "Zurich": { lat: 47.3769, lon: 8.5417, city: "Zurich", region: "Zurich", country: "CH", postalCode: "8001", timezone: "Europe/Zurich" },
  "Geneva": { lat: 46.2044, lon: 6.1432, city: "Geneva", region: "Geneva", country: "CH", postalCode: "1201", timezone: "Europe/Zurich" },
  "Stockholm": { lat: 59.3293, lon: 18.0686, city: "Stockholm", region: "Stockholm", country: "SE", postalCode: "11121", timezone: "Europe/Stockholm" },
  "Oslo": { lat: 59.9139, lon: 10.7522, city: "Oslo", region: "Oslo", country: "NO", postalCode: "0150", timezone: "Europe/Oslo" },
  "Copenhagen": { lat: 55.6761, lon: 12.5683, city: "Copenhagen", region: "Capital Region", country: "DK", postalCode: "1050", timezone: "Europe/Copenhagen" },
  "Helsinki": { lat: 60.1699, lon: 24.9384, city: "Helsinki", region: "Uusimaa", country: "FI", postalCode: "00100", timezone: "Europe/Helsinki" },
  "Dublin": { lat: 53.3498, lon: -6.2603, city: "Dublin", region: "Leinster", country: "IE", postalCode: "D01", timezone: "Europe/Dublin" },
  "Lisbon": { lat: 38.7223, lon: -9.1393, city: "Lisbon", region: "Lisbon", country: "PT", postalCode: "1000-001", timezone: "Europe/Lisbon" },
  "Warsaw": { lat: 52.2297, lon: 21.0122, city: "Warsaw", region: "Masovian", country: "PL", postalCode: "00-001", timezone: "Europe/Warsaw" },
  "Prague": { lat: 50.0755, lon: 14.4378, city: "Prague", region: "Prague", country: "CZ", postalCode: "11000", timezone: "Europe/Prague" },
  "Budapest": { lat: 47.4979, lon: 19.0402, city: "Budapest", region: "Budapest", country: "HU", postalCode: "1011", timezone: "Europe/Budapest" },
  "Athens": { lat: 37.9838, lon: 23.7275, city: "Athens", region: "Attica", country: "GR", postalCode: "10551", timezone: "Europe/Athens" },
  "Istanbul": { lat: 41.0082, lon: 28.9784, city: "Istanbul", region: "Istanbul", country: "TR", postalCode: "34000", timezone: "Europe/Istanbul" },
  "Moscow": { lat: 55.7558, lon: 37.6173, city: "Moscow", region: "Moscow", country: "RU", postalCode: "101000", timezone: "Europe/Moscow" },
  "Kyiv": { lat: 50.4501, lon: 30.5234, city: "Kyiv", region: "Kyiv", country: "UA", postalCode: "01001", timezone: "Europe/Kyiv" },
  "Bucharest": { lat: 44.4268, lon: 26.1025, city: "Bucharest", region: "Bucharest", country: "RO", postalCode: "010011", timezone: "Europe/Bucharest" },
  "Sofia": { lat: 42.6977, lon: 23.3219, city: "Sofia", region: "Sofia", country: "BG", postalCode: "1000", timezone: "Europe/Sofia" },
  "Zagreb": { lat: 45.815, lon: 15.9819, city: "Zagreb", region: "Zagreb", country: "HR", postalCode: "10000", timezone: "Europe/Zagreb" },
  "Belgrade": { lat: 44.7866, lon: 20.4489, city: "Belgrade", region: "Belgrade", country: "RS", postalCode: "11000", timezone: "Europe/Belgrade" },
  "Reykjavik": { lat: 64.1466, lon: -21.9426, city: "Reykjavik", region: "Capital Region", country: "IS", postalCode: "101", timezone: "Atlantic/Reykjavik" },
  "Edinburgh": { lat: 55.9533, lon: -3.1883, city: "Edinburgh", region: "Scotland", country: "GB", postalCode: "EH1", timezone: "Europe/London" },
  "Manchester": { lat: 53.4808, lon: -2.2426, city: "Manchester", region: "England", country: "GB", postalCode: "M1", timezone: "Europe/London" },
  "Munich": { lat: 48.1351, lon: 11.582, city: "Munich", region: "Bavaria", country: "DE", postalCode: "80331", timezone: "Europe/Berlin" },
  "Frankfurt": { lat: 50.1109, lon: 8.6821, city: "Frankfurt", region: "Hesse", country: "DE", postalCode: "60306", timezone: "Europe/Berlin" },
  "Hamburg": { lat: 53.5511, lon: 9.9937, city: "Hamburg", region: "Hamburg", country: "DE", postalCode: "20095", timezone: "Europe/Berlin" },
  "Milan": { lat: 45.4642, lon: 9.19, city: "Milan", region: "Lombardy", country: "IT", postalCode: "20121", timezone: "Europe/Rome" },
  "Dubai": { lat: 25.2048, lon: 55.2708, city: "Dubai", region: "Dubai", country: "AE", postalCode: "00000", timezone: "Asia/Dubai" },
  "Abu Dhabi": { lat: 24.4539, lon: 54.3773, city: "Abu Dhabi", region: "Abu Dhabi", country: "AE", postalCode: "00000", timezone: "Asia/Dubai" },
  "Tel Aviv": { lat: 32.0853, lon: 34.7818, city: "Tel Aviv", region: "Tel Aviv", country: "IL", postalCode: "6100000", timezone: "Asia/Jerusalem" },
  "Jerusalem": { lat: 31.7683, lon: 35.2137, city: "Jerusalem", region: "Jerusalem", country: "IL", postalCode: "9100000", timezone: "Asia/Jerusalem" },
  "Riyadh": { lat: 24.7136, lon: 46.6753, city: "Riyadh", region: "Riyadh", country: "SA", postalCode: "11564", timezone: "Asia/Riyadh" },
  "Doha": { lat: 25.2854, lon: 51.531, city: "Doha", region: "Doha", country: "QA", postalCode: "00000", timezone: "Asia/Qatar" },
  "Amman": { lat: 31.9454, lon: 35.9284, city: "Amman", region: "Amman", country: "JO", postalCode: "11118", timezone: "Asia/Amman" },
  "Beirut": { lat: 33.8938, lon: 35.5018, city: "Beirut", region: "Beirut", country: "LB", postalCode: "1100", timezone: "Asia/Beirut" },
  "Baghdad": { lat: 33.3152, lon: 44.3661, city: "Baghdad", region: "Baghdad", country: "IQ", postalCode: "10001", timezone: "Asia/Baghdad" },
  "Tehran": { lat: 35.6892, lon: 51.389, city: "Tehran", region: "Tehran", country: "IR", postalCode: "1111", timezone: "Asia/Tehran" },
  "Lagos": { lat: 6.5244, lon: 3.3792, city: "Lagos", region: "Lagos", country: "NG", postalCode: "100001", timezone: "Africa/Lagos" },
  "Nairobi": { lat: -1.2921, lon: 36.8219, city: "Nairobi", region: "Nairobi", country: "KE", postalCode: "00100", timezone: "Africa/Nairobi" },
  "Johannesburg": { lat: -26.2041, lon: 28.0473, city: "Johannesburg", region: "Gauteng", country: "ZA", postalCode: "2000", timezone: "Africa/Johannesburg" },
  "Casablanca": { lat: 33.5731, lon: -7.5898, city: "Casablanca", region: "Casablanca-Settat", country: "MA", postalCode: "20000", timezone: "Africa/Casablanca" },
  "Addis Ababa": { lat: 9.03, lon: 38.74, city: "Addis Ababa", region: "Addis Ababa", country: "ET", postalCode: "1000", timezone: "Africa/Addis_Ababa" },
  "Accra": { lat: 5.6037, lon: -0.187, city: "Accra", region: "Greater Accra", country: "GH", postalCode: "00233", timezone: "Africa/Accra" },
  "Dakar": { lat: 14.7167, lon: -17.4677, city: "Dakar", region: "Dakar", country: "SN", postalCode: "10000", timezone: "Africa/Dakar" },
  "Tunis": { lat: 36.8065, lon: 10.1815, city: "Tunis", region: "Tunis", country: "TN", postalCode: "1000", timezone: "Africa/Tunis" },
  "Algiers": { lat: 36.7538, lon: 3.0588, city: "Algiers", region: "Algiers", country: "DZ", postalCode: "16000", timezone: "Africa/Algiers" },
  "Kinshasa": { lat: -4.4419, lon: 15.2663, city: "Kinshasa", region: "Kinshasa", country: "CD", postalCode: "00000", timezone: "Africa/Kinshasa" },
  "Beijing": { lat: 39.9042, lon: 116.4074, city: "Beijing", region: "Beijing", country: "CN", postalCode: "100000", timezone: "Asia/Shanghai" },
  "Shanghai": { lat: 31.2304, lon: 121.4737, city: "Shanghai", region: "Shanghai", country: "CN", postalCode: "200000", timezone: "Asia/Shanghai" },
  "Hong Kong": { lat: 22.3193, lon: 114.1694, city: "Hong Kong", region: "Hong Kong", country: "HK", postalCode: "999077", timezone: "Asia/Hong_Kong" },
  "Taipei": { lat: 25.033, lon: 121.5654, city: "Taipei", region: "Taipei", country: "TW", postalCode: "100", timezone: "Asia/Taipei" },
  "Bangkok": { lat: 13.7563, lon: 100.5018, city: "Bangkok", region: "Bangkok", country: "TH", postalCode: "10200", timezone: "Asia/Bangkok" },
  "Jakarta": { lat: -6.2088, lon: 106.8456, city: "Jakarta", region: "Jakarta", country: "ID", postalCode: "10110", timezone: "Asia/Jakarta" },
  "Manila": { lat: 14.5995, lon: 120.9842, city: "Manila", region: "Metro Manila", country: "PH", postalCode: "1000", timezone: "Asia/Manila" },
  "Kuala Lumpur": { lat: 3.139, lon: 101.6869, city: "Kuala Lumpur", region: "Kuala Lumpur", country: "MY", postalCode: "50000", timezone: "Asia/Kuala_Lumpur" },
  "Hanoi": { lat: 21.0278, lon: 105.8342, city: "Hanoi", region: "Hanoi", country: "VN", postalCode: "100000", timezone: "Asia/Ho_Chi_Minh" },
  "Ho Chi Minh City": { lat: 10.8231, lon: 106.6297, city: "Ho Chi Minh City", region: "Ho Chi Minh", country: "VN", postalCode: "700000", timezone: "Asia/Ho_Chi_Minh" },
  "New Delhi": { lat: 28.6139, lon: 77.209, city: "New Delhi", region: "Delhi", country: "IN", postalCode: "110001", timezone: "Asia/Kolkata" },
  "Bangalore": { lat: 12.9716, lon: 77.5946, city: "Bangalore", region: "Karnataka", country: "IN", postalCode: "560001", timezone: "Asia/Kolkata" },
  "Kolkata": { lat: 22.5726, lon: 88.3639, city: "Kolkata", region: "West Bengal", country: "IN", postalCode: "700001", timezone: "Asia/Kolkata" },
  "Chennai": { lat: 13.0827, lon: 80.2707, city: "Chennai", region: "Tamil Nadu", country: "IN", postalCode: "600001", timezone: "Asia/Kolkata" },
  "Karachi": { lat: 24.8607, lon: 67.0011, city: "Karachi", region: "Sindh", country: "PK", postalCode: "74200", timezone: "Asia/Karachi" },
  "Lahore": { lat: 31.5497, lon: 74.3436, city: "Lahore", region: "Punjab", country: "PK", postalCode: "54000", timezone: "Asia/Karachi" },
  "Dhaka": { lat: 23.8103, lon: 90.4125, city: "Dhaka", region: "Dhaka", country: "BD", postalCode: "1000", timezone: "Asia/Dhaka" },
  "Colombo": { lat: 6.9271, lon: 79.8612, city: "Colombo", region: "Western", country: "LK", postalCode: "00100", timezone: "Asia/Colombo" },
  "Kathmandu": { lat: 27.7172, lon: 85.324, city: "Kathmandu", region: "Bagmati", country: "NP", postalCode: "44600", timezone: "Asia/Kathmandu" },
  "Melbourne": { lat: -37.8136, lon: 144.9631, city: "Melbourne", region: "Victoria", country: "AU", postalCode: "3000", timezone: "Australia/Melbourne" },
  "Brisbane": { lat: -27.4698, lon: 153.0251, city: "Brisbane", region: "Queensland", country: "AU", postalCode: "4000", timezone: "Australia/Brisbane" },
  "Perth": { lat: -31.9505, lon: 115.8605, city: "Perth", region: "Western Australia", country: "AU", postalCode: "6000", timezone: "Australia/Perth" },
  "Auckland": { lat: -36.8485, lon: 174.7633, city: "Auckland", region: "Auckland", country: "NZ", postalCode: "1010", timezone: "Pacific/Auckland" },
  "Wellington": { lat: -41.2865, lon: 174.7762, city: "Wellington", region: "Wellington", country: "NZ", postalCode: "6011", timezone: "Pacific/Auckland" },
};

function resolveGeo(cityName, override) {
  const base = cityName && CITY_PRESETS[cityName]
    ? CITY_PRESETS[cityName]
    : { lat: null, lon: null, city: null, region: null, postalCode: null, country: null, timezone: null };
  return { ...base, ...(override || {}) };
}

// one /gallery/seed body -> an event record in the exact shape real ones have.
// Any of these can combine: a city name fills in city/region/country/timezone
// as a base, sentGeo/downloadGeo can override any field wholesale, and
// sentLat/sentLon/downloadLat/downloadLon are a shorthand for just the
// coordinates. Plus the gallery fields described at the route.
function buildSeedRecord(body) {
  const lampId = safeId(body.lampId) || 'test-lamp-1';
  const sentGeo = resolveGeo(body.sentCity, {
    ...(body.sentGeo || {}),
    ...(body.sentLat != null ? { lat: body.sentLat } : {}),
    ...(body.sentLon != null ? { lon: body.sentLon } : {}),
  });
  const inFlight = !!body.inFlight;
  const downloadGeo = inFlight ? null : resolveGeo(body.downloadCity, {
    ...(body.downloadGeo || {}),
    ...(body.downloadLat != null ? { lat: body.downloadLat } : {}),
    ...(body.downloadLon != null ? { lon: body.downloadLon } : {}),
  });
  const deliveryMs = inFlight ? null : body.deliverySeconds != null
    ? Math.round(body.deliverySeconds * 1000)
    : Math.round(30000 + Math.random() * 600000); // random 30s-10min if not specified
  const now = Date.now();
  // ageSeconds: how long ago it was sent (default: it landed just now)
  const sentAt = body.ageSeconds != null ? now - Math.round(body.ageSeconds * 1000) : now - (deliveryMs || 0);
  const downloadedAt = inFlight ? null : Math.min(now, sentAt + deliveryMs);
  const itemId = `${sentAt}-${crypto.randomUUID().slice(0, 8)}.png`;
  const record = { lampId, itemId, sentAt, sentGeo, downloadedAt, downloadGeo, deliveryMs: inFlight ? null : downloadedAt - sentAt, seeded: true };
  const senderId = safeId(body.senderId);
  if (senderId) record.senderId = senderId;
  const imageId = typeof body.imageId === 'string' && /^[\w.-]{1,80}$/.test(body.imageId) ? body.imageId : null;
  if (imageId) { record.imageId = imageId; record.imagePath = imagePathFor(CURATED_GALLERY, imageId); }
  if (typeof body.imagePath === 'string' && /^\/gallery\/[\w-]+\/images\/[\w.%-]+$/.test(body.imagePath)) record.imagePath = body.imagePath;
  if (typeof body.credit === 'string' && body.credit) record.credit = body.credit.slice(0, 160);
  return record;
}

// What the lamp actually reads from an image PNG is only the signature, the
// e-ink payload chunks (epRa / epRb, and epHd: how long an animation rests on its
// last frame; epBm: boomerang) and IEND. The embedded PNG preview
// (IHDR / IDAT ...) is most of the file and the lamp never decodes it, so the
// sync response leaves it out. That is far fewer bytes to download and, more
// importantly, to write to flash (erasing flash is the slow part). Returns the
// original bytes untouched if the file can't be parsed.
function stripForLamp(bytes) {
  const SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length < 20 || SIG.some((b, i) => bytes[i] !== b)) return bytes;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const keep = [];
  let pos = 8;
  while (pos + 12 <= bytes.length) {
    const len = dv.getUint32(pos);
    const end = pos + 12 + len; // length + type + data + crc
    if (end > bytes.length) return bytes; // truncated: send it as is and let the lamp judge it
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    if (type === 'IEND') break;
    if (type === 'epRa' || type === 'epRb' || type === 'epHd' || type === 'epBm') keep.push(bytes.subarray(pos, end));
    pos = end;
  }
  if (!keep.length) return bytes;
  const IEND = [0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82];
  const out = new Uint8Array(8 + keep.reduce((n, c) => n + c.length, 0) + IEND.length);
  out.set(bytes.subarray(0, 8), 0);
  let o = 8;
  for (const c of keep) { out.set(c, o); o += c.length; }
  out.set(IEND, o);
  return out;
}

export default {
  // daily cron (wrangler.jsonc "triggers"): push out old pictures and records
  async scheduled(controller, env, ctx) {
    // every 20 minutes: top up one of the curation pools (curate.js); once a day: the tidy-up
    if (controller.cron === '17 4 * * *') ctx.waitUntil(tidyStorage(env));
    else ctx.waitUntil(curateCron(env, controller.scheduledTime).then(r => console.log('curate pool', JSON.stringify(r))).catch(e => console.log('curate pool failed', e)));
  },

  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const parts = url.pathname.split('/').filter(Boolean);
    const isAdmin = ADMIN_OK(request, env);
    const adminNeeded = () => new Response(JSON.stringify({ error: 'admin key required (X-Admin-Key)' }), { status: 401, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' } });

    // ---- curate/…: candidate pools, media pass-through, verdicts and the footprint (curate.js) ----
    if (parts[0] === 'curate') {
      if ((request.method === 'POST' || request.method === 'DELETE') && (parts[1] === 'verdict' || parts[1] === 'bucket') && parts[2] !== 'made' && await overLimit(env.WRITE_LIMITER, request)) return tooMany();
      return handleCurate(request, env, url, parts, { json, CORS_HEADERS, isAdmin, ctx });
    }

    // ---- teg/{lampId}: live relay for teg_monitor.html. The page on the laptop
    // the lamp is plugged into posts its new readings about once a second; a
    // phone opening the same page polls them. Readings are stored per minute of
    // session time (teg/{lampId}/{session}/{minute}, [[seconds, mV], ...]) next
    // to a small head object, so neither side ever moves the whole session ----
    // ---- teg/{lampId}/waketest: times one lamp wake for a meter test of its draw. [PROTOTYPE-ONLY: WAKE TEST]
    // POST {sleepS, mode: sync|bare|press} arms it, POST {stop: true} cancels or resets it (also after the
    // lamp picked it up: a stuck test; arming again replaces the lamp's copy at its next sync), GET reads it (wake_test.html polls). /sync below hands it to the lamp once
    // (pickedUpAt), notes the measured wake checking in (wokeAt, syncing wakes only) and files the
    // timing the lamp reports on a later sync into the draw log (reportedAt, entryId) ----
    if (parts[0] === 'teg' && parts[1] && parts[2] === 'waketest' && parts.length === 3) {
      const key = `teg/${parts[1]}/waketest`;
      const headers = { ...CORS_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
      const obj = await env.LAMP_IMAGES.get(key);
      const prev = obj ? await obj.json().catch(() => null) : null;
      const now = Date.now();
      if (request.method === 'GET') return new Response(JSON.stringify({ ...(prev || {}), now }), { headers });
      if (request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        let state;
        if (body.stop) {
          if (!prev || !prev.armed) return json({ error: 'nothing armed' }, 404);
          state = { ...prev, armed: false };
        } else {
          const sleepS = Math.round(Number(body.sleepS));
          if (!(sleepS >= 5 && sleepS <= 600)) return json({ error: 'sleepS must be 5-600' }, 400);
          if (!['sync', 'bare', 'press'].includes(body.mode)) return json({ error: 'mode must be sync, bare or press' }, 400);
          state = { armed: true, sleepS, mode: body.mode, armedAt: now, pickedUpAt: null, wokeAt: null, reportedAt: null, entryId: null };
        }
        await env.LAMP_IMAGES.put(key, JSON.stringify(state));
        return new Response(JSON.stringify({ ...state, now }), { headers });
      }
    }

    // ---- teg/{lampId}/wakelog: a line per lamp wake, for wake_test.html's console. [PROTOTYPE-ONLY: WAKE LOG]
    // Filled by /sync: a "sync" line as each request arrives, and the lamp's summaries of its
    // earlier wakes (button wakes included) from &wl=. GET returns {entries} oldest first ----
    if (parts[0] === 'teg' && parts[1] && parts[2] === 'wakelog' && parts.length === 3 && request.method === 'GET') {
      const obj = await env.LAMP_IMAGES.get(`teg/${parts[1]}/wakelog`);
      return new Response(obj ? await obj.text() : '{"entries":[]}', {
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      });
    }

    // ---- teg/{lampId}/drawlog: every measured draw, kept for analysis over weeks. [PROTOTYPE-ONLY: WAKE TEST]
    // Entries {id, at, kind: sync|bare|press|sleep, awakeMs, wifiMs, syncMs, fw, ma, wifiLo?, wifiHi?, packV, note}.
    // Wake entries are filed by /sync from the lamp's report; the meter reading (ma), pack volts and a
    // note are added from wake_test.html. GET reads all; POST {id, ma?, wifiLo?+wifiHi?, packV?, note?} edits one,
    // POST {add: {kind: 'sleep', ma, packV?, note?}} adds a reading with no wake, POST {delete: id} removes one ----
    if (parts[0] === 'teg' && parts[1] && parts[2] === 'drawlog' && parts.length === 3) {
      const key = `teg/${parts[1]}/drawlog`;
      const headers = { ...CORS_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
      const obj = await env.LAMP_IMAGES.get(key);
      const log = obj ? await obj.json().catch(() => ({ entries: [] })) : { entries: [] };
      if (request.method === 'GET') return new Response(JSON.stringify(log), { headers });
      if (request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const num = v => (v === null || v === '' || v === undefined) ? null : (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : undefined);
        if (body.add) {
          if (body.add.kind !== 'sleep') return json({ error: 'only sleep readings can be added by hand' }, 400);
          const ma = num(body.add.ma), packV = num(body.add.packV);
          if (!(ma > 0)) return json({ error: 'ma must be a positive number' }, 400);
          log.entries.push({ id: crypto.randomUUID().slice(0, 8), at: Date.now(), kind: 'sleep', awakeMs: null, wifiMs: null, syncMs: null,
                             fw: null, ma, packV: packV ?? null, note: String(body.add.note || '').slice(0, 300) });
        } else if (body.delete) {
          log.entries = log.entries.filter(e => e.id !== body.delete);
        } else {
          const e = log.entries.find(x => x.id === body.id);
          if (!e) return json({ error: 'no such entry' }, 404);
          if ('ma' in body) { const v = num(body.ma); if (v === undefined) return json({ error: 'bad ma' }, 400); e.ma = v; }
          if ('packV' in body) { const v = num(body.packV); if (v === undefined) return json({ error: 'bad packV' }, 400); e.packV = v; }
          // syncing wakes: the meter's reading while the radio is on, as a range (wifiLo..wifiHi mA); ma is then the no-WiFi part
          if ('wifiLo' in body || 'wifiHi' in body) {
            const lo = num(body.wifiLo), hi = num(body.wifiHi);
            if (lo === undefined || hi === undefined || (lo === null) !== (hi === null) || (lo !== null && hi < lo)) return json({ error: 'bad WiFi range' }, 400);
            e.wifiLo = lo; e.wifiHi = hi;
          }
          if ('note' in body) e.note = String(body.note || '').slice(0, 300);
          e.editedAt = Date.now();
        }
        if (log.entries.length > 5000) log.entries.splice(0, log.entries.length - 5000);
        await env.LAMP_IMAGES.put(key, JSON.stringify(log));
        return new Response(JSON.stringify(log), { headers });
      }
    }

    if (parts[0] === 'teg' && parts[1] && parts.length === 2) {
      const lampId = parts[1];
      const headKey = `teg/${lampId}/head`;
      const chunkKey = (session, minute) => `teg/${lampId}/${session}/${minute}`;
      const readJson = async (key, fallback) => {
        const obj = await env.LAMP_IMAGES.get(key);
        return obj ? obj.json().catch(() => fallback) : fallback;
      };

      if (request.method === 'POST') {
        const body = await request.json().catch(() => null);
        if (!body || typeof body.session !== 'string' || !/^[\w-]{1,40}$/.test(body.session) || !Array.isArray(body.samples)) {
          return json({ error: 'expected {session, start, samples: [[seconds, mV], ...]}' }, 400);
        }
        const samples = body.samples
          .filter(s => Array.isArray(s) && Number.isFinite(s[0]) && Number.isFinite(s[1]) && s[0] >= 0)
          .slice(0, 2000)
          .map(s => [Math.round(s[0] * 100) / 100, Math.round(s[1])]);
        const head = await readJson(headKey, null);
        if (head && head.session !== body.session) {
          // a new session: the old one's readings go
          ctx.waitUntil((async () => {
            const old = await env.LAMP_IMAGES.list({ prefix: `teg/${lampId}/${head.session}/` });
            await Promise.all(old.objects.map(o => env.LAMP_IMAGES.delete(o.key)));
          })());
        }
        const byMinute = new Map();
        for (const s of samples) {
          const m = Math.floor(s[0] / 60);
          if (!byMinute.has(m)) byMinute.set(m, []);
          byMinute.get(m).push(s);
        }
        for (const [m, list] of byMinute) {
          const key = chunkKey(body.session, m);
          const prev = await readJson(key, []);
          const lastT = prev.length ? prev[prev.length - 1][0] : -1;
          await env.LAMP_IMAGES.put(key, JSON.stringify(prev.concat(list.filter(s => s[0] > lastT))));
        }
        const sameSession = head && head.session === body.session;
        const lastT = Math.max(sameSession ? head.lastT : 0, samples.length ? samples[samples.length - 1][0] : 0);
        const notes = (Array.isArray(body.notes) ? body.notes : [])
          .filter(n => n && Number.isFinite(n.t) && typeof n.text === 'string')
          .slice(-200)
          .map(n => ({ t: n.t, text: n.text.slice(0, 80) }));
        await env.LAMP_IMAGES.put(headKey, JSON.stringify({
          session: body.session,
          start: Number(body.start) || Date.now(),
          settings: body.settings && typeof body.settings === 'object' ? body.settings : {},
          notes,
          lastT,
          // newest pack voltage from the lamp's "BAT," line, for the phone: {mv}
          battery: body.battery && Number.isFinite(body.battery.mv) ? { mv: Math.round(body.battery.mv) } : null,
          updated: Date.now(),
        }));
        return json({ ok: true });
      }

      if (request.method === 'GET') {
        const head = await readJson(headKey, null);
        if (!head) return json({ session: null });
        // a new viewer (or a new session) gets the last 30 min, then only what's new
        let after = parseFloat(url.searchParams.get('after'));
        if (url.searchParams.get('session') !== head.session || !Number.isFinite(after)) after = -1;
        after = Math.max(after, head.lastT - 1800);
        const m0 = Math.max(0, Math.floor(after / 60)), m1 = Math.floor(head.lastT / 60);
        const minutes = [];
        for (let m = m0; m <= m1 && minutes.length < 32; m++) minutes.push(m);
        const chunks = await Promise.all(minutes.map(m => readJson(chunkKey(head.session, m), [])));
        const samples = chunks.flat().filter(s => s[0] > after);
        return new Response(JSON.stringify({ ...head, samples, now: Date.now() }), {
          headers: { ...CORS_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
        });
      }
    }

    // ---- gallery/events: recent delivery events across ALL lamps, most
    // recent first — the data feed the future Gallery/map page will read.
    // Shape of this may evolve once that page actually gets designed. ----
    if (parts[0] === 'gallery' && parts[1] === 'events' && request.method === 'GET') {
      const limit = Math.min(200, parseInt(url.searchParams.get('limit') || '50', 10) || 50);
      // with metadata included, R2 may return fewer than `limit` per call (and
      // a cursor for the rest), so keep paging until there are enough
      const objects = [];
      let cursor;
      do {
        const page = await env.LAMP_IMAGES.list({ prefix: 'events/', limit: limit - objects.length, cursor, include: ['customMetadata'] });
        objects.push(...page.objects);
        cursor = page.truncated ? page.cursor : null;
      } while (cursor && objects.length < limit);
      const events = objects.map(o => {
        try { return withImageUrl(url.origin, JSON.parse(o.customMetadata?.record)); } catch { return null; }
      });
      return json({ events: events.filter(Boolean) });
    }

    // ---- gallery/events?seeded=1 DELETE: removes every event /gallery/seed
    // wrote (they carry seeded: true), leaving real deliveries alone ----
    if (parts[0] === 'gallery' && parts[1] === 'events' && request.method === 'DELETE') {
      if (!isAdmin) return adminNeeded();
      if (url.searchParams.get('seeded') !== '1') return json({ error: 'only ?seeded=1 is supported' }, 400);
      const seeded = (await listAllEvents(env)).filter(e => e.record && e.record.seeded);
      for (let i = 0; i < seeded.length; i += 50) {
        await Promise.all(seeded.slice(i, i + 50).map(e => env.LAMP_IMAGES.delete(e.key)));
      }
      return json({ ok: true, deleted: seeded.length });
    }

    // ---- gallery/geo-pool: GET the real-place pool; PUT replaces it
    // (body: the JSON array tools/build-geo-pool.mjs writes) ----
    if (parts[0] === 'gallery' && parts[1] === 'geo-pool' && parts.length === 2) {
      if (request.method === 'GET') {
        return new Response(JSON.stringify(await readGeoPool(env)), {
          headers: { ...CORS_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' },
        });
      }
      if (request.method === 'PUT') {
        if (!isAdmin) return adminNeeded();
        const pool = await request.json().catch(() => null);
        if (!Array.isArray(pool) || pool.length > 20000) return json({ error: 'expected a JSON array (max 20000 places)' }, 400);
        const clean = pool
          .filter(g => g && Number.isFinite(g.lat) && Number.isFinite(g.lon) && typeof g.city === 'string' && g.city)
          .map(g => ({
            city: g.city.slice(0, 80), region: String(g.region || '').slice(0, 80), country: String(g.country || '').slice(0, 2),
            postalCode: String(g.postalCode || '').slice(0, 16), timezone: String(g.timezone || '').slice(0, 48),
            lat: Math.round(g.lat * 1e4) / 1e4, lon: Math.round(g.lon * 1e4) / 1e4, n: Math.max(1, Math.round(Number(g.n) || 1)),
          }));
        await env.LAMP_IMAGES.put(GEO_POOL_KEY, JSON.stringify(clean), { httpMetadata: { contentType: 'application/json' } });
        return json({ ok: true, places: clean.length });
      }
    }

    // ---- gallery/mock-kit: everything gallery.html's sample lights need in
    // one request: the curated photos (with credits) and the real-place pool ----
    if (parts[0] === 'gallery' && parts[1] === 'mock-kit' && request.method === 'GET') {
      const prefix = `gallery-images/${CURATED_GALLERY}/`;
      const [listed, geos] = await Promise.all([
        getGalleryImageItems(env, CURATED_GALLERY, { include: ['customMetadata'] }),
        readGeoPool(env),
      ]);
      const images = listed.map(o => {
        const itemId = o.key.slice(prefix.length), meta = parseMeta(o.customMetadata) || {};
        return { itemId, imageUrl: url.origin + imagePathFor(CURATED_GALLERY, itemId), credit: meta.credit || null, title: meta.title || null };
      });
      return new Response(JSON.stringify({ images, geos }), {
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=900' }, // reloads within 15 min don't touch R2
      });
    }

    // ---- gallery/cities: lists the preset city names /gallery/seed accepts ----
    if (parts[0] === 'gallery' && parts[1] === 'cities' && request.method === 'GET') {
      return json({ cities: Object.keys(CITY_PRESETS) });
    }

    // ---- gallery/seed: writes a fake event record for testing the Gallery
    // without real globally-distributed devices. Body: { lampId?,
    // sentCity?, downloadCity?, sentGeo?, downloadGeo?, deliverySeconds? }.
    // City names come from /gallery/cities; sentGeo/downloadGeo can override
    // or fully replace a preset with custom coordinates. ----
    // Also takes {events: [body, ...]} (up to 200) to write many at once, and per
    // event: senderId, imageId (a curated photo's itemId; or imagePath for any
    // other gallery picture), credit, ageSeconds (how long ago it was sent, so
    // seeded lights spread over time) and inFlight: true (sent, not yet landed).
    // Seeded records carry seeded: true; DELETE /gallery/events?seeded=1 clears them.
    if (parts[0] === 'gallery' && parts[1] === 'seed' && request.method === 'POST') {
      if (!isAdmin) return adminNeeded();
      const raw = await request.json().catch(() => ({}));
      if (Array.isArray(raw.events)) {
        if (raw.events.length > 200) return json({ error: 'at most 200 events per call' }, 400);
        const written = [];
        for (let i = 0; i < raw.events.length; i += 25) {
          written.push(...await Promise.all(raw.events.slice(i, i + 25).map(async b => {
            const record = buildSeedRecord(b || {});
            await putEvent(env, eventKeyFor(record.lampId, record.itemId, record.sentAt), record);
            return record;
          })));
        }
        return json({ ok: true, written: written.length });
      }
      const record = buildSeedRecord(raw);
      await putEvent(env, eventKeyFor(record.lampId, record.itemId, record.sentAt), record);
      return json({ ok: true, event: withImageUrl(url.origin, record) });
    }


    // ============================================================
    // PUBLIC IMAGE GALLERY: a rolling set of images tagged by an arbitrary
    // galleryId (e.g. 'test-gallery') — separate from the per-lamp display
    // queue below. These PERSIST: fetching one does not delete it, unlike
    // the lamp queue which is consumed on ack. Meant for something that
    // pulls the same images repeatedly (e.g. a scrolling display), not a
    // one-shot delivery pipeline. Same R2 bucket as the lamp queue
    // (env.LAMP_IMAGES), just a different key prefix
    // (gallery-images/{galleryId}/{itemId}), so no new binding is needed.
    // No auth on any of this yet — same caveat as everything else here.
    // ============================================================
    if (parts[0] === 'gallery' && parts.length >= 2 && !GALLERY_RESERVED.includes(parts[1])) {
      const galleryId = parts[1];
      const action = parts[2];

      if (action === 'upload' && request.method === 'POST') {
        if (await overLimit(env.UPLOAD_LIMITER, request)) return tooMany();
        const contentType = request.headers.get('Content-Type') || 'image/png';
        const ext = extFromContentType(contentType);
        const bytes = await request.arrayBuffer();
        const itemId = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}.${ext}`;
        // optional X-Image-Meta: a small JSON object kept with the picture
        // (curated photos carry their title, author, licence and credit line),
        // URI-encoded, since header values can't carry UTF-8 (names like Dülmen)
        let meta = request.headers.get('X-Image-Meta');
        if (meta) {
          try { meta = JSON.stringify(JSON.parse(decodeURIComponent(meta))); } catch { return json({ error: 'X-Image-Meta must be URI-encoded JSON' }, 400); }
          if (meta.length > 1800) return json({ error: 'X-Image-Meta too long (1800 bytes max)' }, 400);
        }
        await env.LAMP_IMAGES.put(`gallery-images/${galleryId}/${itemId}`, bytes, {
          httpMetadata: { contentType: contentTypeFromExt(ext) },
          ...(meta ? { customMetadata: { meta } } : {}),
        });
        return json({ ok: true, galleryId, itemId, imageUrl: url.origin + imagePathFor(galleryId, itemId) });
      }

      // ---- images: GET lists everything currently in this gallery;
      // DELETE clears the whole thing in one shot (dev/testing
      // convenience, same as the lamp queue's bulk DELETE below) ----
      if (action === 'images' && parts.length === 3 && request.method === 'GET') {
        const items = await getGalleryImageItems(env, galleryId, { include: ['customMetadata'] });
        return json({
          galleryId,
          count: items.length,
          items: items.map(obj => ({
            itemId: obj.key.slice(`gallery-images/${galleryId}/`.length),
            size: obj.size,
            uploadedAt: obj.uploaded ? obj.uploaded.getTime() : null,
            meta: parseMeta(obj.customMetadata),
          })),
        });
      }

      if (action === 'images' && parts.length === 3 && request.method === 'DELETE') {
        if (!isAdmin) return adminNeeded();
        const items = await getGalleryImageItems(env, galleryId);
        await Promise.all(items.map(obj => env.LAMP_IMAGES.delete(obj.key)));
        return json({ ok: true, deleted: items.length });
      }

      // ---- images/{itemId}: GET fetches one image's raw bytes (does NOT
      // remove it — this gallery is read repeatedly, not consumed); DELETE
      // removes just that one item ----
      if (action === 'images' && parts.length === 4) {
        const itemId = decodeURIComponent(parts[3]);
        const key = `gallery-images/${galleryId}/${itemId}`;
        const ext = (itemId.split('.').pop() || 'png').toLowerCase();

        if (request.method === 'GET') {
          const obj = await env.LAMP_IMAGES.get(key);
          if (!obj) return new Response(null, { status: 404, headers: CORS_HEADERS });
          return new Response(obj.body, {
            headers: {
              ...CORS_HEADERS,
              'Content-Type': contentTypeFromExt(ext),
              // an itemId is never reused for different bytes, so browsers can keep a picture for good
              // instead of asking the worker (and R2) again every hour
              'Cache-Control': 'public, max-age=31536000, immutable',
            },
          });
        }

        if (request.method === 'DELETE') {
          if (!isAdmin) return adminNeeded();
          await env.LAMP_IMAGES.delete(key);
          return json({ ok: true });
        }
      }
    }

    // ---- firmware OTA: one image shared by every lamp, stored in R2 at
    // firmware/latest.bin with its version in the object's custom metadata.
    // CI uploads it (PUT, bearer token); lamps check /firmware/version on boot
    // and pull /firmware/latest.bin when the version differs from their own ----
    if (parts[0] === 'firmware') {
      const KEY = 'firmware/latest.bin';
      const PREV_KEY = 'firmware/previous.bin'; // the build before latest, kept for the recovery app to fall back on

      if (parts[1] === 'version' && request.method === 'GET') {
        const head = await env.LAMP_IMAGES.head(KEY);
        if (!head) return new Response('No firmware published', { status: 404, headers: CORS_HEADERS });
        const prev = await env.LAMP_IMAGES.head(PREV_KEY);
        return json({
          version: head.customMetadata?.version || '',
          size: head.size,
          previousVersion: prev?.customMetadata?.version || '',
        });
      }

      if ((parts[1] === 'latest.bin' || parts[1] === 'previous.bin') && request.method === 'GET') {
        const obj = await env.LAMP_IMAGES.get(parts[1] === 'latest.bin' ? KEY : PREV_KEY);
        if (!obj) return new Response('No firmware published', { status: 404, headers: CORS_HEADERS });
        return new Response(obj.body, {
          headers: {
            ...CORS_HEADERS,
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(obj.size), // the lamp's updater needs a known length
          },
        });
      }

      if (parts.length === 1 && request.method === 'PUT') {
        const token = env.FIRMWARE_TOKEN;
        if (!token || request.headers.get('Authorization') !== `Bearer ${token}`) {
          return new Response('Unauthorized', { status: 401, headers: CORS_HEADERS });
        }
        const version = request.headers.get('X-Firmware-Version');
        if (!version) return json({ error: 'X-Firmware-Version header required' }, 400);
        const bin = await request.arrayBuffer();
        if (bin.byteLength < 100000 || new Uint8Array(bin)[0] !== 0xe9) {
          return json({ error: 'not an ESP32 app image' }, 400); // 0xE9 is the ESP image magic byte
        }
        // keep the build being replaced (unless this is a re-publish of the same version)
        const current = await env.LAMP_IMAGES.get(KEY);
        if (current && current.customMetadata?.version !== version) {
          await env.LAMP_IMAGES.put(PREV_KEY, await current.arrayBuffer(), { customMetadata: current.customMetadata });
        }
        await env.LAMP_IMAGES.put(KEY, bin, { customMetadata: { version } });
        return json({ ok: true, version, size: bin.byteLength });
      }

      return new Response('Not found', { status: 404, headers: CORS_HEADERS });
    }

    if (parts[0] !== 'lamp' || parts.length < 3) {
      return new Response('Not found', { status: 404, headers: CORS_HEADERS });
    }

    const lampId = parts[1];
    const action = parts[2];

    // ---- upload: enqueue a new item (still image or animation bundle — both
    // are just one PNG blob at this layer) ----
    if (action === 'upload' && request.method === 'POST') {
      if (await overLimit(env.UPLOAD_LIMITER, request)) return tooMany();
      const items = await getQueueItems(env, lampId);
      if (items.length >= MAX_QUEUE_DEPTH) {
        return json({ error: 'queue_full', queueDepth: items.length }, 409);
      }
      const bytes = await request.arrayBuffer();
      const sentAt = Date.now();
      const itemId = `${sentAt}-${crypto.randomUUID().slice(0, 8)}.png`;
      // UNDO: a secret only the sender gets back, so the editor's "undo" can take this send back out of the queue
      // (POST /lamp/{id}/unsend) for as long as the lamp hasn't downloaded it yet
      const undo = crypto.randomUUID().replace(/-/g, '');
      const shareFor = safeId(url.searchParams.get('share'), 40);
      // sentAt/sentGeo ride along on the R2 object itself so /queue can hand
      // them to the firmware in one call (customMetadata values must be strings).
      // lampSize = the size /sync will send (preview stripped): knowing every
      // item's size up front lets /sync stream with an exact Content-Length
      await env.LAMP_IMAGES.put(`queue/${lampId}/${itemId}`, bytes, {
        httpMetadata: { contentType: 'image/png' },
        customMetadata: {
          sentAt: String(sentAt),
          sentGeo: JSON.stringify(geoFromRequest(request)),
          lampSize: String(stripForLamp(new Uint8Array(bytes)).length),
          undo, share: shareFor && !GALLERY_RESERVED.includes(shareFor) ? shareFor : '',
        },
      });
      // ?share={galleryId} (the Gallery toggle): a copy goes to the public
      // gallery and the delivery event links to it, so the Gallery page shows
      // this picture on this light. ?sender= is the sender's random device id
      // (groups one person's sends on the map). A failed copy doesn't fail the send.
      const share = safeId(url.searchParams.get('share'), 40);
      const senderId = safeId(url.searchParams.get('sender'));
      const extra = senderId ? { senderId } : {};
      // ?parent= (REMIX LINEAGE): the light this one was made from — "try" / "send" from a light's photo tab
      // carries it — so the Gallery can show "remix of …" and follow the chain back. ?parentPlace= is where
      // that light was sent from (a short label), so the chain reads even after the parent has aged out.
      const parent = typeof url.searchParams.get('parent') === 'string' && /^[\w.:|-]{1,120}$/.test(url.searchParams.get('parent')) ? url.searchParams.get('parent') : null;
      if (parent) { extra.parent = parent; const pp = String(url.searchParams.get('parentPlace') || '').slice(0, 80); if (pp) extra.parentPlace = pp; }
      // ?lineage= the whole line back (nearest first, up to 5 of {id, place}), so it reads even once older lights are gone
      if (parent) { try { const L = JSON.parse(url.searchParams.get('lineage') || '[]'); if (Array.isArray(L)) { const clean = L.filter(x => x && typeof x.id === 'string' && /^[\w.:|-]{1,120}$/.test(x.id)).slice(0, 5).map(x => ({ id: x.id, place: String(x.place || '').slice(0, 80) })); if (clean.length) extra.lineage = clean; } } catch {} }
      let galleryShared = null;
      if (share && !GALLERY_RESERVED.includes(share)) {
        try {
          await env.LAMP_IMAGES.put(`gallery-images/${share}/${itemId}`, bytes, { httpMetadata: { contentType: 'image/png' } });
          Object.assign(extra, { imageId: itemId, imagePath: imagePathFor(share, itemId) });
          galleryShared = true;
        } catch (e) {
          console.log(`gallery copy of ${itemId} failed: ${e}`);
          galleryShared = false;
        }
      }
      await Promise.all([
        env.LAMP_IMAGES.put(lampMetaKey(lampId), '', { customMetadata: { lastUpload: String(sentAt) } }),
        recordSentEvent(env, lampId, itemId, request, sentAt, extra),
      ]);
      return json({ ok: true, itemId, queueDepth: items.length + 1, galleryShared, undo });
    }

    // ---- unsend: the editor's "undo" after a send. Body {itemId, undo}. Takes the picture back out of the lamp's
    // queue (and its gallery copy and map light with it), but only while it's still waiting: once the lamp has
    // downloaded it, it's delivered and stays (410) ----
    if (action === 'unsend' && request.method === 'POST') {
      if (await overLimit(env.UPLOAD_LIMITER, request)) return tooMany();
      let body = {}; try { body = await request.json(); } catch {}
      const itemId = typeof body.itemId === 'string' && /^[\w.-]{1,80}$/.test(body.itemId) ? body.itemId : null;
      if (!itemId || typeof body.undo !== 'string') return json({ error: 'bad_request' }, 400);
      const key = `queue/${lampId}/${itemId}`, head = await env.LAMP_IMAGES.head(key);
      if (!head) return json({ error: 'already_delivered' }, 410);
      const md = head.customMetadata || {};
      if (!md.undo || md.undo !== body.undo) return json({ error: 'forbidden' }, 403);
      const sentAt = parseInt(md.sentAt, 10);
      await Promise.all([
        env.LAMP_IMAGES.delete(key),
        Number.isFinite(sentAt) ? env.LAMP_IMAGES.delete(eventKeyFor(lampId, itemId, sentAt)) : null,
        md.share ? env.LAMP_IMAGES.delete(`gallery-images/${md.share}/${itemId}`) : null,
      ]);
      const left = await getQueueItems(env, lampId);
      return json({ ok: true, queueDepth: left.length });
    }

    // ---- status: last-sent timestamp + live queue depth, so the frontend
    // can show "queue full" before someone even tries to send ----
    if (action === 'status' && request.method === 'GET') {
      const [meta, items] = await Promise.all([
        env.LAMP_IMAGES.head(lampMetaKey(lampId)),
        getQueueItems(env, lampId),
      ]);
      return json({
        lastUpload: meta?.customMetadata?.lastUpload ? parseInt(meta.customMetadata.lastUpload, 10) : null,
        queueDepth: items.length,
        queueFull: items.length >= MAX_QUEUE_DEPTH,
      });
    }

    // ---- queue: GET lists pending items; DELETE clears the whole queue in
    // one shot. The bulk DELETE is a dev/testing convenience — real firmware
    // usage should still ack one real download at a time via DELETE
    // /items/{itemId}, not wipe everything blind. ----
    // ---- sync: everything one wake needs in ONE response, so the lamp makes a
    // single secure connection instead of one per image. Body = a text header
    // line, then for each queued item a text header line followed by exactly
    // `size` raw bytes (the image with its PNG preview stripped, see above):
    //   {"v":1,"count":N,"firmware":{"version":..,"size":..}|null}\n
    //   {"itemId":..,"size":..,"sentAt":..,"sentGeo":..}\n<size bytes>   (repeated)
    // Nothing is deleted here: the lamp confirms what it stored with POST /ack
    // (one request for all of them). The older /queue + /items routes still work
    // as the lamp's fallback and serve the full PNGs. ----
    if (action === 'sync' && request.method === 'GET') {
      const prefix = `queue/${lampId}/`;
      const t0 = Date.now();
      const wtKey = `teg/${lampId}/waketest`;  // [PROTOTYPE-ONLY: WAKE TEST]
      let [listed, fw, wtObj] = await Promise.all([
        getQueueItems(env, lampId, { include: ['customMetadata'] }),
        env.LAMP_IMAGES.head('firmware/latest.bin'),
        env.LAMP_IMAGES.get(wtKey),
      ]);
      // [PROTOTYPE-ONLY: WAKE TEST] hand a newly armed test to the lamp (once), note the measured wake
      // checking in, and file the timing it reports ("awakeMs:wifiMs:syncMs:s|b|p:fw") in the draw log
      const wt = wtObj ? await wtObj.json().catch(() => null) : null;
      let wtHead = null;
      const wtNow = Date.now();
      let wtChanged = false;
      if (wt && wt.armed && !wt.pickedUpAt) {
        wtHead = { sleepS: wt.sleepS, mode: wt.mode };
        wt.pickedUpAt = wtNow;
        wtChanged = true;
      }
      // wokeWaiting: images this wake downloads (then it plays the pass and the idle window: the page waits longer)
      if (wt && url.searchParams.get('wtw') === '1' && wt.pickedUpAt && !wt.wokeAt) { wt.wokeAt = wtNow; wt.wokeWaiting = listed.length; wtChanged = true; }
      const wtRaw = url.searchParams.get('wt');
      if (wtRaw) {
        const [awakeMs, wifiMs, syncMs, mode, fwv, steps, draws, fullDraws] = wtRaw.split(':');
        const kind = { s: 'sync', b: 'bare', p: 'press' }[mode];
        const opt = v => (v === undefined || v === '' ? null : +v);
        const e = { id: crypto.randomUUID().slice(0, 8), at: wtNow, kind, awakeMs: +awakeMs, wifiMs: +wifiMs, syncMs: +syncMs,
                    steps: opt(steps), draws: opt(draws), fullDraws: opt(fullDraws), fw: fwv || null, ma: null, packV: null, note: '' };
        if (kind && [e.awakeMs, e.wifiMs, e.syncMs].every(Number.isFinite)) {
          const logKey = `teg/${lampId}/drawlog`;
          const logObj = await env.LAMP_IMAGES.get(logKey);
          const log = logObj ? await logObj.json().catch(() => ({ entries: [] })) : { entries: [] };
          log.entries.push(e);
          if (log.entries.length > 5000) log.entries.splice(0, log.entries.length - 5000);
          ctx.waitUntil(env.LAMP_IMAGES.put(logKey, JSON.stringify(log)));
          // not an older report riding on the pickup sync
          if (wt && wt.armed && wt.pickedUpAt && !wtHead && !wt.reportedAt && kind === wt.mode) { wt.reportedAt = wtNow; wt.entryId = e.id; wtChanged = true; }
        }
      }
      if (wtChanged) ctx.waitUntil(env.LAMP_IMAGES.put(wtKey, JSON.stringify(wt)));

      // [PROTOTYPE-ONLY: WAKE LOG] this request as a "sync" line, plus the lamp's summaries of its earlier wakes
      // ("startS.cause.reset.awakeMs.wifiMs.syncMs.syncs.syncOk.added.presses.draws.fullDraws.rssi.test.k.steps").
      // startS is Unix seconds when k=1 (the lamp's clock was set by an earlier sync header's "time"); a k=0 line
      // comes from a boot that never synced, so it's placed just before this sync, in order
      const wlNowS = parseInt(url.searchParams.get('wln'), 10);
      if (Number.isFinite(wlNowS)) {
        const wlKey = `teg/${lampId}/wakelog`;
        const wlObj = await env.LAMP_IMAGES.get(wlKey);
        const wl = wlObj ? await wlObj.json().catch(() => ({ entries: [] })) : { entries: [] };
        const fwv = url.searchParams.get('fw') || null;
        let unknown = 0;
        for (const item of (url.searchParams.get('wl') || '').split(',').filter(Boolean)) {
          if (item === 'D') { wl.entries.push({ kind: 'dropped', at: wtNow - 1 }); continue; }
          const f = item.split('.');
          if (f.length < 14) continue;
          const n = i => parseInt(f[i], 10);
          const known = f[14] === undefined ? true : f[14] === '1';
          const at = known ? n(0) * 1000 : wtNow - 1000 + (unknown++);
          wl.entries.push({ kind: 'wake', at, clockKnown: known, cause: f[1], reset: n(2), awakeMs: n(3), wifiMs: n(4), syncMs: n(5),
                            syncs: n(6), syncOk: n(7), added: n(8), presses: n(9), draws: n(10), fullDraws: n(11), rssi: n(12), test: f[13],
                            steps: f[15] === undefined ? null : n(15), fw: fwv });
        }
        wl.entries.push({ kind: 'sync', at: wtNow, cause: url.searchParams.get('cause') || '?', waiting: listed.length,
                          rssi: parseInt(url.searchParams.get('rssi'), 10), fw: fwv, test: wtHead ? 'armed' : url.searchParams.get('wtw') === '1' ? 'measured' : null });
        wl.entries.sort((a, b) => a.at - b.at);
        if (wl.entries.length > 3000) wl.entries.splice(0, wl.entries.length - 3000);
        ctx.waitUntil(env.LAMP_IMAGES.put(wlKey, JSON.stringify(wl)));
      }
      // [PROTOTYPE-ONLY: WAKE TEST] the sync that hands out a test delivers no images: they wait for the
      // measured wake, so a syncing test times a real timer wake that downloads them and plays the pass
      if (wtHead) listed = [];
      const timing = [`list+head ${Date.now() - t0}ms`];
      const enc = new TextEncoder();
      const itemHead = (it, size) => {
        const md = it.customMetadata || {};
        return enc.encode(JSON.stringify({
          itemId: it.key.slice(prefix.length),
          size,
          sentAt: md.sentAt ? parseInt(md.sentAt, 10) : null,
          sentGeo: md.sentGeo ? lampGeo(parseInt(md.sentAt, 10), JSON.parse(md.sentGeo)) : null,
        }) + '\n');
      };
      const headLine = count => enc.encode(JSON.stringify({
        v: 1,
        time: Date.now(),  // [PROTOTYPE-ONLY: WAKE LOG] sets the lamp's clock, so its wake log carries real times
        count,
        firmware: fw ? { version: fw.customMetadata?.version || '', size: fw.size } : null,
        ...(wtHead ? { waketest: wtHead } : {}),  // [PROTOTYPE-ONLY: WAKE TEST]
      }) + '\n');
      // all the images are fetched at once rather than one after another
      const fetched = listed.map(async (it, i) => {
        const obj = await env.LAMP_IMAGES.get(it.key);
        const data = obj ? stripForLamp(new Uint8Array(await obj.arrayBuffer())) : null;
        timing.push(`fetch${i} ${Date.now() - t0}ms`);
        return data;
      });
      // delivery events are logged in the background so they don't delay the response
      ctx.waitUntil(Promise.all(listed.map(it =>
        recordDownloadEvent(env, lampId, it.key.slice(prefix.length), request).catch(() => {}))));

      // Streamed: when every item's size is known from upload (lampSize), the
      // header goes out at once and each image as soon as its fetch is done, so
      // the lamp downloads while the rest are still being fetched. The exact
      // Content-Length keeps the body unchunked: same bytes as the buffered
      // response, so any firmware reads it. An item that vanished, or whose size
      // doesn't match, is sent as zeros of the promised size: the lamp finds no
      // payload in it, discards it and acks it, and the framing stays intact
      const sizes = listed.map(it => parseInt(it.customMetadata?.lampSize, 10));
      if (sizes.every(n => Number.isInteger(n) && n > 0)) {
        const head = headLine(listed.length);
        const heads = listed.map((it, i) => itemHead(it, sizes[i]));
        const total = heads.reduce((n, h, i) => n + h.length + sizes[i], head.length);
        const { readable, writable } = new FixedLengthStream(total);
        const writer = writable.getWriter();
        ctx.waitUntil((async () => {
          try {
            await writer.write(head);
            for (let i = 0; i < listed.length; i++) {
              let data = await fetched[i];
              if (!data || data.length !== sizes[i]) data = new Uint8Array(sizes[i]);
              await writer.write(heads[i]);
              await writer.write(data);
              timing.push(`sent${i} ${Date.now() - t0}ms`);
            }
            await writer.close();
            console.log(`sync ${lampId} streamed ${listed.length} item(s): ${timing.join(', ')}`);
          } catch (e) {
            await writer.abort(e).catch(() => {});  // the lamp sees a short body and falls back
          }
        })());
        return new Response(readable, {
          headers: { ...CORS_HEADERS, 'Content-Type': 'application/octet-stream' },
        });
      }

      // buffered (items queued before lampSize existed): fetch everything, then send
      const datas = await Promise.all(fetched);
      console.log(`sync ${lampId} buffered ${listed.length} item(s): ${timing.join(', ')}`);
      const entries = listed.map((it, i) => ({ it, data: datas[i] })).filter(e => e.data); // drop any that vanished
      const head = headLine(entries.length);
      const heads = entries.map(({ it, data }) => itemHead(it, data.length));
      const out = new Uint8Array(heads.reduce((n, h, i) => n + h.length + entries[i].data.length, head.length));
      out.set(head, 0);
      let o = head.length;
      entries.forEach(({ data }, i) => {
        out.set(heads[i], o); o += heads[i].length;
        out.set(data, o); o += data.length;
      });
      return new Response(out, {
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/octet-stream' },
      });
    }

    // ---- ack: the lamp confirms every item it stored, in one request ----
    if (action === 'ack' && request.method === 'POST') {
      let body;
      try { body = await request.json(); } catch { return json({ error: 'bad json' }, 400); }
      const ids = Array.isArray(body.ids)
        ? body.ids.filter(id => typeof id === 'string' && id.length > 0 && id.length < 200 && !id.includes('/'))
        : [];
      await Promise.all(ids.map(id => env.LAMP_IMAGES.delete(`queue/${lampId}/${id}`)));
      return json({ ok: true, acked: ids.length });
    }

    if (action === 'queue' && request.method === 'GET') {
      const items = await getQueueItems(env, lampId, { include: ['customMetadata'] });
      // the current firmware version rides along so a lamp learns about updates
      // without a separate request (and a separate TLS connection)
      const fw = await env.LAMP_IMAGES.head('firmware/latest.bin');
      return json({
        queueDepth: items.length,
        firmware: fw ? { version: fw.customMetadata?.version || '', size: fw.size } : null,
        items: items.map(obj => {
          const md = obj.customMetadata || {};
          return {
            itemId: obj.key.slice(`queue/${lampId}/`.length),
            size: obj.size,
            sentAt: md.sentAt ? parseInt(md.sentAt, 10) : null,
            sentGeo: md.sentGeo ? lampGeo(parseInt(md.sentAt, 10), JSON.parse(md.sentGeo)) : null,
          };
        }),
      });
    }

    if (action === 'queue' && request.method === 'DELETE') {
      if (!isAdmin) return adminNeeded();
      const items = await getQueueItems(env, lampId);
      await Promise.all(items.map(obj => env.LAMP_IMAGES.delete(obj.key)));
      return json({ ok: true, deleted: items.length, queueDepth: 0 });
    }

    // ---- items/{itemId}: GET fetches one item's raw bytes (and records the
    // download-side geo/timing event); DELETE acks it, freeing the slot.
    // Firmware calls GET then DELETE right after a successful download —
    // "downloaded" and "displayed" are two different states it tracks
    // itself, the Worker only needs to know "downloaded" to free the slot
    // and to log the delivery event. ----
    if (action === 'items' && parts.length === 4) {
      const itemId = decodeURIComponent(parts[3]);
      const key = `queue/${lampId}/${itemId}`;

      if (request.method === 'GET') {
        const obj = await env.LAMP_IMAGES.get(key);
        if (!obj) return new Response(null, { status: 404, headers: CORS_HEADERS });
        await recordDownloadEvent(env, lampId, itemId, request);
        return new Response(obj.body, {
          headers: { ...CORS_HEADERS, 'Content-Type': 'image/png', 'X-Item-Id': itemId },
        });
      }

      if (request.method === 'DELETE') {
        await env.LAMP_IMAGES.delete(key);
        const items = await getQueueItems(env, lampId);
        return json({ ok: true, queueDepth: items.length });
      }
    }

    // ---- next: pulls just the single oldest item — kept around as a
    // simpler option for quick tests / debugging, not the main firmware flow
    // now that /queue + per-item GET exist ----
    if (action === 'next' && request.method === 'GET') {
      const items = await getQueueItems(env, lampId);
      if (items.length === 0) {
        return new Response(null, { status: 204, headers: CORS_HEADERS });
      }
      const oldest = items[0];
      const obj = await env.LAMP_IMAGES.get(oldest.key);
      if (!obj) return new Response(null, { status: 204, headers: CORS_HEADERS });
      const itemId = oldest.key.slice(`queue/${lampId}/`.length);
      await recordDownloadEvent(env, lampId, itemId, request);
      return new Response(obj.body, {
        headers: {
          ...CORS_HEADERS,
          'Content-Type': 'image/png',
          'X-Item-Id': itemId,
          'X-Queue-Depth': String(items.length),
        },
      });
    }

    return new Response('Not found', { status: 404, headers: CORS_HEADERS });
  },
};