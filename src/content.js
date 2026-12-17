'use strict';
/* global browser, BMEngine */
(() => {
  const url = new URL(location.href);
  if (!(url.pathname === '/' || url.pathname === '/posts' || url.pathname === '/posts/')) return;

  const tags = (url.searchParams.get('tags') || '').trim();
  const page = url.searchParams.get('page') || '1';
  const urlLimit = url.searchParams.get('limit');

  // Ask as early as possible (document_start); the per-page setting is only known once <body> exists,
  // so guess with the last value we saw and re-ask if it was wrong.
  const ask = limit => browser.runtime.sendMessage({ type: 'page', req: { tags, page, limit: String(limit) } });
  let guess = urlLimit || localStorage.getItem('bm-per-page') || '20';
  let pending = ask(guess);

  const domReady = new Promise(r => document.readyState === 'loading'
    ? document.addEventListener('DOMContentLoaded', r, { once: true }) : r());

  domReady.then(async () => {
    const perPage = urlLimit || document.body.dataset.currentUserPerPage || '20';
    if (!urlLimit) localStorage.setItem('bm-per-page', perPage);
    if (perPage !== guess) { guess = perPage; pending = ask(perPage); }
    const container = document.querySelector('#posts .posts-container') || document.querySelector('.posts-container');
    if (!container) return;
    const status = makeStatus();
    status.set('Gelbooru…');
    let res;
    try { res = await pending; } catch (e) { res = { error: String(e) }; }
    if (!res) return;
    if (res.settings && !res.settings.showStatus) status.remove();
    if (res.error) { status.set('Gelbooru ⚠', res.error, true); return; }
    if (res.disabled) { status.set('Gelbooru –', res.reason); return; }
    insert(container, res, status);
  });

  function blacklistRules() {
    const el = document.querySelector('[x-init*="blacklist.initialize("]');
    if (!el) return [];
    const m = /blacklist\.initialize\((\[[\s\S]*?\])\)/.exec(el.getAttribute('x-init'));
    try { return m ? JSON.parse(m[1]) : []; } catch { return []; }
  }

  function insert(container, res, status) {
    const articles = [...container.querySelectorAll(':scope > article.post-preview')];
    const byId = new Map(articles.map(a => [+a.dataset.id, a]));
    const times = new Map(res.page.map(p => [p.id, p.t]));
    // Place against the posts actually on screen (page 1 may have shifted since the API call).
    const onScreen = articles.map(a => ({ id: +a.dataset.id, t: times.get(+a.dataset.id) })).filter(p => p.t !== undefined);
    const isBlack = res.settings.respectBlacklist ? BMEngine.compileBlacklist(blacklistRules()) : () => false;

    const tmpl = articles[0];
    const sizeClass = (tmpl && [...tmpl.classList].filter(c => /^post-preview-(fit|\d)/.test(c))) || [];
    const size = +((sizeClass.find(c => /^post-preview-\d+$/.test(c)) || 'post-preview-180').split('-').pop());

    let shown = 0, hidden = 0;
    for (const { post, before } of BMEngine.placeExtras(onScreen, res.extras)) {
      if (isBlack(post)) { hidden++; continue; }
      const el = article(post, sizeClass, size);
      const ref = before ? byId.get(before) : null;
      container.insertBefore(el, ref || null);
      shown++;
    }
    const s = res.stats;
    status.set(`+${shown} Gelbooru`, `inserted ${shown}${hidden ? `, ${hidden} blacklisted` : ''}; ` +
      `${s.dups} duplicates removed of ${s.gelFetched} checked; ${s.gelRequests} gelbooru requests; ` +
      `${s.ms} ms (cursor search ${s.cursorMs} ms); lag window ${s.maxLagH} h${s.truncated ? '; search window truncated (max batches)' : ''}`);
  }

  function article(p, sizeClass, size) {
    const a = document.createElement('article');
    // Danbooru hides previews without this class. insert() already applied the blacklist.
    a.className = ['post-preview', 'bm-gel', 'blacklist-initialized', ...sizeClass].join(' ');
    a.dataset.bmGid = p.gid;
    a.dataset.tags = p.tags;
    a.dataset.rating = p.rating;
    a.dataset.score = p.score;
    const box = document.createElement('div');
    box.className = 'post-preview-container';
    const link = document.createElement('a');
    link.className = 'post-preview-link bm-link';
    link.href = `https://gelbooru.com/index.php?page=post&s=view&id=${p.gid}`;
    link.rel = 'noreferrer';
    const img = document.createElement('img');
    // Danbooru binds its /posts/:id tooltip to .post-preview-image. Use native title here.
    img.className = 'bm-image';
    img.style.maxHeight = size + 'px';
    img.alt = `gelbooru #${p.gid}`;
    img.title = `${p.tags} rating:${p.rating} score:${p.score}`;
    img.draggable = false;
    const w = p.w || p.pw || size, h = p.h || p.ph || size;
    const k = Math.min(1, size / Math.max(w, h));
    img.width = Math.round(w * k); img.height = Math.round(h * k);
    loadThumb(img, p.preview);
    const badge = document.createElement('span');
    badge.className = 'bm-badge';
    badge.textContent = 'G';
    link.append(img);
    box.append(link, badge);
    a.append(box);
    return a;
  }

  function loadThumb(img, src) {
    if (!src) return;
    browser.runtime.sendMessage({ type: 'thumb', url: src }).then(r => {
      if (typeof r !== 'string') throw new Error(r && r.error);
      img.src = r;
    }).catch(() => { img.alt = 'thumbnail failed'; });
  }

  function makeStatus() {
    const el = document.createElement('div');
    el.className = 'bm-status';
    document.body.append(el);
    let detail = '';
    el.addEventListener('click', () => el.classList.toggle('bm-open'));
    return {
      set(text, d, bad) {
        detail = d || '';
        el.textContent = text;
        if (detail) { const s = document.createElement('div'); el.append(' '); s.className = 'bm-detail'; s.textContent = detail; el.append(s); }
        el.classList.toggle('bm-bad', !!bad);
      },
      remove() { el.remove(); },
    };
  }
})();
