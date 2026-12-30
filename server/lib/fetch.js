import http from 'node:http';
import https from 'node:https';
import iconv from 'iconv-lite';
import { createLimiter, sleep } from './util.js';

const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const MAX_BYTES = 40 * 1024 * 1024;
const MIN_GAP_MS = 250; // 同一主机的最小请求间隔，礼貌抓取
const globalLimiter = createLimiter(6);

const hostState = new Map(); // host -> { last, limiter }

function stateOf(host) {
  let state = hostState.get(host);
  if (!state) {
    state = { last: 0, limiter: createLimiter(3) };
    hostState.set(host, state);
  }
  return state;
}

const PRIVATE_HOST =
  /^(localhost|0\.|10\.|127\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|::1|\[::1\]|.*\.local)$/i;

const ALLOW_LOCAL = process.env.LUNARREAD_ALLOW_LOCAL === '1';

export function isPrivateHost(hostname = '') {
  if (ALLOW_LOCAL) return false; // 仅用于本地联调/自建书源测试
  return PRIVATE_HOST.test(String(hostname).replace(/^\[|\]$/g, ''));
}

export function assertPublicUrl(raw) {
  let url;
  try {
    url = new URL(String(raw));
  } catch {
    throw new Error('无效的链接');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('仅支持 http/https');
  if (isPrivateHost(url.hostname)) throw new Error('拒绝访问内网地址');
  return url;
}

function charsetFromContentType(contentType = '') {
  const hit = /charset=["']?([\w-]+)/i.exec(contentType);
  return hit ? hit[1].toLowerCase() : null;
}

function charsetFromHtml(bytes) {
  const head = bytes.subarray(0, 4096).toString('latin1');
  const hit =
    /<meta[^>]+charset=["']?([\w-]+)/i.exec(head) ||
    /content=["'][^"']*charset=([\w-]+)/i.exec(head);
  return hit ? hit[1].toLowerCase() : null;
}

function decode(bytes, charset) {
  const label = (charset || 'utf-8').toLowerCase();
  if (label === 'utf-8' || label === 'utf8') {
    return bytes.toString('utf8');
  }
  if (!iconv.encodingExists(label)) return bytes.toString('utf8');
  return iconv.decode(bytes, label);
}

/** 先按 utf-8 严格解码，失败则回退 gb18030（老中文站常见） */
function decodeAuto(bytes) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return iconv.decode(bytes, 'gb18030');
  }
}

export function createCookieJar() {
  const jar = new Map(); // host -> Map(name -> value)
  return {
    header(host) {
      const map = jar.get(host);
      if (!map || map.size === 0) return null;
      return [...map.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
    },
    remember(host, setCookieHeaders) {
      if (!setCookieHeaders) return;
      const list = Array.isArray(setCookieHeaders) ? setCookieHeaders : [setCookieHeaders];
      const map = jar.get(host) || new Map();
      for (const line of list) {
        const pair = String(line).split(';')[0];
        const eq = pair.indexOf('=');
        if (eq <= 0) continue;
        map.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
      }
      jar.set(host, map);
    },
  };
}

const sharedJar = createCookieJar();

export function createLogger(prefix) {
  return (level, message) => {
    const tag = `[${prefix}]`;
    if (level === 'warn') console.warn(tag, message);
    else if (level === 'error') console.error(tag, message);
    else if (process.env.LUNARREAD_DEBUG) console.log(tag, message);
  };
}

/**
 * ctx.fetch —— 书源适配器统一的抓取入口。
 * 返回 { status, ok, url, headers, text?, bytes?, json? }
 */
/**
 * 兜底通道：Node 内置 fetch 走 undici，在某些跨境线路上会对目标站点稳定失败（curl 正常）。
 * 这里改用 node:https + 强制 IPv4，成功率高得多。
 */
function nodeFetch(targetUrl, { method = 'GET', headers = {}, body = null, timeoutMs = 20000, maxBytes = MAX_BYTES, redirects = 3 }) {
  return new Promise((resolve, reject) => {
    let current;
    try {
      current = assertPublicUrl(targetUrl);
    } catch (error) {
      reject(error);
      return;
    }
    const send = (url, left) => {
      const lib = url.protocol === 'https:' ? https : http;
      const request = lib.request(
        {
          protocol: url.protocol,
          hostname: url.hostname,
          port: url.port || (url.protocol === 'https:' ? 443 : 80),
          path: url.pathname + url.search,
          method,
          family: 4,
          servername: url.protocol === 'https:' ? url.hostname : undefined,
          headers: { host: url.hostname, ...headers },
        },
        (response) => {
          const status = response.statusCode || 0;
          const location = response.headers.location;
          if (status >= 300 && status < 400 && location && left > 0) {
            response.resume();
            try {
              send(new URL(location, url), left - 1);
            } catch (error) {
              reject(error);
            }
            return;
          }
          const chunks = [];
          let size = 0;
          response.on('data', (chunk) => {
            size += chunk.length;
            if (size > maxBytes) {
              request.destroy(new Error(`响应超过 ${Math.round(maxBytes / 1024 / 1024)}MB 上限`));
              return;
            }
            chunks.push(chunk);
          });
          response.on('end', () =>
            resolve({
              status,
              headers: response.headers,
              bytes: Buffer.concat(chunks),
              url: url.href,
              setCookies: response.headers['set-cookie'] || [],
            }),
          );
          response.on('error', reject);
        },
      );
      request.setTimeout(timeoutMs, () => request.destroy(new Error('请求超时')));
      request.on('error', reject);
      if (body) request.write(body);
      request.end();
    };
    send(current, redirects);
  });
}

export function createFetcher({ prefix = 'source', log = createLogger(prefix) } = {}) {
  async function fetchOnce(url) {
    const target = assertPublicUrl(url);
    const host = target.hostname;
    const state = stateOf(host);
    return state.limiter(async () => {
      const gap = MIN_GAP_MS - (Date.now() - state.last);
      if (gap > 0) await sleep(gap);
      state.last = Date.now();
      return target;
    });
  }

  const fetchCtx = {
    jar: sharedJar,
    log,
    async fetch(rawUrl, options = {}) {
      const {
        method = 'GET',
        headers = {},
        body = null,
        as = 'text',
        charset = null,
        timeoutMs = 20000,
        maxBytes = MAX_BYTES,
      } = options;

      const target = await fetchOnce(rawUrl);
      const host = target.hostname;
      return globalLimiter(async () => {
        const jarHeader = sharedJar.header(host);
        const init = {
          method,
          redirect: 'follow',
          signal: AbortSignal.timeout(timeoutMs),
          headers: {
            'user-agent': DEFAULT_UA,
            accept:
              'text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.9,*/*;q=0.8',
            'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
            ...(jarHeader ? { cookie: jarHeader } : {}),
            ...headers,
          },
        };
        if (body != null) init.body = body;

        let status;
        let ok;
        let finalUrl;
        let headerMap;
        let bytes;

        try {
          const response = await fetch(target, init);
          const chunks = [];
          let total = 0;
          if (response.body) {
            for await (const chunk of response.body) {
              total += chunk.length;
              if (total > maxBytes) {
                throw new Error(`响应超过 ${Math.round(maxBytes / 1024 / 1024)}MB 上限`);
              }
              chunks.push(chunk);
            }
          }
          sharedJar.remember(host, response.headers.getSetCookie?.() || null);
          status = response.status;
          ok = response.ok;
          finalUrl = response.url || target.href;
          headerMap = Object.fromEntries(response.headers.entries());
          bytes = Buffer.concat(chunks);
        } catch (error) {
          // undici 在某些线路上会稳定失败：换 node:https(IPv4) 再试一次
          log('debug', `内置 fetch 失败（${error?.message || error}），改用 https 通道重试`);
          const fallback = await nodeFetch(target.href, {
            method,
            headers: init.headers,
            body,
            timeoutMs,
            maxBytes,
          });
          sharedJar.remember(host, fallback.setCookies);
          status = fallback.status;
          ok = status >= 200 && status < 300;
          finalUrl = fallback.url;
          headerMap = fallback.headers;
          bytes = fallback.bytes;
        }

        const contentType = String(headerMap['content-type'] || '');
        const declaredLength = Number(headerMap['content-length'] || 0);
        const result = {
          status,
          ok,
          url: finalUrl,
          headers: headerMap,
          contentType,
          bytes,
          declaredLength: declaredLength || bytes.length,
        };
        if (as === 'text') {
          const explicit = charset || charsetFromContentType(contentType) || charsetFromHtml(bytes);
          result.text =
            explicit && /^(gb2312|gbk|gb18030|big5|iso-8859-1)$/i.test(explicit)
              ? decode(bytes, explicit)
              : decodeAuto(bytes);
        } else if (as === 'json') {
          const raw = decodeAuto(bytes);
          try {
            result.json = JSON.parse(raw);
          } catch {
            throw new Error('响应不是合法 JSON');
          }
          result.text = raw;
        }
        if (!result.ok) {
          const hint = result.status === 403 ? '站点拒绝访问（403）' : `请求失败（${result.status}）`;
          result.error = hint;
        }
        return result;
      });
    },
  };
  return fetchCtx;
}

export const USER_AGENT = DEFAULT_UA;
