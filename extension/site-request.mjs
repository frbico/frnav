// 此函数经 scripting.executeScript 序列化，在本站标签页的 ISOLATED world 执行。
// 不依赖页面脚本，不读取 HttpOnly Cookie，也不将 CSRF token 返回插件。
export async function requestInSite(origin, operation, payload) {
  const fail = (message, code = 'REQUEST_FAILED') => ({ ok: false, code, message });
  if (location.origin !== origin) return fail('导航站标签页已跳转，请重新连接');
  const routes = {
    categories: ['/api/categories?page=1&pageSize=10000', 'GET'],
    bookmark: ['/api/config', 'POST'],
    backup: ['/api/backup/webdav', 'POST'],
    lookup: ['/api/config?page=1&pageSize=10000', 'GET'],
    remove: ['/api/config', 'DELETE'],
  };
  if (!Object.hasOwn(routes, operation)) return fail('不支持的操作');
  // 与服务端查重规则一致：兼容末尾斜杠，保留协议、路径、查询与片段。
  const urlKey = value => {
    try {
      const url = new URL(String(value).trim());
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return '';
      return `${url.origin}${url.pathname.replace(/\/$/, '')}${url.search}${url.hash}`;
    } catch { return ''; }
  };
  if (['lookup', 'remove'].includes(operation) && !urlKey(payload?.url)) return fail('待检测的网址无效');
  if (operation === 'remove' && (!Number.isSafeInteger(payload?.id) || payload.id <= 0)) return fail('待删除的书签无效');
  let isWriting = false;
  try {
    // 每次重新读取后台，验证服务端会话并取得当前 CSRF，避免旧标签页 token 失效。
    const admin = await fetch(`${origin}/admin`, {
      credentials: 'same-origin', cache: 'no-store', redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
    if (!admin.ok) return fail(`后台暂不可用（HTTP ${admin.status}）`);
    const html = new DOMParser().parseFromString(await admin.text(), 'text/html');
    const csrf = html.querySelector('meta[name="csrf-token"]')?.content;
    if (!csrf) return fail('后台尚未登录或登录已过期，请点击「连接 / 登录后台」', 'AUTH_REQUIRED');
    if (operation === 'lookup') {
      for (let page = 1; page <= 100; page++) {
        const response = await fetch(`${origin}/api/config?page=${page}&pageSize=10000`, {
          credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(15000),
        });
        if ([401, 403].includes(response.status)) return fail('后台登录已过期，请重新登录', 'AUTH_REQUIRED');
        const data = await response.json();
        if (!response.ok || data.code !== 200 || !Array.isArray(data.data) || !Number.isSafeInteger(data.total) || data.total < 0) {
          return fail(data.message || '无法检测收藏状态，请重试');
        }
        const item = data.data.find(item => urlKey(item.url) === urlKey(payload.url));
        if (item) {
          if (!Number.isSafeInteger(Number(item.id)) || Number(item.id) <= 0) return fail('书签数据异常，请到后台检查');
          return { ok: true, data: { id: Number(item.id), name: item.name, url: item.url, category: item.catelog_name } };
        }
        if (page * 10000 >= data.total) return { ok: true, data: null };
        if (!data.data.length) return fail('书签数据不完整，请重新检测');
      }
      return fail('书签数量过多，请到后台查询');
    }
    let [path, method] = routes[operation];
    if (operation === 'remove') {
      path = `/api/config/${payload.id}`;
      // 删除前按 ID 再校验一次网址，防止旧检测结果误删其他书签。
      const existing = await fetch(`${origin}${path}`, {
        credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(15000),
      });
      if (existing.status === 404) return { ok: true, data: null };
      if ([401, 403].includes(existing.status)) return fail('后台登录已过期，请重新登录', 'AUTH_REQUIRED');
      const record = await existing.json();
      if (!existing.ok || record.code !== 200) return fail(record.message || '无法核对书签，请重新检测');
      if (Number(record.data?.id) !== payload.id || urlKey(record.data?.url) !== urlKey(payload.url)) {
        return fail('书签已发生变化，请重新检测后再删除', 'STALE_BOOKMARK');
      }
    }
    isWriting = ['POST', 'DELETE'].includes(method);
    const response = await fetch(`${origin}${path}`, {
      method, credentials: 'same-origin', cache: 'no-store', redirect: 'error',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
      ...(operation === 'bookmark' ? { body: JSON.stringify(payload) } : {}),
      signal: AbortSignal.timeout(25000),
    });
    const data = await response.json();
    if (!response.ok || ![200, 201].includes(data.code)) {
      if ([401, 403].includes(response.status)) return fail('后台登录已过期，请重新登录后重试', 'AUTH_REQUIRED');
      if (response.status === 409) return fail('该网址已收藏，请到后台查看', 'DUPLICATE');
      return fail(data.message || `请求失败（HTTP ${response.status}）`);
    }
    if (operation === 'categories') {
      if (!Array.isArray(data.data) || Number(data.total) > data.data.length) {
        return fail('分类数据不完整，请到后台检查');
      }
    }
    return { ok: true, data: ['bookmark', 'remove'].includes(operation) ? null : data.data };
  } catch {
    // 未登录 /admin 的 302 被 redirect:error 拦截。只读探测登录页以区分网络异常。
    if (!isWriting) {
      try {
        const probe = await fetch(`${origin}/admin`, {
          credentials: 'same-origin', cache: 'no-store', redirect: 'follow',
          signal: AbortSignal.timeout(10000),
        });
        if (new URL(probe.url).origin === origin && new URL(probe.url).pathname === '/admin/login') {
          return fail('后台尚未登录或登录已过期，请点击「连接 / 登录后台」', 'AUTH_REQUIRED');
        }
      } catch { /* 网络错误由下方统一提示 */ }
    }
    return fail(isWriting
      ? '未收到操作结果，服务器可能已完成。请先核对后台，避免重复提交。'
      : '无法连接后台，请检查网络、Cloudflare 验证及登录状态', isWriting ? 'UNCERTAIN' : 'NETWORK');
  }
}
