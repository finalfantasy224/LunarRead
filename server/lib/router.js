import { parseCookies } from './auth.js';
import { sessionUser } from './db.js';

const JSON_LIMIT = 2 * 1024 * 1024;
const RAW_LIMIT = 80 * 1024 * 1024;

export class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const badRequest = (message) => new HttpError(400, 'BAD_REQUEST', message);
export const unauthorized = (message = '请先登录') => new HttpError(401, 'UNAUTHORIZED', message);
export const forbidden = (message = '没有权限') => new HttpError(403, 'FORBIDDEN', message);
export const notFound = (message = '未找到') => new HttpError(404, 'NOT_FOUND', message);
export const conflict = (message) => new HttpError(409, 'CONFLICT', message);
export const sourceFailed = (message) => new HttpError(502, 'SOURCE_FAILED', message);

export function readBody(req, limit = JSON_LIMIT) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new HttpError(413, 'PAYLOAD_TOO_LARGE', '请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const buffer = await readBody(req);
  if (buffer.length === 0) return {};
  try {
    return JSON.parse(buffer.toString('utf8'));
  } catch {
    throw badRequest('请求体不是合法 JSON');
  }
}

export function createRouter() {
  const routes = [];

  const add = (method, pattern, handler, options = {}) => {
    const keys = [];
    const regex = new RegExp(
      '^' +
        pattern
          .split('/')
          .map((part) => {
            if (part.startsWith(':')) {
              keys.push(part.slice(1));
              return '([^/]+)';
            }
            return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          })
          .join('/') +
        '/?$',
    );
    routes.push({ method, regex, keys, handler, options });
  };

  const get = (pattern, handler, options) => add('GET', pattern, handler, options);
  const post = (pattern, handler, options) => add('POST', pattern, handler, options);
  const patch = (pattern, handler, options) => add('PATCH', pattern, handler, options);
  const put = (pattern, handler, options) => add('PUT', pattern, handler, options);
  const del = (pattern, handler, options) => add('DELETE', pattern, handler, options);

  function match(method, pathname) {
    let pathMatched = false;
    for (const route of routes) {
      const found = route.regex.exec(pathname);
      if (!found) continue;
      pathMatched = true;
      if (route.method !== method) continue;
      const params = {};
      route.keys.forEach((key, i) => {
        params[key] = decodeURIComponent(found[i + 1] || '');
      });
      return { route, params };
    }
    return pathMatched ? { methodMismatch: true } : null;
  }

  async function handle(req, res, url) {
    const hit = match(req.method, url.pathname);
    if (!hit) throw notFound('接口不存在');
    if (hit.methodMismatch) throw new HttpError(405, 'METHOD_NOT_ALLOWED', '方法不允许');

    const { route, params } = hit;
    const cookies = parseCookies(req.headers.cookie || '');
    const token = cookies.lr_sid || '';
    const user = route.options.public ? sessionUser(token) || null : sessionUser(token);
    if (!route.options.public && !user) throw unauthorized();

    const query = Object.fromEntries(url.searchParams.entries());
    let body = null;
    if (req.method === 'POST' || req.method === 'PATCH' || req.method === 'PUT') {
      if (route.options.raw) {
        body = await readBody(req, RAW_LIMIT);
      } else {
        body = await readJson(req);
      }
    }

    return route.handler({ req, res, url, params, query, body, user, token, cookies });
  }

  return { add, get, post, patch, put, del, handle, routes };
}

export function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

export function sendOk(res, data = {}) {
  sendJson(res, 200, { ok: true, data });
}

export function sendError(res, error) {
  const status = error?.status || 500;
  const code = error?.code || 'INTERNAL';
  const message = error?.message || '服务器内部错误';
  if (status >= 500) console.error('[api]', code, message, error?.stack || '');
  sendJson(res, status, { ok: false, error: { code, message } });
}
