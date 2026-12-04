// Pageturner proxy: forwards Gemini requests so the API key stays server-side.
const ALLOWED_ORIGIN = 'https://melissaozturk24.github.io';

// Models are tried in this order until one gives a usable answer. Order and limits come from
// timing the app's real requests (Nov 2026):
// - Flash-Lite models answer in about 2.5-4.5s and have a much larger free-tier quota.
//   3.5 Flash-Lite was the most consistent; 3.1 Flash-Lite sometimes stalls for 25-60s,
//   so each attempt is capped.
// - Full Flash models take 20-45s (they "think" first) and the free tier allows only
//   20 requests a day each, so they are a last resort. When out of quota they answer
//   429 within about 0.2s, so trying them costs almost nothing.
const GEMINI_MODELS = [
  { id: 'gemini-3.5-flash-lite', timeoutMs: 12000 },
  { id: 'gemini-3.1-flash-lite', timeoutMs: 12000 },
  { id: 'gemini-3.6-flash', timeoutMs: 25000 },
  { id: 'gemini-3.8-flash', timeoutMs: 25000 },
  { id: 'gemini-3.7-flash', timeoutMs: 25000 },
  { id: 'gemini-3.5-flash', timeoutMs: 25000 },
  // Second chance for Flash-Lite: its 429s are per-minute limits that often clear within
  // seconds, and the full models above usually fail fast, so there is time left to retry.
  { id: 'gemini-3.5-flash-lite', timeoutMs: 12000 },
  { id: 'gemini-3.1-flash-lite', timeoutMs: 12000 },
];
// Whole request must finish well under Cloudflare's 100s limit (error 524). The app gives up at 60s.
const TOTAL_BUDGET_MS = 50000;
// Do not start a new attempt with less time than this left.
const MIN_ATTEMPT_MS = 3000;
// Statuses that mean "try the next model": not found for this key, quota/rate limit, server busy or down.
const RETRY_STATUSES = [404, 429, 500, 502, 503, 504];
const geminiUrl = model => 'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent';
const MAX_BODY_BYTES = 64 * 1024;

const corsHeaders = {
  'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Expose-Headers': 'X-Gemini-Model, X-Gemini-Attempts',
  'Access-Control-Max-Age': '86400',
  'Vary': 'Origin',
};

/* ── BOOK COVERS FROM GOOGLE BOOKS ─────────────────────────────────────
   GET /cover?title=…&author=…  →  { cover: "https://books.google.com/…" | "", status, book }
   The app asks here only when Open Library has no cover. The Google Books key stays in this
   Worker (secret GOOGLE_BOOKS_API_KEY). A cover is returned only for a volume whose title and
   author match, using the same rules as the app (functions copied from preview/index.html).
   Answers are cached so a book is looked up once for all visitors. */
const GB_API = 'https://www.googleapis.com/books/v1/volumes';
const COVER_BUDGET_MS = 5000;           // whole lookup; the app stops waiting at 6s
const COVER_TTL_FOUND_S = 30 * 86400;   // a found cover is kept 30 days
const COVER_TTL_NONE_S = 7 * 86400;     // "no cover" is re-checked after 7 days
const MEM_MAX = 500;
const memCovers = new Map();            // per Worker instance; the Cache API below is shared
// Same matching as the app (keep in sync with preview/index.html).
function normTitle(t){
  return String(t || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .split(':')[0]
    .replace(/\([^)]*\)/g, ' ')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/^(the|a|an) /, '')
    .trim();
}
function fullTitle(t){ return normTitle(String(t || '').replace(/:/g, ' ')); }
function sameTitle(a, b){ return normTitle(a) === normTitle(b) || fullTitle(a) === fullTitle(b); }
function plainName(a){ return String(a || '').toLowerCase().replace(/ø/g, 'o').replace(/æ/g, 'ae').replace(/ß/g, 'ss').replace(/œ/g, 'oe').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z ]+/g, ' ').replace(/aa/g, 'a').trim(); }
function authorKey(a){ const parts = plainName(a).split(/\s+/); return (parts[parts.length - 1] || '').replace(/y/g, 'i').replace(/(.)\1+/g, '$1'); }
function byAuthor(names, author){
  const last = authorKey(author);
  return !last || (names || []).some(n => authorKey(n) === last || plainName(n).includes(plainName(author).split(/\s+/).pop()));
}
// Largest first, capped at "large" (about 800px wide: sharp on phones without multi-megabyte
// files; extraLarge reached 1.3 MB in testing). Google Books lists these sizes only on the
// volume itself, not in search results.
const IMAGE_SIZES = ['large', 'medium', 'small', 'thumbnail'];
function cleanImageUrl(u){
  if (typeof u !== 'string') return '';
  const url = new URL(u.replace(/^http:/, 'https:'));
  url.searchParams.delete('edge');       // no page-curl effect
  url.searchParams.delete('key');        // never pass a key on
  return url.hostname === 'books.google.com' ? url.toString() : '';
}
function imageSize(buf){
  const b = new Uint8Array(buf);
  if (b[0] === 0x89 && b[1] === 0x50) return { type: 'png', w: (b[16] << 24 | b[17] << 16 | b[18] << 8 | b[19]) >>> 0, h: (b[20] << 24 | b[21] << 16 | b[22] << 8 | b[23]) >>> 0, bits: b[24] };
  if (b[0] === 0xff && b[1] === 0xd8) {
    for (let i = 2; i < b.length - 9;) {
      if (b[i] !== 0xff) { i++; continue; }
      const m = b[i + 1], len = b[i + 2] << 8 | b[i + 3];
      if (m >= 0xc0 && m <= 0xc3) return { type: 'jpeg', h: b[i + 5] << 8 | b[i + 6], w: b[i + 7] << 8 | b[i + 8] };
      i += 2 + len;
    }
    return { type: 'jpeg', w: 0, h: 0 };
  }
  if (b[0] === 0x47 && b[1] === 0x49) return { type: 'gif', w: b[6] | b[7] << 8, h: b[8] | b[9] << 8 };
  return { type: 'other', w: 0, h: 0 };
}
// Fetch the image and reject what is not a cover. Returns 'ok', 'size' (try a smaller size) or
// 'volume' (this volume's "cover" is not usable at any size: try the next matching volume).
// From testing 175 real books:
// - when a size does not exist Google serves a thin, nearly empty strip (e.g. 1280x205, under 1.5 KB);
// - for some books the "front cover" is a scanned inside page (title page, author note, reviews).
//   All of these were 4-bit palette PNGs (at most 16 colours, a document scan); every real PNG
//   cover, including a mostly white typographic one, was full-colour 8-bit.
// - Covers over MAX_COVER_BYTES (e.g. a 1.3 MB photographic PNG at 800px) step down to the next
//   smaller size, to keep pages light on phones. 9 in 10 covers were under 190 KB in testing.
const MAX_COVER_BYTES = 400 * 1024;
async function checkImage(url, signal){
  const res = await fetch(url, { signal });
  const type = res.headers.get('content-type') || '';
  if (!res.ok || !type.startsWith('image/')) return 'size';
  const buf = await res.arrayBuffer();
  const size = imageSize(buf);
  if (size.type === 'gif' || size.type === 'other' || buf.byteLength < 1500) return 'size'; // blank or "not available"
  if (!size.w || !size.h || size.w < 80 || size.h < size.w * 1.15) return 'size';             // not a portrait cover
  if (size.type === 'png' && size.bits <= 4) return 'volume'; // scanned inside page, not a cover
  if (buf.byteLength > MAX_COVER_BYTES) return 'size';        // too heavy: try the next smaller size
  return 'ok';
}
async function gbFetch(url, env, signal){
  const u = new URL(url); u.searchParams.set('key', env.GOOGLE_BOOKS_API_KEY.trim());
  const res = await fetch(u.toString(), { signal });
  if (res.status === 400 || res.status === 401 || res.status === 403) { const e = new Error('key'); e.kind = 'unavailable'; throw e; }
  if (res.status === 429) { const e = new Error('quota'); e.kind = 'busy'; throw e; }
  if (!res.ok) { const e = new Error('http ' + res.status); e.kind = 'busy'; throw e; }
  return res.json();
}
async function findGoogleCover(title, author, env, signal){
  const q = 'intitle:' + String(title).replace(/["\\]/g, ' ').replace(/^\s*(the|a|an)\s+/i, '') + (author ? ' inauthor:' + plainName(author).split(/\s+/).pop() : '');
  const search = new URL(GB_API);
  search.searchParams.set('q', q); search.searchParams.set('maxResults', '20'); search.searchParams.set('printType', 'books');
  search.searchParams.set('fields', 'items(id,volumeInfo(title,subtitle,authors,imageLinks))');
  const data = await gbFetch(search.toString(), env, signal);
  // Volumes with the same title and author (the app's rules). Any match means the book exists,
  // which the app uses before treating a pick as invented; covers come from those that show one.
  const matched = (data.items || []).filter(it => {
    const v = it.volumeInfo || {};
    return (sameTitle(v.title, title) || (v.subtitle && sameTitle(v.title + ': ' + v.subtitle, title))) && byAuthor(v.authors, author);
  });
  const exists = matched.length > 0;
  const items = matched.filter(it => it.volumeInfo.imageLinks);
  for (const it of items.slice(0, 3)) {
    // The search result lists only small sizes; the volume itself lists the larger ones.
    const vol = await gbFetch(GB_API + '/' + encodeURIComponent(it.id) + '?fields=volumeInfo/imageLinks', env, signal);
    const links = (vol.volumeInfo && vol.volumeInfo.imageLinks) || it.volumeInfo.imageLinks || {};
    for (const size of IMAGE_SIZES) {
      const url = cleanImageUrl(links[size]); if (!url) continue;
      const verdict = await checkImage(url, signal);
      if (verdict === 'ok') return { cover: url, exists };
      if (verdict === 'volume') break; // a scanned page: smaller sizes are the same page
    }
  }
  return { cover: '', exists };
}
async function handleCover(request, env, ctx){
  const url = new URL(request.url);
  const title = (url.searchParams.get('title') || '').slice(0, 300), author = (url.searchParams.get('author') || '').slice(0, 200);
  if (!normTitle(title)) return json({ cover: '', status: 'bad_request' }, 400);
  // No key: skip Google Books quietly (the app keeps the placeholder).
  if (!env.GOOGLE_BOOKS_API_KEY) return json({ cover: '', status: 'unavailable' }, 200, { 'Cache-Control': 'no-store' });
  const key = normTitle(title) + '|' + authorKey(author);
  const mem = memCovers.get(key);
  if (mem && mem.until > Date.now()) return json(mem.body, 200);
  const cacheReq = new Request('https://cover-cache.pageturner.invalid/v5/' + encodeURIComponent(key)); // v5: byte limit
  try { const hit = await caches.default.match(cacheReq); if (hit) return json(await hit.json(), 200); } catch (e) {}
  const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), COVER_BUDGET_MS);
  try {
    const { cover, exists } = await findGoogleCover(title, author, env, ctl.signal);
    const ttl = cover ? COVER_TTL_FOUND_S : COVER_TTL_NONE_S;
    // status: is there a cover; book: does Google Books have this title by this author at all
    const body = { cover, status: cover ? 'found' : 'not_found', book: exists ? 'found' : 'not_found' };
    if (memCovers.size >= MEM_MAX) memCovers.delete(memCovers.keys().next().value);
    memCovers.set(key, { body, until: Date.now() + ttl * 1000 });
    // Shared with every visitor through Cloudflare's cache (works on workers.dev, checked in testing).
    const store = caches.default.put(cacheReq, new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=' + ttl } })).catch(() => {});
    if (ctx && ctx.waitUntil) ctx.waitUntil(store);
    return json(body, 200);
  } catch (e) {
    // Key rejected, quota used up, Google slow or down: not cached, the app keeps the placeholder.
    const status = e && e.name === 'AbortError' ? 'timeout' : (e && e.kind) || 'error';
    return json({ cover: '', status }, 200, { 'Cache-Control': 'no-store' });
  } finally {
    clearTimeout(timer);
  }
}

function json(obj, status, extra = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json', ...extra },
  });
}

// The app always asks for a JSON array. A 200 reply whose text is empty or not JSON is
// treated like a failure so the next model gets a chance.
function hasUsableAnswer(data) {
  const parts = data?.candidates?.[0]?.content?.parts || [];
  let text = parts.filter(p => !p.thought).map(p => p.text || '').join('').trim();
  if (!text) return false;
  text = text.replace(/```(?:json)?\s*/g, '').replace(/```/g, '').trim();
  try { JSON.parse(text); return true; } catch {}
  const s = text.indexOf('['), e = text.lastIndexOf(']');
  if (s === -1 || e <= s) return false;
  try { JSON.parse(text.substring(s, e + 1)); return true; } catch { return false; }
}

async function handle(request, env, ctx) {
  // Book covers: a simple GET from the page, only from the app's own site.
  if (request.method === 'GET' && new URL(request.url).pathname === '/cover') {
    if (request.headers.get('Origin') !== ALLOWED_ORIGIN) return json({ cover: '', status: 'origin_not_allowed' }, 403);
    return handleCover(request, env, ctx);
  }
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }
  if (request.method !== 'POST') {
    return json({ error: { code: 'method_not_allowed', message: 'Method not allowed' } }, 405);
  }
  // Browsers always send Origin on cross-site POSTs; this blocks other websites
  // from using the proxy (it does not stop scripts that fake the header).
  if (request.headers.get('Origin') !== ALLOWED_ORIGIN) {
    return json({ error: { code: 'origin_not_allowed', message: 'Origin not allowed' } }, 403);
  }
  if (!env.GEMINI_API_KEY) {
    return json({ error: { code: 'not_configured', message: 'Proxy is missing its GEMINI_API_KEY secret' } }, 500);
  }

  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) {
    return json({ error: { code: 'too_large', message: 'Request too large' } }, 413);
  }
  let body;
  try { body = JSON.parse(raw); } catch {
    return json({ error: { code: 'bad_request', message: 'Body must be JSON' } }, 400);
  }
  // Forward only the fields the app uses.
  const payload = JSON.stringify({
    contents: body.contents,
    systemInstruction: body.systemInstruction,
    generationConfig: body.generationConfig,
  });

  const started = Date.now();
  const attempts = []; // "model:outcome:ms", returned in X-Gemini-Attempts for debugging
  let lastError = null;
  for (const { id, timeoutMs } of GEMINI_MODELS) {
    const left = TOTAL_BUDGET_MS - (Date.now() - started);
    if (left < MIN_ATTEMPT_MS) break;
    const limit = Math.min(timeoutMs, left);
    const t0 = Date.now();
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), limit);
    let status, text;
    try {
      const res = await fetch(geminiUrl(id), {
        method: 'POST',
        signal: ctl.signal,
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY.trim() },
        body: payload,
      });
      status = res.status;
      text = await res.text(); // still covered by the timer
    } catch (e) {
      attempts.push(id + ':' + (e && e.name === 'AbortError' ? 'timeout' : 'network') + ':' + (Date.now() - t0));
      lastError = e && e.name === 'AbortError' ? 'timeout' : 'network';
      continue;
    } finally {
      clearTimeout(timer);
    }
    attempts.push(id + ':' + status + ':' + (Date.now() - t0));
    if (RETRY_STATUSES.includes(status)) { lastError = status === 429 ? 'quota' : 'busy'; continue; }
    if (status !== 200) {
      // A request Gemini itself rejects (e.g. 400) will not get better on another model.
      return json({ error: { code: 'upstream_error', message: 'The recommendation service rejected the request (' + status + ')' } }, 502,
        { 'X-Gemini-Model': id, 'X-Gemini-Attempts': attempts.join(',') });
    }
    let data;
    try { data = JSON.parse(text); } catch { data = null; }
    if (!data || !hasUsableAnswer(data)) {
      attempts[attempts.length - 1] = id + ':bad_output:' + (Date.now() - t0);
      lastError = 'bad_output';
      continue;
    }
    return new Response(text, {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json', 'X-Gemini-Model': id, 'X-Gemini-Attempts': attempts.join(',') },
    });
  }
  return json({
    error: {
      code: 'busy',
      reason: lastError || 'timeout',
      message: 'All recommendation models are busy or too slow right now. Please try again.',
    },
  }, 503, { 'X-Gemini-Model': 'none', 'X-Gemini-Attempts': attempts.join(',') });
}

export default {
  async fetch(request, env, ctx) {
    try {
      return await handle(request, env, ctx);
    } catch (e) {
      // Never let an unexpected error turn into a Cloudflare error page without CORS headers.
      return json({ error: { code: 'internal', message: 'Unexpected proxy error' } }, 500);
    }
  },
};
