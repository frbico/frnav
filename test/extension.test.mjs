import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { SITE_ORIGIN, normalizeBookmark, categoryOptions, bookmarkKey, normalizeDeletion } from '../extension/core.mjs';
import { requestInSite } from '../extension/site-request.mjs';

const validBookmark = { name: '  示例  ', url: 'https://example.org', desc: '', catelogId: '3', is_private: true };

test('extension bookmark payload preserves privacy through popup and worker validation', () => {
  const payload = normalizeBookmark(validBookmark);
  assert.equal(payload.name, '示例');
  assert.equal(payload.url, 'https://example.org/');
  assert.equal(payload.catelogId, 3);
  assert.equal(payload.is_private, 1);
  assert.deepEqual(normalizeBookmark(payload), payload);
  assert.equal(normalizeBookmark({ ...validBookmark, is_private: false }).is_private, 0);
  for (const url of ['javascript:alert(1)', 'file:///a', 'chrome://settings', 'https://user:secret@example.org', 'bad']) {
    assert.throws(() => normalizeBookmark({ ...validBookmark, url }));
  }
  assert.throws(() => normalizeBookmark({ ...validBookmark, name: 'a'.repeat(121) }));
  assert.throws(() => normalizeBookmark({ ...validBookmark, catelogId: 'bad' }));
  assert.throws(() => normalizeBookmark({ ...validBookmark, desc: 'a'.repeat(1001) }));
});

test('extension category paths inherit privacy and fail closed for broken trees', () => {
  const options = categoryOptions([
    { id: 1, catelog: '私密', is_private: 1, parent_id: null },
    { id: 2, catelog: '工作', parent_id: 1 },
    { id: 3, catelog: '公开', parent_id: 0 },
    { id: 4, catelog: '孤儿', parent_id: 99 },
    { id: 5, catelog: '循环', parent_id: 6 },
    { id: 6, catelog: '循环2', parent_id: 5 },
  ]);
  assert.equal(options.find(item => item.id === '2').label, '私密 / 工作');
  for (const id of ['1', '2', '4', '5', '6']) assert.equal(options.find(item => item.id === id).isPrivate, true);
  assert.equal(options.find(item => item.id === '3').isPrivate, false);
});

function setupSite(t, handler) {
  const originals = { fetch: globalThis.fetch, location: globalThis.location, DOMParser: globalThis.DOMParser };
  globalThis.location = { origin: SITE_ORIGIN };
  // 只模拟 DOMParser 的元标签提取；浏览器负责实际的 HTML 解析。
  globalThis.DOMParser = class {
    parseFromString(html) {
      return { querySelector: () => html.includes('csrf-token') ? { content: 'test-csrf' } : null };
    }
  };
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });
    return handler(url, options, calls.length);
  };
  t.after(() => Object.assign(globalThis, originals));
  return calls;
}

const adminHtml = () => new Response('<meta name="csrf-token" content="test-csrf">');
const json = (data, status = 200) => new Response(JSON.stringify(data), { status });

test('URL matching preserves query and fragment while accepting legacy trailing slashes', () => {
  assert.equal(bookmarkKey('https://EXAMPLE.org:443/path/'), bookmarkKey('https://example.org/path'));
  assert.equal(bookmarkKey('https://example.org/'), bookmarkKey('https://example.org'));
  assert.notEqual(bookmarkKey('https://example.org/a?q=1'), bookmarkKey('https://example.org/a?q=2'));
  assert.notEqual(bookmarkKey('http://example.org/a'), bookmarkKey('https://example.org/a'));
  assert.notEqual(bookmarkKey('https://example.org/a#one'), bookmarkKey('https://example.org/a#two'));
  for (const id of [0, -1, '1/other', NaN, 1.5]) assert.throws(() => normalizeDeletion({ id, url: validBookmark.url }));
  assert.deepEqual(normalizeDeletion({ id: '3', url: validBookmark.url }), { id: 3, url: 'https://example.org/' });
});

test('lookup finds existing private bookmarks and returns only the matched record', async t => {
  const calls = setupSite(t, url => url.endsWith('/admin') ? adminHtml() : json({ code: 200, total: 2, data: [
    { id: 1, url: 'https://other.example', name: 'Other' },
    { id: 2, url: 'https://example.org/path/', name: 'Saved', catelog_name: '私密', is_private: 1, desc: 'secret' },
  ] }));
  const result = await requestInSite(SITE_ORIGIN, 'lookup', { url: 'https://example.org/path' });
  assert.deepEqual(result, { ok: true, data: { id: 2, url: 'https://example.org/path/', name: 'Saved', category: '私密' } });
  assert.equal(calls[1].options.credentials, 'same-origin');
  assert.equal(calls.length, 2);
});

test('lookup scans additional pages, distinguishes missing URL and rejects incomplete data', async t => {
  let malformed = false;
  setupSite(t, url => {
    if (url.endsWith('/admin')) return adminHtml();
    if (malformed) return json({ code: 200, total: 10001, data: [] });
    if (url.includes('page=1&')) return json({ code: 200, total: 10001, data: [{ id: 1, url: 'https://other.example' }] });
    return json({ code: 200, total: 10001, data: [{ id: 8, url: 'https://example.org/' }] });
  });
  assert.equal((await requestInSite(SITE_ORIGIN, 'lookup', { url: 'https://example.org' })).data.id, 8);
  assert.equal((await requestInSite(SITE_ORIGIN, 'lookup', { url: 'https://example.org/?a=1' })).data, null);
  malformed = true;
  assert.equal((await requestInSite(SITE_ORIGIN, 'lookup', { url: validBookmark.url })).ok, false);
});

test('delete revalidates the ID and URL then uses existing DELETE endpoint with CSRF', async t => {
  const calls = setupSite(t, (url, options) => {
    if (url.endsWith('/admin')) return adminHtml();
    if (options.method === 'DELETE') return json({ code: 200 });
    return json({ code: 200, data: { id: 7, url: 'https://example.org/path/' } });
  });
  assert.equal((await requestInSite(SITE_ORIGIN, 'remove', { id: 7, url: 'https://example.org/path' })).ok, true);
  assert.equal(calls.length, 3);
  assert.equal(calls[1].url, `${SITE_ORIGIN}/api/config/7`);
  assert.equal(calls[1].options.method, undefined);
  assert.equal(calls[2].url, `${SITE_ORIGIN}/api/config/7`);
  assert.equal(calls[2].options.method, 'DELETE');
  assert.equal(calls[2].options.headers['X-CSRF-Token'], 'test-csrf');
  assert.equal(calls[2].options.credentials, 'same-origin');
});

test('delete fails closed for stale URLs and unsafe IDs and tolerates already removed bookmarks', async t => {
  let missing = false;
  const calls = setupSite(t, url => url.endsWith('/admin') ? adminHtml() : missing
    ? json({ code: 404 }, 404) : json({ code: 200, data: { id: 7, url: 'https://another.example/' } }));
  assert.equal((await requestInSite(SITE_ORIGIN, 'remove', { id: 7, url: validBookmark.url })).code, 'STALE_BOOKMARK');
  assert.equal((await requestInSite(SITE_ORIGIN, 'remove', { id: '../backup', url: validBookmark.url })).ok, false);
  missing = true;
  assert.equal((await requestInSite(SITE_ORIGIN, 'remove', { id: 7, url: validBookmark.url })).ok, true);
  assert.ok(calls.every(call => call.options.method !== 'DELETE'));
});

test('lost delete response is uncertain and is never retried', async t => {
  const calls = setupSite(t, (url, options) => {
    if (url.endsWith('/admin')) return adminHtml();
    if (options.method === 'DELETE') throw new Error('connection lost');
    return json({ code: 200, data: { id: 7, url: validBookmark.url } });
  });
  assert.equal((await requestInSite(SITE_ORIGIN, 'remove', { id: 7, url: validBookmark.url })).code, 'UNCERTAIN');
  assert.equal(calls.filter(call => call.options.method === 'DELETE').length, 1);
});

test('site request validates live session and sends cookie + CSRF to existing bookmark route', async t => {
  const payload = normalizeBookmark(validBookmark);
  const calls = setupSite(t, (url, options, count) => count === 1 ? adminHtml() : json({ code: 201 }, 201));
  assert.deepEqual(await requestInSite(SITE_ORIGIN, 'bookmark', payload), { ok: true, data: null });
  assert.equal(calls[0].url, `${SITE_ORIGIN}/admin`);
  assert.equal(calls[1].url, `${SITE_ORIGIN}/api/config`);
  assert.equal(calls[1].options.method, 'POST');
  assert.equal(calls[1].options.credentials, 'same-origin');
  assert.equal(calls[1].options.headers['X-CSRF-Token'], 'test-csrf');
  assert.equal(calls[1].options.redirect, 'error');
  assert.deepEqual(JSON.parse(calls[1].options.body), payload);
});

test('backup uses saved server configuration without reading or overwriting backup credentials', async t => {
  const calls = setupSite(t, (url, options, count) => count === 1 ? adminHtml()
    : json({ code: 200, data: { filename: 'backup.json', siteCount: 9, categoryCount: 2 } }));
  const result = await requestInSite(SITE_ORIGIN, 'backup');
  assert.equal(result.data.siteCount, 9);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, `${SITE_ORIGIN}/api/backup/webdav`);
  assert.equal(calls[1].options.method, 'POST');
  assert.equal(calls[1].options.body, undefined);
});

test('expired login never dispatches a write, missing CSRF fails closed', async t => {
  const calls = setupSite(t, () => new Response('<form>login</form>'));
  const result = await requestInSite(SITE_ORIGIN, 'backup');
  assert.equal(result.code, 'AUTH_REQUIRED');
  assert.equal(calls.length, 1);
});

test('redirected login is reported as authentication required', async t => {
  const calls = setupSite(t, (url, options) => {
    if (options.redirect === 'error') throw new TypeError('redirect');
    return { url: `${SITE_ORIGIN}/admin/login` };
  });
  assert.equal((await requestInSite(SITE_ORIGIN, 'bookmark', validBookmark)).code, 'AUTH_REQUIRED');
  assert.equal(calls.length, 2);
  assert.ok(calls.every(call => !call.options.method));
});

test('origin and operation restrictions prevent arbitrary requests', async t => {
  const calls = setupSite(t, () => { throw new Error('unexpected fetch'); });
  assert.equal((await requestInSite(SITE_ORIGIN, 'logout')).ok, false);
  assert.equal((await requestInSite(SITE_ORIGIN, 'toString')).ok, false);
  globalThis.location.origin = 'https://other.example';
  assert.equal((await requestInSite(SITE_ORIGIN, 'backup')).ok, false);
  assert.equal(calls.length, 0);
});

test('duplicate URL, CSRF expiry, unconfigured backup and ambiguous writes have distinct results', async t => {
  let status = 409;
  let throwWrite = false;
  setupSite(t, (url) => {
    if (url.endsWith('/admin')) return adminHtml();
    if (throwWrite) throw new Error('network disconnected');
    return json({ code: status, message: 'WebDAV 未配置，请先填写服务器地址' }, status);
  });
  assert.equal((await requestInSite(SITE_ORIGIN, 'bookmark', validBookmark)).code, 'DUPLICATE');
  status = 403;
  assert.equal((await requestInSite(SITE_ORIGIN, 'backup')).code, 'AUTH_REQUIRED');
  status = 400;
  assert.match((await requestInSite(SITE_ORIGIN, 'backup')).message, /WebDAV 未配置/);
  throwWrite = true;
  assert.equal((await requestInSite(SITE_ORIGIN, 'backup')).code, 'UNCERTAIN');
});

test('extension does not accept partial or malformed categories', async t => {
  let data = { data: [{ id: 1 }], total: 2 };
  setupSite(t, url => url.endsWith('/admin') ? adminHtml() : json({ code: 200, ...data }));
  assert.equal((await requestInSite(SITE_ORIGIN, 'categories')).ok, false);
  data = { data: {}, total: 0 };
  assert.equal((await requestInSite(SITE_ORIGIN, 'categories')).ok, false);
  data = { data: [{ id: 1 }], total: 1 };
  assert.equal((await requestInSite(SITE_ORIGIN, 'categories')).ok, true);
});

test('worker serializes mutations, persists outcomes and restricts message senders', async t => {
  const originalChrome = globalThis.chrome;
  let listener;
  const session = {};
  const local = {};
  let complete;
  let block = true;
  let injections = 0;
  globalThis.chrome = {
    runtime: { id: 'test', getURL: path => `chrome-extension://test/${path}`, onMessage: { addListener: fn => { listener = fn; } } },
    tabs: { query: async () => [{ id: 1, url: `${SITE_ORIGIN}/admin` }],
      get: async () => ({ id: 1, status: 'complete' }) },
    scripting: { executeScript: async () => {
      injections++;
      if (block) await new Promise(resolve => { complete = resolve; });
      return [{ result: { ok: true, data: null } }];
    } },
    storage: {
      session: { get: async key => ({ [key]: session[key] }), set: async value => Object.assign(session, value), remove: async key => { delete session[key]; } },
      local: { set: async value => Object.assign(local, value) },
    },
  };
  t.after(() => { globalThis.chrome = originalChrome; });
  const { handleMessage } = await import('../extension/background.js');
  let replied = false;
  assert.equal(listener({ type: 'backup' }, { id: 'test', url: `${SITE_ORIGIN}/admin` }, () => { replied = true; }), false);
  assert.equal(listener({ type: 'backup' }, { id: 'other', url: 'chrome-extension://test/popup.html' }, () => {}), false);
  assert.equal(replied, false);
  const first = handleMessage({ type: 'bookmark', bookmark: validBookmark });
  while (!complete) await new Promise(resolve => setTimeout(resolve, 1));
  assert.equal(session.job.state, 'pending');
  assert.equal((await handleMessage({ type: 'backup' })).ok, false);
  complete();
  assert.equal((await first).ok, true);
  assert.equal(local.lastCategory, '3');
  assert.equal(session.job.state, 'done');
  assert.equal(injections, 1);
  session.job = { state: 'done', result: { code: 'UNCERTAIN' } };
  assert.equal((await handleMessage({ type: 'backup' })).ok, false);
  assert.equal((await handleMessage({ type: 'acknowledge' })).ok, true);
  block = false;
  assert.equal((await handleMessage({ type: 'backup' })).ok, true);
  assert.equal(injections, 2);
  assert.equal((await handleMessage({ type: 'anything' })).ok, false);
});

test('manifest has narrow permissions and all installable entry points exist', () => {
  const manifest = JSON.parse(readFileSync(new URL('../extension/manifest.json', import.meta.url)));
  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual(manifest.host_permissions, [`${SITE_ORIGIN}/*`]);
  assert.deepEqual(manifest.permissions, ['activeTab', 'scripting', 'storage']);
  assert.equal(manifest.externally_connectable, undefined);
  assert.equal(manifest.web_accessible_resources, undefined);
  for (const path of [manifest.background.service_worker, manifest.action.default_popup, ...Object.values(manifest.icons)]) {
    assert.ok(existsSync(new URL(`../extension/${path}`, import.meta.url)), `missing ${path}`);
  }
});
