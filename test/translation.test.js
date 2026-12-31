'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const code = name => fs.readFileSync(path.join(__dirname, '../src', name), 'utf8');

function fixture() {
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
  env.fetch = async (url, opts) => {
    const local = url.includes('127.0.0.1');
    const messages = JSON.parse(opts.body).messages;
    const input = JSON.parse(messages.at(-1).content.split('\n').at(-1));
    const [key, value] = Object.entries(input)[0];
    calls.push([local ? 'local' : 'cloud', value]);
    const answer = await env.reply(local, value, key, opts.signal);
    return { ok: true, json: async () => local ? { model: 'actual-local', message: { content: answer } } :
      { model: 'actual-cloud', choices: [{ message: { content: answer } }] } };
  };
  env.reply = async (_, value, key) => JSON.stringify({ [key]: 'translated-' + value });
  vm.createContext(env);
  vm.runInContext(code('ai.js'), env);
  vm.runInContext(code('pro.js') + '\nglobalThis.pro = Pro;', env);
  const consent = (checked) => {
    // Use the same checkbox handler as the translation panel.
    env.pro.banner(); const el = controls.filter(c => c.type === 'checkbox').at(-1);
    el.checked = checked; el.onchange();
  };
  return { env, cvs, settings, calls, consent, run: () => env.pro.translateTo(cvs[0], 'tr', cvs[1]) };
}

test('checkpoints survive incomplete output, correction, interrupted cloud and return on the next segment', async () => {
  const f = fixture();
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
  const f = fixture();
  f.settings['ai.local'].on = false;
  await f.run();
  assert.equal(f.cvs[1].translation.state, 'unavailable');
  f.settings['ai.local'].on = true;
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
  const f = fixture();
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
  assert.deepEqual(sources, ['glossary', 'ollama', 'openai', 'openai']);
  assert.equal(result, 'complete');
});
