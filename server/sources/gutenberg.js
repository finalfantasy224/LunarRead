import { parse } from 'node-html-parser';

/**
 * Project Gutenberg 书源适配器
 *
 * 形态：整本文件源（EPUB / TXT 直链），上层据 format 推导 mode='file'，前端自行解析排版。
 * 抓取一律走 ctx.fetch（内置 UA、限速、超时、中文错误），本模块不自己构造请求。
 */

const BASE = 'https://www.gutenberg.org';
const PAGE_SIZE = 25; // 搜索页每页条数
const SUMMARY_MAX = 300; // 简介截断长度
const CATALOG_TTL = 6 * 60 * 60 * 1000; // 中文书目索引缓存 6h
const FETCH_BUDGET_MS = 20000; // 单次抓取总预算（含重试），符合契约「超时 ≤ 20s」
const TASK_BUDGET_MS = 20000; // 一次搜索/推荐的软总预算，避免超出上层的 25s 聚合超时

export const meta = {
  id: 'gutenberg',
  name: 'Project Gutenberg',
  kind: 'builtin',
  lang: 'en',
  capabilities: ['search', 'detail', 'explore', 'file'],
  note: '公版书 7 万册，EPUB/TXT 直链',
};

// ---------------------------------------------------------------- 文本工具

const HAN = /[\u3400-\u4dbf\u4e00-\u9fff]/;

/** 压空白 + 截断（HTML 标签已由解析器剥离） */
function plain(value, max = SUMMARY_MAX) {
  const text = String(value ?? '')
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!max || text.length <= max) return text;
  return `${text.slice(0, max).trimEnd()}…`;
}

/** 站内相对链接转绝对 URL */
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

// ------------------------------------------------------- 简→繁（书名匹配用）

/**
 * Gutenberg 中文书目的书名是繁体，用户多半输入简体（如「红楼梦」），
 * 直接搜索会 0 结果。下表只收录 Gutenberg 中文书目实际出现过的繁体字，
 * 数据源自 OpenCC STCharacters（Apache-2.0）裁剪，成对排列。
 */
const S2T_PAIRS =
  '丛叢东東丰豐义義乐樂习習书書云雲传傳伤傷余餘佥僉侠俠倾傾儿兒兰蘭关關册冊凤鳳刚剛别別制製剑劍华華厢廂双雙变變台臺叶葉后後吴吳呆待' +
  '呐吶咏詠团團园園围圍国國图圖圣聖场場坛壇声聲壶壺备備头頭妆妝娇嬌孙孫学學宫宮寻尋寿壽将將尔爾岛島师師广廣庄莊库庫开開异異弃棄张張' +
  '归歸录錄忆憶恒恆惊驚戏戲报報斋齋斩斬断斷无無旧舊显顯杀殺杂雜杨楊梦夢楼樓欢歡欧歐残殘汉漢沧滄沪滬注註浒滸渊淵游遊湾灣满滿灯燈炉爐' +
  '点點牍牘状狀现現琐瑣琼瓊瓯甌画畫痴癡盐鹽礼禮禅禪离離窦竇笔筆笺箋红紅约約纪紀织織经經绣繡续續绿綠编編缘緣缭繚罗羅翘翹联聯胜勝艳豔' +
  '苏蘇荡蕩莲蓮莺鶯萧蕭补補见見观觀规規览覽训訓记記论論访訪证證词詞诗詩话話语語说說读讀调調谈談谊誼谏諫谐諧谭譚贞貞负負贺賀贾賈赋賦' +
  '轰轟载載过過选選遗遺邓鄧邻鄰郑鄭鉴鑒铁鐵铎鐸锦錦锺鍾镜鏡长長闲閒间間闺閨闻聞阁閣阅閱阳陽际際随隨韩韓韬韜风風飞飛饮飲馀餘马馬驻駐' +
  '骈駢骗騙鱼魚鸡雞鸿鴻黄黃龙龍';

const S2T_MULTI = { 钟: '鐘' };

const S2T = (() => {
  const map = new Map();
  for (let i = 0; i + 1 < S2T_PAIRS.length; i += 2) map.set(S2T_PAIRS[i], S2T_PAIRS[i + 1]);
  return map;
})();

function toTraditional(text) {
  let out = '';
  for (const ch of String(text ?? '')) out += S2T.get(ch) || S2T_MULTI[ch] || ch;
  return out;
}

// ------------------------------------------------------------------ 字段清洗

const LANG_BY_NAME = {
  Chinese: 'zh',
  English: 'en',
  French: 'fr',
  German: 'de',
  Latin: 'la',
  Greek: 'el',
  Italian: 'it',
  Spanish: 'es',
  Dutch: 'nl',
  Portuguese: 'pt',
  Russian: 'ru',
  Japanese: 'ja',
  Korean: 'ko',
  Hebrew: 'he',
  Arabic: 'ar',
  Sanskrit: 'sa',
  Finnish: 'fi',
  Swedish: 'sv',
  Danish: 'da',
  Norwegian: 'no',
  Polish: 'pl',
  Czech: 'cs',
  Hungarian: 'hu',
  Catalan: 'ca',
  Irish: 'ga',
  Welsh: 'cy',
  Turkish: 'tr',
  Esperanto: 'eo',
};

/** 非英文书在书目里写成「書名 (Chinese)」，拆出书名与语言 */
function splitTitleLang(rawTitle) {
  const title = plain(rawTitle, 200);
  const hit = /^(.*\S)\s*\(([A-Z][A-Za-z ]{2,20})\)$/.exec(title);
  if (hit) {
    const lang = LANG_BY_NAME[hit[2].trim()];
    if (lang) return { title: hit[1].trim(), lang };
  }
  return { title, lang: null };
}

// 生卒年/活跃年代等尾段：「1775-1817」「-1884」「active 18th century」「ca. 1900」
const AUTHOR_DATE = /^(?:[?-]?\d{1,4}\??(?:[-\u2013]\d{1,4}\??)?|(?:active|fl\.?|d\.|b\.|ca\.|circa)\b.*)$/i;
const AUTHOR_SUFFIX = /^(?:jr|sr|ii|iii|iv|v)\.?$/i;

/** 「Austen, Jane, 1775-1817」→「Jane Austen」；「Yu, Da, -1884」→「Da Yu」 */
function formatAuthor(part) {
  const bits = plain(part, 160)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  if (!bits.length) return '';
  const names = [bits[0]];
  let suffix = '';
  for (const bit of bits.slice(1)) {
    if (AUTHOR_DATE.test(bit)) continue;
    if (AUTHOR_SUFFIX.test(bit)) {
      suffix = bit.replace(/\.$/, '');
      continue;
    }
    names.push(bit);
  }
  if (names.length === 1) return names[0];
  const [family, ...given] = names;
  return `${given.join(' ')} ${family}${suffix ? ` ${suffix}` : ''}`.trim();
}

function displayAuthor(raw) {
  const text = plain(raw, 160);
  if (!text) return '';
  return text
    .split(';')
    .map(formatAuthor)
    .filter(Boolean)
    .join(' / ');
}

/** 「582 kB」/「1.9 MB」→ 字节 */
function parseSize(raw) {
  const text = plain(raw, 40);
  const hit = /([\d.,]+)\s*(kB|MB|GB|bytes?|B)\b/i.exec(text);
  if (!hit) return null;
  const value = Number.parseFloat(hit[1].replace(/,/g, ''));
  if (!Number.isFinite(value)) return null;
  const unit = hit[2].toUpperCase();
  const factor = unit === 'GB' ? 1024 ** 3 : unit === 'MB' ? 1024 ** 2 : unit === 'KB' ? 1024 : 1;
  return Math.round(value * factor);
}

function coverOf(id) {
  return `${BASE}/cache/epub/${id}/pg${id}.cover.small.jpg`;
}

function coverMediumOf(id) {
  return `${BASE}/cache/epub/${id}/pg${id}.cover.medium.jpg`;
}

// ------------------------------------------------------------------ 网络封装

class SourceError extends Error {}

/** ctx 抛出的已是中文文案（请求超时 / 网络错误 / 403 等），只做兜底翻译 */
function readable(error, fallback) {
  const raw = plain(error?.message ?? error, 200);
  if (!raw) return fallback;
  if (/^(请求超时|请求被中止|网络错误|响应超过)/.test(raw)) return raw;
  if (/403/.test(raw)) return '站点拒绝访问（403），可能触发了反爬限制，请稍后再试';
  if (/ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|fetch failed|socket/i.test(raw)) {
    return '无法连接 Project Gutenberg，请检查网络后重试';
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
    if (res.status === 403) throw new SourceError('站点拒绝访问（403），可能触发了反爬限制，请稍后再试');
    if (!res.ok) throw new SourceError(`${label}失败（HTTP ${res.status}）`);
    return { status: res.status, text: res.text || '' };
  }
  throw new SourceError(readable(lastError, `${label}失败，站点可能已改版或暂时不可用`));
}

// ------------------------------------------------------------- 搜索结果解析

/** 搜索/榜单页：li.booklink > a.link[href=/ebooks/<id>] */
function cardsFromList(root) {
  const cards = [];
  for (const li of root.querySelectorAll('li.booklink')) {
    try {
      const link = li.querySelector('a.link') || li.querySelector('a[href]');
      const id = /\/(?:ebooks|etext)\/(\d+)\b/.exec(link?.getAttribute('href') || '')?.[1];
      if (!id) continue; // 「Authors」「Subjects」等分类伪条目
      const rawTitle = plain(li.querySelector('.title')?.text, 200);
      if (!rawTitle || /no records found/i.test(rawTitle)) continue;
      const { title, lang } = splitTitleLang(rawTitle);
      if (!title) continue;
      const coverSrc = absUrl(li.querySelector('img')?.getAttribute('src'));
      cards.push({
        key: id,
        title,
        author: displayAuthor(li.querySelector('.subtitle')?.text) || '佚名',
        cover: coverSrc || coverOf(id),
        format: 'epub',
        size: null,
        summary: null,
        url: `${BASE}/ebooks/${id}`,
        lang: lang || 'en',
      });
    } catch {
      // 单条解析失败跳过
    }
  }
  return cards;
}

function collectCards(cards, into, max) {
  for (const card of cards) {
    if (into.size >= max) break;
    if (!into.has(card.key)) into.set(card.key, card);
  }
}

// ------------------------------------------------------------- 详情页解析

/** bibrec 表格（#bibrec 里的 tr > th + td） */
function parseBibrec(root) {
  const info = { authors: [], title: '', lang: null, ebookNo: null, downloads: null };
  if (!root) return info;

  const langRow =
    root.querySelector('tr[property="dcterms:language"]') || root.querySelector('tr[itemprop="inLanguage"]');
  const langCode = langRow?.getAttribute('content');
  if (langCode) info.lang = String(langCode).slice(0, 2).toLowerCase();

  for (const tr of root.querySelectorAll('tr')) {
    const th = tr.querySelector('th');
    const td = tr.querySelector('td');
    if (!th || !td) continue;
    const label = plain(th.text, 40);
    const value = plain(td.text, 400);
    if (!label || !value) continue;
    if (label === 'Author') {
      info.authors.push(value);
    } else if (label === 'Title' && !info.title) {
      info.title = value;
    } else if (label === 'Language' && !info.lang) {
      info.lang = LANG_BY_NAME[value] || null;
    } else if (label === 'eBook-No.' && !info.ebookNo) {
      const hit = /\d+/.exec(value);
      if (hit) info.ebookNo = hit[0];
    } else if (label === 'Downloads' && info.downloads == null) {
      const hit = /([\d,]+)/.exec(value);
      if (hit) info.downloads = Number.parseInt(hit[1].replace(/,/g, ''), 10);
    }
  }
  return info;
}

const FILE_HREF = /\/ebooks\/\d+\.(?:epub\d*\.(?:images|noimages)|txt\.utf-8|kf8\.images|kindle\.images|epub\.[a-z0-9]+)$/i;

/** Download 区：featured-format（推荐格式）+ other-format-row（其余格式） */
function parseFormats(root) {
  const formats = [];
  // 「EPUB3 ★ Recommended for most devices!」只留格式名
  const cleanLabel = (label) => plain(String(label ?? '').replace(/★.*$/s, ''), 60);
  const push = (label, mime, url, size) => {
    if (!url || !FILE_HREF.test(new URL(url).pathname)) return;
    formats.push({ label: cleanLabel(label) || 'EPUB', mime: plain(mime, 60) || null, url, size });
  };

  const featured = root.querySelector('.featured-format-link');
  if (featured) {
    push(
      cleanLabel(featured.text) || 'EPUB3',
      'application/epub+zip',
      absUrl(featured.getAttribute('href')),
      parseSize(root.querySelector('.featured-format-size')?.text),
    );
  }
  for (const row of root.querySelectorAll('.other-format-row')) {
    const link = row.querySelector('a.other-format-link');
    if (!link) continue;
    push(
      link.text,
      link.getAttribute('type') || link.getAttribute('content'),
      absUrl(link.getAttribute('href')),
      parseSize(row.querySelector('.other-format-size')?.text),
    );
  }
  return formats;
}

function mimeFor(url) {
  if (/\.epub/i.test(url)) return 'application/epub+zip';
  if (/\.txt/i.test(url)) return 'text/plain; charset=utf-8';
  if (/\.(kf8|kindle|mobi)/i.test(url)) return 'application/x-mobipocket-ebook';
  return null;
}

/** 首选可读文件：优先带插图的 EPUB，其次任意 EPUB，最后 TXT */
function pickPrimary(formats) {
  const epubs = formats.filter((item) => /\.epub/i.test(item.url));
  const epub =
    epubs.find((item) => !/noimages/i.test(item.url) && !/older/i.test(item.label)) || epubs[0] || null;
  if (epub) return { format: 'epub', file: epub };
  const txt = formats.find((item) => /\.txt/i.test(item.url));
  if (txt) return { format: 'txt', file: txt };
  return null;
}

/** 封面：cover-art 图 → og:image → 按规律拼 */
function parseCover(root, id) {
  const art =
    absUrl(root.querySelector('img.cover-art')?.getAttribute('src')) ||
    absUrl(root.querySelector('img[itemprop="image"]')?.getAttribute('src')) ||
    absUrl(root.querySelector('meta[property="og:image"]')?.getAttribute('content'));
  return art || coverMediumOf(id);
}

/** 简介：官方自动摘要（去掉「Read more / Show less」开关后取全文） */
function parseSummary(root) {
  const node = root.querySelector('.summary-text-container');
  if (!node) return null;
  for (const junk of node.querySelectorAll('label, input, .readmoredots, .readmore, .showless')) junk.remove();
  const text = plain(node.text, SUMMARY_MAX);
  return text || null;
}

function splitHeading(heading) {
  const text = plain(heading, 400);
  const at = text.lastIndexOf(' by ');
  if (at <= 0) return { title: text, author: '' };
  return { title: text.slice(0, at).trim(), author: text.slice(at + 4).trim() };
}

// ------------------------------------------------- 中文书目索引（CJK 查询兜底）

let catalogCache = { at: 0, items: [] };

/** /browse/languages/zh：按作者分组的全部中文书目，一次请求拿全，缓存复用 */
async function chineseCatalog(ctx) {
  if (catalogCache.items.length && Date.now() - catalogCache.at < CATALOG_TTL) return catalogCache.items;
  const page = await getPage(ctx, `${BASE}/browse/languages/zh`, { label: '读取中文书目' });
  if (page.status === 404) return [];
  const root = parse(page.text);
  const items = [];
  const seen = new Set();
  let author = '';
  // h2 与 li.pgdbetext 交替出现，querySelectorAll 保证文档顺序，逐个跟踪当前作者
  for (const node of root.querySelectorAll('h2, li.pgdbetext')) {
    if (node.rawTagName === 'h2') {
      const name = plain(node.text, 80);
      author = /^see:/i.test(name) ? '' : name;
      continue;
    }
    const text = plain(node.text, 240);
    if (!text.includes('(Chinese)')) continue;
    const link = node.querySelector('a[href]');
    const id = /\/(?:ebooks|etext)\/(\d+)\b/.exec(link?.getAttribute('href') || '')?.[1];
    const title = plain(link?.text, 200);
    if (!id || !title || !HAN.test(title) || seen.has(id)) continue;
    seen.add(id);
    items.push({ key: id, title, author });
  }
  catalogCache = { at: Date.now(), items };
  return items;
}

/** 按汉字重合度匹配中文书名（「红楼梦」≈「紅樓夢」「補紅樓夢」「青樓夢」） */
function fuzzyByChars(items, query) {
  const chars = [...new Set([...String(query ?? '')].filter((ch) => HAN.test(ch)))];
  if (chars.length < 2) return [];
  const scored = [];
  for (const item of items) {
    const hit = chars.filter((ch) => item.title.includes(ch)).length;
    const score = hit / chars.length;
    if (hit < 2 || score < 0.6) continue;
    scored.push({ item, score, hit });
  }
  scored.sort(
    (a, b) => b.score - a.score || b.hit - a.hit || a.item.title.length - b.item.title.length,
  );
  return scored.map((entry) => entry.item);
}

// ------------------------------------------------------------------- 导出实现

/** 搜索：原词 → 简体转繁体 → 中文书目兜底，逐步补齐到 limit */
export async function search({ q, limit, ctx } = {}) {
  const max = clampLimit(limit);
  const query = plain(q, 200);
  if (!query) return [];
  const deadline = Date.now() + TASK_BUDGET_MS;

  const found = new Map();
  const variants = [query];
  if (HAN.test(query)) {
    const traditional = toTraditional(query);
    if (traditional !== query) variants.push(traditional);
  }

  for (const variant of variants) {
    if (Date.now() >= deadline) break;
    for (let offset = 0; offset < max + PAGE_SIZE; offset += PAGE_SIZE) {
      if (Date.now() >= deadline) break;
      const url = `${BASE}/ebooks/search/?query=${encodeURIComponent(variant)}${
        offset ? `&start_index=${offset + 1}` : ''
      }`;
      try {
        const page = await getPage(ctx, url, { label: '搜索 Project Gutenberg' });
        if (page.status === 404) break;
        const cards = cardsFromList(parse(page.text));
        collectCards(cards, found, max);
        if (cards.length < PAGE_SIZE || found.size >= max) break;
      } catch (error) {
        ctx?.log?.('warn', `搜索「${variant}」失败：${error?.message || error}`);
        break;
      }
    }
    if (found.size >= max) break;
  }

  // 简体中文经典书名在英文书目里命中很少，用 /browse/languages/zh 的中文书目补足
  if (found.size < Math.min(max, 3) && HAN.test(query) && Date.now() < deadline) {
    try {
      const items = await chineseCatalog(ctx);
      const converted = toTraditional(query);
      for (const item of fuzzyByChars(items, converted)) {
        if (found.size >= max) break;
        if (found.has(item.key)) continue;
        found.set(item.key, {
          key: item.key,
          title: item.title,
          author: displayAuthor(item.author) || '佚名',
          cover: coverOf(item.key),
          format: 'epub',
          size: null,
          summary: null,
          url: `${BASE}/ebooks/${item.key}`,
          lang: 'zh',
        });
      }
    } catch (error) {
      ctx?.log?.('warn', `中文书目兜底失败：${error?.message || error}`);
    }
  }

  return [...found.values()].slice(0, max);
}

/** 详情：整本文件源 → 单章「全文」，url 给文件直链 */
export async function detail({ key, ctx } = {}) {
  const id = /(\d+)/.exec(String(key ?? ''))?.[1];
  if (!id) throw new SourceError('书籍标识无效（应为 Gutenberg 编号）');

  const page = await getPage(ctx, `${BASE}/ebooks/${id}`, { label: '打开书籍详情' });
  if (page.status === 404) throw new SourceError(`Project Gutenberg 上没有编号 ${id} 的书籍`);
  if (!page.text) throw new SourceError('Project Gutenberg 返回了空页面，请稍后重试');

  const root = parse(page.text);
  const info = parseBibrec(root.querySelector('#bibrec') || root);
  const heading = splitHeading(root.querySelector('#book_title')?.text);
  const { title: headingTitle, lang: headingLang } = splitTitleLang(heading.title);
  const formats = parseFormats(root);
  const primary = pickPrimary(formats);

  const title = info.title || headingTitle;
  if (!title) throw new SourceError('未能解析出书名，站点结构可能已改版');

  const format = primary?.format || 'epub';
  // 优先用详情页里解析到的真实链接；站点改版导致 Download 区没解析出来时，按官方规律兜底
  const fileUrl =
    primary?.file.url ||
    (format === 'epub' ? `${BASE}/ebooks/${id}.epub.noimages` : `${BASE}/ebooks/${id}.txt.utf-8`);

  // 镜像优先：gutenberg.pglaf.org 在这类线路上比主站快数倍，主站作为兜底
  const withMirror = (url) => {
    if (!/^https:\/\/www\.gutenberg\.org\/cache\//.test(url)) return null;
    return url.replace('https://www.gutenberg.org/', 'https://gutenberg.pglaf.org/');
  };
  const downloads = [];
  for (const item of formats) {
    const mirror = withMirror(item.url);
    if (mirror) downloads.push({ label: `${item.label}（镜像）`, mime: item.mime || mimeFor(item.url), url: mirror });
    downloads.push({ label: item.label, mime: item.mime || mimeFor(item.url), url: item.url });
  }
  if (!downloads.some((item) => item.url === fileUrl)) {
    downloads.unshift({ label: format === 'epub' ? 'EPUB' : 'TXT (UTF-8)', mime: mimeFor(fileUrl), url: fileUrl });
  }

  return {
    title,
    author: displayAuthor(info.authors.join('; ')) || heading.author || '佚名',
    cover: parseCover(root, id),
    summary: parseSummary(root),
    lang: info.lang || headingLang || 'en',
    format,
    url: fileUrl,
    totalChapters: 1,
    chapters: [{ index: 0, title: '全文', key: 'file' }],
    downloads,
  };
}

/** 书城推荐：按下载量排序的公版书榜单 */
export async function explore({ limit, ctx } = {}) {
  const max = clampLimit(limit);
  const deadline = Date.now() + TASK_BUDGET_MS;
  const found = new Map();
  for (let offset = 0; offset < max; offset += PAGE_SIZE) {
    if (Date.now() >= deadline) break;
    const url = `${BASE}/ebooks/search/?sort_order=downloads${offset ? `&start_index=${offset + 1}` : ''}`;
    try {
      const page = await getPage(ctx, url, { label: '读取 Gutenberg 热门榜单' });
      if (page.status === 404) break;
      const cards = cardsFromList(parse(page.text));
      collectCards(cards, found, max);
      if (cards.length < PAGE_SIZE) break;
    } catch (error) {
      ctx?.log?.('warn', `热门榜单失败：${error?.message || error}`);
      break;
    }
  }
  return [...found.values()].slice(0, max);
}
