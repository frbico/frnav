import { SITE_ORIGIN, normalizeBookmark, normalizeDeletion, bookmarkKey } from './core.mjs';
import { requestInSite } from './site-request.mjs';

let connection;
let mutationRunning = false;

async function findSiteTab() {
  const tabs = await chrome.tabs.query({ url: `${SITE_ORIGIN}/*` });
  return tabs.filter(tab => !tab.discarded).sort((a, b) => {
    const isAdmin = tab => new URL(tab.url).pathname.replace(/\/$/, '') === '/admin';
    return Number(isAdmin(b)) - Number(isAdmin(a));
  })[0];
}

async function waitForTab(id) {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const tab = await chrome.tabs.get(id);
    if (tab.status === 'complete') return tab;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  throw new Error('后台加载超时，请打开后台完成加载后重试');
}

async function getSiteTab() {
  if (!connection) {
    connection = (async () => {
      const tab = await findSiteTab() || await chrome.tabs.create({ url: `${SITE_ORIGIN}/admin`, active: false });
      return waitForTab(tab.id);
    })().finally(() => { connection = null; });
  }
  return connection;
}

async function siteRequest(operation, payload) {
  const tab = await getSiteTab();
  const results = await chrome.scripting.executeScript({
    target: { tabId: tab.id }, world: 'ISOLATED',
    func: requestInSite, args: [SITE_ORIGIN, operation, payload ?? null],
  });
  const result = results[0]?.result;
  if (!result) throw new Error('未收到后台响应，请检查后台标签页');
  return result;
}

async function openAdmin() {
  const tab = await findSiteTab();
  if (tab) {
    // 回到服务端 /admin，过期时由原后台自动跳转账号密码登录。
    await chrome.tabs.update(tab.id, { url: `${SITE_ORIGIN}/admin`, active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url: `${SITE_ORIGIN}/admin` });
  }
  return { ok: true };
}

async function runMutation(operation, input) {
  if (mutationRunning) return { ok: false, message: '正在处理上一次操作，请稍候' };
  mutationRunning = true;
  let job;
  try {
    const previous = (await chrome.storage.session.get('job')).job;
    if (previous?.state === 'pending' || previous?.result?.code === 'UNCERTAIN') {
      return { ok: false, message: '上一次操作结果未确认，请先核对后台' };
    }
    const payload = operation === 'bookmark' ? normalizeBookmark(input)
      : operation === 'remove' ? normalizeDeletion(input) : null;
    job = { id: crypto.randomUUID(), operation, state: 'pending', startedAt: Date.now(), bookmarkUrl: payload?.url || '' };
    await chrome.storage.session.set({ job });
    let result;
    try {
      result = await siteRequest(operation, payload);
    } catch {
      result = { ok: false, code: 'UNCERTAIN', message: '操作连接中断，请先到后台核对结果，避免重复提交' };
    }
    if (result.ok && operation === 'bookmark') {
      await chrome.storage.local.set({ lastCategory: String(payload.catelogId) });
    }
    await chrome.storage.session.set({ job: { ...job, state: 'done', result } });
    return result;
  } finally {
    mutationRunning = false;
  }
}

export async function handleMessage(message) {
  switch (message?.type) {
    case 'categories': return siteRequest('categories');
    case 'lookup': {
      if (!bookmarkKey(message.url) || String(message.url).length > 2048) return { ok: false, message: '请输入有效网址' };
      return siteRequest('lookup', { url: message.url });
    }
    case 'bookmark': return runMutation('bookmark', message.bookmark);
    case 'remove': return runMutation('remove', message.bookmark);
    case 'backup': return runMutation('backup');
    case 'login': return openAdmin();
    case 'acknowledge': {
      const { job } = await chrome.storage.session.get('job');
      if (mutationRunning || (job?.state === 'pending' && Date.now() - job.startedAt < 90000)) {
        return { ok: false, message: '操作仍在进行，请稍候' };
      }
      await chrome.storage.session.remove('job');
      return { ok: true };
    }
    default: return { ok: false, message: '不支持的操作' };
  }
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  // 仅接受插件自己的界面；不提供网页可调用的通用管理代理。
  if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL(''))) return false;
  handleMessage(message).then(respond).catch(error => respond({ ok: false, message: error.message || '操作失败' }));
  return true;
});
