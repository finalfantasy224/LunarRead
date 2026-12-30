import crypto from 'node:crypto';

export const ID_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

export function nowIso() {
  return new Date().toISOString();
}

export function randomId(bytes = 9) {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function b64url(value) {
  return Buffer.from(String(value), 'utf8').toString('base64url');
}

export function unb64url(value) {
  return Buffer.from(String(value), 'base64url').toString('utf8');
}

/** BookCard.id = `${sourceId}~${base64url(key)}` */
export function makeBookId(sourceId, key) {
  return `${sourceId}~${b64url(key)}`;
}

export function splitBookId(id) {
  const at = String(id || '').indexOf('~');
  if (at <= 0) return null;
  const sourceId = id.slice(0, at);
  let key;
  try {
    key = unb64url(id.slice(at + 1));
  } catch {
    return null;
  }
  if (!sourceId || !key) return null;
  return { sourceId, key };
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function textOf(value, max = 400) {
  const text = String(value ?? '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > max ? text.slice(0, max) + '…' : text;
}

export function clampInt(value, min, max, fallback) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

export function uniqueBy(list, pick) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const key = pick(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

/** 词法洗牌式去重：标题+作者归一化，去掉书名号/空白/标点 */
export function normalizeTitle(title = '') {
  return String(title)
    .replace(/[《》「」『』〈〉()（）\[\]【】\s·:：!！?？,，.。'"]/g, '')
    .toLowerCase();
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 极简并发闸门 */
export function createLimiter(concurrency) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= concurrency || queue.length === 0) return;
    active += 1;
    const job = queue.shift();
    Promise.resolve()
      .then(job.fn)
      .then(job.resolve, job.reject)
      .finally(() => {
        active -= 1;
        next();
      });
  };
  return (fn) =>
    new Promise((resolve, reject) => {
      queue.push({ fn, resolve, reject });
      next();
    });
}
