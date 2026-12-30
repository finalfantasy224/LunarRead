#!/usr/bin/env node
/**
 * 自测夹具：一个本地「假书站」，让你在不连外网的情况下验证
 *   Legado 规则引擎 → 订阅拉取 → 搜索 → 目录 → 正文
 *
 * 用法：
 *   终端 A：LUNARREAD_ALLOW_LOCAL=1 npm start      # 月读必须允许抓内网才能读本地夹具
 *   终端 B：npm run fixture                        # 本文件，默认 8899 端口
 *   浏览器：书源 → 订阅书源 → 填 http://127.0.0.1:8899/sources.json
 *
 * 也支持直接手动导入书源：GET /sources.json 的内容可以整段粘进「导入书源」。
 */
import http from 'node:http';

const PORT = Number(process.env.FIXTURE_PORT || 8899);
const BASE = `http://127.0.0.1:${PORT}`;

const BOOKS = {
  1: {
    title: '山海拾遗录',
    author: '佚名',
    intro: '一本用于自测的假书，三章，内容固定。',
    chapters: [
      { id: 1, title: '第一章 石中火' },
      { id: 2, title: '第二章 定风珠' },
      { id: 3, title: '第三章 归墟' },
    ],
    body: {
      1: '海边有石，夜半自燃，渔人以为妖，举网罩之，乃得火种一枚。自此炊烟不复断，村人呼为「石中火」。',
      2: '有客自北来，携一珠，风过不摇，烛近不灭。客曰此物定风，可安舟楫。主人试之，果如其言。',
      3: '东行三百里，海水下陷，昼夜不退，是为归墟。有鸟衔石填之，三年不盈，遂止。',
    },
  },
  2: {
    title: '南窗杂记',
    author: '某个读者',
    intro: '第二本假书，用来验证多本书的目录与同名去重。',
    chapters: [
      { id: 1, title: '其一' },
      { id: 2, title: '其二' },
    ],
    body: {
      1: '窗下有竹三竿，风至则响，雨至则绿。主人喜其声，移榻就之，读书其中，竟忘寒暑。',
      2: '客问：「竹有何好？」主人曰：「不争春花，不避冬雪，直而已矣。」客默然，良久乃去。',
    },
  },
};

const escape = (text) => String(text).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

const page = (title, body) => `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>${escape(title)}</title></head><body>
<header><h1>${escape(title)}</h1></header>
${body}
<footer>自测夹具 · 仅供本地联调</footer>
</body></html>`;

function searchPage(q) {
  const hits = Object.entries(BOOKS).filter(([, book]) => book.title.includes(q) || book.author.includes(q) || q === '');
  const rows = hits
    .map(
      ([id, book]) => `
    <div class="item">
      <a class="name" href="${BASE}/book/${id}">${escape(book.title)}</a>
      <span class="author">${escape(book.author)}</span>
      <p class="intro">${escape(book.intro)}</p>
      <img src="${BASE}/cover/${id}.svg" alt="">
    </div>`,
    )
    .join('');
  return page(`搜索：${q || '全部'}`, `<div class="results">${rows || '<p class="empty">没有找到</p>'}</div>`);
}

function bookPage(id) {
  const book = BOOKS[id];
  if (!book) return null;
  const toc = book.chapters
    .map((chapter) => `<a href="${BASE}/chapter/${id}-${chapter.id}">${escape(chapter.title)}</a>`)
    .join('');
  return page(
    book.title,
    `<div class="book">
      <h1>${escape(book.title)}</h1>
      <span class="author">${escape(book.author)}</span>
      <p class="intro">${escape(book.intro)}</p>
      <img src="${BASE}/cover/${id}.svg" alt="">
      <div class="toc">${toc}</div>
    </div>`,
  );
}

function chapterPage(id, chapterId) {
  const book = BOOKS[id];
  if (!book || !book.body[chapterId]) return null;
  const text = book.body[chapterId];
  const paras = text
    .split('。')
    .filter(Boolean)
    .map((sentence) => `<p>${escape(sentence)}。</p>`)
    .join('');
  return page(
    `${book.title} · ${book.chapters.find((c) => c.id === Number(chapterId))?.title || ''}`,
    `<h2 id="title">${escape(book.title)}</h2>
     <h3>${escape(book.chapters.find((c) => c.id === Number(chapterId))?.title || '')}</h3>
     <div id="content">${paras}</div>
     <div class="toc">${book.chapters.map((c) => `<a href="${BASE}/chapter/${id}-${c.id}">${escape(c.title)}</a>`).join('')}</div>`,
  );
}

const SOURCES = [
  {
    bookSourceName: '本地夹具书站',
    bookSourceUrl: BASE,
    bookSourceLanguage: 'zh',
    searchUrl: `${BASE}/search?q={{key}}`,
    ruleSearch: {
      bookList: '.item',
      name: '.name',
      author: '.author',
      bookUrl: '.name@href',
      coverUrl: 'img@src',
      intro: '.intro',
    },
    ruleBookInfo: {
      name: 'h1',
      author: '.author',
      intro: '.intro',
      coverUrl: 'img@src',
      tocUrl: '',
    },
    ruleToc: { chapterList: '.toc a', chapterName: '@text', chapterUrl: '@href' },
    ruleContent: { content: '#content' },
  },
];

const cover = (id) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="450" viewBox="0 0 300 450">
    <rect width="300" height="450" fill="${id === '1' ? '#2b3a55' : '#4a3b2a'}"/>
    <text x="150" y="240" font-size="42" fill="#e8b06a" text-anchor="middle" font-family="serif">${id === '1' ? '山' : '南'}</text>
  </svg>`;

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', BASE);
  const path = url.pathname;
  const send = (body, type = 'text/html; charset=utf-8', status = 200) => {
    res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
    res.end(body);
  };

  if (path === '/sources.json') {
    return send(JSON.stringify(SOURCES, null, 2), 'application/json; charset=utf-8');
  }
  if (path === '/search' || path === '/search/') {
    return send(searchPage(url.searchParams.get('q') || ''));
  }
  let hit = /^\/book\/(\d+)$/.exec(path);
  if (hit) {
    const html = bookPage(hit[1]);
    return html ? send(html) : send(page('没有这本书', '<p>404</p>'), 'text/html; charset=utf-8', 404);
  }
  hit = /^\/chapter\/(\d+)-(\d+)$/.exec(path);
  if (hit) {
    const html = chapterPage(hit[1], hit[2]);
    return html ? send(html) : send(page('没有这一章', '<p>404</p>'), 'text/html; charset=utf-8', 404);
  }
  hit = /^\/cover\/(\d+)\.svg$/.exec(path);
  if (hit) return send(cover(hit[1]), 'image/svg+xml');
  if (path === '/') {
    return send(
      page(
        '自测夹具',
        `<p>可用地址：</p>
         <ul>
           <li>订阅源：<code>${BASE}/sources.json</code></li>
           <li>搜索结果：<code>${BASE}/search?q=山海</code></li>
           <li>书籍详情：<code>${BASE}/book/1</code></li>
           <li>章节正文：<code>${BASE}/chapter/1-1</code></li>
         </ul>`,
      ),
    );
  }
  send(page('404', '<p>没有这个地址</p>'), 'text/html; charset=utf-8', 404);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('');
  console.log('  自测夹具已启动');
  console.log('  ─────────────────────────────');
  console.log(`  订阅地址   ${BASE}/sources.json`);
  console.log(`  搜索示例   ${BASE}/search?q=山海`);
  console.log('');
  console.log('  提醒：月读需要允许抓内网才能读到它：');
  console.log('        LUNARREAD_ALLOW_LOCAL=1 npm start');
  console.log('');
});

const shutdown = () => server.close(() => process.exit(0));
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
