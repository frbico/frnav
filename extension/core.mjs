export const SITE_ORIGIN = 'https://nav.ssxi.de';

export function bookmarkKey(value) {
  try {
    const url = new URL(String(value).trim());
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return '';
    return `${url.origin}${url.pathname.replace(/\/$/, '')}${url.search}${url.hash}`;
  } catch { return ''; }
}

export function normalizeDeletion(input) {
  const id = Number(input?.id);
  if (!Number.isSafeInteger(id) || id <= 0 || !bookmarkKey(input?.url)) throw new Error('待删除的书签无效，请重新检测');
  return { id, url: new URL(input.url).href };
}

export function normalizeBookmark(input) {
  const name = String(input?.name || '').trim();
  const url = String(input?.url || '').trim();
  const desc = String(input?.desc || '').trim();
  const catelogId = Number(input?.catelogId);
  if (!name || name.length > 120) throw new Error('标题需为 1–120 个字符');
  if (url.length > 2048) throw new Error('网址不能超过 2048 个字符');
  let parsed;
  try { parsed = new URL(url); } catch { throw new Error('请输入完整的 HTTP 或 HTTPS 网址'); }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error('仅支持不含账号密码的 HTTP / HTTPS 网址');
  }
  if (desc.length > 1000) throw new Error('描述不能超过 1000 个字符');
  if (!Number.isSafeInteger(catelogId) || catelogId <= 0) throw new Error('请选择分类');
  return { name, url: parsed.href, desc, catelogId, is_private: input.is_private === true || input.is_private === 1 ? 1 : 0, sort_order: 9999 };
}

// 与后台一致：私密祖先、孤儿和循环分类均按私密处理。
export function categoryOptions(categories) {
  const byId = new Map(categories.map(item => [String(item.id), item]));
  return categories.map(item => {
    const names = [];
    const seen = new Set();
    let current = item;
    let isPrivate = false;
    while (current) {
      const id = String(current.id);
      if (seen.has(id)) { isPrivate = true; break; }
      seen.add(id);
      names.unshift(String(current.catelog));
      isPrivate ||= Number(current.is_private) === 1;
      if (!current.parent_id || String(current.parent_id) === '0') break;
      current = byId.get(String(current.parent_id));
      if (!current) isPrivate = true;
    }
    return { id: String(item.id), label: names.join(' / '), isPrivate };
  }).sort((a, b) => a.label.localeCompare(b.label, 'zh-CN'));
}
