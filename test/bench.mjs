// How fast is duplicate removal? 10k gelbooru posts against 10k danbooru posts.
import crypto from 'node:crypto';
import E from './load.mjs';

const N = 10000;
const md5 = i => crypto.createHash('md5').update(String(i)).digest('hex');
const dan = Array.from({ length: N }, (_, i) => ({ id: i, md5: md5(i), t: i * 1000 }));
// 90% of gelbooru is a mirror of danbooru, 10% is unique
const gel = Array.from({ length: N }, (_, i) => ({
  gid: i, md5: md5(i < N * 0.9 ? i : 1e9 + i), t: i * 1000 + 3600e3, owner: i % 7 ? 'danbooru' : 'user',
}));

function time(label, fn, reps = 20) {
  fn();
  const t0 = performance.now();
  let r;
  for (let i = 0; i < reps; i++) r = fn();
  console.log(`${label.padEnd(44)} ${((performance.now() - t0) / reps).toFixed(3)} ms`);
  return r;
}

const r = time('Set<md5> build + classify (O(n))', () => {
  const status = new Map(dan.map(p => [p.md5, { id: p.id, t: p.t, del: false }]));
  return E.classify(gel, new Set(), status, ['danbooru'], null);
});
console.log(`  -> ${r.unique.length} unique, ${r.dups} duplicates`);
time('sort 20k by date + merge (O(n log n))', () => {
  const extras = r.unique.slice().sort((a, b) => b.e - a.e);
  return E.placeExtras(dan.slice().reverse(), extras);
});
time('naive all-pairs compare (O(n^2), 1e8 ops)', () => {
  let d = 0;
  for (const g of gel) for (const x of dan) if (g.md5 === x.md5) { d++; break; }
  return d;
}, 1);
