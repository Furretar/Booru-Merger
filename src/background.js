'use strict';
/* global browser, BMEngine, BMTimeIndex */
const E = globalThis.BMEngine;
const DAN = 'https://danbooru.donmai.us';
const GEL = 'https://gelbooru.com/index.php';
// Shared ID/date table in the GitHub repo, refreshed by scripts/gel-index.mjs.
const GITHUB_DB_URL = 'https://raw.githubusercontent.com/Furretar/Booru-Merger/main/src/gel-times.bin';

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
  updateIndex: true,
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
    if (indexSetting()) tickIndex(); else if (browser.alarms) browser.alarms.clear(INDEX_ALARM);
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
      if (r.status === 429) throw Object.assign(new Error("HTTP 429"), { fatal: true });
      if (r.status >= 500) throw new Error(`HTTP ${r.status}`);
      const text = await r.text();
      if (!r.ok) throw Object.assign(new Error(`HTTP ${r.status}: ${text.slice(0, 120)}`), { fatal: true });
      try { return text ? JSON.parse(text) : null; } catch {
        throw Object.assign(new Error(`Not JSON (Cloudflare check or bad API key?): ${text.slice(0, 120)}`), { fatal: true });
      }
    } catch (e) {
      err = e;
      if (e.fatal || init?.signal?.aborted) break;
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
  const j = await gelQ(() => fetchJson(`${GEL}?${p}`, { credentials: "include", signal: AbortSignal.timeout(15000) }), urgent);
  let posts = j && (j.post || (Array.isArray(j) ? j : null));
  if (posts && !Array.isArray(posts)) posts = [posts];
  posts = (posts || []).map(E.normGelPost).filter(x => x.gid && Number.isFinite(x.t));
  posts.sort((a, b) => b.gid - a.gid);
  if (posts.length) await rememberTimes(posts).catch(() => {});
  return posts;
}

// ---------- md5 -> danbooru status cache (memory + IndexedDB) ----------
const TTL = { a: 7 * 86400e3, d: 30 * 86400e3, n: 2 * 86400e3 };
const md5Mem = new Map();
const dbP = new Promise((res, rej) => {
  const r = indexedDB.open('booru-merger', 4);
  r.onupgradeneeded = () => {
    const db = r.result;
    if (!db.objectStoreNames.contains('md5')) db.createObjectStore('md5');
    if (!db.objectStoreNames.contains('previewHashes')) db.createObjectStore('previewHashes');
    if (!db.objectStoreNames.contains('times')) db.createObjectStore('times');
    if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta');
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

// ---------- time index: bundled seed + shared GitHub copy + local learning ----------
let indexObj = null;
let indexInit = null;
let githubOk = null; // null until the first sync attempt; false enables the slow fallback
let githubError = '';
let lastSync = 0;
let syncing = null;

async function loadLearned() {
  const db = await dbP;
  if (!db) return [];
  return new Promise(resolve => {
    const r = db.transaction('times').objectStore('times').getAll();
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => resolve([]);
  });
}

function getIndex() {
  if (!indexInit) {
    indexInit = (async () => {
      const learned = await loadLearned();
      const cached = (await idbGetMany(['db'], 'meta'))[0];
      if (cached?.bytes) {
        try { indexObj = new BMTimeIndex(cached.bytes, learned); return indexObj; } catch { /* fall through */ }
      }
      const res = await fetch(browser.runtime.getURL('src/gel-times.bin'));
      if (!res.ok) throw Error('Missing time index');
      indexObj = new BMTimeIndex(await res.arrayBuffer(), learned);
      return indexObj;
    })().catch(() => { indexObj = new BMTimeIndex(new ArrayBuffer(0)); return indexObj; });
  }
  return indexInit.then(() => indexObj);
}

// Read the updated table from GitHub instead of polling Gelbooru. The
// conditional request skips the ~775 KB download when nothing changed.
async function syncIndex() {
  await ready;
  if (syncing) return syncing;
  syncing = (async () => {
    lastSync = Date.now();
    try {
      const meta = (await idbGetMany(['db'], 'meta'))[0];
      const headers = {};
      if (meta?.etag) headers['If-None-Match'] = meta.etag;
      const res = await fetch(GITHUB_DB_URL, { headers, cache: 'no-store', signal: AbortSignal.timeout(15000) });
      if (res.status === 304) { githubOk = true; githubError = ''; return 'unchanged'; }
      if (!res.ok) throw Error(`GitHub HTTP ${res.status}`);
      const bytes = await res.arrayBuffer();
      const learned = await loadLearned();
      const next = new BMTimeIndex(bytes, learned);
      indexObj = next;
      await idbPutMany([['db', { bytes, etag: res.headers.get('etag') || '' }]], 'meta');
      githubOk = true; githubError = '';
      return 'updated';
    } catch (e) {
      githubOk = false;
      githubError = String(e.message || e);
      return 'offline';
    }
  })().finally(() => { syncing = null; });
  return syncing;
}

let gelTop = null;
async function gelNewest(urgent) {
  if (gelTop && Date.now() - gelTop.at < 60e3) return gelTop;
  const [p] = await gel({ limit: 1 }, urgent);
  if (!p) throw Error('Gelbooru returned no posts (API key / user id needed?)');
  gelTop = { id: p.gid, t: p.t, at: Date.now() };
  return gelTop;
}

async function rememberTimes(posts) {
  const index = await getIndex();
  const writes = [];
  for (const p of posts) {
    const point = index.learn(p.gid, p.t);
    if (point) writes.push([point.slot, point]);
  }
  if (writes.length) await idbPutMany(writes, 'times');
}

// Direct ID lookups are much faster than range queries. A deleted sample
// boundary needs a range query to find its nearest surviving predecessor.
const pendingSamples = new Map();
function sampleAt(id, urgent) {
  if (!pendingSamples.has(id)) {
    pendingSamples.set(id, fetchSample(id, urgent).finally(() => pendingSamples.delete(id)));
  }
  return pendingSamples.get(id);
}

async function fetchSample(id, urgent) {
  const [exact] = await gel({id, limit:1}, urgent);
  if (exact?.gid === id) return exact;
  const [prev] = await gel({tags:'id:<=' + id, limit:1}, urgent);
  if (!prev || prev.gid > id) throw Error('No valid Gelbooru index sample');
  return prev;
}

// Offline fallback: warm the two adjacent blocks (100 IDs either side) for a
// page the user actually opened. Skipped while GitHub supplies the table.
async function warmNeighbors(id) {
  if (!id || !settings.enabled || githubOk !== false) return;
  const index = await getIndex();
  const newest = Math.max(id, gelTop?.id || 0, index.ids.at(-1) || 0);
  await Promise.allSettled(index.neighbors(id, newest).map(n => sampleAt(n, false)));
}

async function gelCursorAtTime(T, urgent) {
  const index = await getIndex();
  let {below, above} = index.bounds(T);
  if (!above) {
    above = await gelNewest(urgent);
    if (above.t <= T) return Infinity;
  }
  if (!below) below = {id:0, t:Date.UTC(2007, 0, 1)};
  // Most lookups stop here. For unfilled spans, clamp the interpolation
  // to guarantee progress even when upload rates change sharply.
  for (let i = 0; i < 24 && above.id - below.id > 200; i++) {
    const ratio = (T - below.t) / (above.t - below.t);
    const f = i < 3 ? Math.max(0.25, Math.min(0.75, ratio)) : 0.5;
    const guess = below.id + Math.floor((above.id - below.id) * f);
    const p = await sampleAt(guess, urgent);
    if (p.t > T) above = {id:p.gid, t:p.t};
    else below = {id:guess, t:p.t};
  }
  return above.id + 1;
}

const INDEX_ALARM = 'update-gel-times';
let updating = false;
const indexSetting = () => settings.enabled && settings.updateIndex;

async function scheduleIndex(minutes = 30) {
  if (!browser.alarms) return;
  if (!indexSetting()) { await browser.alarms.clear(INDEX_ALARM); return; }
  const alarm = await browser.alarms.get(INDEX_ALARM);
  if (alarm?.periodInMinutes === minutes) return;
  await browser.alarms.create(INDEX_ALARM, { delayInMinutes: minutes, periodInMinutes: minutes });
}

// Offline fallback: sample one ID every 1000 between the newest post and the
// newest point in the last downloaded table, at most 5 requests per minute.
async function fallbackIndex() {
  if (!settings.gelApiKey || !settings.gelUserId) return;
  const index = await getIndex();
  const top = await gelNewest(false);
  const deadline = Date.now() + 45000;
  for (let i = 0; i < 5 && Date.now() < deadline && indexSetting() && githubOk === false; i++) {
    const target = index.nextFallback(top.id);
    if (target === null) break;
    try {
      const p = await sampleAt(target, false);
      const slot = Math.floor((target - 1) / 100);
      if (p.gid <= slot * 100) {
        const empty = { slot };
        index.insert(empty);
        await idbPutMany([[slot, empty]], 'times');
      }
    } catch { break; }
    if (i < 4) await new Promise(resolve => setTimeout(resolve, 6000));
  }
}

async function tickIndex() {
  await ready;
  if (updating || !indexSetting() || !(await dbP)) return;
  updating = true;
  let minutes = 30;
  try {
    await syncIndex();
    if (githubOk === false) {
      minutes = 1;
      await fallbackIndex();
    }
  } catch {
    minutes = 1;
  } finally {
    updating = false;
    await scheduleIndex(minutes);
  }
}

if (browser.alarms) {
  browser.alarms.onAlarm.addListener(alarm => {
    if (alarm.name === INDEX_ALARM) return tickIndex();
  });
  ready.then(async () => {
    if (!indexSetting()) { await browser.alarms.clear(INDEX_ALARM); return; }
    // Immediate sync on startup/worker wake; also arms the recurring alarm.
    tickIndex();
  });
}

async function indexStats() {
  const index = await getIndex();
  const newestId = Math.max(gelTop?.id || 0, index.ids.at(-1) || 0);
  const lastComplete = Math.floor(newestId / 100);
  let remaining = 0;
  for (let i = index.firstDynamic; i < lastComplete; i++) if (!index.present.has(i)) remaining++;
  return { bundled:index.bundled, learned:index.ids.length - index.bundled,
    newestId, remaining, updating,
    source: githubOk === true ? 'github' : githubOk === false ? 'gelbooru-fallback' : 'pending',
    lastSync: lastSync ? new Date(lastSync).toISOString() : null,
    baseTopId: index.baseTopId, githubError: githubError || undefined };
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
  qs.segs = qs.segs.filter(s => Date.now() - s.at < (s.top === Infinity ? 3 : 10) * 60e3);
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
    if (batches >= settings.maxGelBatches) { truncated = true; break; }
    batches++;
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
    anchor: Number.isFinite(start) ? start - 1 : walk.posts[0]?.gid,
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
        // Return the visible page immediately. Network warm-up only runs in the
        // GitHub-offline fallback; otherwise searches are the only Gelbooru calls.
        if (githubOk === false) warmNeighbors(res.anchor).finally(() => prefetch(msg.req, res, +settings.prefetchPages || 0));
        else prefetch(msg.req, res, +settings.prefetchPages || 0);
        return { ...res, settings: { respectBlacklist: settings.respectBlacklist, showStatus: settings.showStatus } };
      } catch (e) {
        return { error: String(e.message || e), settings: { showStatus: settings.showStatus } };
      }
    }
    case 'thumb': return getThumb(msg.url, true);
    case 'stats': return { timeIndex:await indexStats(), lag: lag.summary(), md5Cached: md5Mem.size, queries: qStates.size, results: results.size };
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
