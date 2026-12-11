import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { bookmarkKey, categoryOptions, normalizeBookmark } from '../extension/core.mjs';

async function createPopup({ saved = null, stored, lookup } = {}) {
  const html = readFileSync(new URL('../extension/popup.html', import.meta.url), 'utf8');
  const elements = new Map([...html.matchAll(/id="([^"]+)"/g)].map(([, id]) => [id, {
    value: '', textContent: '', dataset: {}, hidden: false, disabled: false, checked: false, open: false,
    classList: { toggle() {} }, listeners: {},
    addEventListener(type, handler) { this.listeners[type] = handler; },
    replaceChildren(...children) { this.children = children; },
  }]));
  const session = stored ? { 'draft:1': stored } : {};
  const requests = [];
  const context = vm.createContext({
    URL, console, bookmarkKey, categoryOptions, normalizeBookmark,
    document: { getElementById: id => elements.get(id) }, window: { addEventListener() {} },
    Option: class { constructor(text, value) { this.text = text; this.value = value; } },
    setInterval() { return 1; }, clearInterval() {}, setTimeout() { return 1; }, clearTimeout() {},
    chrome: {
      tabs: { query: async () => [{ id: 1 }], get: async () => ({ url: 'https://example.org/', title: '示例页面' }) },
      commands: { getAll: async () => [] },
      runtime: { sendMessage: async message => {
        requests.push(message);
        if (message.type === 'categories') return { ok: true, data: [{ id: 3, catelog: '工具', parent_id: 0 }] };
        if (message.type === 'lookup') return lookup ? lookup(message.url) : { ok: true, data: saved };
        if (message.type === 'remove') {
          assert.equal(message.bookmark.id, saved.id);
          saved = null;
        }
        if (message.type === 'bookmark') saved = { id: 7, category: '工具', ...message.bookmark };
        session.job = { state: 'done', operation: message.type, result: { ok: true }, bookmarkUrl: message.bookmark?.url };
        return { ok: true };
      } },
      storage: {
        session: { get: async key => key ? { [key]: session[key] } : session,
          set: async data => Object.assign(session, data), remove: async () => {} },
        local: { get: async () => ({ lastCategory: '3' }) }, onChanged: { addListener() {} },
      },
    },
  });
  const script = readFileSync(new URL('../extension/popup.js', import.meta.url), 'utf8')
    .replace(/^import .*;\r?\n/, '')
    .replace('init().catch(', 'globalThis.ready = init().catch(');
  vm.runInContext(script, context);
  await context.ready;
  return { elements, session, requests, run: code => vm.runInContext(code, context) };
}

test('popup detects saved URL on open and one-click delete changes it back to unsaved', async () => {
  const popup = await createPopup({ saved: { id: 7, url: 'https://example.org', category: '工具' } });
  const get = id => popup.elements.get(id);
  assert.equal(get('status-title').textContent, '该网址已收藏');
  assert.equal(get('remove').hidden, false);
  assert.equal(get('save').disabled, true);
  assert.equal(get('desc').value, '');
  await popup.run("perform('remove')");
  assert.equal(get('status-title').textContent, '尚未收藏');
  assert.equal(get('remove').hidden, true);
  assert.equal(get('save').disabled, false);
  assert.match(get('notice').textContent, /已从导航站删除/);
  assert.equal(popup.requests.filter(item => item.type === 'remove').length, 1);
  await popup.run("perform('bookmark')");
  assert.equal(popup.requests.find(item => item.type === 'bookmark').bookmark.desc, '');
  assert.equal(get('status-title').textContent, '该网址已收藏');
});

test('popup clears old automatically extracted descriptions and preserves new manual notes', async () => {
  const old = await createPopup({ stored: { name: 'old', url: 'https://example.org', desc: '旧自动描述' } });
  assert.equal(old.elements.get('desc').value, '');
  assert.equal(old.elements.get('description-details').open, false);
  const current = await createPopup({ stored: { version: 2, name: 'note', url: 'https://example.org', desc: '手写备注' } });
  assert.equal(current.elements.get('desc').value, '手写备注');
  assert.equal(current.elements.get('description-details').open, true);
});

test('popup does not label a failed lookup as unsaved or offer deletion', async () => {
  const popup = await createPopup({ lookup: () => ({ ok: false, message: '网络暂不可用' }) });
  assert.equal(popup.elements.get('status-title').textContent, '暂未确认收藏状态');
  assert.equal(popup.elements.get('status-detail').textContent, '网络暂不可用');
  assert.equal(popup.elements.get('remove').hidden, true);
  assert.equal(popup.elements.get('save').disabled, true);
});

test('popup refreshes collection status after backup interrupts a lookup', async () => {
  const popup = await createPopup();
  await popup.run("perform('backup')");
  assert.equal(popup.elements.get('status-title').textContent, '尚未收藏');
  assert.equal(popup.elements.get('save').disabled, false);
});

test('popup ignores stale lookup responses after the URL changes', async () => {
  const pending = new Map();
  let defer = false;
  const popup = await createPopup({ lookup: url => defer ? new Promise(resolve => pending.set(url, resolve)) : { ok: true, data: null } });
  defer = true;
  popup.elements.get('url').value = 'https://first.example';
  const first = popup.run('checkBookmark()');
  popup.elements.get('url').value = 'https://second.example';
  const second = popup.run('checkBookmark()');
  pending.get('https://second.example')({ ok: true, data: { id: 2, category: '正确分类' } });
  await second;
  pending.get('https://first.example')({ ok: true, data: { id: 1, category: '过期分类' } });
  await first;
  assert.match(popup.elements.get('status-detail').textContent, /正确分类/);
  assert.doesNotMatch(popup.elements.get('status-detail').textContent, /过期分类/);
});
