import fs from 'node:fs';
import path from 'node:path';
import {
  deleteBook,
  findBookForUser,
  getBookById,
  getProgress,
  insertBook,
  listShelf,
  paths,
  saveProgress,
  saveUserPrefs,
  statsSnapshot,
  updateBook,
  userPrefs,
} from '../lib/db.js';
import { badRequest, notFound, sendOk } from '../lib/router.js';
import { clampInt, randomId } from '../lib/util.js';
import { listSourceRows } from '../lib/db.js';
import { resolveRecord } from './books.js';

const PREF_KEYS = ['theme', 'fontSize', 'lineHeight', 'fontFamily', 'pageWidth', 'paragraphSpacing', 'uiTheme', 'appTheme', 'lastRead', 'searchHistory', 'ttsRate', 'ttsVoice'];

function shelfItem(row, sourceIds = null) {
  const total = row.total_chapters || 0;
  const chapter = row.p_chapter ?? 0;
  const ratio = row.p_ratio ?? 0;
  const percent = total > 0 ? Math.min(1, (chapter + ratio) / total) : ratio;
  return {
    bookId: row.id,
    id: row.id,
    sourceId: row.source_id,
    title: row.title,
    author: row.author || '',
    cover: row.cover || null,
    format: row.format,
    totalChapters: total,
    progress: { chapter, ratio, percent, updatedAt: row.p_updated || null },
    chapterTitle: row.p_title || null,
    pinned: Boolean(row.pinned),
    cached: Boolean(row.cached),
    // 书源被删掉/订阅刷新后不再存在时，前端标记「书源失效」
    broken: Boolean(sourceIds && row.source_id !== 'local' && !sourceIds.has(row.source_id)),
    addedAt: row.created_at,
  };
}

function safeTitle(name) {
  return String(name || '')
    .replace(/\.(epub|txt|md|mobi|azw3?)$/i, '')
    .replace(/[\\/:*?"<>|]/g, ' ')
    .trim()
    .slice(0, 120) || '未命名';
}

export function registerShelfRoutes(router) {
  router.get('/api/shelf', async ({ res, user }) => {
    const sourceIds = new Set(listSourceRows(user.id).map((row) => row.id));
    sendOk(res, { items: listShelf(user.id).map((row) => shelfItem(row, sourceIds)) });
  });

  router.post('/api/shelf', async ({ body, res, user }) => {
    const id = String(body?.id || '').trim();
    if (!id) throw badRequest('缺少书籍 id');
    const { record } = await resolveRecord(user, id);
    if (!record.in_shelf) updateBook(record.id, { inShelf: true });
    sendOk(res, { bookId: record.id });
  });

  router.del('/api/shelf/:bookId', async ({ params, res, user }) => {
    const ok = deleteBook(params.bookId, user.id);
    if (!ok) throw notFound('书架里没有这本书');
    sendOk(res, {});
  });

  router.patch('/api/shelf/:bookId', async ({ params, body, res, user }) => {
    const record = getBookById(params.bookId);
    if (!record || record.user_id !== user.id) throw notFound('书架里没有这本书');
    const updated = updateBook(record.id, { pinned: Boolean(body?.pinned) });
    sendOk(res, { pinned: Boolean(updated.pinned) });
  });

  // 本地上传：原始二进制放在请求体里，?name=文件名
  router.post(
    '/api/shelf/upload',
    async ({ body, query, res, user }) => {
      const name = String(query.name || '').trim();
      if (!name) throw badRequest('缺少文件名');
      const buffer = body;
      if (!buffer || buffer.length === 0) throw badRequest('没有收到文件内容');
      const isEpub = buffer.length > 4 && buffer[0] === 0x50 && buffer[1] === 0x4b;
      const ext = isEpub ? 'epub' : 'txt';
      if (!isEpub && !/\.(txt|md|markdown)$/i.test(name)) {
        throw badRequest('目前支持 EPUB / TXT / Markdown');
      }
      const id = randomId(12);
      const target = path.join(paths.books, `${id}.${ext}`);
      fs.writeFileSync(target, buffer);
      const record = insertBook({
        id,
        userId: user.id,
        sourceId: 'local',
        key: `${name}#${id}`,
        title: safeTitle(name),
        author: '',
        cover: null,
        summary: null,
        lang: null,
        format: ext,
        url: null,
        chapters: [{ index: 0, title: '全文', key: 'file' }],
        totalChapters: 1,
        filePath: target,
        cached: true,
      });
      sendOk(res, { bookId: record.id, title: record.title, format: record.format });
    },
    { raw: true },
  );

  router.get('/api/progress/:bookId', async ({ params, res, user }) => {
    const progress = getProgress(user.id, params.bookId);
    sendOk(res, { progress });
  });

  router.post('/api/progress', async ({ body, res, user }) => {
    const bookId = String(body?.bookId || '');
    const record = getBookById(bookId);
    if (!record || record.user_id !== user.id) throw notFound('书籍不存在');
    // 整本文件（epub/txt）的章节数只有浏览器解析后才知道，服务端不做上限截断
    const knowsChapters = record.format === 'stream' && record.total_chapters > 1;
    const chapter = clampInt(body?.chapter, 0, knowsChapters ? record.total_chapters - 1 : 1_000_000, 0);
    const ratio = Math.min(1, Math.max(0, Number(body?.ratio) || 0));
    saveProgress(user.id, bookId, { chapter, ratio, locator: body?.locator ? String(body.locator).slice(0, 500) : null });
    sendOk(res, { chapter, ratio, savedAt: new Date().toISOString() });
  });

  router.get('/api/prefs', async ({ res, user }) => {
    sendOk(res, { prefs: userPrefs(user) });
  });

  router.put('/api/prefs', async ({ body, res, user }) => {
    const current = userPrefs(user);
    const next = { ...current };
    for (const key of PREF_KEYS) {
      if (body && Object.hasOwn(body, key)) next[key] = body[key];
    }
    saveUserPrefs(user.id, next);
    sendOk(res, { prefs: next });
  });

  router.get('/api/stats', async ({ res, user }) => {
    sendOk(res, statsSnapshot(user.id));
  });

  // 兼容：未登录也能看到站点是否就绪
  router.get('/api/ping', async ({ res }) => sendOk(res, { pong: true }), { public: true });
}

export { shelfItem, findBookForUser };
