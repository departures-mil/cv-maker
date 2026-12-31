'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { parse } = require('jsonc-parser');

function readModels(appData) {
  try {
    const file = path.join(appData, 'Code', 'User', 'chatLanguageModels.json');
    const errors = [];
    const groups = parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''), errors, { allowTrailingComma: true });
    if (errors.length || !Array.isArray(groups)) return [];
    const models = [];
    for (const group of groups) {
      if (group?.vendor !== 'customendpoint' || !Array.isArray(group.models)) continue;
      for (const entry of group.models) {
        if (!entry || typeof entry.id !== 'string' || !entry.id.trim()) continue;
        let url;
        try { url = new URL(entry.url); } catch { continue; }
        if (url.username || url.password || url.search || url.hash) continue;
        const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
        if (!(url.protocol === 'https:' || (local && url.protocol === 'http:'))) continue;
        const provider = url.host;
        const service = typeof group.name === 'string' ? group.name : provider;
        const id = JSON.stringify([service, entry.id, url.href]);
        models.push({ id, model: entry.id, url: url.href, provider, service, via: local ? 'local' : 'cloud' });
      }
    }
    return models;
  } catch { return []; }
}

function registerTranslation(ipcMain, app, safeStorage, getWindow) {
  const requests = new Map();
  const models = () => readModels(app.getPath('appData'));
  const resolve = id => {
    const model = models().find(item => item.id === id);
    if (!model) throw new Error('MODEL_UNAVAILABLE');
    return model;
  };
  function keyFile(model, account) {
    const identity = JSON.stringify([model.service, new URL(model.url).origin, account]);
    return path.join(app.getPath('userData'), 'translation-keys', crypto.createHash('sha256').update(identity).digest('hex'));
  }
  function trusted(event) {
    const contents = getWindow()?.webContents;
    if (!contents || event.sender !== contents || event.senderFrame !== contents.mainFrame) throw new Error('UNAVAILABLE');
  }
  ipcMain.handle('translation:models', e => { trusted(e); return models(); });
  ipcMain.handle('translation:key', (e, { id, account, key }) => {
    trusted(e);
    const model = resolve(id);
    if (model.via !== 'cloud' || !safeStorage.isEncryptionAvailable()) throw new Error('KEY_STORAGE_UNAVAILABLE');
    const file = keyFile(model, account);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file + '.tmp', safeStorage.encryptString(key));
    fs.renameSync(file + '.tmp', file);
  });
  ipcMain.on('translation:cancel', (e, token) => { trusted(e); requests.get(token)?.abort(); });
  ipcMain.handle('translation:segment', async (e, { id, token, account, prompt, system }) => {
    trusted(e);
    const model = resolve(id);
    const controller = new AbortController();
    requests.set(token, controller);
    const stop = () => controller.abort();
    e.sender.once('destroyed', stop);
    try {
      const headers = { 'Content-Type': 'application/json' };
      if (model.via === 'cloud') {
        const file = keyFile(model, account);
        if (fs.existsSync(file)) headers.Authorization = 'Bearer ' + safeStorage.decryptString(fs.readFileSync(file));
      }
      const response = await fetch(model.url, { method: 'POST', redirect: 'error', headers,
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(model.via === 'local' ? 240000 : 60000)]),
        body: JSON.stringify({ model: model.model, stream: false, temperature: 0.2, max_tokens: 4000,
          ...(model.via === 'local' && model.model === 'qwen3.5-9b' ? { chat_template_kwargs: { enable_thinking: false } } : {}),
          messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }] }) });
      if (!response.ok) return { error: 'UNAVAILABLE' };
      const result = await response.json();
      const choice = result.choices?.[0];
      if (choice?.finish_reason !== 'stop' || typeof choice.message?.content !== 'string') return { error: 'INCOMPLETE' };
      return { text: choice.message.content, model: typeof result.model === 'string' && result.model || null };
    } catch { return { error: 'UNAVAILABLE' }; }
    finally { e.sender.removeListener('destroyed', stop); requests.delete(token); }
  });
}
module.exports = { readModels, registerTranslation };
