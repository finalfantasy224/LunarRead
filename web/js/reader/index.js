// web/js/reader/index.js — 阅读器对外入口 createReader
// 两种数据模式：mode='stream' 按章拉服务端净化后的 HTML；mode='file' 拿原始文件在浏览器里解析。

import { loadEpub } from './epub.js';
import { loadText } from './text.js';
import { createView, normalizePrefs } from './view.js';

/** 进度上报节流窗口（毫秒）。 */
const PROGRESS_INTERVAL = 1200;
/** stream 模式章节缓存上限（含预取的下一章）。 */
const STREAM_CACHE_LIMIT = 6;

function isZip(buffer) {
  if (!buffer || buffer.byteLength < 4) return false;
  const head = new Uint8Array(buffer, 0, 4);
  return head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04;
}

/** 兼容外壳 api 返回 {ok,data} 与直接返回 data 两种封装。 */
function unwrap(payload) {
  if (payload && typeof payload === 'object') {
    if (payload.ok === false) {
      const detail = payload.error && (payload.error.message || payload.error.code);
      throw new Error(detail || '请求失败');
    }
    if ('data' in payload) return payload.data;
  }
  return payload;
}

/** 粗略判断字节流是不是可读文本：没有 NUL，且可打印字符占绝大多数。 */
function looksLikeText(buffer) {
  const bytes = new Uint8Array(buffer, 0, Math.min(buffer.byteLength, 512));
  if (!bytes.length) return false;
  let printable = 0;
  for (const byte of bytes) {
    if (byte === 0) return false;
    if (byte >= 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d) printable += 1;
  }
  return printable / bytes.length > 0.85;
}

function fileUrlOf(book, api) {
  const raw = book.fileUrl || (book.id ? '/api/book/' + encodeURIComponent(book.id) + '/file' : '');
  if (!raw) throw new Error('缺少原文件地址');
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(raw)) return raw;
  if (raw.startsWith('/')) return raw;
  const base = api && api.baseUrl ? String(api.baseUrl).replace(/\/+$/, '') : '';
  return base ? base + '/' + raw : raw;
}

function describe(error) {
  const message = error && error.message ? String(error.message) : '';
  return message || '加载失败，请重试';
}

/**
 * 创建阅读器。
 * @param {object} options
 * @param {HTMLElement} options.host 占满视口的容器
 * @param {object} options.book GET /api/book/:id 的 book
 * @param {object} options.api 外壳 api 模块（get/post，可选 baseUrl）
 * @param {object|null} options.initial {chapter, ratio, locator}
 * @param {object} options.prefs 排版偏好
 * @param {Function} options.onProgress 进度上报（已节流）
 * @param {Function} options.onPrefsChange 排版变更
 * @param {Function} options.onTitle 书名确定
 * @param {Function} options.onExit 退出阅读器
 * @returns {Promise<object>} controller {goTo, next, prev, setPrefs, getPrefs, destroy}
 */
export async function createReader(options = {}) {
  const { host, book, api, initial, prefs, onProgress, onPrefsChange, onTitle, onExit } = options;
  if (!host || typeof host.appendChild !== 'function') throw new Error('createReader: host 必须是容器元素');
  if (!book || !book.id) throw new Error('createReader: book 缺失或没有 id');

  const start = initial && typeof initial === 'object' ? initial : null;
  const startChapter = start && Number.isFinite(Number(start.chapter)) ? Math.max(0, Number(start.chapter)) : 0;

  let source = null;
  let index = startChapter;
  let loadedIndex = -1;
  let loadToken = 0;
  let destroyed = false;
  let progressTimer = 0;
  let lastReport = 0;
  const ratios = new Map();

  const view = createView({
    host,
    prefs,
    handlers: {
      onExit: () => { if (typeof onExit === 'function') onExit(); },
      onPrev: () => { step(-1); },
      onNext: () => { step(1); },
      onSeek: ({ index: target, ratio }) => { goChapter(target, { ratio }); },
      onLinkChapter: (target, anchor) => { goChapter(target, anchor ? { locator: anchor } : {}); },
      onPrefsChange: (next) => { if (typeof onPrefsChange === 'function') onPrefsChange(next); },
      onScroll: () => { reportProgress(false); },
    },
  });

  /* --------------------------------------------------------- 数据源 */

  async function readChapter(path) {
    if (api && typeof api.get === 'function') return unwrap(await api.get(path));
    const response = await fetch(path, {
      credentials: 'same-origin',
      headers: { accept: 'application/json' },
    });
    if (!response.ok) throw new Error('请求章节失败（HTTP ' + response.status + '）');
    return unwrap(await response.json());
  }

  function createStreamSource() {
    const listed = Array.isArray(book.chapters) ? book.chapters : [];
    const chapters = listed.map((chapter, position) => ({
      index: position,
      title: (chapter && chapter.title) || '第' + (position + 1) + '章',
    }));
    const knownTotal = Number(book.totalChapters) || listed.length;
    for (let position = chapters.length; position < knownTotal; position += 1) {
      chapters.push({ index: position, title: '第' + (position + 1) + '章' });
    }
    const cache = new Map();
    const inflight = new Map();
    let closed = false;

    function grow(total) {
      for (let position = chapters.length; position < total; position += 1) {
        chapters.push({ index: position, title: '第' + (position + 1) + '章' });
      }
    }

    function remember(position, record) {
      cache.delete(position);
      cache.set(position, record);
      while (cache.size > STREAM_CACHE_LIMIT) cache.delete(cache.keys().next().value);
    }

    function fetchChapter(position) {
      if (cache.has(position)) {
        const record = cache.get(position);
        remember(position, record);
        return Promise.resolve(record);
      }
      if (inflight.has(position)) return inflight.get(position);
      const request = (async () => {
        const payload = await readChapter('/api/book/' + encodeURIComponent(book.id) + '/chapter/' + position);
        if (!payload || typeof payload.html !== 'string') throw new Error('章节内容为空');
        if (Number.isFinite(Number(payload.total)) && Number(payload.total) > chapters.length) grow(Number(payload.total));
        const record = {
          index: position,
          title: payload.title || (chapters[position] ? chapters[position].title : ''),
          html: payload.html,
          total: payload.total,
        };
        if (!closed) remember(position, record);
        return record;
      })().finally(() => inflight.delete(position));
      inflight.set(position, request);
      return request;
    }

    return {
      kind: 'stream',
      chapters,
      async load(position) {
        const record = await fetchChapter(position);
        if (!closed && record.title && chapters[position]) chapters[position].title = record.title;
        return { html: record.html, title: record.title };
      },
      prefetch(position) {
        if (position < 0 || position >= chapters.length || cache.has(position)) return;
        fetchChapter(position).catch(() => {});
      },
      destroy() {
        closed = true;
        cache.clear();
        inflight.clear();
      },
    };
  }

  async function openFileSource() {
    const response = await fetch(fileUrlOf(book, api), { credentials: 'same-origin' });
    if (!response.ok) throw new Error('下载原文件失败（HTTP ' + response.status + '）');
    const buffer = await response.arrayBuffer();
    if (!buffer.byteLength) throw new Error('原文件为空');
    const name = book.title || '未命名';
    if (isZip(buffer)) return loadEpub({ buffer, name });
    // 有些源站把纯文本当成 epub 返回：能当文本读就不要报错。
    if (looksLikeText(buffer) || !/^epub$/i.test(String(book.format || ''))) return loadText({ buffer, name });
    throw new Error('EPUB 文件已损坏');
  }

  /* --------------------------------------------------------- 章节 */

  function reportProgress(force) {
    if (destroyed) return;
    if (!force && Date.now() - lastReport < PROGRESS_INTERVAL) {
      if (!progressTimer) {
        progressTimer = globalThis.setTimeout(() => { progressTimer = 0; reportProgress(true); }, PROGRESS_INTERVAL);
      }
      return;
    }
    lastReport = Date.now();
    if (typeof onProgress !== 'function') return;
    const payload = { chapter: index, ratio: view.readRatio(), locator: view.readLocator() };
    try { onProgress(payload); } catch (error) { console.error('[lr-reader] onProgress', error); }
  }

  function step(delta) {
    const total = source ? source.chapters.length : 0;
    const target = index + delta;
    if (target < 0) { view.toast('已经是第一章'); return Promise.resolve(); }
    if (target >= total) { view.toast('已经是最后一章'); return Promise.resolve(); }
    return goChapter(target);
  }

  /** 跳到某章：同章只滚动，换章则记忆旧章比例、渲染新章、预取下一章。 */
  async function goChapter(target, choices = {}) {
    if (!source || !source.chapters.length) return;
    const total = source.chapters.length;
    const bounded = Math.min(total - 1, Math.max(0, Number.isFinite(Number(target)) ? Math.floor(Number(target)) : 0));
    const inPlace = bounded === loadedIndex && !choices.reload;
    if (inPlace) {
      index = bounded;
      view.setIndex(bounded);
      const anchored = choices.locator ? view.scrollToAnchor(choices.locator) : false;
      if (!anchored && Number.isFinite(choices.ratio)) view.applyRatio(choices.ratio);
      view.syncProgress();
      return;
    }
    if (loadedIndex >= 0) ratios.set(loadedIndex, view.readRatio());
    const startRatio = Number.isFinite(choices.ratio) ? choices.ratio
      : (ratios.has(bounded) ? ratios.get(bounded) : 0);
    const token = (loadToken += 1);
    index = bounded;
    view.setIndex(bounded);
    view.setLoading(source.kind === 'stream' ? '正在加载第 ' + (bounded + 1) + ' 章…' : '正在排版…');
    try {
      const payload = await source.load(bounded);
      if (destroyed || token !== loadToken) return;
      // stream 源给 html 字符串，file 源给 DocumentFragment，这里统一成 render 的输入。
      const body = typeof payload === 'string' ? payload
        : (payload && (payload.fragment || payload.html)) || '';
      view.clearStatus();
      view.render(body, { index: bounded, ratio: startRatio, locator: choices.locator || '' });
      loadedIndex = bounded;
      if (source.prefetch) source.prefetch(bounded + 1);
      reportProgress(false);
    } catch (error) {
      if (destroyed || token !== loadToken) return;
      view.setError(describe(error), () => { goChapter(bounded, { reload: true, ratio: startRatio }); });
    }
  }

  /* --------------------------------------------------------- 启动 */

  async function boot() {
    view.setLoading('正在打开…');
    try {
      if (source && source.destroy) source.destroy();
      source = (book.mode === 'stream' || (!book.fileUrl && book.format === 'stream'))
        ? createStreamSource()
        : await openFileSource();
      if (destroyed) { if (source.destroy) source.destroy(); return; }
      if (!source.chapters.length) {
        view.setError('这本书没有可读章节');
        return;
      }
      const title = (book.title && String(book.title).trim()) || source.title || '未命名';
      view.setBook({ title });
      view.setChapters(source.chapters);
      if (typeof onTitle === 'function') {
        try { onTitle(title); } catch (error) { console.error('[lr-reader] onTitle', error); }
      }
      loadedIndex = -1;
      await goChapter(Math.min(startChapter, Math.max(0, source.chapters.length - 1)), {
        ratio: start ? Number(start.ratio) : 0,
        locator: start && start.locator ? String(start.locator) : '',
      });
    } catch (error) {
      if (destroyed) return;
      view.setError(describe(error), () => { boot(); });
    }
  }

  await boot();

  return {
    goTo(target) { return goChapter(target); },
    next() { return step(1); },
    prev() { return step(-1); },
    setPrefs(patch) { return view.setPrefs(patch); },
    getPrefs() { return view.getPrefs(); },
    get chapter() { return index; },
    get total() { return source ? source.chapters.length : 0; },
    async destroy() {
      if (destroyed) return;
      if (progressTimer) { globalThis.clearTimeout(progressTimer); progressTimer = 0; }
      reportProgress(true);
      destroyed = true;
      loadToken += 1;
      if (source && source.destroy) {
        try { source.destroy(); } catch (error) { /* 忽略 */ }
      }
      source = null;
      ratios.clear();
      view.destroy();
    },
  };
}

export { normalizePrefs };
