'use strict';
/* global browser */
const DEFAULTS = { enabled: true, gelApiKey: '', gelUserId: '', botNames: 'danbooru', prefetchPages: 2,
  gelLimit: 100, maxGelBatches: 40, respectBlacklist: true, showStatus: true, updateIndex: true };
const $ = id => document.getElementById(id);
const out = v => { $('out').textContent = typeof v === 'string' ? v : JSON.stringify(v, fmt, 2); };
const fmt = (k, v) => (typeof v === 'number' && /median|p90|p99|max$|maxLag/.test(k) && Number.isFinite(v))
  ? `${(v / 3600e3).toFixed(2)} h` : v;

(async () => {
  const { settings } = await browser.storage.local.get('settings');
  const s = { ...DEFAULTS, ...(settings || {}) };
  for (const k of Object.keys(DEFAULTS)) {
    const el = $(k); if (!el) continue;
    if (el.type === 'checkbox') el.checked = !!s[k]; else el.value = s[k];
  }
})();

$('save').onclick = async () => {
  const { settings } = await browser.storage.local.get('settings');
  const s = { ...DEFAULTS, ...(settings || {}) };
  for (const k of Object.keys(DEFAULTS)) {
    const el = $(k); if (!el) continue;
    s[k] = el.type === 'checkbox' ? el.checked : el.type === 'number' ? +el.value : el.value.trim();
  }
  await browser.storage.local.set({ settings: s });
  out('Saved.');
};
$('test').onclick = async () => { out('Testing…'); out(await browser.runtime.sendMessage({ type: 'testGel' })); };
$('stats').onclick = async () => out(await browser.runtime.sendMessage({ type: 'stats' }));
$('clear').onclick = async () => { await browser.runtime.sendMessage({ type: 'clear' }); out('Cache cleared.'); };
$('resetLag').onclick = async () => { await browser.runtime.sendMessage({ type: 'resetLag' }); out('Lag stats reset.'); };
