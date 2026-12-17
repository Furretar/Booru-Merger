import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import '../src/time-index.js';

const Index = globalThis.BMTimeIndex;
function pack(points) {
  const a = new ArrayBuffer(Math.ceil(points.at(-1)[0]/100)*5);
  const v = new DataView(a);
  for (const [id,t] of points) {
    const off = Math.floor((id-1)/100)*5;
    v.setUint32(off, t, true);
    v.setUint8(off+4, (id-1)%100+1);
  }
  return a;
}

test('bounds handle missing samples, timestamp ties, and out-of-order IDs', () => {
  const i = new Index(pack([[99,10],[200,20],[350,20],[499,19],[530,30]]));
  assert.equal(i.bounds(9999).below, null);
  assert.equal(i.bounds(10001).above.id, 200);
  assert.equal(i.bounds(20000).below.id, 350);
  assert.equal(i.bounds(20000).above.id, 530);
  assert.equal(i.bounds(30000).above, null);
});

test('newest 32 blocks first, then longest gap with recent tie-breaks', () => {
  const i = new Index(new ArrayBuffer(0), [], 0);
  for (let slot = 46; slot >= 15; slot--) {
    assert.equal(i.next(4750),slot);
    i.learn((slot+1)*100, (slot+1)*1000);
  }
  for (const slot of [7,11,3,13,9,5,1]) {
    assert.equal(i.next(4750),slot);
    i.learn((slot+1)*100, (slot+1)*1000);
  }
  assert.equal(i.next(4800),47);
});

test('learned points persist across restarts, empty blocks do not stall updates', () => {
  const bytes = pack([[100,10],[400,40]]);
  const i = new Index(bytes, [], 1);
  const p = i.learn(198, 20000);
  assert.equal(i.learn(199, 22000),undefined);
  const restored = new Index(bytes,[p, {slot:2}],1);
  assert.equal(restored.bounds(11000).above.id,198);
  assert.equal(restored.next(499),null);
});

test('bundled index brackets the former b5000000 timeout locally', () => {
  const file = fs.readFileSync(new URL('../src/gel-times.bin', import.meta.url));
  const i = new Index(file.buffer.slice(file.byteOffset,file.byteOffset+file.byteLength));
  const t = Date.parse('2021-12-24T00:16:00Z');
  const {above,below} = i.bounds(t);
  assert.ok(below.t <= t && above.t > t);
  assert.ok(above.id - below.id <= 200);
  assert.ok(above.id > 6763000 && above.id < 6764000);
});

test('adjacent samples at +/-100 cover navigation on either side after restart', () => {
  const bytes = pack([[100,10],[547,55],[1000,100]]);
  const i = new Index(bytes, [], 0);
  assert.deepEqual(i.neighbors(547,1000), [447,647]);
  const learned = [i.learn(447,45000), i.learn(647,65000)];
  const restored = new Index(bytes,learned,0);
  assert.deepEqual(restored.neighbors(547,1000), []);
  for (const t of [50000,60000]) {
    const {below,above} = restored.bounds(t);
    assert.equal(above.id - below.id,100);
  }
});

test('offline fallback steps by 1000 IDs down to the newest shared point', () => {
  const bytes = pack([[5400,54]]);
  const i = new Index(bytes, [], 0);
  const learned = i.learn(9000, 90);
  const restored = new Index(bytes, [learned], 0);
  assert.equal(restored.baseTopId, 5400);
  assert.equal(restored.nextFallback(9600), 8000); // 9000 already learned
  restored.learn(8000, 80);
  assert.equal(restored.learn(8000, 80), undefined);
  assert.equal(restored.nextFallback(9600), 7000);
  restored.learn(6000, 60);
  assert.equal(restored.nextFallback(9600), 7000);
  assert.equal(restored.nextFallback(5400), null);
  restored.learn(5000, 50);
  assert.equal(restored.nextFallback(9600), 7000); // never below the shared table
});

test('skip unavailable IDs and blocks already covered by nearby posts', () => {
  const i = new Index(pack([[51,5],[284,28],[330,33],[713,71]]));
  assert.deepEqual(i.neighbors(51,713), [151]);
  assert.deepEqual(i.neighbors(284,713), [184]);
  assert.deepEqual(i.neighbors(713,713), [613]);
  assert.deepEqual(i.neighbors(undefined,713), []);
  // Fill an old gap without duplicating an existing historical block.
  assert.equal(i.learn(283,27000),undefined);
  const p = i.learn(184,18000);
  assert.equal(p.id,184);
  assert.deepEqual(i.neighbors(284,713), []);
});
