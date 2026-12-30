#!/usr/bin/env node
/**
 * 月读端到端冒烟测试：账号 → 书源 → 搜索 → 详情 → 阅读 → 书架 → 进度 → 换会话续读。
 * 用法：node scripts/smoke.mjs [http://127.0.0.1:7788] [用户名] [密码]
 */
const BASE = process.argv[2] || 'http://127.0.0.1:7788';
const USER = process.argv[3] || 'smoke';
const PASS = process.argv[4] || 'smoke123';

let cookie = '';
let failures = 0;
const results = [];

function note(ok, name, detail = '') {
  results.push({ ok, name, detail });
  if (!ok) failures += 1;
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? '  —  ' + detail : ''}`);
}

async function api(pathname, { method = 'GET', body, raw, headers = {} } = {}) {
  const init = { method, headers: { ...headers } };
  if (cookie) init.headers.cookie = cookie;
  if (raw) {
    init.body = raw;
  } else if (body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(BASE + pathname, init);
  const setCookie = response.headers.getSetCookie?.() || [];
  for (const line of setCookie) {
    const pair = line.split(';')[0];
    if (pair.startsWith('lr_sid=')) cookie = pair;
  }
  const type = response.headers.get('content-type') || '';
  const payload = type.includes('json') ? await response.json() : await response.arrayBuffer();
  return { status: response.status, payload };
}

async function main() {
  console.log(`→ 目标 ${BASE}\n`);

  const health = await api('/api/health');
  note(health.status === 200 && health.payload?.ok, '健康检查', `uptime=${health.payload?.data?.uptime}s`);

  const status = await api('/api/auth/status');
  const initialized = status.payload?.data?.initialized;
  if (!initialized) {
    const setup = await api('/api/auth/setup', { method: 'POST', body: { username: USER, password: PASS } });
    note(setup.status === 200, '初始化管理员', JSON.stringify(setup.payload?.data || setup.payload));
  } else {
    const login = await api('/api/auth/login', { method: 'POST', body: { username: USER, password: PASS } });
    if (login.status !== 200) {
      note(false, '登录', JSON.stringify(login.payload));
      console.log('\n提示：站点已初始化，请用已有账号运行：node scripts/smoke.mjs <url> <user> <pass>');
      process.exit(1);
    }
    note(true, '登录');
  }

  const sources = await api('/api/sources');
  const items = sources.payload?.data?.items || [];
  note(items.length > 0, '书源列表', `${items.length} 个：${items.map((s) => s.name).join('、')}`);
  if (items.length === 0) {
    console.log('\n没有可用书源，后续测试跳过。');
    process.exit(1);
  }

  const queries = ['红楼梦', 'pride and prejudice'];
  let firstCard = null;
  for (const q of queries) {
    const started = Date.now();
    const search = await api(`/api/search?q=${encodeURIComponent(q)}&limit=6`);
    const groups = search.payload?.data?.groups || [];
    const total = groups.reduce((sum, group) => sum + group.items.length, 0);
    note(total > 0, `搜索「${q}」`, `${total} 条 / ${Date.now() - started}ms`);
    for (const group of groups) {
      if (group.items.length > 0) {
        firstCard = group.items[0];
        console.log(`    来自「${group.sourceName}」：${firstCard.title}（${firstCard.format}）`);
        break;
      }
    }
    if (firstCard) break;
  }
  if (!firstCard) {
    console.log('\n搜索没有任何结果，终止后续测试。');
    process.exit(1);
  }

  const detail = await api(`/api/book/${encodeURIComponent(firstCard.id)}`);
  const book = detail.payload?.data?.book;
  note(Boolean(book), '书籍详情', book ? `${book.title} · ${book.totalChapters} 章 · mode=${book.mode}` : '');
  if (!book) process.exit(1);

  if (book.mode === 'stream') {
    const chapter = await api(`/api/book/${book.id}/chapter/0`);
    const html = chapter.payload?.data?.html || '';
    note(html.length > 20, '抓取第 1 章', `${html.length} 字节`);
  } else {
    const file = await api(`/api/book/${book.id}/file`);
    const bytes = file.payload;
    note(file.status === 200 && bytes?.byteLength > 1000, '下载整本文件', `${Math.round((bytes?.byteLength || 0) / 1024)} KB`);
  }

  const add = await api('/api/shelf', { method: 'POST', body: { id: firstCard.id } });
  const bookId = add.payload?.data?.bookId;
  note(Boolean(bookId), '加入书架', bookId || '');

  const targetChapter = Math.max(0, Math.min(2, (book.totalChapters || 1) - 1));
  const progress = await api('/api/progress', { method: 'POST', body: { bookId, chapter: targetChapter, ratio: 0.42 } });
  note(progress.status === 200, '保存进度', JSON.stringify(progress.payload?.data || {}));

  const shelf = await api('/api/shelf');
  const shelfItems = shelf.payload?.data?.items || [];
  const found = shelfItems.find((item) => item.bookId === bookId);
  note(Boolean(found) && found.progress.chapter === targetChapter, '书架进度回显', found ? `第 ${found.progress.chapter + 1} 章 · ${Math.round(found.progress.percent * 100)}%` : '');

  // 重新登录，验证进度跨会话保持
  await api('/api/auth/logout', { method: 'POST', body: {} });
  const relogin = await api('/api/auth/login', { method: 'POST', body: { username: USER, password: PASS } });
  note(relogin.status === 200, '退出重登');
  const again = await api(`/api/progress/${bookId}`);
  note(again.payload?.data?.progress?.chapter === targetChapter, '进度跨会话保持');

  const stats = await api('/api/stats');
  note(stats.status === 200, '统计接口', JSON.stringify(stats.payload?.data || {}));

  // 后台：概览 / 用户 / 备份导出（仅管理员）
  const overview = await api('/api/admin/overview');
  note(overview.status === 200, '后台概览', overview.payload?.data?.site?.siteName || '');

  const users = await api('/api/admin/users');
  note((users.payload?.data?.items || []).length > 0, '用户列表', `${users.payload?.data?.items?.length || 0} 位`);

  const backup = await api('/api/admin/export');
  note(backup.status === 200, '导出备份', backup.payload?.app === 'lunarread' ? `app=${backup.payload.app}` : '结构异常');

  const site = await api('/api/site');
  note(site.status === 200 && Boolean(site.payload?.data?.siteName), '站点配置', site.payload?.data?.siteName || '');

  const subs = await api('/api/subscriptions');
  note(subs.status === 200 && Array.isArray(subs.payload?.data?.items), '订阅接口', `${subs.payload?.data?.items?.length || 0} 个订阅`);

  console.log(`\n${failures === 0 ? '全部通过' : `${failures} 项失败`}（${results.length} 项检查）`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error('冒烟测试异常：', error);
  process.exit(1);
});
