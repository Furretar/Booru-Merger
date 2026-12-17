// Pure logic shared by the background script and the Node tests.
// No browser APIs in here.
(function (root) {
  'use strict';

  const RATING_TO_GEL = { g: 'general', s: 'sensitive', q: 'questionable', e: 'explicit',
    general: 'general', sensitive: 'sensitive', questionable: 'questionable', explicit: 'explicit' };
  const RATING_TO_DAN = { general: 'g', sensitive: 's', questionable: 'q', explicit: 'e', safe: 'g' };

  // Every Danbooru metatag. A tag whose prefix is in here is a metatag, anything else is a plain tag
  // (plain tags may contain ':' too, e.g. "re:zero_kara_hajimeru_isekai_seikatsu").
  const DAN_META = new Set(('user approver commenter comm noter noteupdater artcomm commentaryupdater flagger ' +
    'appealer upvote downvote fav ordfav favgroup ordfavgroup pool ordpool note comment commentary id rating ' +
    'source status filetype disapproved parent child search embedded md5 width height mpixels ratio score ' +
    'upvotes downvotes favcount filesize date age order limit tagcount gentags arttags chartags copytags ' +
    'metatags pixiv pixiv_id random is has duration exif ai unaliased newpool custom appealer uploader ' +
    'approver_id uploader_id updater').split(' '));
  const NUMERIC_META = new Set(['score', 'width', 'height']);

  function unsupported(reason) { return { ok: false, reason }; }

  function numericRange(name, value) {
    let m;
    if ((m = /^(\d+)\.\.(\d+)$/.exec(value))) return [`${name}:>=${m[1]}`, `${name}:<=${m[2]}`];
    if ((m = /^(\d+)\.\.$/.exec(value))) return [`${name}:>=${m[1]}`];
    if ((m = /^\.\.(\d+)$/.exec(value))) return [`${name}:<=${m[1]}`];
    if (/^(?:[<>]=?)?\d+$/.test(value)) return [`${name}:${value}`];
    return null;
  }

  function ratingTerms(value, neg) {
    const rs = value.toLowerCase().split(',').map(r => RATING_TO_GEL[r]);
    if (rs.some(r => !r)) return null;
    if (neg) return rs.map(r => `-rating:${r}`);
    return rs.length === 1 ? [`rating:${rs[0]}`] : [`{${rs.map(r => `rating:${r}`).join(' ~ ')}}`];
  }

  // Danbooru search string -> Gelbooru search string. Merging only makes sense for searches that are
  // ordered by upload date and that Gelbooru can answer the same way, so anything else is refused.
  function translateQuery(tagString) {
    const tokens = String(tagString || '').trim().split(/\s+/).filter(Boolean);
    const out = [];
    const ors = [];
    for (const raw of tokens) {
      let tok = raw;
      let neg = false;
      if (tok.startsWith('~')) { ors.push(tok.slice(1)); continue; }
      if (tok.startsWith('-')) { neg = true; tok = tok.slice(1); }
      const colon = tok.indexOf(':');
      const name = colon > 0 ? tok.slice(0, colon).toLowerCase() : '';
      if (!name || !DAN_META.has(name)) { out.push(raw); continue; }
      const value = tok.slice(colon + 1);
      if (name === 'limit') continue;
      if (name === 'order') {
        if (!neg && value.toLowerCase() === 'id_desc') continue;
        return unsupported(`order:${value} (only upload-date order can be merged)`);
      }
      if (name === 'rating') {
        const t = ratingTerms(value, neg);
        if (!t) return unsupported(raw);
        out.push(...t); continue;
      }
      if (name === 'is' && !neg && (value === 'sfw' || value === 'nsfw')) {
        out.push(...ratingTerms(value === 'sfw' ? 'g,s' : 'q,e', false)); continue;
      }
      if (NUMERIC_META.has(name)) {
        const t = numericRange(name, value);
        if (!t || neg) return unsupported(raw);
        out.push(...t); continue;
      }
      if (name === 'md5' || name === 'source') { out.push(raw); continue; }
      return unsupported(raw);
    }
    if (ors.length === 1) out.push(ors[0]);
    else if (ors.length > 1) out.push(`{${ors.join(' ~ ')}}`);
    const gel = out.join(' ');
    return { ok: true, gel, key: out.slice().sort().join(' ') };
  }

  const MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
  // Gelbooru: "Wed Dec 17 04:25:00 -0600 2026"
  function parseGelDate(s) {
    const m = /^\w{3} (\w{3}) +(\d+) (\d+):(\d+):(\d+) ([+-])(\d{2})(\d{2}) (\d{4})$/.exec(String(s).trim());
    if (!m) { const t = Date.parse(s); return Number.isFinite(t) ? t : NaN; }
    const off = (m[6] === '-' ? -1 : 1) * (+m[7] * 60 + +m[8]) * 60000;
    return Date.UTC(+m[9], MONTHS[m[1]], +m[2], +m[3], +m[4], +m[5]) - off;
  }

  function normGelPost(p) {
    return {
      gid: +p.id,
      md5: String(p.md5 || '').toLowerCase(),
      t: parseGelDate(p.created_at),
      source: String(p.source || '').trim(),
      owner: String(p.owner || '').toLowerCase(),
      tags: String(p.tags || '').trim(),
      rating: RATING_TO_DAN[p.rating] || 'q',
      score: +p.score || 0,
      w: +p.width || 0, h: +p.height || 0,
      pw: +p.preview_width || 0, ph: +p.preview_height || 0,
      preview: p.preview_url || '',
      sample: p.sample_url || '',
      file: p.file_url || '',
    };
  }

  // Rolling sample of (gelbooru mirror time - danbooru upload time), learned from every matched pair.
  class LagStats {
    constructor(data) {
      this.cap = 4096;
      this.buf = (data && data.buf) || [];
      this.i = (data && data.i) || 0;
      this._sorted = null;
    }
    add(ms) {
      if (!Number.isFinite(ms) || ms < -3600e3) return;
      if (this.buf.length < this.cap) this.buf.push(ms); else this.buf[this.i] = ms;
      this.i = (this.i + 1) % this.cap;
      this._sorted = null;
    }
    q(p) {
      if (!this.buf.length) return NaN;
      if (!this._sorted) this._sorted = Float64Array.from(this.buf).sort();
      const s = this._sorted;
      return s[Math.min(s.length - 1, Math.floor(p * s.length))];
    }
    get count() { return this.buf.length; }
    median() { return this.count ? this.q(0.5) : 30 * 60e3; }
    // How far after a Danbooru upload its Gelbooru mirror can appear. Measured 2026-12: median 10-30 min,
    // max ~50 min, so 6 h is a safe guess until enough samples exist.
    maxLag() {
      if (this.count < 50) return 6 * 3600e3;
      return Math.min(30 * 86400e3, Math.max(2 * 3600e3, this.q(0.99) * 1.25 + 3600e3));
    }
    toJSON() { return { buf: this.buf, i: this.i }; }
    summary() {
      return { samples: this.count, median: this.q(0.5), p90: this.q(0.9), p99: this.q(0.99),
        max: this.count ? this.q(1) : NaN, maxLag: this.maxLag() };
    }
  }

  // Decide which Gelbooru posts are not visible on Danbooru, and when they "belong" in the timeline.
  //   gel        normalized gelbooru posts
  //   pageMd5    Set of md5s Danbooru already shows on this page
  //   status     Map md5 -> {id, t, del} for posts that exist on Danbooru (del = deleted or banned)
  //              md5s missing from the map are not on Danbooru (or hidden from this user)
  // Every lookup is a hash-set/map probe: O(n) total, ~1 ms for 10k posts.
  function classify(gel, pageMd5, status, botNames, lag) {
    const bots = botNames instanceof Set ? botNames : new Set(botNames);
    const unique = [];
    const offsets = [];
    const seen = new Set();
    let dups = 0;
    const med = lag ? lag.median() : 30 * 60e3;
    for (const p of gel) {
      if (!p.md5 || seen.has(p.md5)) continue;
      seen.add(p.md5);
      if (pageMd5.has(p.md5)) { dups++; continue; }
      const st = status.get(p.md5);
      const bot = bots.has(p.owner);
      if (st && bot) offsets.push(p.t - st.t);
      if (st && !st.del) { dups++; continue; }
      // Hidden on Danbooru: place it where Danbooru would have had it.
      let e, danId = 0;
      if (st) { e = st.t; danId = st.id; } else if (bot) e = p.t - med; else e = p.t;
      unique.push(Object.assign({}, p, { e, danId }));
    }
    unique.sort((a, b) => b.e - a.e || b.gid - a.gid);
    return { unique, dups, offsets };
  }

  // pagePosts: danbooru posts on the page, newest first, each {id, t}.
  // extras: sorted newest first, each {e}. Returns [{post, before}] where before is the danbooru post id to
  // insert in front of, or 0 to append after the last post.
  function placeExtras(pagePosts, extras) {
    const out = [];
    let j = 0;
    for (const x of extras) {
      while (j < pagePosts.length && pagePosts[j].t >= x.e) j++;
      out.push({ post: x, before: j < pagePosts.length ? pagePosts[j].id : 0 });
    }
    return out;
  }

  // Danbooru blacklist rules, e.g. ["guro", "furry -rating:g", "~a ~b"].
  function compileBlacklist(rules) {
    const compiled = [];
    for (const line of rules || []) {
      const terms = String(line).trim().toLowerCase().split(/\s+/).filter(Boolean);
      if (!terms.length) continue;
      const rule = { all: [], none: [], any: [] };
      let ok = true;
      for (let t of terms) {
        let list = rule.all;
        if (t.startsWith('-')) { list = rule.none; t = t.slice(1); } else if (t.startsWith('~')) { list = rule.any; t = t.slice(1); }
        let m;
        if ((m = /^rating:(.+)$/.exec(t))) {
          const rs = new Set(m[1].split(',').map(r => RATING_TO_DAN[r] || r[0]));
          list.push(p => rs.has(p.rating));
        } else if (t.includes(':') && DAN_META.has(t.split(':')[0])) {
          ok = false; break; // metatag we can't evaluate for gelbooru posts
        } else if (t.includes('*')) {
          const re = new RegExp('^' + t.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
          list.push(p => p.tagList.some(x => re.test(x)));
        } else list.push(p => p.tagSet.has(t));
      }
      if (ok) compiled.push(rule);
    }
    return post => {
      const p = { rating: post.rating, tagList: post.tags.toLowerCase().split(/\s+/) };
      p.tagSet = new Set(p.tagList);
      return compiled.some(r => r.all.every(f => f(p)) && !r.none.some(f => f(p)) && (!r.any.length || r.any.some(f => f(p))));
    };
  }

  // Match the complete JPEG payload, ignoring only JFIF density units and X/Y density.
  // The first 18 bytes occupy exactly 24 base64 characters. No pixel decode needed.
  function previewKey(data) {
    const prefix = 'data:image/jpeg;base64,';
    if (!data.startsWith(prefix + '/9j/4AAQSkZJRgAB') || data.length <= prefix.length + 24) return data;
    const start = prefix.length;
    return atob(data.slice(start, start + 24)).slice(0, 13) + data.slice(start + 24);
  }

  // Persist only 128 bits of SHA-256 over the density-normalized preview.
  async function previewHash(data) {
    const bytes = new TextEncoder().encode(previewKey(data));
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return String.fromCharCode(...new Uint8Array(digest, 0, 16));
  }

  const words = p => (p.tags || '').split(/\s+/).filter(Boolean);

  // Index the whole dimension group once, avoiding pairwise tag comparisons.
  // Scores only order downloads. Only a matching fingerprint removes a post.
  function ranker(items) {
    const sources = new Set(items.map(p => p.source).filter(Boolean));
    const tags = new Set(items.flatMap(words));
    const times = items.map(p => p.t).filter(Number.isFinite).sort((a, b) => a - b);
    return p => {
      let lo = 0, hi = times.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (times[mid] < p.t) lo = mid + 1; else hi = mid;
      }
      const gap = Math.min(Math.abs(p.t - (times[lo] ?? Infinity)),
        Math.abs(p.t - (times[lo - 1] ?? -Infinity)));
      const near = Number.isFinite(gap) ? 1 / (1 + gap / 3600e3) : 0;
      const list = words(p);
      const overlap = list.filter(t => tags.has(t)).length / (list.length || 1);
      return (sources.has(p.source) ? 3 : 0) + near + overlap;
    };
  }

  async function filterPreviews(extras, mirrors, load, cache = null, timeout = 1500) {
    const size = p => p.preview && p.w > 0 && p.h > 0 && /\.(png|jpe?g)(?:\?|$)/i.test(p.file)
      ? p.w + 'x' + p.h : null;
    const groups = new Map();
    for (const p of extras) {
      const key = size(p);
      if (!key) continue;
      if (!groups.has(key)) groups.set(key, { items: [], refs: [], seen: new Set() });
      groups.get(key).items.push(p);
    }
    for (const p of mirrors) groups.get(size(p))?.refs.push(p);
    const active = [...groups.values()].filter(g => g.items.length + g.refs.length > 1);
    if (!active.length) return extras;

    const posts = active.flatMap(g => g.items.concat(g.refs));
    const hashes = new Map();
    if (cache) {
      const saved = await cache.read(posts.map(p => p.md5)).catch(() => []);
      saved.forEach((value, i) => { if (value) hashes.set(posts[i], value); });
    }
    const jobs = [], refs = [];
    for (const g of active) {
      for (const p of g.items) if (!hashes.has(p)) jobs.push(p);
      for (const p of g.refs) if (hashes.has(p)) g.seen.add(hashes.get(p));
      const unmatched = g.items.filter(p => !g.seen.has(hashes.get(p)));
      if (!unmatched.length || !g.refs.length) continue;
      const score = ranker(unmatched);
      for (const p of g.refs) if (!hashes.has(p)) refs.push({ p, score: score(p) });
    }
    refs.sort((a, b) => b.score - a.score);
    jobs.push(...refs.slice(0, 24).map(r => r.p));

    // Pull jobs in priority order even when the background queue favors newer requests.
    const writes = [];
    let next = 0, expired = false, timer;
    async function worker() {
      while (!expired && next < jobs.length) {
        const p = jobs[next++];
        try {
          const hash = await previewHash(await load(p.preview));
          hashes.set(p, hash);
          if (p.md5) writes.push([p.md5, hash]);
        } catch { /* Missing preview: keep the post. */ }
      }
    }
    if (jobs.length) {
      const done = Promise.all(Array.from({ length: Math.min(6, jobs.length) }, worker));
      await Promise.race([done, new Promise(resolve => { timer = setTimeout(resolve, timeout); })]);
      expired = true;
      clearTimeout(timer);
      if (cache && writes.length) await cache.write(writes).catch(() => {});
    }

    const drop = new Set();
    for (const { items, refs, seen } of active) {
      for (const p of refs) if (hashes.has(p)) seen.add(hashes.get(p));
      for (const p of items) {
        const hash = hashes.get(p);
        if (!hash) continue;
        if (seen.has(hash)) drop.add(p);
        seen.add(hash);
      }
    }
    return extras.filter(p => !drop.has(p));
  }

  root.BMEngine = { filterPreviews, translateQuery, parseGelDate, normGelPost, LagStats, classify, placeExtras, compileBlacklist };
})(typeof globalThis !== 'undefined' ? globalThis : this);
