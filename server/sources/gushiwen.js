import { parse } from 'node-html-parser';

/**
 * 古诗文网（gushiwen.cn，现「古文岛」，同家新域名 guwendao.net）中文公版书源。
 *
 * 形态：stream 分章在线阅读。单篇诗文/古文一页即全文，因此每本书只有一章「全文」；
 * 章节正文只取原文块（div.sons 里没有 h2 小标题的那块）中的 div.contson，页面上的
 * 「译文及注释」「赏析」「创作背景」等区块一律不进正文。
 * 校验分工：detail() 只要求解析出篇名与章节（诗词单篇常只有 20~60 字，不设字数门槛）；
 * 字数门槛（≥10 字原文）只放在 chapter()，用来识别空页/登录页/改版。
 *
 * 实测要点（2026-12）：
 * - 详情页 https://www.gushiwen.cn/shiwenv_<id>.aspx：h1=篇名，p.source=作者＋朝代（〔唐代〕李白），
 *   div.contson=正文（诗用 <br> 分行，古文用 <p> 分段）；页内无分页、无 /shiwenx_ 多段形态，
 *   超长古文（《报任安书》约 2900 字）也一次给全，故一律单章。
 * - 站内搜索 search.aspx 已收归登录墙：gushiwen / guwendao / so.gushiwen 都 302 到
 *   /user/login.aspx，匿名抓不到结果；可用的匿名入口是首页联想接口
 *   /shiwen2017/ajaxSearchSoD.aspx?valuekey=<词>（返回「专题 / 诗文 / 名句」几组链接），
 *   以及作者/专题列表页 /shiwens/default.aspx?astr=<作者>。search() 按此顺序分层兜底。
 * - 列表页 /gushi/tangshi.aspx、/gushi/songci.aspx、/wenyan/guanzhi.aspx：
 *   div.typecont span > a（篇名）＋紧随的「(作者)」。
 * - 站点 UTF-8，无需转码；无封面，详情页用作者小像充当封面。
 */

const SITE = 'https://www.gushiwen.cn';
const SEARCH_MIRROR = 'https://www.guwendao.net';
const AJAX_SUGGEST = `${SITE}/shiwen2017/ajaxSearchSoD.aspx`;
const TIMEOUT_MS = 15000;
/** 只有章节正文（原文）才做长度校验：诗词很短，10 字即视为抓到了原文 */
const MIN_BODY_CHARS = 10;
const SUMMARY_MAX = 200;
const DETAIL_LABEL = '全文';

/** 列表页书城（explore 用；顺序即优先级） */
const CURATED_LISTS = [
  { url: `${SITE}/gushi/tangshi.aspx`, label: '唐诗三百首' },
  { url: `${SITE}/gushi/songci.aspx`, label: '宋词精选' },
  { url: `${SITE}/wenyan/guanzhi.aspx`, label: '古文观止' },
];

/** 正文里可能出现的界面噪声行，逐行剔除 */
const NOISE_LINE = /^(上一首|下一首|上一篇|下一篇|阅读全文|展开全文|收起|收起全文|返回顶部|下载|收藏|分享|朗读|注释|译文|赏析)$/;
const BLOCK_TAG = new Set([
  'p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'li', 'ul', 'ol', 'blockquote', 'section', 'article', 'table', 'tr', 'td', 'pre',
]);

export const meta = {
  id: 'gushiwen',
  name: '古诗文网',
  kind: 'builtin',
  lang: 'zh',
  capabilities: ['search', 'detail', 'chapter', 'explore'],
  note: '诗词曲赋与古文公版全文（gushiwen.cn）',
};

// ---------------------------------------------------------------- 基础工具

class SourceError extends Error {}

function clampLimit(limit, fallback = 12) {
  const parsed = Number.parseInt(limit, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(100, Math.max(1, parsed));
}

/** 压缩空白并截断，用于标题/作者/摘要 */
function plain(value, max = 0) {
  const text = String(value ?? '')
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!max || text.length <= max) return text;
  return `${text.slice(0, max).trimEnd()}…`;
}

/** 只去首尾空白（含全角空格），保留行内版式空格 */
function trimLine(value) {
  return String(value ?? '')
    .replace(/\u00a0/g, ' ')
    .replace(/^[\s\u3000]+/, '')
    .replace(/[\s\u3000]+$/, '');
}

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function absUrl(href, base = SITE) {
  const raw = String(href ?? '').trim();
  if (!raw) return null;
  if (raw.startsWith('//')) return `https:${raw}`;
  try {
    return new URL(raw, base).href;
  } catch {
    return null;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 站内诗文 id：shiwenv_<12位hex>.aspx */
function idOf(raw) {
  const hit = /shiwenv_([0-9a-zA-Z]+)\.aspx/i.exec(String(raw ?? ''));
  if (hit) return hit[1].toLowerCase();
  const bare = /^[0-9a-f]{8,}$/i.exec(String(raw ?? '').trim());
  return bare ? bare[0].toLowerCase() : '';
}

function urlOfId(id) {
  return `${SITE}/shiwenv_${id}.aspx`;
}

/** 中文判据：用来判断错误信息是否已是「可读中文」 */
function chinese(text) {
  return /[\u4e00-\u9fa5]/.test(String(text ?? ''));
}

// ------------------------------------------------------------------ 抓取封装

/**
 * GET 一页。网络层抖动重试（最多 3 次）：超时/连接错误重试，401/403 直接给中文错误，
 * 404 原样返回让调用方决定。失败一律抛中文 SourceError。
 */
async function getPage(ctx, url, { label = '抓取页面', tries = 3 } = {}) {
  if (!ctx?.fetch) throw new SourceError('抓取上下文缺失，无法访问古诗文网');
  let lastError = null;
  for (let attempt = 1; attempt <= tries; attempt += 1) {
    let res;
    try {
      res = await ctx.fetch(url, { timeoutMs: TIMEOUT_MS, headers: { referer: `${SITE}/` } });
    } catch (error) {
      lastError = error;
      if (attempt < tries) await sleep(250 * attempt);
      continue;
    }
    if (res.status === 404) return { status: 404, text: '', url: res.url || url };
    if (res.status === 401) throw new SourceError('古诗文网要求登录（401），该页面不可匿名抓取');
    if (res.status === 403) throw new SourceError('古诗文网拒绝访问（403），可能触发了反爬限制，请稍后再试');
    if (!res.ok) {
      if (attempt < tries) {
        lastError = new Error(`HTTP ${res.status}`);
        await sleep(250 * attempt);
        continue;
      }
      throw new SourceError(`${label}失败（HTTP ${res.status}）`);
    }
    return { status: res.status, text: res.text || '', url: res.url || url };
  }
  throw new SourceError(readable(lastError, `${label}失败，古诗文网可能已改版或暂时不可用`));
}

/** 把底层错误翻成可读中文；已是中文就原样透出 */
function readable(error, fallback) {
  const raw = plain(error?.message ?? error, 200);
  if (!raw) return fallback;
  if (raw.startsWith('古诗文网') || chinese(raw)) return raw;
  if (/ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|fetch failed|socket|network/i.test(raw)) {
    return '无法连接古诗文网，请检查网络后重试';
  }
  if (/timeout|timed out/i.test(raw)) return '请求古诗文网超时，请稍后重试';
  return fallback;
}

/** 导出函数统一包装：任何异常都变成可读中文错误，不让英文栈冒到前端 */
function guard(label, fn) {
  return async (args = {}) => {
    try {
      return await fn(args);
    } catch (error) {
      if (error instanceof SourceError) throw error;
      const message = readable(error, `${label}失败，古诗文网可能已改版，请稍后重试`);
      try {
        args?.ctx?.log?.('warn', `${label}失败：${error?.stack || error}`);
      } catch {
        /* 日志失败不影响返回 */
      }
      throw new SourceError(message);
    }
  };
}

// -------------------------------------------------------------- 通用节点解析

/** 作者/朝代：p.source 内第一个 a 是「〔朝代〕」图＋姓名，第二个 a 是〔朝代〕 */
function parseSource(sourceEl) {
  if (!sourceEl) return { author: '', dynasty: '', portrait: null };
  const links = sourceEl.querySelectorAll('a');
  let portrait = null;
  const img = sourceEl.querySelector('img');
  if (img) portrait = absUrl(img.getAttribute('src'));

  const nameOf = (el) => plain(el?.text, 60).replace(/^[〔\[(（]\s*|\s*[〕\])）]$/g, '');
  let author = '';
  let dynasty = '';
  for (const link of links) {
    const text = nameOf(link);
    if (!text) continue;
    if (/^[〔\[(（].*[〕\])）]$/.test(plain(link.text, 60))) dynasty = text;
    else if (!author) author = text;
  }
  if (!author && links[0]) author = nameOf(links[0]);
  if (!dynasty && links[1]) dynasty = nameOf(links[1]);
  return { author: author || '', dynasty: dynasty || '', portrait };
}

/** 朝代＋作者，形如「〔唐代〕李白」；缺失时退化为作者名 */
function fullAuthor({ author, dynasty }) {
  const name = author || '佚名';
  if (!dynasty) return name;
  const normalized = /[〔〕]/.test(dynasty) ? plain(dynasty, 20) : `〔${dynasty}〕`;
  return `${normalized}${name}`;
}

/**
 * 列表页条目里的作者后缀：「行宫(元稹)」→ 元稹；「太史公自序《史记》」→ 《史记》。
 */
function authorFromSuffix(spanText, title) {
  let rest = plain(spanText);
  if (title && rest.startsWith(title)) rest = rest.slice(title.length);
  rest = rest.trim();
  if (/^《.+》$/.test(rest)) return rest;
  rest = rest.replace(/^[（(【\[]+/, '').replace(/[）)】\]]+$/, '');
  return plain(rest, 80);
}

/** 正文段落抽取：<br> 断行，块级元素各自成段，内联标记只留文字 */
function extractLines(container) {
  const lines = [];
  let buffer = '';
  const flush = () => {
    const text = trimLine(buffer);
    buffer = '';
    if (!text) return;
    if (NOISE_LINE.test(text)) return;
    lines.push(text);
  };
  const walk = (node) => {
    for (const child of node?.childNodes || []) {
      if (child.nodeType === 3) {
        buffer += child.rawText ?? child.text ?? '';
        continue;
      }
      if (child.nodeType !== 1) continue;
      const tag = String(child.rawTagName || child.tagName || '').toLowerCase();
      if (tag === 'script' || tag === 'style' || tag === 'noscript') continue;
      if (tag === 'br') {
        flush();
        continue;
      }
      if (BLOCK_TAG.has(tag)) {
        flush();
        walk(child);
        flush();
        continue;
      }
      walk(child);
    }
  };
  walk(container);
  flush();
  return lines;
}

function linesToHtml(lines) {
  return lines.map((line) => `<p>${escapeHtml(line)}</p>`).join('\n');
}

function textLength(lines) {
  return lines.join('').replace(/\s+/g, '').length;
}

function snippetOf(lines, max = SUMMARY_MAX) {
  const text = plain(lines.join(' '), max);
  return text || null;
}

// ------------------------------------------------------------------ 卡片构造

function cardFromParts({ id, title, author, summary = null, portrait = null }) {
  if (!id || !title) return null;
  return {
    key: id,
    title: plain(title, 200),
    author: plain(author, 80) || '佚名',
    cover: portrait ? absUrl(portrait) : null,
    format: 'stream',
    size: null,
    summary: summary ? plain(summary, SUMMARY_MAX) : null,
    url: urlOfId(id),
    lang: 'zh',
  };
}

/**
 * 专题/作者列表页（/shiwens/default.aspx?astr=…）与搜索结果页共用同一套卡片模板：
 * div.sons > div[id^=zhengwen] > p>a>b（篇名）＋ p.source（作者）＋ div.contson（正文）。
 */
function cardsFromSons(root, limit = Infinity) {
  const cards = [];
  for (const item of root.querySelectorAll('div.sons')) {
    if (cards.length >= limit) break;
    try {
      const titleLink = item.querySelector('a[href*="/shiwenv_"]');
      const id = idOf(titleLink?.getAttribute('href'));
      if (!id) continue;
      const title = plain(titleLink.text, 200);
      if (!title) continue;
      const { author, portrait } = parseSource(item.querySelector('p.source'));
      const body = item.querySelector('.contson');
      const summary = body ? snippetOf(extractLines(body), 120) : null;
      const card = cardFromParts({
        id,
        title,
        author: author || '佚名',
        summary,
        portrait,
      });
      if (card) cards.push(card);
    } catch {
      // 单条解析失败跳过
    }
  }
  return cards;
}

/** 分类列表页（唐诗三百首 / 宋词精选 / 古文观止）：div.typecont span > a ＋「(作者)」 */
function cardsFromTypecont(root, limit = Infinity) {
  const cards = [];
  const seen = new Set();
  for (const span of root.querySelectorAll('div.typecont span')) {
    if (cards.length >= limit) break;
    const link = span.querySelector('a');
    const id = idOf(link?.getAttribute('href'));
    if (!id || seen.has(id)) continue;
    const title = plain(link.text, 200);
    if (!title) continue;
    const author = authorFromSuffix(span.text, title) || '佚名';
    seen.add(id);
    const card = cardFromParts({ id, title, author });
    if (card) cards.push(card);
  }
  return cards;
}

function dedupe(cards, limit) {
  const seen = new Set();
  const out = [];
  for (const card of cards) {
    if (!card || seen.has(card.key)) continue;
    seen.add(card.key);
    out.push(card);
    if (out.length >= limit) break;
  }
  return out;
}

// ------------------------------------------------------------------ 页面解析

function titleFromTitleTag(root) {
  const raw = plain(root.querySelector('title')?.text, 200);
  if (!raw) return '';
  return plain(raw.split(/[_｜|]/)[0].replace(/(原文|翻译|赏析|拼音|朗读|及)+.*$/, ''), 200);
}

/**
 * 页面上的区块都是 div.sons：原文块（#sonsyuanwen > .cont > #zhengwen<id>）没有 h2 标题，
 * 译文/注释/赏析/创作背景/讲解等每块都有 h2 小标题。只认原文块，杜绝把注释译文混进正文。
 */
const NON_BODY_HEADING = /注释|译文|翻译|赏析|鉴赏|创作背景|文言知识|讲解|评价|简析|作者简介/;

function pickOriginalBlock(root) {
  // 原文块的容器 id 固定是 zhengwen + 诗文 id，且内部有 div.contson
  for (const el of root.querySelectorAll('[id^="zhengwen"]')) {
    const contson = el.querySelector('.contson');
    if (contson && trimLine(contson.text)) return el;
  }
  const yuanwen = root.querySelector('#sonsyuanwen') || root.querySelector('.sonsyuanwen');
  if (yuanwen?.querySelector('.contson')) return yuanwen;
  // 退路：首个带正文、且没有「注释/译文/赏析…」小标题的 div.sons
  for (const block of root.querySelectorAll('div.sons')) {
    const heading = plain(block.querySelector('h2')?.text, 40);
    if (heading && NON_BODY_HEADING.test(heading)) continue;
    if (block.querySelector('.contson')) return block;
  }
  return root;
}

/** 详情页解析：篇名 / 作者 / 朝代 / 原文行（不含注释、译文、赏析） */
function parseShiwenPage(html) {
  const root = parse(html, { comment: false });
  const original = pickOriginalBlock(root);
  // 无效 id 时站点仍返回 200，但只有「诗文详情」空模板，没有 h1 / contson
  const found = Boolean(
    root.querySelector('[id^="zhengwen"]') ||
      root.querySelector('#sonsyuanwen') ||
      root.querySelector('.contson'),
  );
  const title = plain(original.querySelector('h1')?.text, 200) || titleFromTitleTag(root);
  const { author, dynasty, portrait } = parseSource(original.querySelector('p.source'));
  const contson = original.querySelector('.contson');
  const lines = contson ? extractLines(contson) : [];
  const metaDescription = plain(
    root.querySelector('meta[name="description"]')?.getAttribute('content'),
    SUMMARY_MAX,
  );
  return { title, author, dynasty, portrait, lines, metaDescription, found, root };
}

// -------------------------------------------------------------------- 搜索实现

/** search.aspx 已收归登录墙；被拦一次后 10 分钟内不再重试，省一次往返 */
let searchGateUntil = 0;

function looksLoginPage(res) {
  const url = String(res?.url || '');
  if (/\/user\/login\.aspx/i.test(url)) return true;
  return /登录_|请先登录|用户登录/.test(String(res?.text || '').slice(0, 4000));
}

/** 第一层：站内搜索页（目前登录墙，若站点放开可直接复用） */
async function trySiteSearch(ctx, q, limit) {
  if (Date.now() < searchGateUntil) return { cards: [], gated: true };
  const url = `${SEARCH_MIRROR}/search.aspx?value=${encodeURIComponent(q)}`;
  let res;
  try {
    res = await getPage(ctx, url, { label: '搜索古诗文网', tries: 1 });
  } catch {
    searchGateUntil = Date.now() + 10 * 60 * 1000;
    return { cards: [], gated: true };
  }
  if (res.status === 404) return { cards: [], gated: false };
  if (looksLoginPage(res)) {
    searchGateUntil = Date.now() + 10 * 60 * 1000;
    ctx?.log?.('info', '古诗文网 search.aspx 需要登录，改用匿名联想接口与作者专题页');
    return { cards: [], gated: true };
  }
  const root = parse(res.text || '', { comment: false });
  const fromItems = cardsFromSons(root, limit);
  if (fromItems.length) return { cards: fromItems, gated: false };
  // 兜底：整页找正文条目链接
  const cards = [];
  const seen = new Set();
  for (const link of root.querySelectorAll('a[href*="/shiwenv_"]')) {
    const id = idOf(link.getAttribute('href'));
    const title = plain(link.text, 200);
    if (!id || !title || seen.has(id)) continue;
    seen.add(id);
    const card = cardFromParts({ id, title, author: '佚名' });
    if (card) cards.push(card);
    if (cards.length >= limit) break;
  }
  return { cards, gated: false };
}

/**
 * 第二层：首页联想接口，返回「专题 / 诗文 / 名句」分组。
 * 诗文组直接是结果；专题组的 /shiwens/default.aspx?astr=<作者> 指向作者全集，用它扩充。
 */
async function suggestSearch(ctx, q) {
  const url = `${AJAX_SUGGEST}?valuekey=${encodeURIComponent(q)}`;
  const res = await getPage(ctx, url, { label: '搜索古诗文网', tries: 2 });
  if (res.status === 404 || !res.text) return { cards: [], topicUrls: [] };
  const root = parse(res.text, { comment: false });
  const cards = [];
  const topicUrls = [];
  for (const block of root.querySelectorAll('.main')) {
    const group = plain(block.querySelector('.mleft span')?.text, 20);
    for (const link of block.querySelectorAll('a[href]')) {
      const href = link.getAttribute('href') || '';
      if (/shiwens\/default\.aspx\?(?:[^#]*&)?astr=/.test(href) && group === '专题') {
        const full = absUrl(href);
        if (full && !topicUrls.includes(full)) topicUrls.push(full);
        continue;
      }
      if (!/shiwenv_[0-9a-zA-Z]+\.aspx/.test(href)) continue;
      if (group && group !== '诗文') continue; // 名句是摘句，不是书
      const id = idOf(href);
      if (!id) continue;
      // 联想文本形如「静夜思 - 李白」或「赤壁赋 - 苏轼」
      const raw = plain(link.text, 220);
      const parts = raw.split(/\s+-\s+/);
      const title = parts[0].trim();
      const author = parts.length > 1 ? parts.slice(1).join(' - ').trim() : '';
      const card = cardFromParts({ id, title, author: author || '佚名' });
      if (card) cards.push(card);
    }
  }
  return { cards, topicUrls };
}

/** 第三层：作者专题页（/shiwens/default.aspx?astr=作者），只保留作者确实匹配的条目 */
async function authorPageSearch(ctx, topicUrl, q, limit) {
  const res = await getPage(ctx, topicUrl, { label: '读取作者专题', tries: 2 });
  if (res.status === 404 || !res.text) return [];
  const root = parse(res.text || '', { comment: false });
  const wanted = plain(q);
  const cards = cardsFromSons(root, Math.max(limit * 2, 12));
  const matched = cards.filter((card) => plain(card.author) === wanted);
  return matched.length ? matched : [];
}

/** 第四层（仅在前面全空时）：在唐诗/宋词/古文观止选本里按篇名/作者字面匹配 */
async function curatedSearch(ctx, q, limit) {
  const needle = plain(q);
  if (!needle) return [];
  const cards = [];
  for (const list of CURATED_LISTS) {
    if (cards.length >= limit) break;
    let res;
    try {
      res = await getPage(ctx, list.url, { label: `读取${list.label}`, tries: 1 });
    } catch {
      continue;
    }
    if (res.status === 404 || !res.text) continue;
    const root = parse(res.text, { comment: false });
    for (const card of cardsFromTypecont(root, 400)) {
      if (card.title.includes(needle) || card.author.includes(needle)) cards.push(card);
      if (cards.length >= limit) break;
    }
  }
  return cards;
}

export const search = guard('搜索', async ({ q, limit, ctx } = {}) => {
  const keyword = plain(q, 100);
  if (!keyword) return [];
  const max = clampLimit(limit ?? ctx?.limit);
  /** @type {Array} */
  let cards = [];

  const direct = await trySiteSearch(ctx, keyword, max);
  cards = direct.cards;

  if (cards.length < max) {
    let suggested = { cards: [], topicUrls: [] };
    try {
      suggested = await suggestSearch(ctx, keyword);
    } catch (error) {
      ctx?.log?.('warn', `联想搜索失败：${error?.message || error}`);
    }
    cards = cards.concat(suggested.cards);

    if (cards.length < max && suggested.topicUrls.length) {
      for (const topicUrl of suggested.topicUrls.slice(0, 2)) {
        if (cards.length >= max) break;
        try {
          cards = cards.concat(await authorPageSearch(ctx, topicUrl, keyword, max - cards.length));
        } catch (error) {
          ctx?.log?.('warn', `作者专题读取失败：${error?.message || error}`);
        }
      }
    }
  }

  if (cards.length === 0) {
    try {
      cards = await curatedSearch(ctx, keyword, max);
    } catch (error) {
      ctx?.log?.('warn', `选本检索失败：${error?.message || error}`);
    }
  }

  return dedupe(cards, max);
});

// -------------------------------------------------------------------- 详情实现

export const detail = guard('获取书籍详情', async ({ key, ctx } = {}) => {
  const id = idOf(key);
  if (!id) throw new SourceError('书籍标识无效（应为古诗文网诗文 id 或详情页链接）');

  const page = await getPage(ctx, urlOfId(id), { label: '打开诗文详情' });
  if (page.status === 404) throw new SourceError('古诗文网上没有这篇诗文（404）');
  if (!page.text) throw new SourceError('古诗文网返回了空页面，请稍后重试');

  const parsed = parseShiwenPage(page.text);
  if (!parsed.found) throw new SourceError('古诗文网上没有这篇诗文（id 无效或已下架）');
  if (!parsed.title) throw new SourceError('未能解析出篇名，古诗文网可能已改版');
  // 诗词单篇往往只有 20~60 字，详情页不做正文字数校验，只要求能解析出篇名与章节
  const summary = parsed.metaDescription || snippetOf(parsed.lines);
  return {
    title: parsed.title,
    author: fullAuthor(parsed),
    dynasty: parsed.dynasty || null,
    cover: parsed.portrait ? absUrl(parsed.portrait) : null,
    summary,
    lang: 'zh',
    format: 'stream',
    url: urlOfId(id),
    totalChapters: 1,
    chapters: [{ index: 0, title: DETAIL_LABEL, key: id }],
  };
});

// -------------------------------------------------------------------- 章节实现

export const chapter = guard('获取正文', async ({ key, chapterKey, ctx } = {}) => {
  const id = idOf(chapterKey) || idOf(key);
  if (!id) throw new SourceError('章节标识无效（应为古诗文网诗文 id）');

  const page = await getPage(ctx, urlOfId(id), { label: '打开诗文正文' });
  if (page.status === 404) throw new SourceError('古诗文网上没有这篇诗文（404）');
  if (!page.text) throw new SourceError('古诗文网返回了空页面，请稍后重试');

  const parsed = parseShiwenPage(page.text);
  if (!parsed.found) throw new SourceError('古诗文网上没有这篇诗文（id 无效或已下架）');
  const lines = parsed.lines;
  if (textLength(lines) < MIN_BODY_CHARS) {
    throw new SourceError(
      `这篇诗文没有取到原文（不足 ${MIN_BODY_CHARS} 字，可能被站点限制或页面改版），请稍后重试`,
    );
  }

  return {
    title: parsed.title || DETAIL_LABEL,
    html: linesToHtml(lines),
  };
});

// -------------------------------------------------------------------- 发现实现

export const explore = guard('读取书城', async ({ limit, ctx } = {}) => {
  const max = clampLimit(limit ?? ctx?.limit);
  const cards = [];
  for (const list of CURATED_LISTS) {
    if (cards.length >= max) break;
    let res;
    try {
      res = await getPage(ctx, list.url, { label: `读取${list.label}`, tries: 2 });
    } catch (error) {
      ctx?.log?.('warn', `${list.label}读取失败：${error?.message || error}`);
      continue;
    }
    if (res.status === 404 || !res.text) continue;
    const root = parse(res.text, { comment: false });
    cards.push(...cardsFromTypecont(root, Math.max(max * 3, 30)));
  }
  const result = dedupe(cards, max);
  if (!result.length) throw new SourceError('未能从古诗文网取到书城列表，站点可能已改版');
  return result;
});
