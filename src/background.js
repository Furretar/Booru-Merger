'use strict';
/* global browser, BMEngine */
const E = globalThis.BMEngine;
const DAN = 'https://danbooru.donmai.us';
const GEL = 'https://gelbooru.com/index.php';

const DEFAULTS = {
  enabled: true,
  gelApiKey: '',
  gelUserId: '',
  botNames: 'danbooru',
  prefetchPages: 2,
  gelLimit: 100,
  maxGelBatches: 40,
  respectBlacklist: true,
  showStatus: true,
};
let settings = { ...DEFAULTS };
let lag = new E.LagStats();
const lagSeen = new Set();

// Gelbooru thumbnails 302 to an HTML page unless the Referer is gelbooru.com (hotlink protection).
// Requests from the extension itself (tabId -1) get that Referer; page requests are untouched.
async function setupReferer() {
  const dnr = browser.declarativeNetRequest;
  if (!dnr) return;
  try {
    await dnr.updateSessionRules({
      removeRuleIds: [1],
      addRules: [{
        id: 1, priority: 1,
        action: { type: 'modifyHeaders', requestHeaders: [{ header: 'referer', operation: 'set', value: 'https://gelbooru.com/' }] },
        condition: { requestDomains: ['gelbooru.com'], tabIds: [-1], resourceTypes: ['xmlhttprequest', 'other'] },
      }],
    });
  } catch (e) { console.warn('referer rule', e); }
}

const ready = (async () => {
  await setupReferer();
  const s = await browser.storage.local.get(['settings', 'lag']);
  // Optional git-ignored config.local.json (scripts/local-config.sh) pre-fills credentials.
  let local = {};
  try { local = await (await fetch(browser.runtime.getURL('config.local.json'))).json(); } catch { /* none */ }
  settings = { ...DEFAULTS, ...(s.settings || {}) };
  if (!settings.gelApiKey && !settings.gelUserId && local.gelApiKey) {
    settings.gelApiKey = local.gelApiKey; settings.gelUserId = String(local.gelUserId || '');
    await browser.storage.local.set({ settings });
  }
  if (s.lag) lag = new E.LagStats(s.lag);
})();

browser.storage.onChanged.addListener((ch, area) => {
  if (area === 'local' && ch.settings) {
    settings = { ...DEFAULTS, ...(ch.settings.newValue || {}) };
    clearCaches();
  }
});

let lagSaveTimer = 0;
function saveLagSoon() {
  clearTimeout(lagSaveTimer);
  lagSaveTimer = setTimeout(() => browser.storage.local.set({ lag: lag.toJSON() }), 5000);
}

// ---------- request queues: user-facing work jumps ahead of prefetch ----------
function queue(concurrency, gapMs) {
  let active = 0, last = 0;
  const q = [];
  const pump = () => {
    if (active >= concurrency || !q.length) return;
    active++;
    const job = q.shift();
    const wait = Math.max(0, last + gapMs - Date.now());
    last = Date.now() + wait;
    setTimeout(() => job.fn().then(job.res, job.rej).finally(() => { active--; pump(); }), wait);
    pump();
  };
  return (fn, urgent) => new Promise((res, rej) => {
    (urgent ? q.unshift : q.push).call(q, { fn, res, rej });
    pump();
  });
}
const danQ = queue(3, 60);
const gelQ = queue(2, 120);
const thumbQ = queue(6, 0);

async function fetchJson(url, init) {
  let err;
  for (let i = 0; i < 4; i++) {
    try {
      const r = await fetch(url, init);
      if (r.status === 429 || r.status >= 500) throw new Error(`HTTP ${r.status}`);
      const text = await r.text();
      if (!r.ok) throw Object.assign(new Error(`HTTP ${r.status}: ${text.slice(0, 120)}`), { fatal: true });
      try { return text ? JSON.parse(text) : null; } catch {
        throw Object.assign(new Error(`Not JSON (Cloudflare check or bad API key?): ${text.slice(0, 120)}`), { fatal: true });
      }
    } catch (e) {
      err = e;
      if (e.fatal) break;
      await new Promise(r => setTimeout(r, 500 * 2 ** i));
    }
  }
  throw err;
}

function danPosts(params, urgent) {
  const url = `${DAN}/posts.json?${new URLSearchParams(params)}`;
  return danQ(() => fetchJson(url, { credentials: 'include' }), urgent);
}

async function gel(params, urgent) {
  const p = new URLSearchParams({ page: 'dapi', s: 'post', q: 'index', json: '1', ...params });
  if (settings.gelApiKey) p.set('api_key', settings.gelApiKey);
  if (settings.gelUserId) p.set('user_id', settings.gelUserId);
  const j = await gelQ(() => fetchJson(`${GEL}?${p}`, { credentials: 'include' }), urgent);
  let posts = j && (j.post || (Array.isArray(j) ? j : null));
  if (posts && !Array.isArray(posts)) posts = [posts];
  posts = (posts || []).map(E.normGelPost).filter(x => x.gid && Number.isFinite(x.t));
  posts.sort((a, b) => b.gid - a.gid);
  for (const x of [posts[0], posts[posts.length - 1]]) if (x) addGelPoint(x.gid, x.t);
  return posts;
}

// ---------- md5 -> danbooru status cache (memory + IndexedDB) ----------
const TTL = { a: 7 * 86400e3, d: 30 * 86400e3, n: 2 * 86400e3 };
const md5Mem = new Map();
const dbP = new Promise((res, rej) => {
  const r = indexedDB.open('booru-merger', 2);
  r.onupgradeneeded = event => {
    if (event.oldVersion < 1) r.result.createObjectStore('md5');
    r.result.createObjectStore('previewHashes');
  };
  r.onsuccess = () => res(r.result);
  r.onerror = () => rej(r.error);
}).catch(() => null);

async function idbGetMany(keys, store = 'md5') {
  const db = await dbP;
  if (!db || !keys.length) return [];
  return new Promise(res => {
    const st = db.transaction(store).objectStore(store);
    const out = new Array(keys.length);
    let left = keys.length;
    keys.forEach((k, i) => {
      const r = st.get(k);
      r.onsuccess = () => { out[i] = r.result; if (!--left) res(out); };
      r.onerror = () => { if (!--left) res(out); };
    });
  });
}
async function idbPutMany(entries, store = 'md5') {
  const db = await dbP;
  if (!db || !entries.length) return;
  const tx = db.transaction(store, 'readwrite');
  const st = tx.objectStore(store);
  for (const [k, v] of entries) st.put(v, k);
  return new Promise(resolve => { tx.oncomplete = tx.onabort = resolve; });
}

// Returns Map md5 -> {id, t, del} for every md5 that exists on Danbooru.
async function resolveMd5(md5s, urgent) {
  const now = Date.now();
  const out = new Map();
  const fresh = v => v && now - v.at < TTL[v.s];
  const put = (m, v) => { if (v.s !== 'n') out.set(m, { id: v.id, t: v.t, del: v.s === 'd' }); };
  let need = [];
  for (const m of md5s) { const v = md5Mem.get(m); if (fresh(v)) put(m, v); else need.push(m); }
  const fromDb = await idbGetMany(need);
  need = need.filter((m, i) => {
    if (!fresh(fromDb[i])) return true;
    md5Mem.set(m, fromDb[i]); put(m, fromDb[i]); return false;
  });
  const batches = [];
  for (let i = 0; i < need.length; i += 100) batches.push(need.slice(i, i + 100));
  const writes = [];
  await Promise.all(batches.map(async b => {
    const rows = await danPosts({ tags: `md5:${b.join(',')}`, limit: 200, only: 'id,md5,created_at,is_deleted,is_banned' }, urgent);
    const found = new Set();
    let hidden = false;
    for (const r of rows || []) {
      if (!r.md5) { hidden = true; continue; }
      const v = { s: r.is_deleted || r.is_banned ? 'd' : 'a', id: r.id, t: Date.parse(r.created_at), at: now };
      found.add(r.md5); md5Mem.set(r.md5, v); writes.push([r.md5, v]); put(r.md5, v);
    }
    for (const m of b) {
      if (found.has(m)) continue;
      // Not on Danbooru, or on it but hidden from this account (md5 withheld): show it either way.
      const v = { s: 'n', at: now };
      md5Mem.set(m, v);
      if (!hidden) writes.push([m, v]);
    }
  }));
  idbPutMany(writes);
  if (md5Mem.size > 200000) md5Mem.clear();
  return out;
}

// ---------- Gelbooru id <-> time map (interpolation search) ----------
let gelPts = [];
let gelTop = null;
function addGelPoint(id, t) {
  gelPts.push({ id, t });
  if (gelPts.length > 600) gelPts = gelPts.slice(-400);
}
async function gelNewest(urgent) {
  if (gelTop && Date.now() - gelTop.at < 60e3) return gelTop;
  const [p] = await gel({ limit: 1 }, urgent);
  if (!p) throw new Error('Gelbooru returned no posts (API key / user id needed?)');
  gelTop = { id: p.gid, t: p.t, at: Date.now() };
  return gelTop;
}
// Smallest-ish id cursor such that every Gelbooru post uploaded at/before time T has id < cursor.
async function gelCursorAtTime(T, urgent) {
  const top = await gelNewest(urgent);
  if (T >= top.t) return Infinity;
  let above = top;
  for (let iter = 0; iter < 10; iter++) {
    above = top; let below = null;
    for (const p of gelPts) {
      if (p.t >= T) { if (p.id < above.id) above = p; } else if (!below || p.id > below.id) below = p;
    }
    // Overshooting by up to an hour only costs a few extra posts in the tagged walk.
    if (above.t - T < 3600e3 || (below && above.id - below.id <= 300)) break;
    let guess;
    if (below && below.id < above.id) {
      guess = below.id + (above.id - below.id) * (T - below.t) / (above.t - below.t);
    } else {
      guess = above.id - (8000 / 86400e3) * (above.t - T); // ~8k posts/day until we know better
    }
    guess = Math.max(1, Math.round(guess) + 100);
    if (guess >= above.id - 1) break; // can't get closer without creeping one post at a time
    const [p] = await gel({ limit: 1, tags: `id:<=${guess}` }, urgent);
    if (!p) addGelPoint(guess, -1e15);
  }
  return above.id + 1;
}

// ---------- per-query Gelbooru coverage ----------
// A segment says: every post matching the query with bottom <= id < top has been fetched.
const qStates = new Map();
function qState(key) {
  let s = qStates.get(key);
  if (!s) { s = { segs: [] }; qStates.set(key, s); if (qStates.size > 40) qStates.delete(qStates.keys().next().value); }
  return s;
}
async function walkGel(qs, gelQuery, start, stopT, urgent) {
  qs.segs = qs.segs.filter(s => s.top !== Infinity || Date.now() - s.at < 3 * 60e3);
  const out = [];
  let cursor = start, batches = 0, truncated = false;
  for (;;) {
    const s = qs.segs.find(x => cursor <= x.top && cursor > x.bottom);
    if (s) {
      for (const p of s.posts) if (p.gid < cursor) out.push(p);
      cursor = s.bottom;
      if (s.end || s.minT < stopT) break;
      continue;
    }
    if (batches++ >= settings.maxGelBatches) { truncated = true; break; }
    const tags = (gelQuery + (cursor === Infinity ? '' : ` id:<${cursor}`)).trim();
    const limit = settings.gelLimit;
    const posts = await gel({ tags, limit }, urgent);
    const end = posts.length < limit;
    const seg = {
      top: cursor, bottom: end ? 0 : posts[posts.length - 1].gid, posts, end, at: Date.now(),
      minT: posts.length ? Math.min(...posts.map(p => p.t)) : -Infinity,
    };
    qs.segs.push(seg);
    out.push(...posts);
    cursor = seg.bottom;
    if (end || seg.minT < stopT) break;
  }
  return { posts: out, truncated, batches };
}

// ---------- lag calibration ----------
let calibrating = null;
function calibrate() {
  if (lag.count >= 50) return Promise.resolve();
  if (!calibrating) {
    calibrating = (async () => {
      const posts = await gel({ limit: 100 }, true);
      const st = await resolveMd5(posts.map(p => p.md5).filter(Boolean), true);
      learnLag(posts, st);
    })().catch(e => console.warn('calibrate', e)).finally(() => { calibrating = null; });
  }
  return calibrating;
}
function learnLag(posts, status) {
  const bots = botSet();
  for (const p of posts) {
    const st = status.get(p.md5);
    if (!st || !bots.has(p.owner) || lagSeen.has(p.md5)) continue;
    lagSeen.add(p.md5);
    lag.add(p.t - st.t);
  }
  if (lagSeen.size > 50000) lagSeen.clear();
  saveLagSoon();
}
const botSet = () => new Set(String(settings.botNames).toLowerCase().split(/[\s,]+/).filter(Boolean));

// ---------- page computation ----------
const danPageCache = new Map();
const hiHints = new Map(); // `${tags}|${limit}|${page}` -> upper time bound of that page
const results = new Map();

function cached(map, key, ttl, fn) {
  const hit = map.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit.p;
  const p = fn();
  map.set(key, { at: Date.now(), p });
  p.catch(() => map.delete(key));
  if (map.size > 300) map.delete(map.keys().next().value);
  return p;
}

const isFirst = page => !page || page === '1';
function danPage(tags, page, limit, urgent) {
  return cached(danPageCache, `${tags}|${page}|${limit}`, isFirst(page) ? 60e3 : 10 * 60e3, async () => {
    const rows = await danPosts({ tags, page, limit, only: 'id,md5,created_at' }, urgent);
    return (rows || []).map(r => ({ id: r.id, md5: r.md5 || '', t: Date.parse(r.created_at) }));
  });
}
async function upperBound(tags, page, limit, firstId, urgent) {
  if (isFirst(page)) return Infinity;
  const h = hiHints.get(`${tags}|${limit}|${page}`);
  if (h !== undefined) return h;
  const rows = await danPosts({ tags, page: `a${firstId}`, limit: 1, only: 'id,created_at' }, urgent);
  return rows && rows.length ? Date.parse(rows[0].created_at) : Infinity;
}

async function computePage(req, urgent) {
  const t0 = Date.now();
  const tr = E.translateQuery(req.tags);
  if (!tr.ok) return { disabled: true, reason: `Not merged: ${tr.reason}` };
  const limit = Math.max(1, Math.min(200, +req.limit || 20));
  const page = String(req.page || '1');
  const [posts] = await Promise.all([danPage(req.tags, page, limit, urgent), calibrate()]);
  if (!posts.length) return { page: [], extras: [], stats: { ms: Date.now() - t0 } };
  const last = posts[posts.length - 1];
  const nextNum = /^\d+$/.test(page) ? String(+page + 1) : null;
  if (posts.length === limit) {
    if (nextNum) hiHints.set(`${req.tags}|${limit}|${nextNum}`, last.t);
    hiHints.set(`${req.tags}|${limit}|b${last.id}`, last.t);
  }
  const hi = await upperBound(req.tags, page, limit, posts[0].id, urgent);
  const lo = posts.length < limit ? -Infinity : last.t;
  const maxLag = lag.maxLag();
  const tc = Date.now();
  const start = hi === Infinity ? Infinity : await gelCursorAtTime(hi + maxLag, urgent);
  const cursorMs = Date.now() - tc;
  const walk = await walkGel(qState(tr.key), tr.gel, start, lo, urgent);
  const cands = walk.posts.filter(p => p.t >= lo && p.t < hi + maxLag);
  const pageMd5 = new Set(posts.map(p => p.md5).filter(Boolean));
  const status = await resolveMd5([...new Set(cands.map(p => p.md5).filter(m => m && !pageMd5.has(m)))], urgent);
  learnLag(cands, status);
  const cls = E.classify(cands, pageMd5, status, botSet(), lag);
  const pending = cls.unique.filter(x => x.e >= lo && x.e < hi);
  const mirrors = cands.filter(p => pageMd5.has(p.md5) || status.get(p.md5)?.del === false);
  const generation = cacheGeneration;
  const extras = await E.filterPreviews(pending, mirrors, url => getThumb(url, urgent), {
    read: keys => idbGetMany(keys, 'previewHashes'),
    write: async entries => {
      if (generation === cacheGeneration) await idbPutMany(entries, 'previewHashes');
    },
  });
  cls.dups += pending.length - extras.length;
  const res = {
    page: posts.map(p => ({ id: p.id, t: p.t })),
    extras,
    next: posts.length === limit ? (nextNum && +nextNum <= 1000 ? nextNum : `b${last.id}`) : null,
    stats: { ms: Date.now() - t0, cursorMs, gelFetched: cands.length, gelRequests: walk.batches, dups: cls.dups,
      inserted: extras.length, truncated: walk.truncated, maxLagH: +(maxLag / 3600e3).toFixed(1) },
  };
  return res;
}

function getPage(req, urgent) {
  const key = `${req.tags}|${req.page || '1'}|${req.limit}`;
  return cached(results, key, isFirst(req.page) ? 90e3 : 10 * 60e3, () => computePage(req, urgent));
}

async function prefetch(req, res, depth) {
  if (depth <= 0 || !res || !res.next) return;
  try {
    const nreq = { ...req, page: res.next };
    const nres = await getPage(nreq, false);
    prefetchThumbs(nres.extras || []);
    await prefetch(nreq, nres, depth - 1);
  } catch (e) { console.warn('prefetch', e); }
}

// ---------- thumbnails (Danbooru's CSP only allows blob:/data: images from us) ----------
const thumbs = new Map();
function getThumb(url, urgent) {
  let p = thumbs.get(url);
  if (p) { thumbs.delete(url); thumbs.set(url, p); return p; }
  p = thumbQ(async () => {
    const r = await fetch(url, { credentials: 'include' });
    if (!/^image\//.test(r.headers.get('content-type') || '')) throw new Error('thumb is not an image');
    if (!r.ok) throw new Error(`thumb HTTP ${r.status}`);
    // data: URL: survives Chrome's JSON messaging, and Danbooru's CSP allows data: images.
    const type = r.headers.get('content-type') || 'image/jpeg';
    const bytes = new Uint8Array(await r.arrayBuffer());
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return `data:${type};base64,${btoa(bin)}`;
  }, urgent);
  p.catch(() => thumbs.delete(url));
  thumbs.set(url, p);
  if (thumbs.size > 800) thumbs.delete(thumbs.keys().next().value);
  return p;
}
function prefetchThumbs(extras) { for (const x of extras) if (x.preview) getThumb(x.preview, false).catch(() => {}); }

let cacheGeneration = 0;
function clearCaches() {
  results.clear(); danPageCache.clear(); qStates.clear(); hiHints.clear(); gelTop = null;
}

async function handle(msg) {
  await ready;
  switch (msg.type) {
    case 'page': {
      if (!settings.enabled) return { disabled: true, reason: 'Disabled in settings' };
      try {
        const res = await getPage(msg.req, true);
        prefetch(msg.req, res, +settings.prefetchPages || 0);
        return { ...res, settings: { respectBlacklist: settings.respectBlacklist, showStatus: settings.showStatus } };
      } catch (e) {
        return { error: String(e.message || e), settings: { showStatus: settings.showStatus } };
      }
    }
    case 'thumb': return getThumb(msg.url, true);
    case 'stats': return { lag: lag.summary(), md5Cached: md5Mem.size, queries: qStates.size, results: results.size };
    case 'clear': {
      clearCaches(); md5Mem.clear(); thumbs.clear();
      cacheGeneration++;
      const db = await dbP;
      if (db) {
        const tx = db.transaction(['md5', 'previewHashes'], 'readwrite');
        tx.objectStore('md5').clear();
        tx.objectStore('previewHashes').clear();
        await new Promise((resolve, reject) => {
          tx.oncomplete = resolve;
          tx.onabort = () => reject(tx.error);
        });
      }
      return true;
    }
    case 'resetLag': lag = new E.LagStats(); lagSeen.clear(); await browser.storage.local.remove('lag'); return true;
    case 'testGel': {
      try {
        gelTop = null;
        const top = await gelNewest(true);
        await calibrate();
        return { ok: true, newestId: top.id, newest: new Date(top.t).toISOString(), lag: lag.summary() };
      } catch (e) { return { ok: false, error: String(e.message || e) }; }
    }
  }
  return undefined;
}
// sendResponse + return true works in both Firefox and Chrome (Chrome ignores returned promises).
browser.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  handle(msg).then(sendResponse, e => sendResponse({ error: String(e && e.message || e) }));
  return true;
});
