#!/usr/bin/env node
/**
 * 离线端到端自测：不连任何外网，验证
 *   订阅拉取 → 书源生效（稳定 id）→ 搜索 → 目录 → 正文 → 书架 → 进度 → 刷新订阅后不断链
 *
 * 它会自己拉起 scripts/fixture.mjs（假书站）和一个临时数据目录的月读实例，跑完自动关掉。
 *
 * 用法：npm run e2e
 *   可选环境变量：PORT（月读，默认 7799）、FIXTURE_PORT（默认 8901）
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT || 7799);
const FIXTURE_PORT = Number(process.env.FIXTURE_PORT || 8901);
const BASE = `http://127.0.0.1:${PORT}`;
const FIXTURE = `http://127.0.0.1:${FIXTURE_PORT}`;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'lunarread-e2e-'));

let cookie = '';
let failures = 0;
const children = [];

function note(ok, name, detail = '') {
  if (!ok) failures += 1;
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? '  —  ' + detail : ''}`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function start(script, env) {
  const child = spawn(process.execPath, [path.join(ROOT, script)], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => process.env.E2E_VERBOSE && process.stdout.write(`    ${chunk}`));
  child.stderr.on('data', (chunk) => process.env.E2E_VERBOSE && process.stderr.write(`    ${chunk}`));
  children.push(child);
  return child;
}

async function waitFor(url, label, attempts = 60) {
  for (let i = 0; i < attempts; i += 1) {
    try {
      const response = await fetch(url);
      if (response.ok) return true;
    } catch {
      /* 还没起来 */
    }
    await sleep(250);
  }
  throw new Error(`${label} 没有在预期时间内就绪：${url}`);
}

async function api(pathname, { method = 'GET', body, raw = false } = {}) {
  const init = { method, headers: {} };
  if (cookie) init.headers.cookie = cookie;
  if (body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(BASE + pathname, init);
  for (const line of response.headers.getSetCookie?.() || []) {
    const pair = line.split(';')[0];
    if (pair.startsWith('lr_sid=')) cookie = pair;
  }
  const type = response.headers.get('content-type') || '';
  const payload = raw ? await response.text() : type.includes('json') ? await response.json() : await response.text();
  return { status: response.status, payload };
}

async function main() {
  console.log(`→ 临时数据目录 ${DATA_DIR}`);
  start('scripts/fixture.mjs', { FIXTURE_PORT: String(FIXTURE_PORT) });
  start('server/main.js', {
    PORT: String(PORT),
    LUNARREAD_DATA: DATA_DIR,
    LUNARREAD_ALLOW_LOCAL: '1',
  });

  await waitFor(`${FIXTURE}/sources.json`, '夹具');
  await waitFor(`${BASE}/api/health`, '月读');
  console.log('→ 两个进程已就绪\n');

  /* 1. 初始化 + 订阅 */
  const setup = await api('/api/auth/setup', { method: 'POST', body: { username: 'e2e', password: 'e2e123456' } });
  note(setup.status === 200, '初始化管理员');

  const created = await api('/api/subscriptions', {
    method: 'POST',
    body: { url: `${FIXTURE}/sources.json`, name: 'E2E 夹具' },
  });
  const subscription = created.payload?.data?.subscription;
  const imported = created.payload?.data?.imported || [];
  note(imported.length === 1, '订阅拉取并导入书源', `${imported.length} 个源`);

  const sources = await api('/api/sources');
  const fixtureSource = (sources.payload?.data?.items || []).find((item) => item.subscriptionId === subscription?.id);
  note(Boolean(fixtureSource), '书源已生效且带订阅归属', fixtureSource?.name || '');
  const sourceId = fixtureSource?.id;
  note(Boolean(sourceId && sourceId.startsWith('legado-')), '书源使用稳定 id', sourceId || '');

  /* 2. 搜索（只查这一个源，不碰外网） */
  const search = await api(`/api/search?q=${encodeURIComponent('山海')}&sources=${encodeURIComponent(sourceId)}`);
  const group = search.payload?.data?.groups?.[0];
  const card = group?.items?.[0];
  note(Boolean(card), '搜索命中', card ? `${card.title} / ${card.author}` : group?.error || '无结果');

  /* 3. 目录 + 正文 */
  const detail = await api(`/api/book/${encodeURIComponent(card.id)}`);
  const book = detail.payload?.data?.book;
  note(book?.totalChapters === 3, '目录解析出 3 章', book ? book.chapters.map((c) => c.title).join(' / ') : '');

  const chapter = await api(`/api/book/${book.id}/chapter/1`);
  const text = String(chapter.payload?.data?.html || '').replace(/<[^>]+>/g, '');
  note(text.includes('定风珠') || text.includes('有客自北来'), '抓取第 2 章正文', `${text.length} 字`);

  /* 4. 书架 + 进度 */
  const added = await api('/api/shelf', { method: 'POST', body: { id: card.id } });
  const bookId = added.payload?.data?.bookId;
  note(Boolean(bookId), '加入书架');

  await api('/api/progress', { method: 'POST', body: { bookId, chapter: 1, ratio: 0.5 } });
  const shelf = await api('/api/shelf');
  const entry = (shelf.payload?.data?.items || []).find((item) => item.bookId === bookId);
  note(entry?.progress?.chapter === 1, '进度落库');
  note(entry?.broken === false, '书源可用（未失效）');

  /* 5. 刷新订阅：源 id 必须不变，书架不能断链 */
  const refreshed = await api(`/api/subscriptions/${encodeURIComponent(subscription.id)}/refresh`, { method: 'POST' });
  note(refreshed.status === 200, '订阅刷新成功', `导入 ${refreshed.payload?.data?.imported?.length || 0} 个`);

  const sourcesAfter = await api('/api/sources');
  const sameId = (sourcesAfter.payload?.data?.items || []).some((item) => item.id === sourceId);
  note(sameId, '刷新后书源 id 保持不变');

  const shelfAfter = await api('/api/shelf');
  const entryAfter = (shelfAfter.payload?.data?.items || []).find((item) => item.bookId === bookId);
  note(entryAfter && entryAfter.broken === false, '刷新后书架里的书没有断链');

  const reopen = await api(`/api/book/${bookId}`);
  note(reopen.status === 200 && reopen.payload?.data?.book?.title === '山海拾遗录', '刷新后仍能打开这本书');

  /* 6. 后台接口（离线可验） */
  const overview = await api('/api/admin/overview');
  note(overview.status === 200, '后台概览可用');
  const backup = await api('/api/admin/export');
  note(backup.status === 200 && backup.payload?.app === 'lunarread', '备份导出可用');

  console.log(`\n${failures === 0 ? '全部通过' : `${failures} 项失败`}`);
  return failures === 0 ? 0 : 1;
}

function cleanup() {
  for (const child of children) {
    try {
      child.kill('SIGTERM');
    } catch {
      /* 已退出 */
    }
  }
  try {
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
  } catch {
    /* 忽略 */
  }
}

let code = 1;
try {
  code = await main();
} catch (error) {
  console.error('离线端到端测试异常：', error?.message || error);
  code = 1;
} finally {
  cleanup();
}
process.exit(code);
