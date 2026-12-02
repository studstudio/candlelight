#!/usr/bin/env node
// Builds the Gallery's pool of real places, the way the worker will see real lamps.
//
// In practice the worker only knows where a send came from through Cloudflare's
// IP geolocation (request.cf: city, region, country, postalCode, timezone,
// lat/lon of the city). This samples random public IPv4 addresses, looks each
// one up with ip-api.com (same kind of IP-to-city database, same fields), drops
// datacenter / proxy addresses (a lamp sits on a home or mobile connection), and
// counts how many addresses landed in each place. The result is a weighted list
// of real towns, spread the way internet users are, not a hand-picked city list.
// Only places are kept; the addresses themselves are thrown away.
//
//   node tools/build-geo-pool.mjs                  # ~3000 addresses, writes tools/data/geo-pool.json
//   node tools/build-geo-pool.mjs --ips 6000       # more addresses = more small towns
//   node tools/build-geo-pool.mjs --upload         # also PUT it to the worker (/gallery/geo-pool)
//   node tools/build-geo-pool.mjs --merge          # add to the existing file instead of replacing it
//
// ip-api's free batch endpoint: 100 addresses per request, 15 requests a minute,
// plain http only, non-commercial use. Fine for a dev pool; for production
// numbers use a licensed database.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, 'data', 'geo-pool.json');
const WORKER = process.env.WORKER_BASE_URL || 'https://candlelight.daniloinfinite.workers.dev';
// admin actions (clearing, seeding, the place pool) need the worker's ADMIN_KEY once it's set: ADMIN_KEY=… node …
const ADMIN_HEADERS = process.env.ADMIN_KEY ? { 'X-Admin-Key': process.env.ADMIN_KEY } : {};
const args = process.argv.slice(2);
const flag = (n) => args.includes('--' + n);
const opt = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d; };
const TOTAL = Math.max(100, parseInt(opt('ips', '3000'), 10));

// first octets that are never home connections: private/reserved/multicast, plus
// the big US government / military blocks (they geolocate to a base or an HQ)
const SKIP_A = new Set([0, 6, 7, 10, 11, 21, 22, 26, 28, 29, 30, 33, 55, 127, 214, 215]);
function randomPublicIPv4() {
  for (;;) {
    const a = 1 + Math.floor(Math.random() * 223), b = Math.floor(Math.random() * 256);
    if (SKIP_A.has(a)) continue;
    if (a === 100 && b >= 64 && b < 128) continue;  // carrier-grade NAT
    if (a === 169 && b === 254) continue;           // link-local
    if (a === 172 && b >= 16 && b < 32) continue;   // private
    if (a === 192 && b === 168) continue;           // private
    if (a === 198 && (b === 18 || b === 19)) continue; // benchmarking
    return `${a}.${b}.${Math.floor(Math.random() * 256)}.${1 + Math.floor(Math.random() * 254)}`;
  }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function lookup(batch) {
  const fields = 'status,countryCode,regionName,city,zip,lat,lon,timezone,proxy,hosting';
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch(`http://ip-api.com/batch?fields=${fields}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': 'candlelight-geo-pool/0.1' }, body: JSON.stringify(batch),
    });
    if (res.status === 429) { await sleep(20000); continue; }
    if (!res.ok) throw new Error(`ip-api ${res.status}`);
    // stay under the limit: X-Rl = requests left in this window, X-Ttl = seconds until it resets
    const left = +res.headers.get('X-Rl'), ttl = +res.headers.get('X-Ttl');
    const rows = await res.json();
    if (left === 0 && ttl) await sleep((ttl + 1) * 1000);
    return rows;
  }
  throw new Error('ip-api kept rate-limiting');
}

const places = new Map();
const keyOf = (g) => `${g.country}|${g.region}|${g.city}`;
if (flag('merge') && fs.existsSync(OUT)) for (const g of JSON.parse(fs.readFileSync(OUT, 'utf8'))) places.set(keyOf(g), g);

let asked = 0, kept = 0, datacenter = 0, unknown = 0;
while (asked < TOTAL) {
  const batch = Array.from({ length: Math.min(100, TOTAL - asked) }, randomPublicIPv4);
  asked += batch.length;
  const rows = await lookup(batch);
  for (const r of rows) {
    if (r.status !== 'success' || !r.city || !Number.isFinite(r.lat)) { unknown++; continue; }
    if (r.hosting || r.proxy) { datacenter++; continue; }
    const g = { city: r.city, region: r.regionName || '', country: r.countryCode || '', postalCode: r.zip || '', timezone: r.timezone || '', lat: r.lat, lon: r.lon, n: 1 };
    const k = keyOf(g), have = places.get(k);
    if (have) have.n++; else places.set(k, g);
    kept++;
  }
  process.stdout.write(`\r${asked}/${TOTAL} addresses  kept ${kept}  datacenter ${datacenter}  unallocated/unknown ${unknown}  places ${places.size}   `);
  await sleep(4200); // ~14 requests a minute
}
console.log();

const pool = [...places.values()].sort((a, b) => b.n - a.n);
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(pool, null, 0));
const byCountry = {};
for (const g of pool) byCountry[g.country] = (byCountry[g.country] || 0) + g.n;
console.log(`wrote ${pool.length} places to ${path.relative(process.cwd(), OUT)}`);
console.log('top countries:', Object.entries(byCountry).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([c, n]) => `${c} ${n}`).join(', '));
console.log('busiest places:', pool.slice(0, 10).map(g => `${g.city} (${g.n})`).join(', '));

if (flag('upload')) {
  const res = await fetch(`${WORKER}/gallery/geo-pool`, { method: 'PUT', headers: { 'Content-Type': 'application/json', ...ADMIN_HEADERS }, body: JSON.stringify(pool) });
  console.log('upload:', res.status, await res.text());
}
