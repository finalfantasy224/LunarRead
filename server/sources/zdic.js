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

  const intro = clean(root.querySelector('meta[name="description"]')?.getAttribute('content'), 240) || null;
  return {
    title,
    author: clean(root.querySelector('.writer, .author')?.text, 40),
    cover: null,
    summary: intro,
    lang: 'zh',
    format: 'stream',
    url: absolute(path),
    totalChapters: chapters.length,
    chapters: chapters.map((chapter, index) => ({ index, title: chapter.title, key: chapter.key })),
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
    // 篇名优先取正文里的第一个标题（站点 h1 有时是栏目名）
    title: clean(body.querySelector('h2, h1')?.text || root.querySelector('.article-title')?.text, 60),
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
