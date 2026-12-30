import { parse } from 'node-html-parser';

/**
 * Standard Ebooks 书源适配器
 *
 * 形态：整本文件源（精校 EPUB，直链在详情页 Download 区），上层据 format 推导 mode='file'。
 * 抓取一律走 ctx.fetch；OPDS feed（/feeds/atom/all）需登录（401），不使用。
 * 站点只收英文公版书，因此中文查询会返回空数组。
 */

const BASE = 'https://standardebooks.org';
const SUMMARY_MAX = 300;
const FETCH_BUDGET_MS = 20000; // 单次抓取总预算（含重试），符合契约「超时 ≤ 20s」
const TASK_BUDGET_MS = 20000; // 一次搜索/推荐的软总预算，避免超出上层的 25s 聚合超时

export const meta = {
  id: 'standardebooks',
  name: 'Standard Ebooks',
  kind: 'builtin',
  lang: 'en',
  capabilities: ['search', 'detail', 'chapter', 'explore', 'file'],
  note: '精校公版书，EPUB 直链；文件下载需站点人机验证',
};

// ---------------------------------------------------------------- 文本工具

function plain(value, max = SUMMARY_MAX) {
  const text = String(value ?? '')
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!max || text.length <= max) return text;
  return `${text.slice(0, max).trimEnd()}…`;
}

function absUrl(href, base = BASE) {
  const raw = String(href ?? '').trim();
  if (!raw) return null;
  if (raw.startsWith('//')) return `https:${raw}`;
  try {
    const url = new URL(raw, base);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

function clampLimit(limit, fallback = 12) {
  const parsed = Number.parseInt(limit, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(100, Math.max(1, parsed));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 每页条数只有 12/24/48 三档 */
function perPageFor(max) {
  if (max <= 12) return 12;
  if (max <= 24) return 24;
  return 48;
}

/**
 * key 用站内稳定标识 `<作者slug>/<书名slug>`，例如 jane-austen/pride-and-prejudice。
 * 也接受整条 URL 或 /ebooks/... 路径。
 */
function normalizeKey(key) {
  const raw = String(key ?? '').trim();
  if (!raw) return '';
  const hit = /\/ebooks\/([^/?#]+)\/([^/?#]+)/.exec(raw);
  if (hit) return `${hit[1]}/${hit[2]}`;
  const short = /^([^/?#]+)\/([^/?#]+)$/.exec(raw);
  return short ? `${short[1]}/${short[2]}` : '';
}

function keyOfHref(href) {
  return normalizeKey(href);
}

// ------------------------------------------------------------------ 网络封装

class SourceError extends Error {}

function readable(error, fallback) {
  const raw = plain(error?.message ?? error, 200);
  if (!raw) return fallback;
  if (/^(请求超时|请求被中止|网络错误|响应超过)/.test(raw)) return raw;
  if (/403/.test(raw)) return '站点拒绝访问（403），可能触发了反爬限制，请稍后再试';
  if (/401/.test(raw)) return '站点要求登录（401），该接口不可直接抓取';
  if (/ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|fetch failed|socket/i.test(raw)) {
    return '无法连接 Standard Ebooks，请检查网络后重试';
  }
  return fallback;
}

/**
 * GET 一个页面。网络层抖动重试（最多 3 次，总预算 20s 封顶），404 原样返回给调用方判断，
 * 401/403 立即抛中文错误。失败抛 SourceError（中文）。
 */
async function getPage(ctx, url, { label = '抓取页面', tries = 3 } = {}) {
  const deadline = Date.now() + FETCH_BUDGET_MS;
  let lastError = null;
  for (let attempt = 1; attempt <= tries; attempt += 1) {
    const remaining = deadline - Date.now();
    if (remaining < 800) break; // 预算用尽，不再重试
    let res;
    try {
      res = await ctx.fetch(url, { timeoutMs: Math.min(8000, remaining) });
    } catch (error) {
      lastError = error;
      ctx?.log?.('debug', `第 ${attempt}/${tries} 次抓取失败（${url}）：${error?.message || error}`);
      if (attempt < tries) await sleep(300 * attempt);
      continue;
    }
    if (res.status === 404) return { status: 404, text: '' };
    if (res.status === 401) throw new SourceError('站点要求登录（401），该页面不可直接抓取');
    if (res.status === 403) throw new SourceError('站点拒绝访问（403），可能触发了反爬限制，请稍后再试');
    if (!res.ok) throw new SourceError(`${label}失败（HTTP ${res.status}）`);
    return { status: res.status, text: res.text || '' };
  }
  throw new SourceError(readable(lastError, `${label}失败，站点可能已改版或暂时不可用`));
}

// --------------------------------------------------------------- 列表页解析

/** 列表页：ol.ebooks-list > li[typeof=schema:Book] */
function cardsFromList(root, limit = Infinity) {
  const cards = [];
  const seen = new Set();
  for (const li of root.querySelectorAll('ol.ebooks-list > li')) {
    if (cards.length >= limit) break;
    try {
      const link = li.querySelector('p a[href*="/ebooks/"]') || li.querySelector('a[href*="/ebooks/"]');
      const key = keyOfHref(link?.getAttribute('href'));
      if (!key || seen.has(key)) continue;
      const title = plain(li.querySelector('[property="schema:name"]')?.text, 200);
      if (!title) continue;
      const author =
        plain(li.querySelector('p.author [property="schema:name"]')?.text, 120) ||
        plain(li.querySelectorAll('p.author')[0]?.text, 120) ||
        '佚名';
      const cover = absUrl(li.querySelector('img')?.getAttribute('src')) || absUrl(li.querySelector('img')?.getAttribute('data-src'));
      seen.add(key);
      cards.push({
        key,
        title,
        author,
        cover,
        format: 'epub',
        size: null,
        summary: null,
        url: `${BASE}/ebooks/${key}`,
        lang: 'en',
      });
    } catch {
      // 单条解析失败跳过
    }
  }
  return cards;
}

// --------------------------------------------------------------- 详情页解析

/** Download 区：li[property=schema:encoding] → meta encodingFormat + a[property=schema:contentUrl] */
function parseFormats(root) {
  const formats = [];
  for (const li of root.querySelectorAll('section#download li[property="schema:encoding"]')) {
    const link = li.querySelector('a[property="schema:contentUrl"]');
    const url = absUrl(link?.getAttribute('href'));
    if (!url) continue;
    const label = plain(li.querySelector('[property="schema:description"]')?.text, 60) || plain(link?.text, 60);
    formats.push({
      label: label || 'EPUB',
      mime: plain(li.querySelector('meta[property="schema:encodingFormat"]')?.getAttribute('content'), 60) || null,
      url,
      advanced: /_advanced\.epub$/i.test(url) || /advanced/i.test(label),
      kobo: /kepub/i.test(url) || /kepub/i.test(label),
    });
  }
  return formats;
}

/** 兼容版 EPUB（非 Kobo 变体、非进阶版）优先 */
function pickPrimary(formats) {
  const epub = formats.find((item) => /\.epub$/i.test(item.url) && !item.kobo && !item.advanced);
  const fallbackEpub = formats.find((item) => /\.epub$/i.test(item.url));
  return epub || fallbackEpub || null;
}

/**
 * 站内 EPUB 下载有时会被拦到 hCaptcha 人机验证页（302 → /human-verifications/new）。
 * 这里用 2 字节的 Range 探测确认拿到的是不是真 ZIP；命中验证页就给可读中文错误，
 * 不尝试绕过（契约要求不绕过验证码）。网络抖动时不阻塞详情。
 */
async function assertDownloadable(ctx, url) {
  let probe = null;
  const gaps = [0, 500, 1200];
  for (let attempt = 1; attempt <= gaps.length && !probe; attempt += 1) {
    if (gaps[attempt - 1]) await sleep(gaps[attempt - 1]);
    try {
      probe = await ctx.fetch(url, { as: 'bytes', headers: { range: 'bytes=0-1' }, timeoutMs: 5000 });
    } catch (error) {
      ctx?.log?.('debug', `下载探测失败（${attempt}/${gaps.length}）：${error?.message || error}`);
    }
  }
  if (!probe) return; // 都没打通时不阻塞详情，交给上层取文件时再报错
  if (!probe.ok) {
    if (probe.status === 404) throw new SourceError('EPUB 文件已不在站内（404）');
    throw new SourceError(`EPUB 文件暂时取不到（HTTP ${probe.status}）`);
  }
  if (probe.bytes?.subarray(0, 2).toString('latin1') === 'PK') return;
  const html = /html|xhtml/i.test(String(probe.contentType || '')) || /human-verif/i.test(String(probe.url || ''));
  if (html) {
    throw new SourceError(
      'Standard Ebooks 的 EPUB 下载需要先在站点完成人机验证（hCaptcha），暂时无法直接取到文件',
    );
  }
}

function parseCover(root, key) {
  return (
    absUrl(root.querySelector('meta[property="og:image"]')?.getAttribute('content')) ||
    absUrl(root.querySelector('header picture img')?.getAttribute('src')) ||
    null
  );
}

function parseSummary(root) {
  const abstract = plain(root.querySelector('meta[property="schema:abstract"]')?.getAttribute('content'), SUMMARY_MAX);
  if (abstract) return abstract;
  const blurb = plain(root.querySelector('.blurb')?.text || root.querySelector('section#about')?.text, SUMMARY_MAX);
  return blurb || null;
}

// ------------------------------------------------------- 单页正文（下载被人机验证拦下时用）

/** id -> { at, chapters:[{index,title,key}], sections:Map<key,{title,html}> }，只缓存最近 3 本 */
const PAGE_CACHE = new Map();
const PAGE_TTL_MS = 10 * 60 * 1000;

async function loadSinglePage(ctx, id) {
  const cached = PAGE_CACHE.get(id);
  if (cached && Date.now() - cached.at < PAGE_TTL_MS) return cached;

  const res = await ctx.fetch(`${BASE}/ebooks/${id}/text/single-page`, { as: 'text', timeoutMs: 25000 });
  if (!res.ok) throw new SourceError(`Standard Ebooks 正文页取不到（HTTP ${res.status}）`);

  const root = parse(res.text);
  const main = root.querySelector('main') || root;
  const sections = new Map();
  const chapters = [];
  for (const section of main.querySelectorAll('section')) {
    const sectionId = section.getAttribute('id') || '';
    if (!/^chapter-/i.test(sectionId)) continue;
    const heading = section.querySelector('h2, h3, h1');
    const title = plain(heading?.text, 120) || `第 ${chapters.length + 1} 章`;
    sections.set(sectionId, { title, html: section.innerHTML });
    chapters.push({ index: chapters.length, title, key: sectionId });
  }
  if (chapters.length === 0) throw new SourceError('正文页里没有找到章节，站点结构可能已改版');

  const record = { at: Date.now(), chapters, sections };
  PAGE_CACHE.set(id, record);
  while (PAGE_CACHE.size > 3) PAGE_CACHE.delete(PAGE_CACHE.keys().next().value);
  return record;
}

// ------------------------------------------------------------------- 导出实现

/** 搜索：?query= 关键词，站内按相关度排序 */
export async function search({ q, limit, ctx } = {}) {
  const max = clampLimit(limit);
  const query = plain(q, 200);
  if (!query) return [];
  const deadline = Date.now() + TASK_BUDGET_MS;

  const found = new Map();
  for (let page = 1; page <= 3 && found.size < max; page += 1) {
    if (Date.now() >= deadline) break;
    const url = `${BASE}/ebooks?query=${encodeURIComponent(query)}&per-page=${perPageFor(max)}${
      page > 1 ? `&page=${page}` : ''
    }`;
    try {
      const res = await getPage(ctx, url, { label: '搜索 Standard Ebooks' });
      if (res.status === 404) break;
      const cards = cardsFromList(parse(res.text), max - found.size);
      for (const card of cards) {
        if (found.size >= max) break;
        if (!found.has(card.key)) found.set(card.key, card);
      }
      if (cards.length === 0) break;
    } catch (error) {
      ctx?.log?.('warn', `搜索「${query}」失败：${error?.message || error}`);
      break;
    }
  }
  return [...found.values()].slice(0, max);
}

/** 详情：整本 EPUB 文件源 → 单章「全文」 */
export async function detail({ key, ctx } = {}) {
  const id = normalizeKey(key);
  if (!id) throw new SourceError('书籍标识无效（应为 作者slug/书名slug）');

  const page = await getPage(ctx, `${BASE}/ebooks/${id}`, { label: '打开书籍详情' });
  if (page.status === 404) throw new SourceError(`Standard Ebooks 上没有这本书：${id}`);
  if (!page.text) throw new SourceError('Standard Ebooks 返回了空页面，请稍后重试');

  const root = parse(page.text);
  const title = plain(root.querySelector('h1[property="schema:name"]')?.text, 200);
  if (!title) throw new SourceError('未能解析出书名，站点结构可能已改版');

  const author =
    plain(root.querySelector('a[property="schema:author"] [property="schema:name"]')?.text, 120) ||
    plain(root.querySelector('p[property="schema:author"]')?.text, 120) ||
    '佚名';

  const formats = parseFormats(root);
  const downloads = formats.map((item) => ({
    label: item.label,
    mime: item.mime,
    url: item.url,
  }));

  // 站点对 EPUB 直链有人机验证，但单页正文可直接读：优先走分章 stream
  try {
    const page = await loadSinglePage(ctx, id);
    return {
      title,
      author,
      cover: parseCover(root, id),
      summary: parseSummary(root),
      lang: 'en',
      format: 'stream',
      url: `${BASE}/ebooks/${id}`,
      totalChapters: page.chapters.length,
      chapters: page.chapters,
      downloads,
    };
  } catch (error) {
    ctx?.log?.('warn', `单页正文不可用，退回 EPUB：${error?.message || error}`);
  }

  const primary = pickPrimary(formats);
  if (!primary) throw new SourceError('这本书没有可下载的 EPUB 文件');
  await assertDownloadable(ctx, primary.url);

  return {
    title,
    author,
    cover: parseCover(root, id),
    summary: parseSummary(root),
    lang: 'en',
    format: 'epub',
    url: primary.url,
    totalChapters: 1,
    chapters: [{ index: 0, title: '全文', key: 'file' }],
    downloads: formats.map((item) => ({
      label: item.label,
      mime: item.mime || (item.kobo ? 'application/kepub+zip' : 'application/epub+zip'),
      url: item.url,
    })),
  };
}

/** 书城推荐：站内「热门」榜 */
export async function chapter({ key, chapterKey, ctx } = {}) {
  const id = normalizeKey(key);
  const sectionKey = String(chapterKey || '');
  if (!id) throw new SourceError('书籍标识无效（应为 作者slug/书名slug）');
  if (!sectionKey) throw new SourceError('章节标识无效');
  const page = await loadSinglePage(ctx, id);
  const section = page.sections.get(sectionKey);
  if (!section) throw new SourceError('这一章在正文页里不存在，可能重新排版过');
  return { title: section.title, html: section.html };
}

export async function explore({ limit, ctx } = {}) {
  const max = clampLimit(limit);
  const deadline = Date.now() + TASK_BUDGET_MS;
  const found = new Map();
  for (let page = 1; page <= 3 && found.size < max; page += 1) {
    if (Date.now() >= deadline) break;
    const url = `${BASE}/ebooks?sort=popularity&per-page=${perPageFor(max)}${page > 1 ? `&page=${page}` : ''}`;
    try {
      const res = await getPage(ctx, url, { label: '读取 Standard Ebooks 热门榜' });
      if (res.status === 404) break;
      const cards = cardsFromList(parse(res.text), max - found.size);
      for (const card of cards) {
        if (found.size >= max) break;
        if (!found.has(card.key)) found.set(card.key, card);
      }
      if (cards.length === 0) break;
    } catch (error) {
      ctx?.log?.('warn', `热门榜失败：${error?.message || error}`);
      break;
    }
  }
  return [...found.values()].slice(0, max);
}
