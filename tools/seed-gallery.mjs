#!/usr/bin/env node
// Fills the worker's event log with realistic sample deliveries, so gallery.html?live
// shows what the real thing will look like: senders at real places (the geo pool),
// sending curated photos to 1–5 people, mostly nearby, sometimes across the world,
// optionally a few still in flight. Every record is marked seeded, so it can be cleared
// without touching real deliveries.
//
//   node tools/seed-gallery.mjs                 # 120 lights over the last 2 days
//   node tools/seed-gallery.mjs --lights 180 --days 4
//   node tools/seed-gallery.mjs --clear         # delete seeded lights first
//   node tools/seed-gallery.mjs --clear-only    # just delete them
//   node tools/seed-gallery.mjs --in-flight     # leave a few of the newest still travelling (they stay
//                                               # that way: nothing lands a seeded light later)
//
// Needs the geo pool (build-geo-pool.mjs --upload) and curated photos
// (curate-images.mjs) on the worker already: it reads both from /gallery/mock-kit.
const WORKER = process.env.WORKER_BASE_URL || 'https://candlelight.daniloinfinite.workers.dev';
// admin actions (clearing, seeding, the place pool) need the worker's ADMIN_KEY once it's set: ADMIN_KEY=… node …
const ADMIN_HEADERS = process.env.ADMIN_KEY ? { 'X-Admin-Key': process.env.ADMIN_KEY } : {};
const args = process.argv.slice(2);
const flag = (n) => args.includes('--' + n);
const opt = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d; };
const LIGHTS = Math.min(1000, parseInt(opt('lights', '120'), 10));
const DAYS = parseFloat(opt('days', '2'));

if (flag('clear') || flag('clear-only')) {
  const res = await fetch(`${WORKER}/gallery/events?seeded=1`, { method: 'DELETE', headers: ADMIN_HEADERS });
  console.log('cleared seeded lights:', await res.text());
  if (flag('clear-only')) process.exit(0);
}

const kit = await (await fetch(`${WORKER}/gallery/mock-kit`)).json();
if (!kit.geos?.length) throw new Error('no geo pool on the worker yet: run build-geo-pool.mjs --upload');
if (!kit.images?.length) console.warn('no curated photos on the worker yet: lights will have no pictures (run curate-images.mjs)');

const R = 3959; // miles
const rad = (d) => d * Math.PI / 180;
function miles(a, b) {
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lon - a.lon) / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}
const totalN = kit.geos.reduce((n, g) => n + g.n, 0);
function weightedPlace(list = kit.geos, total = totalN) {
  let r = Math.random() * total;
  for (const g of list) { r -= g.n; if (r <= 0) return g; }
  return list[list.length - 1];
}
const geoOf = (g) => ({ lat: g.lat, lon: g.lon, city: g.city, region: g.region, country: g.country, postalCode: g.postalCode, timezone: g.timezone });
// most deliveries (about 7 in 10) land near the sender: a few miles, tens, or a few hundred
function destinationFor(home) {
  if (Math.random() < 0.72) {
    const band = Math.random(), lo = band < 0.34 ? 0 : band < 0.67 ? 10 : 100, hi = band < 0.34 ? 12 : band < 0.67 ? 120 : 1000;
    const near = kit.geos.filter(g => g !== home && (() => { const d = miles(home, g); return d >= lo && d <= hi; })());
    if (near.length) return weightedPlace(near, near.reduce((n, g) => n + g.n, 0));
    if (band < 0.34) return home; // nobody else nearby in the pool: a neighbour in the same town
  }
  let to; do { to = weightedPlace(); } while (to === home && kit.geos.length > 1);
  return to;
}

const deck = [];
const nextImage = () => { if (!kit.images.length) return null; if (!deck.length) deck.push(...kit.images.slice().sort(() => Math.random() - 0.5)); return deck.pop(); };
const senders = Array.from({ length: Math.max(8, Math.round(LIGHTS / 3)) }, (_, i) => ({ id: 'seed-sender-' + (i + 1), home: weightedPlace(), image: null }));

const events = [];
while (events.length < LIGHTS) {
  const s = senders[Math.floor(Math.random() * senders.length)];
  if (!s.image || Math.random() < 0.65) s.image = nextImage();
  const age = Math.random() ** 1.6 * DAYS * 86400; // more of them recent
  const u = Math.random(), n = u < 0.55 ? 1 : u < 0.8 ? 2 : u < 0.92 ? 3 : 4 + Math.floor(Math.random() * 2);
  for (let k = 0; k < n && events.length < LIGHTS; k++) {
    const to = destinationFor(s.home);
    const deliverySeconds = Math.exp(Math.log(8) + Math.random() * (Math.log(36 * 3600) - Math.log(8))); // 8 s … 36 h
    const inFlight = flag('in-flight') && age < 1800 && Math.random() < 0.5; // some of the newest still travelling
    events.push({
      senderId: s.id, sentGeo: geoOf(s.home), downloadGeo: geoOf(to), ageSeconds: age,
      deliverySeconds: Math.min(deliverySeconds, age), inFlight,
      ...(s.image ? { imageId: s.image.itemId, credit: s.image.credit || undefined } : {}),
    });
  }
}

let written = 0;
for (let i = 0; i < events.length; i += 200) {
  const res = await fetch(`${WORKER}/gallery/seed`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...ADMIN_HEADERS }, body: JSON.stringify({ events: events.slice(i, i + 200) }) });
  const r = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error('seed failed: ' + res.status + ' ' + JSON.stringify(r));
  written += r.written;
}
const places = new Set(events.flatMap(e => [e.sentGeo.city, e.downloadGeo.city]));
console.log(`seeded ${written} lights from ${senders.length} senders across ${places.size} places — open gallery.html?live`);
