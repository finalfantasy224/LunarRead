import fsForCache from 'node:fs';
import path from 'node:path';
import { createFetcher, isPrivateHost, assertPublicUrl } from '../lib/fetch.js';
import { sanitizeChapterHtml, extractMainText, textToHtml, readableLength } from '../lib/sanitize.js';
import { makeBookId, uniqueBy, clampInt, normalizeTitle } from '../lib/util.js';
import { getSetting, getSourceRow, listSourceRows, recordSourceStat, upsertBuiltinSource } from '../lib/db.js';

const BUILTIN_FILES = ['./gutenberg.js', './standardebooks.js', './ctext.js', './gushiwen.js', './zdic.js'];

/**
 * 搜索/推荐结果的短时缓存：公版站很慢，重复搜索不该再等一次。
 * 注意「空结果」和「失败」也要缓存——否则每次进首页都会重新去等最慢/最挂的那个源。
 * 有效期跟随后台设置「搜索缓存时长」（0 = 关闭缓存）。
 */
const RESULT_CACHE = new Map();
const CACHE_MAX = 500;
const NEGATIVE_TTL_MS = 90 * 1000; // 失败：90 秒内不重复重试
const EMPTY_TTL_MS = 2 * 60 * 1000; // 空结果：2 分钟内复用

function searchTtlMs() {
  const hours = Number(getSetting('searchCacheTtlHours', 10));
  if (!Number.isFinite(hours) || hours <= 0) return 0;
  return Math.min(168, hours) * 3600 * 1000;
}

/** 按结果类型决定缓存时长（成功/空/失败三档） */
function ttlFor({ items, error }, baseTtl) {
  if (baseTtl <= 0) return 0;
  if (error) return Math.min(NEGATIVE_TTL_MS, baseTtl);
  if (!items || items.length === 0) return Math.min(EMPTY_TTL_MS, baseTtl);
  return baseTtl;
}

function cacheGet(key) {
  const hit = RESULT_CACHE.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expires) {
    RESULT_CACHE.delete(key);
    return null;
  }
  return hit.value;
}

function cacheSet(key, value, ttl) {
  if (RESULT_CACHE.size >= CACHE_MAX) RESULT_CACHE.delete(RESULT_CACHE.keys().next().value);
  RESULT_CACHE.set(key, { value, expires: Date.now() + ttl });
}

const builtinAdapters = new Map(); // id -> { meta, search, detail, chapter, explore }

export async function initBuiltins() {
  for (const file of BUILTIN_FILES) {
    try {
      const mod = await import(file);
      if (!mod?.meta?.id) continue;
      builtinAdapters.set(mod.meta.id, mod);
      upsertBuiltinSource({
        id: mod.meta.id,
        name: mod.meta.name || mod.meta.id,
        kind: 'builtin',
        lang: mod.meta.lang || null,
        // 有些内置源受目标站反爬限制（例如需要自备 API key），默认停用，由用户决定是否启用
        enabled: mod.meta.enabledByDefault !== false,
        spec: { note: mod.meta.note || '', capabilities: mod.meta.capabilities || [] },
      });
    } catch (error) {
      console.warn(`[sources] 内置书源 ${file} 未加载：${error.message}`);
    }
  }
  return [...builtinAdapters.keys()];
}

export function builtinIds() {
  return [...builtinAdapters.keys()];
}

/** 为一次请求创建被抓取上下文（限速/超时/编码都在 lib/fetch.js 里） */
export function createSourceCtx(sourceId, { limit = 12 } = {}) {
  const log = (level, message) => {
    if (level === 'error') console.error(`[source:${sourceId}]`, message);
    else if (level === 'warn') console.warn(`[source:${sourceId}]`, message);
    else if (process.env.LUNARREAD_DEBUG) console.log(`[source:${sourceId}]`, message);
  };
  const fetcher = createFetcher({ prefix: `source:${sourceId}`, log });
  return {
    ...fetcher,
    limit,
    log,
    clean: (html, baseUrl) => sanitizeChapterHtml(html, baseUrl),
    mainText: (html) => sanitizeChapterHtml(extractMainText(html)),
    textToHtml,
    readableLength,
  };
}

/** 取某个书源行的适配器（内置 / legado / opds） */
export async function adapterForRow(row) {
  if (!row) return null;
  if (row.builtin) return builtinAdapters.get(row.id) || null;
  let spec = {};
  try {
    spec = JSON.parse(row.spec_json || '{}');
  } catch {
    spec = {};
  }
  if (row.kind === 'legado') {
    const { createLegadoAdapter } = await import('./legado.js');
    return createLegadoAdapter(spec);
  }
  if (row.kind === 'opds') {
    const { createOpdsAdapter } = await import('./opds.js');
    return createOpdsAdapter(spec);
  }
  return null;
}

export function normalizeCard(sourceRow, card) {
  if (!card) return null;
  const key = String(card.key ?? card.url ?? card.title ?? '').trim();
  if (!key) return null;
  const title = String(card.title || '').trim() || '未命名';
  const format = ['epub', 'txt', 'stream'].includes(card.format) ? card.format : 'stream';
  return {
    id: makeBookId(sourceRow.id, key),
    sourceId: sourceRow.id,
    key,
    title,
    author: String(card.author || '').trim(),
    cover: card.cover ? String(card.cover) : null,
    format,
    size: Number.isFinite(card.size) ? card.size : null,
    summary: card.summary ? String(card.summary) : null,
    url: card.url ? String(card.url) : null,
    lang: card.lang ? String(card.lang) : sourceRow.lang || null,
  };
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 超时（${Math.round(ms / 1000)}s）`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** 单源的搜索结果缓存键：聚合搜索与流式搜索共用同一份缓存 */
function searchCacheKey(row, q, limit) {
  return `s|${row.id}|${q}|${limit}`;
}

/** 单源结果组的空壳（不含 items/error 的填充） */
function groupBase(row) {
  return { sourceId: row.id, sourceName: row.name, sourceKind: row.kind, items: [], error: null };
}

/**
 * 单源搜索主体：调适配器取原始卡片 → 归一化去重 → 回写缓存。
 * 这里不读缓存（调用方决定先推缓存还是直接跑网络），单源异常就地转成 group.error。
 */
async function searchOneSourceNetwork(row, { q, limit, timeoutMs }) {
  const base = groupBase(row);
  const startedAt = Date.now();
  try {
    const adapter = await adapterForRow(row);
    if (!adapter?.search) return { ...base, error: '该书源不支持搜索' };
    const ctx = createSourceCtx(row.id, { limit });
    const raw = await withTimeout(Promise.resolve(adapter.search({ q, limit, ctx })), timeoutMs, row.name);
    const items = uniqueBy(
      (Array.isArray(raw) ? raw : []).map((card) => normalizeCard(row, card)).filter(Boolean),
      (card) => `${normalizeTitle(card.title)}|${card.author}`,
    ).slice(0, limit);
    recordSourceStatSafe(row.id, { ok: true, ms: Date.now() - startedAt });
    return { ...base, items };
  } catch (error) {
    const message = String(error?.message || error);
    recordSourceStatSafe(row.id, { ok: false, ms: Date.now() - startedAt, error: message });
    return { ...base, error: message };
  }
}

/** 统计写库不该影响搜索本身 */
function recordSourceStatSafe(sourceId, stat) {
  try {
    recordSourceStat(sourceId, stat);
  } catch {
    /* 忽略统计失败 */
  }
}

function cacheFilled(group, key, baseTtl) {
  const ttl = ttlFor(group, baseTtl ?? searchTtlMs());
  if (ttl > 0 && key) cacheSet(key, { items: group.items, error: group.error }, ttl);
  return group;
}

/** 单源搜索（先查缓存，未命中再跑网络） */
async function searchOneSource(row, opts) {
  const key = searchCacheKey(row, opts.q, opts.limit);
  const cached = cacheGet(key);
  if (cached) {
    return { ...groupBase(row), items: cached.items || [], error: cached.error || null, cached: true };
  }
  const group = await searchOneSourceNetwork(row, opts);
  return cacheFilled(group, key);
}

/** 聚合搜索：并发跑各源，单源失败只影响该组 */
export async function searchAll({ q, sources, limit = 12, timeoutMs = 25000 }) {
  const started = Date.now();
  const rows = sources.filter((row) => row.enabled);
  const groups = await Promise.all(rows.map((row) => searchOneSource(row, { q, limit, timeoutMs })));
  groups.sort((a, b) => b.items.length - a.items.length || a.sourceName.localeCompare(b.sourceName, 'zh'));
  return { query: q, tookMs: Date.now() - started, groups };
}

/**
 * 流式聚合搜索：每个源一完成就立刻 onGroup 推出去，不等最慢的源。
 * 命中缓存的源在网络请求开始前就先推完，让「搜过的词」几乎瞬时出结果。
 */
export async function searchStream({ q, sources, limit = 12, timeoutMs = 25000, onGroup, onStart }) {
  const started = Date.now();
  const rows = sources.filter((row) => row.enabled);
  // onGroup 由调用方提供（SSE 写事件）；它自己出错不能把整个搜索带崩
  const emit = async (group) => {
    if (typeof onGroup !== 'function') return;
    try {
      await onGroup(group);
    } catch {
      /* 推送失败（客户端已断开等）不影响其它源 */
    }
  };
  try {
    onStart?.();
  } catch {
    /* 开始事件失败同样不影响搜索 */
  }

  // 第一阶段：缓存命中的源同步推完，然后才发起网络请求
  const pending = [];
  for (const row of rows) {
    const cached = cacheGet(searchCacheKey(row, q, limit));
    if (!cached) {
      pending.push(row);
      continue;
    }
    await emit({ ...groupBase(row), items: cached.items || [], error: cached.error || null, cached: true });
  }

  // 第二阶段：其余源并发跑，谁先回来先推谁
  await Promise.all(
    pending.map(async (row) => {
      const group = await searchOneSourceNetwork(row, { q, limit, timeoutMs });
      await emit(cacheFilled(group, searchCacheKey(row, q, limit)));
    }),
  );

  return { query: q, tookMs: Date.now() - started, sources: rows.length };
}

export async function exploreAll({ sources, limit = 12, timeoutMs = 25000 }) {
  const rows = sources.filter((row) => row.enabled);
  const groups = await Promise.all(
    rows.map(async (row) => {
      const base = { sourceId: row.id, sourceName: row.name, sourceKind: row.kind, items: [], error: null };
      const cacheKey = `e|${row.id}|${limit}`;
      const cached = cacheGet(cacheKey);
      if (cached) return { ...base, items: cached.items || [], error: cached.error || null, cached: true };
      try {
        const adapter = await adapterForRow(row);
        if (!adapter?.explore) return { ...base, error: '该书源没有推荐内容' };
        const ctx = createSourceCtx(row.id, { limit });
        const raw = await withTimeout(Promise.resolve(adapter.explore({ limit, ctx })), timeoutMs, row.name);
        const items = uniqueBy(
          (Array.isArray(raw) ? raw : []).map((card) => normalizeCard(row, card)).filter(Boolean),
          (card) => card.key,
        ).slice(0, limit);
        const group = { ...base, items };
        const ttl = ttlFor(group, Math.min(searchTtlMs(), 30 * 60 * 1000));
        if (ttl > 0) cacheSet(cacheKey, { items, error: null }, ttl);
        return group;
      } catch (error) {
        const group = { ...base, error: String(error?.message || error) };
        const ttl = ttlFor(group, Math.min(searchTtlMs(), 30 * 60 * 1000));
        if (ttl > 0) cacheSet(cacheKey, { items: [], error: group.error }, ttl);
        return group;
      }
    }),
  );
  return { groups: groups.filter((group) => group.items.length > 0) };
}

/** 书籍详情：源上取元数据 + 目录，统一成前端 Book */
export async function fetchBookDetail({ sourceRow, key, timeoutMs = 25000 }) {
  const adapter = await adapterForRow(sourceRow);
  if (!adapter?.detail) throw Object.assign(new Error('该书源不支持详情'), { status: 400 });
  const ctx = createSourceCtx(sourceRow.id, { limit: 5000 });
  const detail = await withTimeout(Promise.resolve(adapter.detail({ key, ctx })), timeoutMs, sourceRow.name);
  if (!detail) throw Object.assign(new Error('书源没有返回书籍信息'), { status: 502 });

  const format = ['epub', 'txt'].includes(detail.format) ? detail.format : 'stream';
  const chapters = (detail.chapters || []).map((chapter, index) => ({
    index,
    title: String(chapter.title || `第 ${index + 1} 章`).trim(),
    key: String(chapter.key ?? chapter.url ?? index),
  }));

  // 整本文件书源：给一个单章占位，前端按文件自行分章
  if (format !== 'stream' && chapters.length === 0) {
    chapters.push({ index: 0, title: '全文', key: 'file' });
  }

  const fileUrl = detail.downloads?.find((d) => /epub|plain|text/.test(d.mime || '') || /\.(epub|txt)$/i.test(d.url || ''))?.url
    || detail.url
    || null;

  return {
    sourceId: sourceRow.id,
    sourceName: sourceRow.name,
    key,
    downloads: detail.downloads || [],
    title: String(detail.title || '未命名').trim(),
    author: String(detail.author || '').trim(),
    cover: detail.cover || null,
    summary: detail.summary || null,
    lang: detail.lang || sourceRow.lang || null,
    format,
    mode: format === 'stream' ? 'stream' : 'file',
    url: detail.url || null,
    totalChapters: chapters.length,
    chapters,
    fileUrl: format === 'stream' ? null : fileUrl,
    downloads: detail.downloads || [],
  };
}

/** 抓一章正文（stream 源）：返回净化后的 html */
export async function fetchChapter({ sourceRow, book, chapter, timeoutMs = 25000 }) {
  const adapter = await adapterForRow(sourceRow);
  if (!adapter?.chapter) throw Object.assign(new Error('该书源不支持分章阅读'), { status: 400 });
  const ctx = createSourceCtx(sourceRow.id, { limit: 1 });
  const result = await withTimeout(
    Promise.resolve(adapter.chapter({ key: book.key, chapterKey: chapter.key, index: chapter.index, ctx })),
    timeoutMs,
    sourceRow.name,
  );
  const html = typeof result === 'string' ? result : result?.html;
  // 中文书源里五言绝句只有 20~30 字，门槛按语种放宽（空页/验证页仍会被拦下）
  const minChars = sourceRow.lang === 'zh' ? 8 : 40;
  if (!html || readableLength(html) < minChars) {
    throw Object.assign(new Error('这一章没有抓到正文（可能被反爬或页面改版）'), { status: 502, code: 'SOURCE_FAILED' });
  }
  const baseUrl = book.url || null;
  return {
    title: String((typeof result === 'object' && result?.title) || chapter.title || '').trim(),
    html: sanitizeChapterHtml(html, baseUrl || undefined),
  };
}

/**
 * 流式下载整本文件到磁盘：大书（60MB 上限）不再整块驻留内存。
 * 边下边写临时文件，成功后按魔数判断 epub/txt 并改名，失败清理。
 * @returns {{ filePath: string, ext: 'epub'|'txt', size: number }}
 */
/**
 * 校验下载结果：EPUB 必须是完整 zip（有 PK\x03\x04 头 + 末尾 EOCD），
 * TXT 不能含大量 NUL。分片下载一旦有分片少字节，zip 仍能打开但内容残缺，
 * 表现为「章节不全」——所以必须在入库前挡住。
 */
/**
 * 走一遍 ZIP 中央目录：每条记录的本地头签名必须对得上。
 * 只查 EOCD 不够——分片拼错时目录还在、数据段已经错位，解出来就是「章节文件全丢」。
 */
function validateEpubZip(filePath, size) {
  const fd = fsForCache.openSync(filePath, 'r');
  try {
    const tailSize = Math.min(66 * 1024, size);
    const tail = Buffer.alloc(tailSize);
    fsForCache.readSync(fd, tail, 0, tailSize, size - tailSize);
    const eocdRel = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    if (eocdRel < 0) return { ok: false, reason: 'EPUB 缺少中央目录（下载不完整）' };
    const eocdPos = size - tailSize + eocdRel;
    const eocd = Buffer.alloc(22);
    fsForCache.readSync(fd, eocd, 0, 22, eocdPos);
    const entries = eocd.readUInt16LE(10);
    const cdSize = eocd.readUInt32LE(12);
    const cdOffset = eocd.readUInt32LE(16);
    if (cdOffset + cdSize > size) return { ok: false, reason: 'EPUB 中央目录越界（文件被截断）' };

    const cd = Buffer.alloc(cdSize);
    fsForCache.readSync(fd, cd, 0, cdSize, cdOffset);
    let at = 0;
    let counted = 0;
    const localHeader = Buffer.alloc(4);
    while (at + 46 <= cd.length) {
      if (cd.readUInt32LE(at) !== 0x02014b50) break;
      const nameLen = cd.readUInt16LE(at + 28);
      const extraLen = cd.readUInt16LE(at + 30);
      const commentLen = cd.readUInt16LE(at + 32);
      const localOffset = cd.readUInt32LE(at + 42);
      if (localOffset + 4 > size) return { ok: false, reason: 'EPUB 条目偏移越界（下载错位）' };
      fsForCache.readSync(fd, localHeader, 0, 4, localOffset);
      if (localHeader.readUInt32LE(0) !== 0x04034b50) {
        return { ok: false, reason: 'EPUB 条目数据错位（分片拼接异常）' };
      }
      counted += 1;
      at += 46 + nameLen + extraLen + commentLen;
    }
    if (counted === 0) return { ok: false, reason: 'EPUB 中央目录为空' };
    if (entries !== 0xffff && counted !== entries) {
      return { ok: false, reason: `EPUB 条目数不符（期望 ${entries}，实际 ${counted}）` };
    }
    return { ok: true, size, entries: counted };
  } finally {
    fsForCache.closeSync(fd);
  }
}

export function validateBookFile(filePath, ext, { total = null } = {}) {
  const size = fsForCache.statSync(filePath).size;
  if (Number.isFinite(total) && total > 0 && size !== total) {
    return { ok: false, reason: `文件大小不符（期望 ${total}，实际 ${size}）` };
  }
  if (size < 1024) return { ok: false, reason: '文件太小，可能不是正文' };

  const readAt = (offset, length) => {
    const fd = fsForCache.openSync(filePath, 'r');
    try {
      const buffer = Buffer.alloc(length);
      fsForCache.readSync(fd, buffer, 0, length, offset);
      return buffer;
    } finally {
      fsForCache.closeSync(fd);
    }
  };

  const head = readAt(0, 16);
  if (head.subarray(0, 16).toString('latin1').trimStart().startsWith('<')) {
    return { ok: false, reason: '站点返回了网页而不是书文件（可能需要人机验证）' };
  }
  if (ext === 'epub') {
    if (!(head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04)) {
      return { ok: false, reason: 'EPUB 头不正确，文件可能被截断' };
    }
    return validateEpubZip(filePath, size);
  }
  const sample = readAt(0, Math.min(8192, size));
  if (sample.includes(0)) return { ok: false, reason: '文本文件里出现二进制内容，可能下载错位' };
  return { ok: true, size };
}

/** 远端文件总长（一次 Range 探测），用来发现「缓存是旧版/半截」 */
export async function remoteFileSize(url, timeoutMs = 10000) {
  try {
    const response = await fetch(url, {
      headers: { range: 'bytes=0-0', 'user-agent': 'lunarread/0.1' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const range = response.headers.get('content-range') || '';
    const type = String(response.headers.get('content-type') || '');
    try {
      await response.body?.cancel?.();
    } catch {
      /* 忽略 */
    }
    // 只信 Content-Range 里的真实总长；错误页/HTML 的 Content-Length 不能当文件大小
    if (response.status === 206) {
      const total = Number(/\/(\d+)$/.exec(range)?.[1] || 0);
      if (total > 0) return total;
    }
    if (response.ok && !/text\/html/i.test(type)) {
      const length = Number(response.headers.get('content-length') || 0);
      if (length > 0) return length;
    }
    return 0;
  } catch {
    return 0;
  }
}

/**
 * 分片并发下载：这类网络对单连接限速很狠（实测 15~34KB/s），
 * 同一文件用 4 路 Range 并发通常能把吞吐拉高 3 倍以上。
 * 返回 null 表示服务器不支持 Range，调用方回退到单连接下载。
 */
async function downloadParallel({ url, destPath, timeoutMs = 60000, maxBytes = 60 * 1024 * 1024, concurrency = 4, chunkSize = 512 * 1024 }) {
  const probe = await fetch(url, { headers: { range: 'bytes=0-1' }, signal: AbortSignal.timeout(15000) });
  if (probe.status !== 206) {
    probe.body?.cancel?.().catch?.(() => {});
    return null;
  }
  const contentRange = probe.headers.get('content-range') || ''; // bytes 0-1/1151583
  const total = Number(/\/(\d+)$/.exec(contentRange)?.[1] || 0);
  probe.body?.cancel?.().catch?.(() => {});
  if (!total || total > maxBytes || total <= chunkSize) return null;

  const chunks = [];
  for (let start = 0; start < total; start += chunkSize) {
    chunks.push({ start, end: Math.min(total - 1, start + chunkSize - 1) });
  }

  const buffers = new Array(chunks.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < chunks.length) {
      const index = cursor;
      cursor += 1;
      const { start, end } = chunks[index];
      let lastError = null;
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        try {
          const response = await fetch(url, {
            headers: { range: `bytes=${start}-${end}`, 'user-agent': 'lunarread/0.1' },
            signal: AbortSignal.timeout(timeoutMs),
          });
          if (response.status !== 206) throw new Error(`HTTP ${response.status}`);
          const buffer = Buffer.from(await response.arrayBuffer());
          const expected = end - start + 1;
          if (buffer.length !== expected) {
            throw new Error(`分片长度不符（期望 ${expected}，实际 ${buffer.length}）`);
          }
          buffers[index] = buffer;
          lastError = null;
          break;
        } catch (error) {
          lastError = error;
        }
      }
      if (lastError) throw lastError;
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, chunks.length) }, worker));

  const written = buffers.reduce((sum, buffer) => sum + (buffer?.length || 0), 0);
  if (written !== total) throw new Error(`分片合计 ${written} 字节，与文件总长 ${total} 不符`);

  const tmp = `${destPath}.part`;
  const handle = fsForCache.openSync(tmp, 'w');
  try {
    for (const buffer of buffers) fsForCache.writeSync(handle, buffer);
  } finally {
    fsForCache.closeSync(handle);
  }
  return { total };
}

export async function downloadBookFileTo({ url, destPath, timeoutMs = 90000, maxBytes = 60 * 1024 * 1024, attempts = 3 }) {
  const { pipeline } = await import('node:stream/promises');
  const { Readable, Transform } = await import('node:stream');
  assertPublicUrl(url);

  const tmp = `${destPath}.part`;
  const deadline = Date.now() + 5 * 60 * 1000; // 整体最多 5 分钟，避免线程被一本书占死
  let total = 0;
  let head = Buffer.alloc(0);
  let lastError = null;

  const counter = () =>
    new Transform({
      transform(chunk, _enc, callback) {
        total += chunk.length;
        if (total > maxBytes) {
          callback(new Error(`文件超过 ${Math.round(maxBytes / 1024 / 1024)}MB 上限`));
          return;
        }
        if (head.length < 8) head = Buffer.concat([head, chunk.subarray(0, 8 - head.length)]);
        callback(null, chunk);
      },
    });

  /** 从断点续传一次；resumeFrom>0 时服务端必须回 206，否则丢弃重下 */
  async function streamOnce(resumeFrom) {
    const headers = { 'user-agent': 'lunarread/0.1', accept: 'application/epub+zip,text/plain,*/*' };
    if (resumeFrom > 0) headers.range = `bytes=${resumeFrom}-`;
    const flags = resumeFrom > 0 ? 'a' : 'w';

    const write = async (source) => {
      await pipeline(source, counter(), fsForCache.createWriteStream(tmp, { flags }));
    };

    try {
      const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(timeoutMs), headers });
      if (!response.ok && response.status !== 206) throw Object.assign(new Error(`HTTP ${response.status}`), { fallback: true });
      if (resumeFrom > 0 && response.status !== 206) {
        // 服务端不支持断点续传：丢掉已下载的部分重来
        total = 0;
        head = Buffer.alloc(0);
        fsForCache.rmSync(tmp, { force: true });
        return streamOnce(0);
      }
      if (!response.body) throw new Error('响应没有内容');
      await write(Readable.fromWeb(response.body));
      return;
    } catch (error) {
      if (error?.message?.includes('上限')) throw error;
      // 换 node:https 再试一次（部分线路 undici 会稳定失败）
      const https = await import('node:https');
      const savedTotal = total;
      const savedHead = head;
      await new Promise((resolve, reject) => {
        const request = https.request(url, { family: 4, timeout: timeoutMs, headers }, (response) => {
          if (response.statusCode !== 200 && response.statusCode !== 206) {
            response.resume();
            reject(new Error(`HTTP ${response.statusCode}`));
            return;
          }
          if (resumeFrom > 0 && response.statusCode !== 206) {
            total = 0;
            head = Buffer.alloc(0);
            fsForCache.rmSync(tmp, { force: true });
            response.resume();
            reject(Object.assign(new Error('服务端不支持断点续传'), { restart: true }));
            return;
          }
          write(response).then(resolve, reject);
        });
        request.on('timeout', () => request.destroy(new Error('下载超时')));
        request.on('error', reject);
        request.end();
      }).catch((error) => {
        if (!error?.restart) {
          total = savedTotal;
          head = savedHead;
        }
        throw error;
      });
    }
  }

  try {
    // 先试分片并发（大文件提速明显），不支持 Range 时返回 null
    if (attempts >= 1 && maxBytes > 1024 * 1024) {
      try {
        const parallel = await downloadParallel({ url, destPath, timeoutMs, maxBytes });
        if (parallel) {
          const tmpPath = `${destPath}.part`;
          const headBytes = fsForCache.readFileSync(tmpPath).subarray(0, 16);
          const ext = headBytes[0] === 0x50 && headBytes[1] === 0x4b ? 'epub' : 'txt';
          const check = validateBookFile(tmpPath, ext, { total: parallel.total });
          if (!check.ok) throw new Error(check.reason);
          const filePath = `${destPath}.${ext}`;
          fsForCache.renameSync(tmpPath, filePath);
          return { filePath, ext, size: parallel.total };
        }
      } catch (error) {
        // 并行失败就回退到单连接续传流程
        try {
          fsForCache.rmSync(`${destPath}.part`, { force: true });
        } catch {
          /* 忽略 */
        }
        total = 0;
        head = Buffer.alloc(0);
        lastError = error;
      }
    }

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        await streamOnce(total);
        break;
      } catch (error) {
        lastError = error;
        if (error?.restart) continue; // 服务端不支持续传，已经重置过状态
        if (Date.now() > deadline || total >= maxBytes) break;
        // 已下载的部分保留，下次带 Range 续上（大文件被限速/掐断时很常见）
        await new Promise((resolve) => setTimeout(resolve, 600 * attempt));
      }
    }

    if (total < 1024) throw lastError || new Error('下载到的文件太小，可能不是正文');
    const ext = head[0] === 0x50 && head[1] === 0x4b ? 'epub' : 'txt';
    const check = validateBookFile(tmp, ext);
    if (!check.ok) throw new Error(check.reason);
    const filePath = `${destPath}.${ext}`;
    fsForCache.renameSync(tmp, filePath);
    return { filePath, ext, size: total };
  } catch (error) {
    try {
      fsForCache.rmSync(tmp, { force: true });
    } catch {
      /* 清理失败忽略 */
    }
    throw error;
  }
}

/**
 * 封面磁盘缓存的轻度淘汰：只按「文件数 + 总大小」兜底，避免长期运行把磁盘吃满。
 * 每次抓新图后记账，每 25 次检查一次（readdir+stat 有成本，不必每次都跑）。
 */
let imageWrites = 0;
export function evictCacheDir(dir, { maxFiles = 600, maxBytes = 96 * 1024 * 1024 } = {}) {
  try {
    const files = fsForCache.readdirSync(dir).filter((name) => name.endsWith('.bin'));
    if (files.length <= maxFiles) {
      const sizes = files.reduce((sum, name) => sum + (fsForCache.statSync(path.join(dir, name)).size || 0), 0);
      if (sizes <= maxBytes) return 0;
    }
    const entries = files.map((name) => {
      const full = path.join(dir, name);
      const stat = fsForCache.statSync(full);
      return { full, size: stat.size, at: stat.mtimeMs };
    });
    entries.sort((a, b) => a.at - b.at); // 最旧的先删
    let total = entries.reduce((sum, item) => sum + item.size, 0);
    let count = entries.length;
    let removed = 0;
    for (const item of entries) {
      if (count <= maxFiles && total <= maxBytes) break;
      fsForCache.rmSync(item.full, { force: true });
      fsForCache.rmSync(item.full + '.json', { force: true });
      total -= item.size;
      count -= 1;
      removed += 1;
    }
    return removed;
  } catch {
    return 0;
  }
}

/** 图片代理（封面），带磁盘缓存 */
export async function proxyImage(rawUrl, cacheDir) {
  const url = assertPublicUrl(rawUrl);
  const cached = path.join(cacheDir, `${Buffer.from(url.href).toString('base64url')}.bin`);
  const fs = await import('node:fs');
  const meta = cached + '.json';
  if (fs.existsSync(cached) && fs.existsSync(meta)) {
    try {
      const info = JSON.parse(fs.readFileSync(meta, 'utf8'));
      return { ...info, buffer: fs.readFileSync(cached), cached: true };
    } catch {
      /* 缓存损坏，重新抓 */
    }
  }
  const fetcher = createFetcher({ prefix: 'image' });
  const response = await fetcher.fetch(url.href, { as: 'bytes', timeoutMs: 15000, maxBytes: 8 * 1024 * 1024, headers: { accept: 'image/*' } });
  if (!response.ok) throw Object.assign(new Error(`图片抓取失败（HTTP ${response.status}）`), { status: 502 });
  const type = response.contentType || '';
  if (!/^image\//.test(type)) throw Object.assign(new Error('目标不是图片'), { status: 502 });
  fs.writeFileSync(cached, response.bytes);
  fs.writeFileSync(meta, JSON.stringify({ type, at: Date.now() }));
  imageWrites += 1;
  if (imageWrites % 25 === 0) setImmediate(() => evictCacheDir(cacheDir));
  return { type, buffer: response.bytes, cached: false };
}

/** 本地导入书籍的虚拟书源行 */
export const LOCAL_SOURCE_ROW = {
  id: 'local',
  owner_id: null,
  builtin: 1,
  kind: 'local',
  name: '本地导入',
  spec_json: '{}',
  enabled: 1,
  lang: null,
};

export function selectSourceRows(user, selector) {
  const rows = listSourceRows(user?.id || 0);
  if (!selector || selector === 'all') return rows;
  const wanted = new Set(String(selector).split(',').map((item) => item.trim()).filter(Boolean));
  return rows.filter((row) => wanted.has(row.id));
}

export function sourceRowFor(user, sourceId) {
  const row = getSourceRow(sourceId);
  if (!row) return null;
  if (row.builtin) return row;
  if (row.owner_id !== user?.id) return null;
  return row;
}

export { isPrivateHost, clampInt };
