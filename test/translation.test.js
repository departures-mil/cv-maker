'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const code = name => fs.readFileSync(path.join(__dirname, '../src', name), 'utf8');

async function fixture() {
  const calls = [];
  const cvs = [{ id: 'src', name: 'Synthetic', lang: 'en', updatedAt: 1, customFields: [],
    personal: { jobTitle: { value: 'A' }, address: { value: 'B' }, nationality: { value: 'C' }, gender: { value: 'D' } }, sections: [] }];
  const settings = { ai: { provider: 'openai', model: 'selected', key: 'fixture' }, 'ai.local': { on: true, model: 'local-selected' } };
  const state = { cvs, cur: cvs[0], settings: { uiLang: 'en' } };
  const controls = [];
  const env = { AbortController, AbortSignal, navigator: { onLine: true }, S: state,
    FC: { storage: { get: k => settings[k] } }, AV: { glossaryTranslate: () => null, isAviationCv: () => false },
    clone: structuredClone, uid: () => 'copy', saveLocked: false, persistCvs() {}, switchCv: id => { state.cur = cvs.find(c => c.id === id); },
    t: k => k, document: { querySelectorAll: () => [] }, renderEditor() {}, renderPreview() {}, dataDoc: () => ({ cvs }),
    api: { saveCvs: async () => true }, h: (tag, attrs) => { const el = { tag, ...attrs }; controls.push(el); return el; } };
  env.window = env;
  const models = [{ via: 'cloud', provider: 'translation.example', service: 'Synthetic remote', model: 'DeepSeek-V4.1-Flash-1214-UNCENSORED', id: 'remote', url: 'https://translation.example/v1/chat/completions' },
    { via: 'local', provider: '127.0.0.1:18234', service: 'Synthetic GGUF', model: 'qwen3.5-9b', id: 'local', url: 'http://127.0.0.1:18234/v1/chat/completions' }];
  env.URL = URL;
  env.crypto = require('node:crypto');
  env.api.translationModels = async () => models;
  const requests = new Map();
  env.api.cancelTranslation = token => requests.get(token)?.abort();
  env.api.translationSegment = async ({ id, prompt, token }) => {
    const local = id === 'local';
    const input = JSON.parse(prompt.split('\n').at(-1));
    const [key, value] = Object.entries(input)[0];
    calls.push([local ? 'local' : 'cloud', value]);
    const controller = new AbortController();
    requests.set(token, controller);
    try {
      const text = await env.reply(local, value, key, controller.signal);
      return { model: local ? 'actual-local' : 'actual-cloud', text };
    } finally { requests.delete(token); }
  };
  env.reply = async (_, value, key) => JSON.stringify({ [key]: 'translated-' + value });
  vm.createContext(env);
  vm.runInContext(code('ai.js'), env);
  await env.AIX.loadTranslationModels();
  vm.runInContext(code('pro.js') + '\nglobalThis.pro = Pro;', env);
  const consent = (checked) => {
    // Use the same checkbox handler as the translation panel.
    env.pro.banner(); const el = controls.filter(c => c.type === 'checkbox').at(-1);
    el.checked = checked; el.onchange();
  };
  return { env, cvs, settings, calls, consent, run: () => env.pro.translateTo(cvs[0], 'tr', cvs[1]) };
}

test('checkpoints survive incomplete output, correction, interrupted cloud and return on the next segment', async () => {
  const f = await fixture();
  const ok = f.env.reply;
  f.env.reply = (local, v, k) => v === 'B' ? '{}' : ok(local, v, k);
  await f.run();
  assert.equal(f.cvs[1].translation.state, 'incomplete');
  f.cvs[1].personal.jobTitle.value = 'My correction';
  f.consent(true);
  f.env.reply = (local, v, k) => {
    if (!local && v === 'C') throw new Error('network');
    return ok(local, v, k);
  };
  await f.run();
  assert.deepEqual(f.calls, [['local','A'], ['local','B'], ['cloud','B'], ['cloud','C'], ['local','C'], ['cloud','D']]);
  const job = f.cvs[1].translation;
  assert.equal(job.state, 'complete');
  assert.deepEqual(Object.values(job.records).map(r => r.source.model || r.source.provider), ['manual','actual-cloud','actual-local','actual-cloud']);
  assert.equal(f.cvs[1].personal.jobTitle.value, 'My correction');
  assert.equal(f.cvs.length, 2);
});

test('revocation drops in-flight cloud output, cancellation preserves local checkpoints and order', async () => {
  const f = await fixture();
  f.settings['translation.local'] = 'missing';
  await f.run();
  assert.equal(f.cvs[1].translation.state, 'unavailable');
  delete f.settings['translation.local'];
  f.consent(true);
  const ok = f.env.reply;
  f.env.reply = (local, v, k) => {
    if (!local) f.consent(false);
    if (local && v === 'B') {
      const banner = [];
      const h = f.env.h;
      f.env.h = (tag, attrs, ...args) => { if (args.includes('cancel')) banner.push(attrs); return h(tag, attrs); };
      f.env.pro.banner(); banner[0].onclick();
    }
    return ok(local, v, k);
  };
  await f.run();
  assert.deepEqual(f.calls, [['cloud','A'], ['local','A'], ['local','B']]);
  assert.equal(f.cvs[1].translation.state, 'paused');
  assert.equal(Object.keys(f.cvs[1].translation.records).length, 1);
  f.env.reply = ok;
  await f.run();
  assert.deepEqual(f.calls.slice(3), [['local','B'], ['local','C'], ['local','D']]);
  assert.equal(f.cvs[1].translation.state, 'complete');
});

test('glossary source and timeout fallback use one record per field', async () => {
  const f = await fixture();
  f.env.AV.glossaryTranslate = v => v === 'A' ? 'approved A' : null;
  const ok = f.env.reply;
  f.env.reply = (local, v, k, signal) => !local && v === 'B'
    ? new Promise((resolve, reject) => { const timer = setTimeout(resolve, 500); signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }); })
    : ok(local, v, k);
  const sources = [];
  const signal = new AbortController().signal;
  const result = await f.env.AIX.translateSegments(f.cvs[0], 'en', 'tr', false, {
    saved: () => false, allowed: () => true, signal, permissionSignal: () => signal, timeout: 30,
    commit: (key, input, output, source) => sources.push(source.provider), progress() {},
  });
  assert.deepEqual(sources, ['glossary', '127.0.0.1:18234', 'translation.example', 'translation.example']);
  assert.equal(result, 'complete');
});

test('explicit offline mode uses the selected local model even with a valid online grant', async () => {
  const f = await fixture();
  f.settings['translation.offline'] = true;
  f.settings['translation.local'] = 'local';
  const cv = { personal: { jobTitle: { value: 'Volunteer language tutor' } }, sections: [] };
  const signal = new AbortController().signal;
  const state = await f.env.AIX.translateSegments(cv, 'en', 'tr', false, {
    saved: () => false, allowed: () => true, permissionSignal: () => signal, signal, progress() {}, commit() {},
  });
  assert.equal(state, 'complete');
  assert.deepEqual(f.calls, [['local', 'Volunteer language tutor']]);
});

test('Windows customendpoint catalog and transport use only selected model URL and scoped app credentials', async t => {
  const os = require('node:os');
  const { EventEmitter } = require('node:events');
  const { readModels, registerTranslation } = require('../lib/translation');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cv-language-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'Code/User');
  fs.mkdirSync(dir, { recursive: true });
  const url = 'https://translation.example/synthetic/chat/completions';
  const group = { vendor: 'customendpoint', name: 'Practice', apiKey: '${secret:fixture}', models: [
    { id: 'practice', url }, { id: 'practice2', url }, { id: 'bad', url: 'http://example.com/plain' },
  ] };
  const file = path.join(dir, 'chatLanguageModels.json');
  const config = '// synthetic language practice\n' + JSON.stringify([group]);
  fs.writeFileSync(file, config);
  const models = readModels(root);
  assert.equal(models.length, 2);
  assert.ok(!JSON.stringify(models).includes('secret:fixture'));
  const handlers = {};
  const sender = Object.assign(new EventEmitter(), { mainFrame: {} });
  const event = { sender, senderFrame: sender.mainFrame };
  registerTranslation({ handle: (k,v) => handlers[k] = v, on: (k,v) => handlers[k] = v },
    { getPath: () => root }, { isEncryptionAvailable: () => true, encryptString: v => Buffer.from(v), decryptString: v => v.toString() },
    () => ({ webContents: sender }));
  handlers['translation:key'](event, { id: models[0].id, account: 'student', key: 'synthetic-token' });
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (endpoint, options) => {
    requests.push({ endpoint, options });
    return { ok: true, json: async () => ({ model: 'actual-practice', choices: [
      { finish_reason: 'stop', message: { content: '{"role":"Dil öğrencisi"}' } }] }) };
  });
  for (const account of ['student', 'other']) {
    const answer = await handlers['translation:segment'](event, { id: models[1].id, token: account,
      account, system: 'Translate into Turkish', prompt: '{"role":"Language student"}' });
    assert.equal(answer.model, 'actual-practice');
  }
  assert.equal(requests[0].endpoint, url);
  assert.equal(requests[0].options.redirect, 'error');
  assert.equal(JSON.parse(requests[0].options.body).model, 'practice2');
  assert.equal(requests[0].options.headers.Authorization, 'Bearer synthetic-token');
  assert.equal(requests[1].options.headers.Authorization, undefined);
  assert.equal(fs.readFileSync(file, 'utf8'), config);
});

test('a reopened renderer resumes the saved revision with fresh permissions and original input order', async () => {
  const before = await fixture();
  const writes = [];
  before.env.api.saveCvs = async data => writes.push(JSON.stringify(data.cvs));
  await before.run();
  const stored = writes.map(JSON.parse).find(rows => Object.keys(rows[1].translation.records).length === 1);
  stored[1].personal.jobTitle.value = 'corrected';
  stored[0].personal.address.value = 'updated after start';
  stored[0].updatedAt++;
  const after = await fixture();
  after.cvs.splice(0, after.cvs.length, ...stored);
  await after.env.pro.resumeTranslation();
  assert.deepEqual(after.calls, [['local','B'],['local','C'],['local','D']]);
  assert.equal(after.cvs[1].personal.jobTitle.value,'corrected');
  assert.equal(after.cvs[1].translation.state,'complete');
});
