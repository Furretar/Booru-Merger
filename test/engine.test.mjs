import test from 'node:test';
import assert from 'node:assert/strict';
import E from './load.mjs';

test('translateQuery', () => {
  assert.equal(E.translateQuery('1girl solo').gel, '1girl solo');
  assert.equal(E.translateQuery('rating:g').gel, 'rating:general');
  assert.equal(E.translateQuery('rating:g,s').gel, '{rating:general ~ rating:sensitive}');
  assert.equal(E.translateQuery('-rating:e,q').gel, '-rating:explicit -rating:questionable');
  assert.equal(E.translateQuery('~cat ~dog').gel, '{cat ~ dog}');
  assert.equal(E.translateQuery('score:10..20').gel, 'score:>=10 score:<=20');
  assert.equal(E.translateQuery('re:zero_kara_hajimeru_isekai_seikatsu').gel, 're:zero_kara_hajimeru_isekai_seikatsu');
  assert.equal(E.translateQuery('order:id_desc limit:50 cat').gel, 'cat');
  assert.equal(E.translateQuery('is:sfw').gel, '{rating:general ~ rating:sensitive}');
  assert.equal(E.translateQuery('').gel, '');
  for (const q of ['order:score', 'fav:someone', 'pool:123', 'status:deleted', 'date:2024-01-01', 'random:20'])
    assert.equal(E.translateQuery(q).ok, false, q);
});

test('parseGelDate', () => {
  assert.equal(E.parseGelDate('Wed Dec 17 04:25:00 -0600 2026'), Date.UTC(2026, 11, 17, 10, 25, 0));
  assert.equal(E.parseGelDate('Sat Mar  1 00:00:00 +0900 2025'), Date.UTC(2025, 1, 28, 15, 0, 0));
});

test('LagStats', () => {
  const l = new E.LagStats();
  assert.equal(l.maxLag(), 6 * 3600e3);
  for (let i = 0; i < 100; i++) l.add(i * 60e3);
  assert.ok(Math.abs(l.median() - 50 * 60e3) < 2 * 60e3);
  assert.equal(l.maxLag(), 99 * 60e3 * 1.25 + 3600e3); // p99 * 1.25 + 1h
  const r = new E.LagStats(JSON.parse(JSON.stringify(l)));
  assert.equal(r.count, 100);
});

test('classify: dups, hidden-on-danbooru, user uploads', () => {
  const H = 3600e3;
  const gel = [
    { gid: 5, md5: 'a', t: 10 * H, owner: 'danbooru' },  // on page -> dup
    { gid: 4, md5: 'b', t: 9 * H, owner: 'danbooru' },   // active elsewhere on danbooru -> dup
    { gid: 3, md5: 'c', t: 8 * H, owner: 'danbooru' },   // deleted on danbooru -> unique at danbooru time
    { gid: 2, md5: 'd', t: 7 * H, owner: 'someone' },    // gelbooru-only upload -> unique at gelbooru time
    { gid: 1, md5: 'e', t: 6 * H, owner: 'danbooru' },   // bot, unknown to danbooru -> gel time - median lag
  ];
  const status = new Map([['b', { id: 100, t: 8 * H, del: false }], ['c', { id: 99, t: 7.5 * H, del: true }]]);
  const lag = new E.LagStats();
  for (let i = 0; i < 60; i++) lag.add(H);
  const r = E.classify(gel, new Set(['a']), status, ['danbooru'], lag);
  assert.equal(r.dups, 2);
  assert.deepEqual(r.unique.map(x => [x.md5, x.e / H]), [['c', 7.5], ['d', 7], ['e', 5]]);
  assert.equal(r.unique[0].danId, 99);
  assert.deepEqual(r.offsets.map(x => x / H), [1, 0.5]);
});

test('placeExtras', () => {
  const page = [{ id: 30, t: 30 }, { id: 20, t: 20 }, { id: 10, t: 10 }];
  const r = E.placeExtras(page, [{ e: 35 }, { e: 25 }, { e: 20 }, { e: 5 }]);
  assert.deepEqual(r.map(x => x.before), [30, 20, 10, 0]);
});

test('blacklist', () => {
  const f = E.compileBlacklist(['guro', 'furry -rating:g', '~a ~b c', 'cat_*', 'fav:x']);
  const p = (tags, rating = 'g') => ({ tags, rating });
  assert.equal(f(p('1girl guro')), true);
  assert.equal(f(p('furry', 'g')), false);
  assert.equal(f(p('furry', 'e')), true);
  assert.equal(f(p('a c')), true);
  assert.equal(f(p('c')), false);
  assert.equal(f(p('cat_ears')), true);
  assert.equal(f(p('solo')), false);
});

test('preview duplicates ignore JFIF density only and prefer a visible mirror', async () => {
  const jpeg = (dpi, pixel) => 'data:image/jpeg;base64,' + Buffer.from([
    255,216,255,224,0,16,74,70,73,70,0,1,1,1,0,dpi,0,dpi,0,0,pixel,255,217,
  ]).toString('base64');
  const post = preview => ({ w: 1685, h: 2045, file: 'a.png', preview });
  const a = post(jpeg(72, 20)), b = post(jpeg(96, 20)), c = post(jpeg(96, 21));
  assert.deepEqual(await E.filterPreviews([a, b, c], [], x => x), [a, c]);
  assert.deepEqual(await E.filterPreviews([b, c], [a], x => x), [c]);
});

test('skip unrelated sizes and videos, retain failed comparisons', async () => {
  const p = { w: 100, h: 200, file: 'a.jpg', preview: 'a' };
  const other = [{ ...p, w: 200 }, { ...p, file: 'b.webm' }];
  let calls = 0;
  const load = () => { calls++; throw new Error('offline'); };
  assert.deepEqual(await E.filterPreviews([p], other, load), [p]);
  assert.equal(calls, 0);
  assert.deepEqual(await E.filterPreviews([p], [p], load), [p]);
  assert.equal(calls, 2);
});

const still = (id, attrs = {}) => ({
  md5: String(id), file: 'a.png', preview: String(id), w: 100, h: 100, ...attrs,
});

test('rank mirror candidates globally before the 24-download limit', async () => {
  const item = still('item', { source: 'url', tags: 'cat ball', t: 1000 });
  const refs = Array.from({ length: 30 }, (_, i) => still(i, { tags: 'other', t: 1e9 }));
  refs.push(still('near', { t: 1000 }), still('tags', { tags: 'cat ball' }),
    still('source', { source: 'url' }));
  const calls = [];
  const result = await E.filterPreviews([item], refs, id => { calls.push(id); return id; });
  assert.deepEqual(result, [item]); // metadata alone never removes a post
  assert.equal(calls.length, 25);
  assert.deepEqual(calls.slice(0, 4), ['item', 'source', 'near', 'tags']);
});

test('reuse persistent fingerprints across URL changes, skip unrelated downloads', async () => {
  const db = new Map();
  const cache = {
    read: async keys => keys.map(k => db.get(k)),
    write: async rows => rows.forEach(([k,v]) => db.set(k,v)),
  };
  const a = still('a'), b = still('b');
  assert.deepEqual(await E.filterPreviews([a], [b], () => 'same', cache), []);
  assert.equal(db.size, 2);
  assert.equal(db.get('a').length, 16);
  let loads = 0;
  const result = await E.filterPreviews([{ ...a, preview: 'new' }], [still('c'), b],
    () => { loads++; }, cache);
  assert.deepEqual(result, []);
  assert.equal(loads, 0);
});

test('retain confirmed duplicates when another preview stalls', async () => {
  const a = still('a'), b = still('b'), c = still('c');
  const cache = { read: async keys => keys.map(k => k === 'c' ? undefined : 'match') };
  const result = await E.filterPreviews([a, c], [b], () => new Promise(() => {}), cache, 10);
  assert.deepEqual(result, [c]);
});
