import fs from 'node:fs';
import path from 'node:path';
import {
  findBookForUser,
  getBookById,
  getProgress,
  insertBook,
  paths,
  readChapterCache,
  saveProgress,
  updateBook,
  writeChapterCache,
} from '../lib/db.js';
import {
  clampInt,
  randomId,
  splitBookId,
} from '../lib/util.js';
import {
  downloadBookFileTo,
  remoteFileSize,
  validateBookFile,
  exploreAll,
  fetchBookDetail,
  fetchChapter,
  proxyImage,
  LOCAL_SOURCE_ROW,
  searchAll,
  searchStream,
  selectSourceRows,
  sourceRowFor,
} from '../sources/index.js';
import { badRequest, notFound, sendJson, sendOk, sourceFailed } from '../lib/router.js';

const CHAPTER_FRESH_MS = 6 * 3600 * 1000;

/** 书源侧失败统一变成 502，前端能显示可读原因并重试 */
async function withSourceError(work) {
  try {
    return await work();
  } catch (error) {
    if (error?.status) throw error;
    throw Object.assign(new Error(String(error?.message || error)), { status: 502, code: 'SOURCE_FAILED' });
  }
}

function chaptersOf(record) {
  try {
    return JSON.parse(record.chapters_json || '[]');
  } catch {
    return [];
  }
}

function serializeBook(record, sourceRow) {
  const chapters = chaptersOf(record);
  const format = record.format || 'stream';
  return {
    id: record.id,
    sourceId: record.source_id,
    sourceName: sourceRow?.name || record.source_id,
    key: record.key,
    title: record.title,
    author: record.author || '',
    cover: record.cover || null,
    summary: record.summary || null,
    lang: record.lang || null,
    format,
    mode: format === 'stream' ? 'stream' : 'file',
    url: record.url || null,
    totalChapters: record.total_chapters || chapters.length,
    chapters,
    fileUrl: format === 'stream' ? null : `/api/book/${record.id}/file`,
    cached: Boolean(record.cached),
    pinned: Boolean(record.pinned),
    inShelf: Boolean(record.in_shelf),
    addedAt: record.created_at,
  };
}

/** 从「书目卡片 id」或「书架记录 id」定位到 books 记录；必要时向书源取详情 */
async function resolveRecord(user, id, { refresh = false } = {}) {
  let record = getBookById(id);
  let sourceRow = record
    ? record.source_id === 'local'
      ? LOCAL_SOURCE_ROW
      : sourceRowFor(user, record.source_id)
    : null;

  if (!record) {
    const parts = splitBookId(id);
    if (!parts) throw notFound('书籍不存在');
    sourceRow = sourceRowFor(user, parts.sourceId);
    if (!sourceRow) throw notFound('书源不存在或已停用');
    record = findBookForUser(user.id, parts.sourceId, parts.key);
    if (!record) {
      const detail = await withSourceError(() => fetchBookDetail({ sourceRow, key: parts.key }));
      record = insertBook({
        id: randomId(12),
        userId: user.id,
        sourceId: sourceRow.id,
        key: parts.key,
        title: detail.title,
        author: detail.author,
        cover: detail.cover,
        summary: detail.summary,
        lang: detail.lang,
        format: detail.format,
        url: detail.mode === 'file' ? detail.fileUrl || detail.url : detail.url,
        downloads: detail.downloads,
        chapters: detail.chapters,
        totalChapters: detail.totalChapters,
        inShelf: false,
      });
    }
  }

  if (!sourceRow) throw notFound('书源不存在或已停用');

  // 目录缺失或过期时刷新
  const chapters = chaptersOf(record);
  const unchangedFreshness =
    Date.now() - new Date(record.updated_at).getTime() > CHAPTER_FRESH_MS;
  const stale =
    refresh ||
    (record.format === 'stream'
      ? chapters.length === 0 || unchangedFreshness
      : // 整本文件：没缓存、没有候选地址、或存的还是 /ebooks/*.images 这类旧变体
        // （那是另一个版本，章数会少），都补一次详情拿规范缓存地址
        (!record.cached &&
          (!record.downloads_json || !/\/cache\/epub\//.test(String(record.url || '')))));
  if (stale) {
    try {
      const detail = await withSourceError(() => fetchBookDetail({ sourceRow, key: record.key }));
      record = updateBook(record.id, {
        title: record.title || detail.title,
        author: record.author || detail.author,
        cover: record.cover || detail.cover,
        summary: record.summary || detail.summary,
        chapters: detail.chapters.length ? detail.chapters : chapters,
        totalChapters: detail.totalChapters || record.total_chapters,
        url: detail.mode === 'file' ? detail.fileUrl || detail.url : detail.url || record.url,
        downloads: detail.downloads || [],
        format: detail.format || record.format,
      });
    } catch (error) {
      if (chapters.length === 0) throw sourceFailed(`取目录失败：${error.message}`);
      // 有旧目录就先顶着用
    }
  }
  return { record, sourceRow };
}

function mimeFor(filePath) {
  return /\.epub$/i.test(filePath) ? 'application/epub+zip' : 'text/plain; charset=utf-8';
}

function streamFile(res, filePath, filename) {
  const stat = fs.statSync(filePath);
  res.writeHead(200, {
    'content-type': mimeFor(filePath),
    'content-length': stat.size,
    'content-disposition': `inline; filename*=UTF-8''${encodeURIComponent(filename || path.basename(filePath))}`,
    'cache-control': 'private, max-age=3600',
  });
  fs.createReadStream(filePath).pipe(res);
}

/**
 * 同一章并发去重：翻页 + 预取常常同时请求同一章，没有它就会把源站打两次。
 * 结果写进 chapter_cache，后续请求直接命中缓存。
 */
const chapterInflight = new Map();

function loadChapterShared({ record, sourceRow, chapter, idx }) {
  const key = `${record.id}:${idx}`;
  const running = chapterInflight.get(key);
  if (running) return running;
  if (process.env.LUNARREAD_DEBUG) console.log(`[chapter] 去重后发起上游抓取 ${key}`);
  const task = (async () => {
    try {
      const result = await fetchChapter({ sourceRow, book: record, chapter });
      writeChapterCache(record.id, idx, result.title, result.html);
      return result;
    } catch (error) {
      throw sourceFailed(String(error?.message || error));
    }
  })();
  chapterInflight.set(key, task);
  task.finally(() => chapterInflight.delete(key));
  return task;
}

/**
 * 已知限速很狠的主站 → 更快镜像。gutenberg.pglaf.org 实测单连接快 2~5 倍，
 * 分片并发后差距更大；老记录里存的候选可能只有主站，这里顺手补上镜像。
 */
const FAST_MIRRORS = [['https://www.gutenberg.org/', 'https://gutenberg.pglaf.org/']];

function withMirrorFirst(url) {
  for (const [from, to] of FAST_MIRRORS) {
    if (url.startsWith(from)) return [url.replace(from, to), url];
  }
  return [url];
}

function downloadCandidates(record) {
  const urls = [];
  // Gutenberg 的书 key 就是 ebook id：直接拼规范缓存地址，不必依赖详情页（老记录里常是别的变体）
  if (record.source_id === 'gutenberg' && /^\d+$/.test(String(record.key || ''))) {
    const id = record.key;
    urls.push(`https://gutenberg.pglaf.org/cache/epub/${id}/pg${id}.epub`);
    urls.push(`https://www.gutenberg.org/cache/epub/${id}/pg${id}.epub`);
  }
  if (record.url) urls.push(...withMirrorFirst(record.url));
  try {
    for (const item of JSON.parse(record.downloads_json || '[]')) {
      if (item?.url && /\.(epub|txt)(\?|$)/i.test(item.url)) urls.push(...withMirrorFirst(item.url));
    }
  } catch {
    /* 旧记录没有候选列表 */
  }
  // 规范缓存地址（/cache/epub/<id>/pg<id>.epub）优先：/ebooks/*.images 这类变体是另一个版本，章数会少
  const rank = (url) => {
    if (/\/cache\/epub\//.test(url)) return 0;
    if (/\.epub\d*\.(images|noimages)|\.kf8|\.kindle/i.test(url)) return 2;
    return 1;
  };
  return [...new Set(urls)].sort((a, b) => rank(a) - rank(b));
}

/** 同一本书的下载只跑一次：详情页预取与用户点开阅读会同时触发 */
const fileInflight = new Map();

function ensureFile(record) {
  const key = record.id;
  const running = fileInflight.get(key);
  if (running) return running;
  const task = (async () => {
    await remediateCache(record);
    return ensureFileInner(record);
  })().finally(() => fileInflight.delete(key));
  fileInflight.set(key, task);
  return task;
}

/** 缓存体检：结构损坏直接删；缓存超过 6 小时再和远端比一次大小（防半截文件） */
async function remediateCache(record) {
  if (!(record.file_path && fs.existsSync(record.file_path))) return;

  const check = validateBookFile(record.file_path, record.format);
  if (!check.ok) {
    console.warn(`[books] 缓存损坏已清除：${record.title}（${check.reason}）`);
    resetCache(record);
    return;
  }

  const age = Date.now() - new Date(record.updated_at).getTime();
  if (age <= 6 * 3600 * 1000) return;
  const remote = await remoteFileSize(record.url || record.file_path);
  const local = fs.statSync(record.file_path).size;
  if (remote > 0 && remote !== local) {
    console.warn(`[books] 缓存与远端不一致（本地 ${local} / 远端 ${remote}），重新下载：${record.title}`);
    resetCache(record);
  }
}

function resetCache(record) {
  try {
    fs.rmSync(record.file_path, { force: true });
  } catch {
    /* 忽略 */
  }
  updateBook(record.id, { filePath: null, cached: false });
  record.file_path = null;
  record.cached = 0;
}

/** 打开详情页时顺手把整本文件拉下来，等用户点「阅读」时通常已经就绪 */
function prefetchFile(record) {
  if (record.format === 'stream' || record.cached || fileInflight.has(record.id)) return;
  ensureFile(record).catch(() => {
    /* 预取失败不影响浏览，真正点开时会带更长的重试 */
  });
}

async function ensureFileInner(record) {
  if (record.file_path && fs.existsSync(record.file_path)) return record;
  const candidates = downloadCandidates(record);
  if (candidates.length === 0) throw badRequest('这本书没有可下载的文件地址');

  let lastError = null;
  for (const url of candidates) {
    try {
      // 单个候选只给 60 秒，超时就换下一个，避免卡在某个慢镜像上
      const { filePath, ext } = await downloadBookFileTo({
        url,
        destPath: path.join(paths.books, record.id),
        timeoutMs: 60000,
      });
      return updateBook(record.id, { filePath, cached: true, format: ext, url });
    } catch (error) {
      lastError = error;
    }
  }
  throw Object.assign(new Error(`下载失败：${lastError?.message || '未知原因'}`), { status: 502, code: 'SOURCE_FAILED' });
}

export function registerBookRoutes(router) {
  router.get('/api/search', async ({ query, res, user }) => {
    const q = String(query.q || '').trim();
    if (!q) throw badRequest('请输入搜索词');
    const limit = clampInt(query.limit, 1, 30, 12);
    const rows = selectSourceRows(user, query.sources);
    if (rows.length === 0) throw badRequest('没有启用的书源');
    const result = await searchAll({ q, sources: rows, limit });
    sendOk(res, result);
  });

  // 流式搜索（SSE）：每个源一回来就推一条 group，慢源不再拖住快源。
  // /api/search 保留给不支持 SSE 的客户端兜底。
  router.get('/api/search/stream', async ({ req, res, query, user }) => {
    const q = String(query.q || '').trim();
    if (!q) throw badRequest('请输入搜索词');
    const limit = clampInt(query.limit, 1, 30, 12);
    // 停用的源不参与流式搜索，totalSources 按真正会跑的源数算
    const rows = selectSourceRows(user, query.sources).filter((row) => row.enabled);
    if (rows.length === 0) throw badRequest('没有启用的书源');

    // 这些头必须在第一条事件前写好：no-transform + x-accel-buffering 让 nginx 之类不攒包
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });

    let gone = false; // 客户端断开或流已收尾，之后不再写
    const markGone = () => {
      if (!res.writableEnded) gone = true;
    };
    req.on('close', markGone);
    res.on('close', markGone);
    res.on('error', markGone); // 断开时的 EPIPE/ECONNRESET 不能冒成未捕获异常

    /** 逐条 flush 一个 SSE 事件；断开之后一律空操作，绝不抛错 */
    const send = (event, data) => {
      if (gone || res.writableEnded || res.destroyed) {
        gone = true;
        return;
      }
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    // 15 秒一次注释心跳，防止中间代理按空闲超时断流
    const ping = setInterval(() => {
      if (gone || res.writableEnded || res.destroyed) return;
      res.write(': ping\n\n');
    }, 15_000);
    ping.unref?.();

    try {
      send('start', { query: q, totalSources: rows.length });
      const result = await searchStream({
        q,
        sources: rows,
        limit,
        // 客户端走了以后 onGroup 退化成 no-op，剩下的源照常跑完只是不写
        onGroup: async (group) => {
          send('group', group);
        },
      });
      send('done', result);
    } catch (error) {
      // 只有整体性失败才发 error（单源失败已经在 group.error 里）
      send('error', { code: error?.code || 'SOURCE_FAILED', message: String(error?.message || error) });
    } finally {
      clearInterval(ping);
      if (!gone && !res.writableEnded && !res.destroyed) res.end();
    }
  });

  router.get('/api/explore', async ({ query, res, user }) => {
    const rows = selectSourceRows(user, query.sources);
    const limit = clampInt(query.limit, 1, 30, 12);
    const result = await exploreAll({ sources: rows, limit });
    sendOk(res, result);
  });

  router.get('/api/book/:id', async ({ params, res, user }) => {
    const { record, sourceRow } = await resolveRecord(user, params.id, {
      refresh: params.id ? false : false,
    });
    prefetchFile(record); // 后台预下载，用户点阅读时就不用等
    const progress = getProgress(user.id, record.id);
    sendOk(res, { book: serializeBook(record, sourceRow), inShelf: Boolean(record.in_shelf), progress });
  });

  router.get('/api/book/:id/chapter/:idx', async ({ params, res, user }) => {
    const { record, sourceRow } = await resolveRecord(user, params.id);
    if (record.format !== 'stream') throw badRequest('整本文件书源由浏览器解析，无分章接口');
    const chapters = chaptersOf(record);
    const idx = clampInt(params.idx, 0, Math.max(chapters.length - 1, 0), 0);
    const chapter = chapters[idx];
    if (!chapter) throw notFound('章节不存在');

    const cached = readChapterCache(record.id, idx);
    if (cached && cached.html) {
      return sendOk(res, {
        index: idx,
        title: cached.title || chapter.title,
        html: cached.html,
        prev: idx > 0 ? idx - 1 : null,
        next: idx + 1 < chapters.length ? idx + 1 : null,
        total: chapters.length,
      });
    }

    const payload = await loadChapterShared({ record, sourceRow, chapter, idx });
    sendOk(res, {
      index: idx,
      title: payload.title || chapter.title,
      html: payload.html,
      prev: idx > 0 ? idx - 1 : null,
      next: idx + 1 < chapters.length ? idx + 1 : null,
      total: chapters.length,
    });
  });

  router.get('/api/book/:id/file', async ({ params, res, user }) => {
    const { record } = await resolveRecord(user, params.id);
    if (record.format === 'stream') throw badRequest('该书籍没有整本文件');
    const ready = await ensureFile(record);
    streamFile(res, ready.file_path, `${record.title}.${ready.format}`);
  });

  router.post('/api/book/:id/cache', async ({ params, res, user }) => {
    const { record, sourceRow } = await resolveRecord(user, params.id);
    if (record.format !== 'stream') {
      const ready = await ensureFile(record);
      const size = fs.statSync(ready.file_path).size;
      return sendOk(res, { cached: true, size, chapters: 0 });
    }
    // 分章源：预取前几章，方便离线试读
    const chapters = chaptersOf(record);
    const until = Math.min(chapters.length, 5);
    let done = 0;
    for (let idx = 0; idx < until; idx += 1) {
      if (readChapterCache(record.id, idx)) {
        done += 1;
        continue;
      }
      try {
        const result = await fetchChapter({ sourceRow, book: record, chapter: chapters[idx] });
        writeChapterCache(record.id, idx, result.title, result.html);
        done += 1;
      } catch {
        break;
      }
    }
    sendOk(res, { cached: done > 0, size: null, chapters: done });
  });

  router.post('/api/book/:id/refresh', async ({ params, res, user }) => {
    const { record, sourceRow } = await resolveRecord(user, params.id, { refresh: true });
    sendOk(res, { book: serializeBook(record, sourceRow) });
  });

  router.get('/api/img', async ({ query, res }) => {
    const url = String(query.url || '');
    if (!url) throw badRequest('缺少 url');
    const image = await proxyImage(url, paths.covers);
    res.writeHead(200, {
      'content-type': image.type || 'image/jpeg',
      'content-length': image.buffer.length,
      'cache-control': 'public, max-age=604800',
    });
    res.end(image.buffer);
  });

  router.get(
    '/api/health',
    async ({ res }) => {
      sendOk(res, { ok: true, version: '0.1.0', uptime: Math.round(process.uptime()) });
    },
    { public: true },
  );
}

export { resolveRecord, serializeBook, chaptersOf };
