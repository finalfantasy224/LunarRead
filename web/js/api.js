// web/js/api.js —— 后端调用封装
// 统一处理：同源 cookie、JSON 编解码、{ok,data,error} 解包、401 事件、错误 toast。
// 契约见 docs/CONTRACT.md 第 3 节。

import { toast, proxyImg } from './ui.js';

export class ApiError extends Error {
  constructor(message, { code = 'ERROR', status = 0 } = {}) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

export const isApiError = (error) => error instanceof ApiError;

// 401 只广播一次，避免同页面并发请求弹出多次跳转
let unauthorizedAt = 0;
function broadcastUnauthorized() {
  const now = Date.now();
  if (now - unauthorizedAt < 800) return;
  unauthorizedAt = now;
  window.dispatchEvent(new CustomEvent('lr:unauthorized'));
}

function buildQuery(query) {
  if (!query) return '';
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === '') continue;
    params.set(key, String(value));
  }
  const text = params.toString();
  return text ? `?${text}` : '';
}

async function request(path, { method = 'GET', body, query, raw = false, silent = false, headers = {} } = {}) {
  const url = path + buildQuery(query);
  const init = { method, credentials: 'include', headers: { ...headers } };
  if (body !== undefined && body !== null) {
    init.headers['Content-Type'] = 'application/json';
    init.body = typeof body === 'string' ? body : JSON.stringify(body);
  }

  let response;
  try {
    response = await fetch(url, init);
  } catch (cause) {
    const error = new ApiError('无法连接服务器，请确认后端已启动', { code: 'NETWORK', status: 0 });
    error.cause = cause;
    if (!silent) toast(error.message, { type: 'error' });
    throw error;
  }

  // 需要原始响应（二进制文件 / 流）时直接交给调用方
  if (raw) {
    if (response.status === 401) {
      broadcastUnauthorized();
      throw new ApiError('登录已过期，请重新登录', { code: 'UNAUTHORIZED', status: 401 });
    }
    if (!response.ok) {
      const message = `下载失败（HTTP ${response.status}）`;
      if (!silent) toast(message, { type: 'error' });
      throw new ApiError(message, { code: `HTTP_${response.status}`, status: response.status });
    }
    return response;
  }

  const text = await response.text();
  let payload = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }

  if (response.status === 401) {
    broadcastUnauthorized();
    throw new ApiError(payload?.error?.message || '登录已过期，请重新登录', { code: 'UNAUTHORIZED', status: 401 });
  }

  if (!response.ok || !payload || payload.ok === false) {
    const message = payload?.error?.message || `请求失败（HTTP ${response.status}）`;
    const error = new ApiError(message, {
      code: payload?.error?.code || `HTTP_${response.status}`,
      status: response.status,
    });
    if (!silent) toast(message, { type: 'error' });
    throw error;
  }

  return payload.ok === true ? payload.data : payload;
}

/* ==================== 通用动词 ==================== */

export const get = (path, options) => request(path, options);
export const post = (path, body, options) => request(path, { ...options, method: 'POST', body });
export const put = (path, body, options) => request(path, { ...options, method: 'PUT', body });
export const patch = (path, body, options) => request(path, { ...options, method: 'PATCH', body });
export const del = (path, options) => request(path, { ...options, method: 'DELETE' });

// 阅读器需要原始响应（EPUB/TXT 二进制），保留 Response 让调用方自己处理
export const fetchRaw = (path, options) => request(path, { ...options, raw: true });

/* ==================== 3.1 账号 ==================== */

export const authStatus = (options) => get('/api/auth/status', { silent: true, ...options });
export const setup = (username, password) => post('/api/auth/setup', { username, password });
export const register = (username, password) => post('/api/auth/register', { username, password });
export const login = (username, password) => post('/api/auth/login', { username, password });
export const logout = () => post('/api/auth/logout');
export const changePassword = (password) => post('/api/auth/password', { password });

/* ==================== 站点设置（仅 admin 可改） ==================== */

export const getSettings = (options) => get('/api/settings', options);
export const saveSettings = (changes) => put('/api/settings', changes);

/* ==================== 3.2 书源 ==================== */

export const listSources = (options) => get('/api/sources', options);
// extra 用于 OPDS：后端读顶层 url/name，附上以便两版实现都可用
export const importSources = (kind, payload, extra) => post('/api/sources/import', { kind, payload, ...(extra || {}) });
export const updateSource = (id, changes) => patch(`/api/sources/${encodeURIComponent(id)}`, changes);
export const deleteSource = (id) => del(`/api/sources/${encodeURIComponent(id)}`);
export const testSource = (id) => post(`/api/sources/${encodeURIComponent(id)}/test`);
export const sourceRaw = (id) => get(`/api/sources/${encodeURIComponent(id)}/raw`);

/* ==================== 3.3 搜索与发现 ==================== */

// sourceIds 为 null/空 表示全部书源
const sourcesParam = (ids) => (ids && ids.length ? ids.join(',') : 'all');

export const search = (q, sourceIds = null, options) =>
  get('/api/search', { query: { q, sources: sourcesParam(sourceIds) }, ...options });
export const explore = (sourceIds = null, options) =>
  get('/api/explore', { query: { sources: sourcesParam(sourceIds) }, ...options });

/* ==================== 3.3b 流式搜索（SSE） ==================== */

// GET /api/search/stream?q=&sources=all|id,id&limit=12
// 事件：start / group / done / error，另有 15s 一条注释心跳（浏览器自动忽略）。
// handlers: { onStart(payload), onGroup(group), onDone(payload), onError(err) }
// 返回 { close() }：调用方在 done、降级、切关键词时必须 close()，
// 否则服务端收尾后 EventSource 会自动重连，把整次搜索再跑一遍。
export function searchStream(q, sourceIds = null, handlers = {}) {
  const { onStart, onGroup, onDone, onError } = handlers;
  const url = `/api/search/stream${buildQuery({ q, sources: sourcesParam(sourceIds), limit: 12 })}`;
  let closed = false;
  let source = null;

  const close = () => {
    if (closed) return;
    closed = true;
    if (source) {
      source.close();
      source = null;
    }
  };

  // 单条事件解析失败只丢这一条，不打断整条流
  const parse = (event) => {
    try {
      return JSON.parse(event.data);
    } catch {
      return null;
    }
  };

  if (typeof EventSource === 'undefined') {
    queueMicrotask(() => onError?.(new ApiError('当前浏览器不支持流式搜索', { code: 'UNSUPPORTED' })));
    return { close };
  }

  try {
    source = new EventSource(url);
  } catch (cause) {
    queueMicrotask(() => onError?.(new ApiError('无法建立流式连接', { code: 'NETWORK' })));
    return { close };
  }

  source.addEventListener('start', (event) => {
    if (closed) return;
    const payload = parse(event);
    if (payload) onStart?.(payload);
  });

  source.addEventListener('group', (event) => {
    if (closed) return;
    const payload = parse(event);
    if (payload) onGroup?.(payload);
  });

  source.addEventListener('done', (event) => {
    if (closed) return;
    const payload = parse(event) || {};
    close(); // 服务端已收尾，主动断开，避免自动重连
    onDone?.(payload);
  });

  // 注意：服务端推的 event: error 与传输层错误都叫 error，
  // 用 data 是否存在区分；只挂 addEventListener，避免再赋值 onerror 重复触发。
  source.addEventListener('error', (event) => {
    if (closed) return;
    if (typeof event.data === 'string' && event.data) {
      const payload = parse(event) || {};
      const error = new ApiError(payload.message || '流式搜索失败', { code: payload.code || 'STREAM_ERROR' });
      error.fatal = false;
      onError?.(error);
      return;
    }
    // 传输层：readyState=CLOSED 表示 404 / 类型不对 / 被拒，浏览器不会再重连
    const fatal = !source || source.readyState === EventSource.CLOSED;
    if (fatal) close();
    const error = new ApiError(fatal ? '流式搜索接口不可用' : '流式连接中断', {
      code: fatal ? 'STREAM_UNAVAILABLE' : 'STREAM_BROKEN',
    });
    error.fatal = fatal;
    onError?.(error);
  });

  return { close };
}

/* ==================== 3.4 书籍与阅读 ==================== */

export const book = (id, options) => get(`/api/book/${encodeURIComponent(id)}`, options);
export const chapter = (id, index) => get(`/api/book/${encodeURIComponent(id)}/chapter/${index}`);
export const bookFileUrl = (id) => `/api/book/${encodeURIComponent(id)}/file`;
export const cacheBook = (id) => post(`/api/book/${encodeURIComponent(id)}/cache`);

/* ==================== 3.5 书架与进度 ==================== */

export const shelf = (options) => get('/api/shelf', options);
export const addShelf = (id) => post('/api/shelf', { id });
export const removeShelf = (bookId) => del(`/api/shelf/${encodeURIComponent(bookId)}`);
export const patchShelf = (bookId, changes) => patch(`/api/shelf/${encodeURIComponent(bookId)}`, changes);
export const saveProgress = (payload, options) => post('/api/progress', payload, options);
export const getProgress = (bookId) => get(`/api/progress/${encodeURIComponent(bookId)}`);
// 后端返回 {prefs:{...}}，这里直接给调用方 prefs 本体
export const getPrefs = (options) =>
  get('/api/prefs', options).then((data) => (data && data.prefs) || {});
export const savePrefs = (prefs) => put('/api/prefs', prefs, { silent: true });

/* ==================== 3.6 杂项 ==================== */

export const health = () => get('/api/health', { silent: true });
export const stats = (options) => get('/api/stats', options);
export const imgUrl = (url) => proxyImg(url);
