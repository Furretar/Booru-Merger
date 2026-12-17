// Gelbooru IDs normally increase with creation time. The file contains one
// observed post per 100 IDs, never a predicted timestamp or an image URL.
'use strict';
(() => {
  const WIDTH = 100;
  const block = id => Math.floor((id - 1) / WIDTH);
  // The historical snapshots end on 2026-08-10. Later sparse samples are
  // initial hints. Only fill missing slots beyond this fixed boundary.
  const FIRST_DYNAMIC = 146705;
  class TimeIndex {
    constructor(bytes, learned = [], firstDynamic = FIRST_DYNAMIC) {
      if (bytes.byteLength % 5) throw Error('Incomplete time index');
      this.firstDynamic = firstDynamic;
      this.ids = [];
      this.times = [];
      this.present = new Set();
      this.bundled = 0;
      const view = new DataView(bytes);
      for (let i = 0; i < bytes.byteLength; i += 5) {
        const offset = view.getUint8(i + 4);
        if (!offset) continue;
        if (offset > WIDTH) throw Error('Invalid time index offset');
        const slot = i / 5;
        const id = slot * WIDTH + offset;
        const t = view.getUint32(i, true) * 1000;
        // Ignore out-of-order samples. They cannot serve as binary search bounds.
        if (t < this.times.at(-1)) continue;
        this.ids.push(id);
        this.times.push(t);
        if (slot >= firstDynamic) this.present.add(slot);
      }
      this.bundled = this.ids.length;
      // Newest point that came from the shared/bundled file, before local
      // learning. The offline fallback only fills the gap above this point.
      this.baseTopId = this.ids.at(-1) || 0;
      for (const p of learned) this.insert(p);
    }
    position(id) {
      let lo = 0, hi = this.ids.length;
      while (lo < hi) {
        const m = (lo + hi) >>> 1;
        if (this.ids[m] < id) lo = m + 1; else hi = m;
      }
      return lo;
    }
    known(slot) {
      if (this.present.has(slot)) return true;
      if (slot >= this.firstDynamic) return false;
      // Historical slots are packed in the sorted arrays, not in present.
      return this.ids[this.position(slot * WIDTH + 1)] <= (slot + 1) * WIDTH;
    }
    neighbors(id, newest) {
      if (!Number.isSafeInteger(id) || id < 1) return [];
      return [id - WIDTH, id + WIDTH].filter(n =>
        n > 0 && n <= newest && !this.known(block(n)));
    }
    insert({slot, id, t}) {
      if (this.known(slot)) return;
      this.present.add(slot);
      if (!id) return; // confirmed empty range
      const lo = this.position(id);
      if (t < this.times[lo - 1] || t > this.times[lo]) return;
      this.ids.splice(lo, 0, id);
      this.times.splice(lo, 0, t);
    }
    learn(id, t) {
      const slot = block(id);
      if (this.known(slot) || !Number.isFinite(t)) return;
      const p = { slot, id, t };
      this.insert(p);
      return p;
    }
    bounds(t) {
      let lo = 0, hi = this.times.length;
      // Strictly newer, including when many posts share the target second.
      while (lo < hi) {
        const m = (lo + hi) >>> 1;
        if (this.times[m] <= t) lo = m + 1; else hi = m;
      }
      const point = i => this.ids[i] ? {id:this.ids[i], t:this.times[i]} : null;
      return {below:point(lo - 1), above:point(lo)};
    }
    // Offline fallback: one sample every `stride` IDs between the newest post
    // and the newest point in the shared file. Returns null when caught up.
    nextFallback(topId, stride = 1000) {
      if (!Number.isSafeInteger(topId) || topId < 1) return null;
      for (let id = Math.floor(topId / stride) * stride; id > this.baseTopId; id -= stride) {
        if (!this.known(block(id))) return id;
      }
      return null;
    }
    next(topId) {
      const last = Math.floor(topId / WIDTH) - 1;
      // Complete the latest 32 blocks first. Then bisect the longest missing
      // run, breaking ties in favor of recent posts.
      let best = 0, end = -1, run = 0;
      for (let i = last; i >= this.firstDynamic; --i) {
        if (this.present.has(i)) { run = 0; continue; }
        if (last - i < 32) return i;
        run++;
        if (run > best) { best = run; end = i + run - 1; }
      }
      return end < 0 ? null : end - Math.floor((best - 1) / 2);
    }
  }
  globalThis.BMTimeIndex = TimeIndex;
})();
