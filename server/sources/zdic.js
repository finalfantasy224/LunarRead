import { parse } from 'node-html-parser';

/**
 * 汉典古籍（gj.zdic.net）—— 经史子集公版全文，页面自带原文与译文。
 * 站点结构：栏目 /jingbu|shibu|zibu|jibu/、书籍 /<部>/<id>/、篇目 /<部>/<id>/<article>.html
 * 搜索是该站点的 POST 表单（/e/search/index.php，字段 show=book / tempid=1 / keyboard）。
 */

const BASE = 'https://gj.zdic.net';
const SECTION = /^\/(jingbu|shibu|zibu|jibu)\/\d+\/?$/;
const ARTICLE = /^\/(jingbu|shibu|zibu|jibu)\/\d+\/[\w-]+\.html$/;

const clean = (value, max = 200) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);

const CN_DIGIT = { 〇: 0, 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const CN_UNIT = { 十: 10, 百: 100, 千: 1000 };

/** 「第一百二十回」→ 120；解析不出来返回 null */
function chapterNumber(title) {
  const match = /^第([〇零一二三四五六七八九十百千万两\d]+)[回章卷節节篇]/.exec(String(title || '').trim());
  if (!match) return null;
  const raw = match[1];
  if (/^\d+$/.test(raw)) return Number(raw);
  let total = 0;
  let current = 0;
  for (const char of raw) {
    if (char in CN_DIGIT) {
      current = CN_DIGIT[char];
    } else if (char in CN_UNIT) {
      total += (current || 1) * CN_UNIT[char];
      current = 0;
    } else {
      return null;
    }
  }
  return total + current;
}

/**
 * 汉典的书页是两栏排版，DOM 顺序是「1、3、5…2、4、6…」。
 * 按回/卷号排一次序，阅读顺序才是对的。
 */
function sortChapters(chapters) {
  const numbered = chapters.map((chapter, index) => ({ chapter, index, num: chapterNumber(chapter.title) }));
  const known = numbered.filter((item) => item.num != null);
  if (known.length < chapters.length * 0.8) return chapters;
  numbered.sort((a, b) => {
    if (a.num != null && b.num != null && a.num !== b.num) return a.num - b.num;
    return a.index - b.index;
  });
  return numbered.map((item) => item.chapter);
}
const absolute = (href) => (href.startsWith('http') ? href : BASE + href);

export const meta = {
  id: 'zdic',
  name: '汉典古籍',
  kind: 'builtin',
  lang: 'zh',
  capabilities: ['search', 'detail', 'chapter', 'explore'],
  note: '经史子集公版全文（汉典古籍），原文与译文对照',
};

export async function search({ q, limit, ctx }) {
  const keyword = clean(q, 60);
  if (!keyword) return [];
  const body = new URLSearchParams({ show: 'book', tempid: '1', keyboard: keyword }).toString();
  const res = await ctx.fetch(`${BASE}/e/search/index.php`, {
    method: 'POST',
    body,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    timeoutMs: 15000,
  });
  if (!res.ok) throw new Error(`汉典古籍搜索失败（HTTP ${res.status}）`);

  const root = parse(res.text || '');
  const seen = new Set();
  const cards = [];
  for (const anchor of root.querySelectorAll('a[href]')) {
    const href = anchor.getAttribute('href') || '';
    if (!SECTION.test(href)) continue;
    const title = clean(anchor.text, 40).replace(/^《|》$/g, '');
    if (!title || seen.has(href)) continue;
    seen.add(href);
    cards.push({
      key: href,
      title,
      author: '',
      cover: null,
      format: 'stream',
      size: null,
      summary: null,
      url: absolute(href),
      lang: 'zh',
    });
    if (cards.length >= limit) break;
  }
  return cards;
}

export async function detail({ key, ctx }) {
  const path = String(key || '').trim();
  if (!SECTION.test(path)) throw new Error('书籍标识无效（应为 /jingbu/<id>/ 这样的地址）');
  const res = await ctx.fetch(absolute(path), { timeoutMs: 15000 });
  if (!res.ok) throw new Error(`打开书籍页失败（HTTP ${res.status}）`);

  const root = parse(res.text || '');
  const rawTitle = clean(root.querySelector('h1')?.text || root.querySelector('title')?.text, 60);
  const title = rawTitle.replace(/^《|》$/g, '').split('-')[0].trim();
  if (!title) throw new Error('未能解析出书名，站点结构可能已改版');

  const chapters = [];
  const seen = new Set();
  for (const anchor of root.querySelectorAll('a[href]')) {
    const href = anchor.getAttribute('href') || '';
    if (!ARTICLE.test(href) || !href.startsWith(path.replace(/\/$/, ''))) continue;
    const name = clean(anchor.text, 60);
    if (!name || seen.has(href)) continue;
    seen.add(href);
    chapters.push({ title: name, key: href });
  }
  if (!chapters.length) throw new Error('这本书没有解析出篇目');
  const ordered = sortChapters(chapters);

  const intro = clean(root.querySelector('meta[name="description"]')?.getAttribute('content'), 240) || null;
  return {
    title,
    author: clean(root.querySelector('.writer, .author')?.text, 40),
    cover: null,
    summary: intro,
    lang: 'zh',
    format: 'stream',
    url: absolute(path),
    totalChapters: ordered.length,
    chapters: ordered.map((chapter, index) => ({ index, title: chapter.title, key: chapter.key })),
  };
}

export async function chapter({ key, chapterKey, ctx }) {
  const target = String(chapterKey || '').trim();
  if (!target) throw new Error('篇目标识无效');
  const res = await ctx.fetch(absolute(target), { timeoutMs: 15000 });
  if (!res.ok) throw new Error(`打开篇目失败（HTTP ${res.status}）`);

  const root = parse(res.text || '');
  const body = root.querySelector('.article-body');
  if (!body) throw new Error('这一篇没有找到正文（站点结构可能已改版）');
  // 去掉页内的返回链接、纠错按钮之类，只留正文段落
  for (const node of body.querySelectorAll('script, style, a, button, .article-tool')) node.remove();

  return {
    // 篇名以页面 h1 为准（形如「第一回　宴桃園豪傑三結義」）；
    // .article-title 在部分页面是侧栏推荐的书名，不能优先用
    title: clean(root.querySelector('h1')?.text || body.querySelector('h2')?.text, 60),
    html: body.innerHTML,
  };
}

export async function explore({ limit, ctx }) {
  const sections = ['/jingbu/', '/shibu/', '/zibu/', '/jibu/'];
  const cards = [];
  const seen = new Set();
  for (const section of sections) {
    if (cards.length >= limit) break;
    try {
      const res = await ctx.fetch(`${BASE}${section}`, { timeoutMs: 15000 });
      if (!res.ok) continue;
      const root = parse(res.text || '');
      for (const anchor of root.querySelectorAll('a[href]')) {
        const href = anchor.getAttribute('href') || '';
        if (!SECTION.test(href) || seen.has(href)) continue;
        const title = clean(anchor.text, 40).replace(/^《|》$/g, '');
        if (!title) continue;
        seen.add(href);
        cards.push({
          key: href,
          title,
          author: '',
          cover: null,
          format: 'stream',
          size: null,
          summary: null,
          url: absolute(href),
          lang: 'zh',
        });
        if (cards.length >= limit) break;
      }
    } catch (error) {
      ctx.log?.('warn', `读取栏目 ${section} 失败：${error.message}`);
    }
  }
  return cards;
}
