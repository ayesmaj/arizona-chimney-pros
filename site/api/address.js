/**
 * GET /api/address — address lookup for the booking wizard. The browser only
 * talks to this origin; keys stay on the server.
 *
 *   ?q=<text>&s=<session>        suggestions while the customer types
 *   ?id=<placeId>&s=<session>    full address for a picked Google suggestion
 *   ?verify=1&street=&city=&zip= check a hand-typed address against US Census
 *                                address ranges (free, keyless); returns the
 *                                normalised address or match:null
 *
 * Suggestions come from Google Places (New) when GOOGLE_PLACES_API_KEY is set —
 * the only source here with real Phoenix-metro house-number coverage. Without a
 * key they come from Photon (OpenStreetMap), filtered so a suggestion's street
 * must match what was typed: OSM often knows the house number on a different
 * street, and offering "4520 N 71st Ln" for "4520 N 40th St" sends a tech to the
 * wrong house.
 *
 * Env: GOOGLE_PLACES_API_KEY (optional; restrict it to "Places API (New)").
 */

const PHX = { latitude: 33.4484, longitude: -112.074 };          // downtown Phoenix
const ARIZONA = { low: { latitude: 31.33, longitude: -114.82 }, high: { latitude: 37.0, longitude: -109.04 } };
const AZ_ZIP = /^8[56]\d{3}$/;                                        // Arizona ZIPs are 850xx–865xx
const DIRS = new Set(['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw', 'north', 'south', 'east', 'west']);
const SUFFIX = new Set(['st', 'street', 'rd', 'road', 'ave', 'av', 'avenue', 'dr', 'drive', 'ln', 'lane', 'blvd',
  'boulevard', 'way', 'ct', 'court', 'pl', 'place', 'cir', 'circle', 'trl', 'trail', 'pkwy', 'parkway', 'ter', 'terrace',
  'loop', 'hwy', 'highway', 'az', 'arizona', 'usa', 'us']);

const hits = new Map();
function rateLimited(ip) {                       // per instance only; typing ≈ 5–15 calls
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < 10 * 60 * 1000);
  recent.push(now);
  hits.set(ip, recent);
  return recent.length > 150;
}

const clip = (s, n) => String(s ?? '').replace(/[\u0000-\u001f�]/g, ' ').trim().slice(0, n);
const json = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

/** "4520 N 40TH ST" → "4520 N 40th St" (Census returns upper case). */
export function titleStreet(s) {
  return String(s).toLowerCase().split(/\s+/).filter(Boolean)
    .map((w) => (DIRS.has(w) && w.length <= 2 ? w.toUpperCase() : /^\d/.test(w) ? w : w[0].toUpperCase() + w.slice(1)))
    .join(' ');
}
const titleCity = (s) => String(s).toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase());

/** Words a suggestion must contain: the typed street/city words, minus numbers, directions and suffixes. */
function keyWords(q) {
  return q.toLowerCase().replace(/[.,#]/g, ' ').split(/\s+/)
    .filter((w) => w && !/^\d+$/.test(w) && !DIRS.has(w) && !SUFFIX.has(w));
}

/** True when every typed word is the start of a word in the candidate's street, city or ZIP. */
export function streetMatches(q, cand) {
  const hay = `${cand.street} ${cand.city} ${cand.zip}`.toLowerCase().replace(/[.,]/g, ' ').split(/\s+/);
  const typedNum = (q.match(/^\s*(\d+)/) || [])[1];
  if (typedNum && cand.number && cand.number !== typedNum) return false;
  return keyWords(q).every((w) => hay.some((h) => h.startsWith(w)));
}

async function googleSuggest(q, session, key) {
  const r = await fetch('https://places.googleapis.com/v1/places:autocomplete', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json', 'X-Goog-Api-Key': key,
      'X-Goog-FieldMask': 'suggestions.placePrediction.placeId,suggestions.placePrediction.structuredFormat',
    },
    body: JSON.stringify({
      input: q, sessionToken: session || undefined, includedRegionCodes: ['us'],
      includedPrimaryTypes: ['street_address', 'premise', 'subpremise'],
      locationRestriction: { rectangle: ARIZONA }, origin: PHX,
    }),
    signal: AbortSignal.timeout(5000),
  });
  if (!r.ok) throw new Error(`places autocomplete HTTP ${r.status}`);
  const d = await r.json();
  return (d.suggestions || []).map((s) => s.placePrediction).filter(Boolean).slice(0, 6).map((p) => ({
    id: p.placeId,
    main: p.structuredFormat?.mainText?.text || '',
    secondary: (p.structuredFormat?.secondaryText?.text || '').replace(/,\s*USA$/, ''),
    hasNumber: /^\d/.test(p.structuredFormat?.mainText?.text || ''),
  }));
}

/** Google addressComponents → our fields. Exported for the tests. */
export function fromGoogleComponents(components) {
  const get = (type, short) => {
    const c = (components || []).find((x) => (x.types || []).includes(type));
    return c ? (short ? c.shortText : c.longText) || '' : '';
  };
  const number = get('street_number');
  const route = get('route', true);
  return {
    street: [number, route].filter(Boolean).join(' '),
    city: get('locality') || get('sublocality_level_1') || get('neighborhood') || get('administrative_area_level_3'),
    zip: get('postal_code'),
    state: get('administrative_area_level_1', true),
    county: get('administrative_area_level_2').replace(/ County$/, ''),
    hasNumber: Boolean(number),
  };
}

async function googleDetails(id, session, key) {
  const u = `https://places.googleapis.com/v1/places/${encodeURIComponent(id)}${session ? `?sessionToken=${encodeURIComponent(session)}` : ''}`;
  const r = await fetch(u, {
    headers: { 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': 'addressComponents,location' },
    signal: AbortSignal.timeout(5000),
  });
  if (!r.ok) throw new Error(`place details HTTP ${r.status}`);
  const d = await r.json();
  return { ...fromGoogleComponents(d.addressComponents), lat: d.location?.latitude ?? null, lng: d.location?.longitude ?? null };
}

async function photonSuggest(q) {
  const u = `https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&lat=${PHX.latitude}&lon=${PHX.longitude}&limit=12&lang=en`;
  const r = await fetch(u, { signal: AbortSignal.timeout(5000) });
  if (!r.ok) throw new Error(`photon HTTP ${r.status}`);
  const d = await r.json();
  const seen = new Set();
  const out = [];
  for (const f of d.features || []) {
    const p = f.properties || {};
    if (p.countrycode !== 'US' || (p.state && p.state !== 'Arizona')) continue;
    const cand = { number: p.housenumber || '', street: p.street || p.name || '', city: p.city || p.district || '', zip: p.postcode || '', county: (p.county || '').replace(/ County$/, '') };
    if (!cand.street || !streetMatches(q, cand)) continue;
    const line = [cand.number, cand.street].filter(Boolean).join(' ');
    const key = `${line}|${cand.city}|${cand.zip}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ main: line, secondary: [cand.city, 'AZ', cand.zip].filter(Boolean).join(' '), street: line,
      city: cand.city, zip: cand.zip, county: cand.county, hasNumber: Boolean(cand.number) });
    if (out.length === 6) break;
  }
  return out;
}

/** US Census one-line geocoder: authoritative address ranges, free, no key. */
export async function censusVerify(street, city, zip) {
  const one = [street, city, 'AZ', zip].filter(Boolean).join(', ');
  const u = `https://geocoding.geo.census.gov/geocoder/locations/onelineaddress?address=${encodeURIComponent(one)}&benchmark=Public_AR_Current&format=json`;
  const r = await fetch(u, { signal: AbortSignal.timeout(6000) });
  if (!r.ok) throw new Error(`census HTTP ${r.status}`);
  const d = await r.json();
  const m = d?.result?.addressMatches?.[0];
  if (!m) return null;
  const [line, mCity, mState, mZip] = String(m.matchedAddress).split(',').map((x) => x.trim());
  if (mState !== 'AZ') return null;
  return { street: titleStreet(line), city: titleCity(mCity), zip: mZip, state: 'AZ' };
}

export async function GET(request) {
  const url = new URL(request.url);
  const ip = (request.headers.get('x-forwarded-for') || '').split(',')[0].trim() || 'unknown';
  if (rateLimited(ip)) return json({ ok: false, error: 'rate_limited' }, 429);
  const key = process.env.GOOGLE_PLACES_API_KEY || '';
  const session = clip(url.searchParams.get('s'), 64);
  try {
    if (url.searchParams.get('verify')) {
      const street = clip(url.searchParams.get('street'), 160);
      const city = clip(url.searchParams.get('city'), 80);
      const zip = clip(url.searchParams.get('zip'), 10);
      if (!/\d+\s+\S+/.test(street)) return json({ ok: false, error: 'street' }, 400);
      return json({ ok: true, match: await censusVerify(street, city, zip) });
    }
    const id = clip(url.searchParams.get('id'), 300);
    if (id) {
      if (!key) return json({ ok: false, error: 'no_provider' }, 400);
      const a = await googleDetails(id, session, key);
      if (a.state !== 'AZ') return json({ ok: true, address: null, reason: 'outside_az' });
      return json({ ok: true, address: a });
    }
    const q = clip(url.searchParams.get('q'), 120);
    if (q.length < 4) return json({ ok: true, provider: key ? 'google' : 'photon', items: [] });
    const items = key ? await googleSuggest(q, session, key) : await photonSuggest(q);
    return json({ ok: true, provider: key ? 'google' : 'photon', items });
  } catch (e) {
    console.error('[address]', e && e.message || e);
    return json({ ok: false, error: 'lookup_failed' }, 502);   // the wizard falls back to typed fields
  }
}

export { AZ_ZIP };
