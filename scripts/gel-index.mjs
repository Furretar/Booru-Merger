// Pack two-column ID / Unix-seconds metadata, or extend an existing index via DAPI.
// Each 100-ID slot holds a uint32 timestamp and an offset 1..100 (zero = absent).
import fs from 'node:fs';
import { createInterface } from 'node:readline';
import { setTimeout as wait } from 'node:timers/promises';

const path = new URL('../src/gel-times.bin', import.meta.url);
const tmp = new URL('../src/gel-times.bin.tmp', import.meta.url);
const [action, arg] = process.argv.slice(2);
let data = fs.existsSync(path) ? fs.readFileSync(path) : Buffer.alloc(0);
let used = data.length;
function slot(id) { return Math.floor((id - 1) / 100) * 5; }
function put(id, seconds) {
  if (!Number.isInteger(id) || id < 1 || id > 1e8 || !Number.isInteger(seconds) ||
      seconds < 1.1e9 || seconds > Date.now()/1000 + 86400) throw Error('Invalid anchor');
  const i = slot(id);
  used = Math.max(used, i + 5);
  if (used > data.length) data = Buffer.concat([data, Buffer.alloc(Math.max(65536, used - data.length))]);
  data.writeUInt32LE(seconds, i);
  data[i + 4] = (id - 1) % 100 + 1;
}
function save() {
  fs.writeFileSync(tmp, data.subarray(0, used));
  fs.renameSync(tmp, path);
}
if (action === 'import' && arg) {
  const lines = createInterface({ input: fs.createReadStream(arg) });
  for await (const line of lines) {
    const [id, seconds] = line.trim().split(/\s+/).map(Number);
    if (data[slot(id)+4] !== (id-1)%100+1) put(id, seconds);
  }
  save();
} else if (action === 'update') {
  const step = Number(arg || 100);
  if (!Number.isSafeInteger(step) || step < 100 || step % 100) throw Error('Use a multiple of 100');
  const {gelUserId, gelApiKey} = JSON.parse(fs.readFileSync(new URL('../config.local.json', import.meta.url)));
  if (!gelApiKey || !gelUserId) throw Error('Missing local Gelbooru credentials');
  let requests = 0, last = 0, lastSave = 0;
  async function fetchOne(id) {
    const q = new URLSearchParams({page:'dapi', s:'post', q:'index', json:'1', limit:1,
      user_id:gelUserId, api_key:gelApiKey});
    if (id) q.set('id', id);
    await wait(Math.max(0, last + 500 - Date.now()));
    last = Date.now();
    requests++;
    const res = await fetch('https://gelbooru.com/index.php?' + q, {signal:AbortSignal.timeout(15000)})
      .catch(() => { throw Error('Network error. Rerun to resume.'); });
    if (!res.ok) throw Error('HTTP ' + res.status + '. Paused. Rerun later to resume.');
    const j = await res.json().catch(() => { throw Error('Invalid API response'); });
    const p = j.post?.[0];
    if (!p && id && Number(j['@attributes']?.count) === 0) return;
    if (!p || (id && +p.id !== id)) throw Error('Unexpected API result');
    put(+p.id, Date.parse(p.created_at)/1000);
    return +p.id;
  }
  try {
    const top = await fetchOne();
    const todo = [];
    for (let id = Math.floor(top / step)*step; id>0; id-=step) {
      if (!data[slot(id)+4]) todo.push(id);
    }
    console.log({top,step,missing:todo.length});
    for (const id of todo) {
      // A deleted boundary post need not be visible. Try a nearby one in the same block.
      for (const delta of [0,1,2]) if (await fetchOne(id-delta)) break;
      if (requests - lastSave >= 50) { save(); lastSave = requests; console.log({requests,id}); }
    }
  } finally { save(); console.log({requests}); }
} else {
  throw Error('Usage: node scripts/gel-index.mjs import anchors.tsv | update [stride in IDs]');
}
