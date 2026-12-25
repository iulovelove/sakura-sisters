// 樱璃小筑一键导入 — shared logic for popup + daily auto-refresh.
// Works in Firefox (browser.*) and Chrome (chrome.*).
const api = globalThis.browser || globalThis.chrome;
const SITE = 'https://sisters.sssuper.xyz';
const SISTERS = { takagi: 'Takagi', moli: '墨璃', xiaolin: '小凛' };

async function readMuseCookies(storeId) {
  const opts = { domain: 'muse.ai' };
  if (storeId) opts.storeId = storeId;
  const all = await api.cookies.getAll(opts);
  return (all || [])
    .filter(c => c.domain === 'muse.ai' || c.domain.endsWith('.muse.ai'))
    .map(c => ({ name: c.name, value: c.value }));
}

async function importSister(sisterId, storeId) {
  const { password } = await api.storage.local.get('password');
  if (!password) throw new Error('请先在扩展里填写樱璃小筑的登录密码');
  const cookies = await readMuseCookies(storeId);
  if (!cookies.length) throw new Error('当前浏览器/容器里没有 muse.ai 的 Cookie，请先登录 muse.ai');
  const res = await fetch(SITE + '/api/extension/import', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password, sister: sisterId, cookies }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || ('导入失败（' + res.status + '）'));
  const { imported = {} } = await api.storage.local.get('imported');
  imported[sisterId] = { storeId: storeId || null, at: new Date().toISOString() };
  await api.storage.local.set({ imported });
  return data;
}

// Daily auto-refresh for sisters imported before. Honest limit: this only
// runs while the browser is open (alarms don't wake a closed browser).
async function refreshAll() {
  const { imported = {}, password } = await api.storage.local.get(['imported', 'password']);
  if (!password) return;
  for (const [sisterId, info] of Object.entries(imported)) {
    try {
      const cookies = await readMuseCookies(info?.storeId || undefined);
      if (cookies.length) await importSister(sisterId, info?.storeId || undefined);
    } catch { /* keep old cookie on server; retry tomorrow */ }
  }
}

if (api.alarms) {
  api.alarms.create('yingli-daily-refresh', { periodInMinutes: 24 * 60, delayInMinutes: 5 });
  api.alarms.onAlarm.addListener(a => { if (a.name === 'yingli-daily-refresh') refreshAll(); });
}
globalThis.YingliImport = { importSister, refreshAll, SISTERS, SITE };
