import { categoryOptions, normalizeBookmark, bookmarkKey } from './core.mjs';

const $ = id => document.getElementById(id);
let categories = [];
let connected = false;
let loading = false;
let submitting = false;
let userPrivate = false;
let job;
let tabId;
let draftKey;
let draftTimer;
let match = null;
let checkedKey = '';
let checking = false;
let lookupGeneration = 0;
let lookupTimer;
let lookupError = '';

function notify(message, kind = 'info') {
  $('notice').textContent = message;
  $('notice').dataset.kind = kind;
  $('notice').hidden = !message;
}

async function send(type, extra = {}) {
  const result = await chrome.runtime.sendMessage({ type, ...extra });
  if (!result) throw new Error('插件后台未响应，请重新打开插件');
  return result;
}

function isLocked() {
  return submitting || job?.state === 'pending' || job?.result?.code === 'UNCERTAIN';
}

function paintControls() {
  const locked = isLocked();
  const category = categories.find(item => item.id === $('category').value);
  const forcedPrivate = !!category?.isPrivate;
  $('private').checked = forcedPrivate || userPrivate;
  $('private').disabled = forcedPrivate || locked;
  $('privacy-hint').textContent = forcedPrivate
    ? '私密分类，强制私密'
    : userPrivate ? '仅自己可见' : '公开可见';
  const saved = !!match && checkedKey === bookmarkKey($('url').value);
  $('bookmark-form').classList.toggle('has-bookmark', saved);
  $('save').disabled = locked || checking || loading || !connected || !category || saved || !checkedKey;
  $('save').classList.toggle('saved', saved);
  $('save').textContent = saved ? '✓ 该网址已收藏' : job?.state === 'pending' && job.operation === 'bookmark' ? '正在收藏…' : '收藏到导航站 ＋';
  $('remove').hidden = !saved;
  $('remove').disabled = locked || checking || loading || !connected;
  $('remove').title = '从导航站删除此书签';
  $('check-status').disabled = locked || checking || !connected;
  $('backup').disabled = locked || loading || !connected;
  $('backup').textContent = job?.state === 'pending' && job.operation === 'backup' ? '备份中…' : '立即备份';
  $('refresh').disabled = locked || loading;
  $('current-page').disabled = locked;
  $('category').disabled = locked || loading || !categories.length;
  for (const id of ['name', 'url', 'desc']) $(id).disabled = locked;
  $('acknowledge').hidden = !(job?.result?.code === 'UNCERTAIN'
    || (job?.state === 'pending' && Date.now() - job.startedAt > 90000));
  paintBookmarkStatus();
}

function paintBookmarkStatus() {
  const saved = !!match && checkedKey === bookmarkKey($('url').value);
  $('bookmark-status').dataset.state = saved ? 'saved' : 'idle';
  $('status-icon').textContent = saved ? '✓' : checking ? '⋯' : '＋';
  $('status-title').textContent = !connected ? '未连接后台' : checking ? '检测中…'
    : saved ? '该网址已收藏' : checkedKey ? '尚未收藏' : lookupError ? '暂未确认收藏状态' : '收藏当前页面';
  $('status-detail').textContent = !connected || checking ? ''
    : saved ? match.category || '' : checkedKey ? '' : lookupError || '';
  $('status-detail').hidden = !$('status-detail').textContent;
  $('status-detail').title = $('status-detail').textContent;
}

async function checkBookmark() {
  clearTimeout(lookupTimer);
  const generation = ++lookupGeneration;
  const url = $('url').value.trim();
  const key = bookmarkKey(url);
  match = null;
  checkedKey = '';
  lookupError = '';
  checking = false;
  if (!connected || isLocked() || !key) { paintControls(); return; }
  checking = true;
  paintControls();
  try {
    const result = await send('lookup', { url });
    if (generation !== lookupGeneration || key !== bookmarkKey($('url').value)) return;
    if (!result.ok) {
      if (result.code === 'AUTH_REQUIRED') setConnection(false);
      throw new Error(result.message);
    }
    match = result.data;
    checkedKey = key;
  } catch (error) {
    if (generation === lookupGeneration) lookupError = error.message;
  } finally {
    if (generation === lookupGeneration) { checking = false; paintControls(); }
  }
}

function scheduleCheck() {
  ++lookupGeneration;
  clearTimeout(lookupTimer);
  match = null;
  checkedKey = '';
  lookupError = '';
  checking = connected && !!bookmarkKey($('url').value);
  paintControls();
  lookupTimer = setTimeout(checkBookmark, 400);
}

function paintJob() {
  if (job?.state === 'pending') {
    notify(Date.now() - job.startedAt > 90000
      ? '操作结果未确认。请先到后台核对，再解除锁定。'
      : job.operation === 'backup' ? '正在备份，可以关闭此窗口，稍后回来查看结果。' : job.operation === 'remove' ? '正在删除收藏…' : '正在收藏，请稍候…');
  } else if (job?.state === 'done') {
    const result = job.result;
    if (result.ok) {
      const info = result.data || {};
      notify(job.operation === 'bookmark' ? '已收藏到导航站。' : job.operation === 'remove' ? '已从导航站删除此书签。'
        : `备份成功：${info.siteCount ?? '全部'} 个书签，${info.categoryCount ?? '全部'} 个分类。\n${info.filename || ''}`, 'success');
    } else {
      notify(result.message, 'error');
    }
  }
  paintControls();
}

function setConnection(value) {
  connected = value;
  $('connection-label').textContent = value ? '已连接' : '连接后台';
  $('connection-dot').classList.toggle('connected', value);
}

function draft() {
  return { version: 2, name: $('name').value, url: $('url').value, desc: $('desc').value,
    category: $('category').value, userPrivate };
}

async function saveDraft() {
  if (draftKey) await chrome.storage.session.set({ [draftKey]: draft() });
}

async function loadCategories(selected) {
  if (loading || isLocked()) return;
  loading = true;
  paintControls();
  try {
    const response = await send('categories');
    if (!response.ok) throw new Error(response.message);
    categories = categoryOptions(response.data);
    const placeholder = new Option(categories.length ? '请选择分类' : '暂无分类，请先在后台创建', '');
    $('category').replaceChildren(placeholder, ...categories.map(item =>
      new Option(`${item.isPrivate ? '🔒 ' : ''}${item.label}`, item.id)));
    if (!selected) selected = (await chrome.storage.local.get('lastCategory')).lastCategory || '';
    $('category').value = categories.some(item => item.id === selected) ? selected : '';
    setConnection(true);
    if (!job) notify(categories.length ? '' : '后台还没有分类，请先创建一个分类。');
  } catch (error) {
    categories = [];
    setConnection(false);
    $('category').replaceChildren(new Option('请先连接后台', ''));
    if (!job || job.state !== 'pending') notify(error.message, 'error');
  } finally {
    loading = false;
    paintControls();
  }
  await checkBookmark();
}

async function fillCurrentPage() {
  const tab = await chrome.tabs.get(tabId);
  if (!/^https?:\/\//i.test(tab.url || '')) {
    notify('此页面无法自动收藏，请手动填写 HTTP / HTTPS 网址。');
    return;
  }
  $('name').value = (tab.title || '').slice(0, 120);
  $('url').value = tab.url;
  $('desc').value = '';
  $('description-details').open = false;
  await saveDraft();
  await checkBookmark();
}

async function perform(operation) {
  if (isLocked()) return;
  let bookmark;
  try {
    if (operation === 'bookmark' && (checking || !connected || checkedKey !== bookmarkKey($('url').value) || match)) {
      throw new Error(match ? '该网址已收藏，可直接删除收藏' : '请等待收藏状态检测完成');
    }
    if (operation === 'bookmark') bookmark = normalizeBookmark({
      ...draft(), catelogId: $('category').value, is_private: $('private').checked,
    });
    if (operation === 'remove') {
      if (checking || !match || checkedKey !== bookmarkKey($('url').value)) throw new Error('请先重新检测收藏状态');
      bookmark = { id: match.id, url: $('url').value.trim() };
    }
    submitting = true;
    ++lookupGeneration;
    checking = false;
    paintControls();
    await saveDraft();
    notify(operation === 'backup' ? '正在备份…' : operation === 'remove' ? '正在删除收藏…' : '正在收藏…');
    const response = await send(operation, { bookmark });
    job = (await chrome.storage.session.get('job')).job;
    if (!response.ok) {
      notify(response.message, 'error');
      if (response.code === 'AUTH_REQUIRED') setConnection(false);
    }
    else paintJob();
  } catch (error) {
    notify(error.message, 'error');
  } finally {
    submitting = false;
    paintControls();
  }
  await checkBookmark();
}

$('bookmark-form').addEventListener('submit', event => { event.preventDefault(); perform('bookmark'); });
$('backup').addEventListener('click', () => perform('backup'));
$('remove').addEventListener('click', () => perform('remove'));
$('check-status').addEventListener('click', checkBookmark);
$('refresh').addEventListener('click', () => loadCategories($('category').value));
$('current-page').addEventListener('click', () => fillCurrentPage().catch(error => notify(error.message, 'error')));
$('login').addEventListener('click', () => send('login').catch(error => notify(error.message, 'error')));
$('shortcuts').addEventListener('click', () => chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }));
$('acknowledge').addEventListener('click', async () => {
  try {
    const result = await send('acknowledge');
    if (!result.ok) throw new Error(result.message);
    job = null;
    notify('已解除锁定，可重新连接后台。');
    await loadCategories($('category').value);
  } catch (error) { notify(error.message, 'error'); }
});
$('bookmark-form').addEventListener('input', event => {
  if (event.target.id === 'private') userPrivate = $('private').checked;
  if (event.target.id === 'url') scheduleCheck();
  paintControls();
  // 立即发起存储，确保弹窗关闭时不会丢失最后一次输入。
  saveDraft().catch(() => {});
});
$('category').addEventListener('change', () => { paintControls(); saveDraft().catch(() => {}); });

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'session' && changes.job) {
    job = changes.job.newValue;
    if (job?.result?.code === 'AUTH_REQUIRED') setConnection(false);
    paintJob();
    if (job?.state === 'done' && !submitting) {
      if (!connected || !categories.length) loadCategories($('category').value);
      else checkBookmark();
    }
  }
});

async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  tabId = tab?.id;
  draftKey = `draft:${tabId}`;
  // 仅保留最近一个标签页的草稿，避免累积浏览记录。
  const session = await chrome.storage.session.get(null);
  const obsolete = Object.keys(session).filter(key => key.startsWith('draft:') && key !== draftKey);
  if (obsolete.length) await chrome.storage.session.remove(obsolete);
  const stored = session[draftKey];
  job = session.job;
  const { lastCategory = '' } = await chrome.storage.local.get('lastCategory');
  userPrivate = !!stored?.userPrivate;
  if (stored) {
    for (const id of ['name', 'url']) $(id).value = stored[id] || '';
    // 不沿用旧版本自动抓取的描述；新版仅恢复用户手动填写的备注。
    $('desc').value = stored.version === 2 ? stored.desc || '' : '';
    $('description-details').open = !!$('desc').value;
  } else if (!isLocked()) {
    await fillCurrentPage();
  }
  // 进行中的任务结束后才加载分类，避免标签页和请求相互干扰。
  if (!isLocked()) await loadCategories(stored?.category || lastCategory);
  paintJob();
  const commands = await chrome.commands.getAll();
  const shortcut = commands.find(item => item.name === '_execute_action')?.shortcut;
  $('shortcut').textContent = shortcut || '未设置';
  $('shortcut').title = '打开收藏窗口';
  // 只用于将异常中断的 pending 状态转为可人工核对的提示，不自动重试写操作。
  draftTimer = setInterval(() => { if (job?.state === 'pending') paintJob(); }, 5000);
}

init().catch(error => { setConnection(false); notify(error.message, 'error'); paintControls(); });
window.addEventListener('unload', () => { clearInterval(draftTimer); clearTimeout(lookupTimer); });
