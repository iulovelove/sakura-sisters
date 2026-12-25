(async () => {
  const $ = id => document.getElementById(id);
  const saved = await api.storage.local.get(['password', 'lastSister']);
  if (saved.password) $('password').value = saved.password;
  const choices = [...$('sister').querySelectorAll('input')];
  const savedChoice = choices.find(item => item.value === saved.lastSister);
  if (savedChoice) savedChoice.checked = true;

  $('go').onclick = async () => {
    const sister = choices.find(item => item.checked).value;
    const password = $('password').value.trim();
    const msg = $('msg');
    msg.className = ''; msg.textContent = '';
    if (!password) { msg.className = 'err'; msg.textContent = '请先填写樱璃小筑的登录密码'; return; }
    $('go').disabled = true; $('go').textContent = '导入中…';
    try {
      await api.storage.local.set({ password, lastSister: sister });
      // Respect Firefox containers: use the active tab's cookie store.
      let storeId;
      try {
        const [tab] = await api.tabs.query({ active: true, currentWindow: true });
        storeId = tab?.cookieStoreId;
      } catch {}
      const data = await YingliImport.importSister(sister, storeId);
      msg.className = data.ok ? 'ok' : 'err';
      msg.textContent = data.ok
        ? `✅ ${data.name} 导入成功，状态正常${data.quota ? '，额度 ' + (data.quota.planLabel || '') + ' ' + (data.quota.value || '') : ''}。以后浏览器开着时每天自动刷新。`
        : `⚠️ ${data.name} 的 Cookie 已保存，但验证未通过：${data.error || data.status}。请确认当前浏览器登录的是 ${data.name} 的账号。`;
    } catch (e) {
      msg.className = 'err';
      msg.textContent = '❌ ' + e.message;
    } finally {
      $('go').disabled = false; $('go').textContent = '一键导入';
    }
  };
})();
