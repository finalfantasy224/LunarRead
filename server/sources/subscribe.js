import {
  deleteSourceRowById,
  listSourceRows,
  listSourcesBySubscription,
  remapBookSourceId,
  updateSubscription,
} from '../lib/db.js';
import { badRequest } from '../lib/router.js';
import { createFetcher } from '../lib/fetch.js';
import { nowIso } from '../lib/util.js';
import { buildSourceId, prepareLegadoSource, upsertOne } from './importer.js';

/**
 * 书源订阅（对标 LunaTV 的「配置源」）：
 * 站长把整份 legado 书源清单放在一个 URL 上（明文 JSON 或 base58/base64 编码），
 * 客户端订阅该 URL 后按需/定时拉取，整份替换该订阅下的书源。
 */

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_INDEX = new Map([...BASE58_ALPHABET].map((ch, i) => [ch, i]));
// base58 解码是 O(n²) 的大数乘法，超大内容会把事件循环卡死，直接拒绝并提示换明文
const MAX_BASE58_CHARS = 600_000;
const FETCH_TIMEOUT_MS = 20_000;
const FETCH_MAX_BYTES = 8 * 1024 * 1024;

/** base58 → Buffer（BigInt 手工实现，支持前导 '1' 即 0x00） */
export function decodeBase58(text) {
  const input = String(text || '');
  if (!input) throw badRequest('base58 内容为空');
  let num = 0n;
  for (const ch of input) {
    const digit = BASE58_INDEX.get(ch);
    if (digit === undefined) throw badRequest(`base58 内容含非法字符「${ch}」`);
    num = num * 58n + BigInt(digit);
  }
  let hex = num === 0n ? '' : num.toString(16);
  if (hex.length % 2 === 1) hex = '0' + hex;
  const body = hex ? Buffer.from(hex, 'hex') : Buffer.alloc(0);
  let zeros = 0;
  for (const ch of input) {
    if (ch !== '1') break;
    zeros += 1;
  }
  return Buffer.concat([Buffer.alloc(zeros), body]);
}

/** 把「可能是数组 / 可能包一层 sources」的值规整成书源数组；不像书源清单时返回 null */
function asSourceList(value) {
  let list = null;
  if (Array.isArray(value)) list = value;
  else if (value && typeof value === 'object') {
    if (Array.isArray(value.sources)) list = value.sources;
    else if (Array.isArray(value.bookSources)) list = value.bookSources;
    else list = [value];
  }
  if (!list) return null;
  const items = list.filter((item) => item && typeof item === 'object' && !Array.isArray(item));
  return items.length > 0 ? items : null;
}

function tryParseSources(text) {
  const raw = String(text || '').trim();
  if (!raw || !/^[[{]/.test(raw)) return null;
  try {
    return asSourceList(JSON.parse(raw));
  } catch {
    return null;
  }
}

function tryDecodeBase64(text) {
  const raw = String(text || '').replace(/\s+/g, '');
  if (!raw || !/^[A-Za-z0-9+/\-_]+={0,2}$/.test(raw)) return null;
  try {
    // 同时兼容标准 base64 与 URL-safe base64（- _）
    const buf = Buffer.from(raw.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    if (!buf.length) return null;
    return buf.toString('utf8');
  } catch {
    return null;
  }
}

/**
 * 解析订阅内容：明文 JSON → base58 → base64，第一个解出书源清单的即为结果。
 * @returns {{ sources: object[], format: 'json'|'base58'|'base64' }}
 */
export function decodeSubscriptionPayload(text) {
  const raw = String(text ?? '').trim();
  if (!raw) throw badRequest('订阅内容是空的');

  const direct = tryParseSources(raw);
  if (direct) return { sources: direct, format: 'json' };

  // base58
  const onlyB58 = /^[1-9A-HJ-NP-Za-km-z]+$/.test(raw);
  if (onlyB58) {
    if (raw.length > MAX_BASE58_CHARS) {
      throw badRequest(`base58 内容过大（超过 ${Math.round(MAX_BASE58_CHARS / 1000)}K 字符），请改用明文 JSON 订阅`);
    }
    let decoded = null;
    try {
      decoded = decodeBase58(raw).toString('utf8');
    } catch {
      decoded = null;
    }
    const list = decoded ? tryParseSources(decoded) : null;
    if (list) return { sources: list, format: 'base58' };
  }

  // base64
  const base64Text = tryDecodeBase64(raw);
  if (base64Text) {
    const list = tryParseSources(base64Text);
    if (list) return { sources: list, format: 'base64' };
  }

  throw badRequest('订阅内容既不是 JSON，也不是 base58/base64 编码');
}

/** 把底层错误翻成人话（网络/超时/SSRF 拒绝都不暴露英文栈） */
function readableError(error) {
  const message = String(error?.message || error || '').trim();
  if (!message) return '未知错误';
  if (/fetch failed|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up|network/i.test(message)) {
    return '网络请求失败（无法连接到订阅地址）';
  }
  if (/超时|timeout/i.test(message)) return '抓取订阅超时（超过 20 秒）';
  if (/超过 \d+MB 上限/.test(message)) return '订阅内容超过 8MB 上限';
  return message;
}

/** 抓订阅原始文本；失败抛中文错误 */
async function fetchSubscriptionText(url) {
  const target = String(url || '').trim();
  if (!/^https?:\/\//i.test(target)) throw badRequest('订阅地址需要以 http(s):// 开头');
  const fetcher = createFetcher({ prefix: 'subscriptions' });
  let response;
  try {
    response = await fetcher.fetch(target, {
      as: 'text',
      timeoutMs: FETCH_TIMEOUT_MS,
      maxBytes: FETCH_MAX_BYTES,
    });
  } catch (error) {
    throw badRequest(`抓取订阅失败：${readableError(error)}`);
  }
  if (!response?.ok) {
    throw badRequest(`订阅地址返回 ${response?.status || '未知状态'}，无法获取内容`);
  }
  const text = String(response.text || '').trim();
  if (!text) throw badRequest('订阅地址返回了空内容');
  return text;
}

/** 只抓取 + 解码，不写库（订阅「测试」用） */
export async function previewSubscription(url) {
  const text = await fetchSubscriptionText(url);
  const { sources, format } = decodeSubscriptionPayload(text);
  return {
    ok: true,
    format,
    count: sources.length,
    sample: sources.slice(0, 5).map((item) => ({
      name: String(item?.bookSourceName || '').trim() || '（未命名）',
    })),
  };
}

/** 从 sources 行里取站点地址（用作书源身份） */
function sourceUrlOf(row) {
  try {
    const spec = JSON.parse(row?.spec_json || '{}');
    return String(spec.bookSourceUrl || '').trim();
  } catch {
    return '';
  }
}

/** 统计某个订阅名下的书源数量 */
function countSubscriptionSources(ownerId, subscriptionId) {
  return listSourceRows(ownerId).filter((row) => row.subscription_id === subscriptionId).length;
}

export function countSourcesOf(sub) {
  return countSubscriptionSources(sub.owner_id, sub.id);
}

// 同一个订阅同时只跑一个同步：重复请求直接复用进行中的 Promise
const inflight = new Map();

async function doSync({ user, sub }) {
  const subId = sub.id;
  const ownerId = user?.id ?? sub.owner_id;
  try {
    const text = await fetchSubscriptionText(sub.url);
    // 先解码再动数据库：解码失败时旧源原样保留
    const { sources } = decodeSubscriptionPayload(text);
    if (sources.length > 200) throw badRequest('订阅一次最多包含 200 个书源');

    const previous = listSourcesBySubscription(subId);
    const byUrl = new Map();
    for (const row of previous) {
      const url = sourceUrlOf(row);
      if (url) byUrl.set(url.toLowerCase(), row);
    }

    const failed = [];
    const nextIds = new Set();
    const imported = [];
    const remaps = [];

    for (const [index, raw] of sources.entries()) {
      let prepared;
      try {
        prepared = prepareLegadoSource(raw);
      } catch (error) {
        const name = String(raw?.bookSourceName || '').trim();
        failed.push({ name: name || `第 ${index + 1} 条`, error: String(error?.message || error) });
        continue;
      }
      const urlKey = (prepared.url || prepared.name).toLowerCase();
      const existing = byUrl.get(urlKey);
      // 同一个站点沿用旧 id：书架上已经存在的书不会断链
      const id = existing?.id || buildSourceId({ subscriptionId: subId, url: prepared.url, name: prepared.name });
      if (nextIds.has(id)) {
        failed.push({ name: prepared.name, error: '同一订阅里出现了重复的书源地址，已跳过后一条' });
        continue;
      }
      nextIds.add(id);
      const result = upsertOne({ user: { id: ownerId }, prepared, id, subscriptionId: subId });
      imported.push({ id: result.id, name: result.name });
      if (existing && existing.id !== id) remaps.push([existing.id, id]);
    }

    // 本次订阅里已经消失的源：把书尽量挂到同名新源上，挂不上就成了孤儿书（书架上会提示失效）
    const urlToNewId = new Map();
    for (const row of listSourcesBySubscription(subId)) {
      const url = sourceUrlOf(row);
      if (url) urlToNewId.set(url.toLowerCase(), row.id);
    }
    let removed = 0;
    let remappedBooks = 0;
    for (const row of previous) {
      if (nextIds.has(row.id)) continue;
      const url = sourceUrlOf(row);
      const target = url ? urlToNewId.get(url.toLowerCase()) : null;
      if (target && target !== row.id) {
        remappedBooks += remapBookSourceId(ownerId, row.id, target);
      }
      deleteSourceRowById(row.id);
      removed += 1;
    }
    for (const [from, to] of remaps) remappedBooks += remapBookSourceId(ownerId, from, to);

    updateSubscription(subId, {
      lastCheck: nowIso(),
      lastStatus: 'ok',
      lastError: null,
      importedCount: imported.length,
    });
    return { ok: true, imported, failed, removed, remappedBooks };
  } catch (error) {
    const message = readableError(error);
    // 失败不删旧源，importedCount 记当下仍可用的源数量
    updateSubscription(subId, {
      lastCheck: nowIso(),
      lastStatus: 'error',
      lastError: message,
      importedCount: countSubscriptionSources(ownerId, subId),
    });
    return { ok: false, imported: [], failed: [], removed: 0, error: message };
  }
}

/**
 * 同步一个订阅：拉取 → 解码 → 整份替换该订阅下的书源，并把结果写回订阅行。
 * 抓取/解码失败时不删旧源，返回 { ok:false, error }（不抛异常，便于定时任务统一处理）。
 * @returns {{ ok:boolean, imported:{id,name}[], failed:{name,error}[], removed:number, error?:string }}
 */
export function syncSubscription({ user, sub }) {
  const subId = String(sub?.id || '');
  if (!subId) return Promise.reject(badRequest('订阅 ID 缺失'));
  const running = inflight.get(subId);
  if (running) return running;
  const task = doSync({ user, sub }).finally(() => inflight.delete(subId));
  inflight.set(subId, task);
  return task;
}
