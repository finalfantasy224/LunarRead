/**
 * 通用 OPDS 目录书源（OPDS 1.2 Atom / OPDS 2.0 JSON）
 * ==========================================================================
 * 用法：
 *   const adapter = createOpdsAdapter({ name, url, auth? });
 *   await adapter.search({ q, limit, ctx });           // → BookCard[]
 *   await adapter.detail({ key, ctx });                // → Book（epub/txt → file 模式）
 *   await adapter.explore({ limit, ctx });             // → BookCard[]（根目录里的书）
 *   await adapter.browse({ url, limit, ctx });         // → { title, entries, links, next } 目录导航
 *   await adapter.test({ ctx });                       // → { ok, message, sample }
 *
 * 支持的 OPDS 能力
 *   - Atom 目录：<entry> 的 title / author/name / summary|content / dc:creator /
 *     dc:language / category，以及 <link rel=... type=... href=... length=...>
 *   - 书目获取链接（acquisition）：
 *       rel="http://opds-spec.org/acquisition"（含 /open-access、/buy、/borrow 等子类型）
 *       type=application/epub+zip → format 'epub'；type=text/plain → 'txt'；其他 → 'stream'
 *   - 封面：rel="http://opds-spec.org/image" 或 ".../image/thumbnail"
 *     （data: 内联图片会被忽略，避免把 base64 塞进 BookCard）
 *   - 目录导航：rel="subsection"（或 type 含 opds-catalog 的非获取链接）
 *   - 分页：只跟随一次 rel="next"
 *   - 搜索：spec.searchUrl 模板 → 目录里的 <link rel="search"> → OpenSearch description
 *     模板占位符支持 {searchTerms} {q} {{q}} {{searchTerms}} {{key}}
 *     都取不到时 search() 抛可读错误（目录浏览仍然可用）
 *   - OPDS 2.0 的 JSON 目录：publications / navigation
 *
 * 不支持
 *   - 需要 OAuth/OAuth2 或交互登录的服务（spec.auth 只支持 Basic 或自定义请求头）
 *   - 加密 EPUB（LCP/Adobe DRM）、CBZ/CBR 等非 epub/txt 的阅读器
 *   - 逐章阅读：OPDS 返回的是整本书的文件，chapter() 会给出可读错误
 */

const ACQUISITION_PREFIX = 'http://opds-spec.org/acquisition';
const IMAGE_REL = 'http://opds-spec.org/image';
const THUMB_REL = 'http://opds-spec.org/image/thumbnail';
const TIMEOUT_MS = 20000;

/* ============================ 迷你 XML 解析器 ============================ */
// 只需要处理 OPDS 这种结构规整的 XML：不做命名空间解析，标签按 localName 比较。

const VOID_TAGS = new Set(['link', 'img', 'br', 'hr', 'meta']);

function localOf(name) {
  const raw = String(name || '').toLowerCase();
  return raw.includes(':') ? raw.slice(raw.lastIndexOf(':') + 1) : raw;
}

function decodeEntities(text) {
  return String(text ?? '')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16) || 32))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number.parseInt(dec, 10) || 32))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}

function findTagEnd(text, start) {
  let quote = null;
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '>') return i;
  }
  return -1;
}

function parseAttrs(source) {
  const attrs = {};
  const re = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let hit = re.exec(source);
  while (hit) {
    attrs[hit[1].toLowerCase()] = decodeEntities(hit[2] !== undefined ? hit[2] : hit[3]);
    hit = re.exec(source);
  }
  return attrs;
}

export function parseXml(xml) {
  const root = { name: '#root', local: '#root', attrs: {}, children: [] };
  const stack = [root];
  const text = String(xml || '').replace(/^\uFEFF/, '');
  let i = 0;

  const pushText = (raw, cdata = false) => {
    if (!raw) return;
    const value = cdata ? raw : decodeEntities(raw);
    if (!cdata && !value.trim()) return;
    stack[stack.length - 1].children.push({ name: '#text', local: '#text', attrs: {}, children: [], text: value });
  };

  while (i < text.length) {
    const lt = text.indexOf('<', i);
    if (lt < 0) {
      pushText(text.slice(i));
      break;
    }
    if (lt > i) pushText(text.slice(i, lt));

    if (text.startsWith('<!--', lt)) {
      const end = text.indexOf('-->', lt + 4);
      i = end < 0 ? text.length : end + 3;
      continue;
    }
    if (text.startsWith('<![CDATA[', lt)) {
      const end = text.indexOf(']]>', lt + 9);
      const stop = end < 0 ? text.length : end;
      pushText(text.slice(lt + 9, stop), true);
      i = end < 0 ? text.length : end + 3;
      continue;
    }
    if (text.startsWith('<?', lt) || text.startsWith('<!', lt)) {
      const end = text.indexOf('>', lt);
      i = end < 0 ? text.length : end + 1;
      continue;
    }

    const gt = findTagEnd(text, lt);
    if (gt < 0) break;
    const inner = text.slice(lt + 1, gt);

    if (inner.startsWith('/')) {
      const closing = localOf(inner.slice(1).trim());
      for (let s = stack.length - 1; s > 0; s--) {
        if (localOf(stack[s].name) === closing) {
          stack.length = s;
          break;
        }
      }
      i = gt + 1;
      continue;
    }

    const selfClose = inner.endsWith('/');
    const body = selfClose ? inner.slice(0, -1) : inner;
    const nameHit = /^([^\s/>]+)/.exec(body);
    if (!nameHit) {
      i = gt + 1;
      continue;
    }
    const node = { name: nameHit[1], local: localOf(nameHit[1]), attrs: parseAttrs(body.slice(nameHit[1].length)), children: [] };
    stack[stack.length - 1].children.push(node);
    if (!selfClose && !VOID_TAGS.has(node.local)) stack.push(node);
    i = gt + 1;
  }
  return root;
}

function elementChildren(node, localName) {
  const want = localOf(localName);
  return (node?.children || []).filter((child) => child.local === want);
}

function firstChild(node, localName) {
  return elementChildren(node, localName)[0] || null;
}

function descendants(node, localName, out = []) {
  const want = localOf(localName);
  for (const child of node?.children || []) {
    if (child.local === want) out.push(child);
    descendants(child, want, out);
  }
  return out;
}

function textContent(node) {
  if (!node) return '';
  if (node.local === '#text') return node.text || '';
  return (node.children || [])
    .map((child) => textContent(child))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/* ============================ 格式化工具 ============================ */

function absolutize(href, base) {
  const value = String(href ?? '').trim();
  if (!value) return '';
  if (/^(data|javascript|mailto|tel):/i.test(value)) return ''; // data: 一律丢弃
  try {
    return new URL(value, base || undefined).href;
  } catch {
    return '';
  }
}

function formatForType(type) {
  const value = String(type || '').toLowerCase();
  if (/epub/.test(value)) return 'epub';
  if (/text\/plain|application\/txt|text\/x-markdown/.test(value)) return 'txt';
  return 'stream';
}

function mimeForFormat(format) {
  if (format === 'epub') return 'application/epub+zip';
  if (format === 'txt') return 'text/plain';
  return 'application/octet-stream';
}

function formatFromUrl(url) {
  const path = (() => {
    try {
      return new URL(url).pathname;
    } catch {
      return String(url);
    }
  })();
  if (/\.epub$/i.test(path)) return 'epub';
  if (/\.txt$/i.test(path)) return 'txt';
  return 'stream';
}

function titleFromUrl(url) {
  try {
    const path = new URL(url).pathname;
    const base = decodeURIComponent(path.split('/').filter(Boolean).pop() || '');
    return base.replace(/\.(epub|txt|pdf|mobi|azw3?|zip)$/i, '').replace(/[-_]+/g, ' ').trim();
  } catch {
    return '';
  }
}

function looksLikeCatalog(url) {
  let path;
  try {
    path = new URL(url).pathname;
  } catch {
    return false;
  }
  if (path.endsWith('/')) return true;
  return !/\.(epub|txt|pdf|mobi|azw3?|azw|zip|fb2|djvu|mp3|m4b|jpg|jpeg|png|gif|webp)$/i.test(path);
}

function pickAcquisition(acquisitions) {
  if (!acquisitions || acquisitions.length === 0) return null;
  for (const wanted of ['epub', 'txt']) {
    const hit = acquisitions.find((item) => formatForType(item.type) === wanted);
    if (hit) return hit;
  }
  return acquisitions[0];
}

/* ============================ 主工厂 ============================ */

export function createOpdsAdapter(spec = {}) {
  const source = spec && typeof spec === 'object' ? spec : {};
  const catalogUrl = String(source.url || '').trim();
  const name = String(source.name || '').trim() || (() => {
    try {
      return new URL(catalogUrl).hostname.replace(/^www\./, '');
    } catch {
      return 'OPDS 目录';
    }
  })();
  const lang = String(source.lang || '').trim() || 'multi';

  const meta = {
    id: `opds-${String(catalogUrl).replace(/^https?:\/\//i, '').replace(/[^a-z0-9]+/gi, '-').replace(/-+$/, '').slice(0, 32) || 'catalog'}`,
    name,
    kind: 'opds',
    lang,
    capabilities: ['search', 'detail', 'explore'],
    note: `OPDS 目录 · ${catalogUrl}`,
  };

  function requestHeaders() {
    const headers = {};
    const auth = source.auth;
    if (auth && typeof auth === 'object') {
      const user = auth.user ?? auth.username ?? auth.name;
      const pass = auth.pass ?? auth.password ?? auth.secret ?? '';
      if (user != null && user !== '') {
        headers.authorization = `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`;
      }
      if (auth.header && typeof auth.header === 'object') {
        for (const [key, value] of Object.entries(auth.header)) headers[key] = String(value);
      }
    } else if (typeof auth === 'string' && auth.includes(':')) {
      headers.authorization = `Basic ${Buffer.from(auth, 'utf8').toString('base64')}`;
    }
    return headers;
  }

  /* ------------------------- 抓取 + 解析 ------------------------- */

  async function fetchDocument(ctx, url, accept = 'application/atom+xml,application/xml;q=0.9,application/json;q=0.9,*/*;q=0.5') {
    if (!ctx || typeof ctx.fetch !== 'function') throw new Error('缺少抓取上下文 ctx.fetch');
    const response = await ctx.fetch(url, {
      headers: { ...requestHeaders(), accept },
      timeoutMs: TIMEOUT_MS,
    });
    if (!response.ok) {
      const hint =
        response.status === 401
          ? '该目录需要登录（401），请在书源里配置 auth'
          : response.status === 403
            ? '目录拒绝访问（403）'
            : `目录请求失败（HTTP ${response.status}）`;
      const error = new Error(`${hint}：${url}`);
      error.status = response.status;
      throw error;
    }
    return { text: response.text || '', url: response.url || url, contentType: response.contentType || '' };
  }

  /** Atom / OPDS 2.0 JSON → 统一的目录结构 */
  function parseCatalog(text, baseUrl) {
    const trimmed = String(text || '').trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      const json = (() => {
        try {
          return JSON.parse(trimmed);
        } catch {
          return null;
        }
      })();
      if (json) return parseJsonCatalog(json, baseUrl);
    }
    return parseAtomCatalog(text, baseUrl);
  }

  function parseAtomCatalog(xml, baseUrl) {
    const root = parseXml(xml);
    const feed = descendants(root, 'feed')[0] || root;
    const links = elementChildren(feed, 'link').map((node) => ({
      rel: (node.attrs.rel || 'alternate').trim(),
      type: node.attrs.type || '',
      href: absolutize(node.attrs.href, baseUrl),
      title: node.attrs.title || '',
    })).filter((link) => link.href);

    const entries = descendants(feed, 'entry').map((node) => readAtomEntry(node, baseUrl));
    const nextLink = links.find((link) => link.rel === 'next');
    const feedAuthor = firstChild(feed, 'author');
    return {
      title: textContent(firstChild(feed, 'title')),
      author: feedAuthor ? textContent(firstChild(feedAuthor, 'name')) || textContent(feedAuthor) : '',
      links,
      entries,
      next: nextLink ? nextLink.href : null,
    };
  }

  function readAtomEntry(node, baseUrl) {
    const links = elementChildren(node, 'link').map((link) => ({
      rel: (link.attrs.rel || '').trim(),
      type: link.attrs.type || '',
      href: absolutize(link.attrs.href, baseUrl),
      title: link.attrs.title || '',
      length: Number(link.attrs.length || 0) || null,
    })).filter((link) => link.href);

    const authorNode = firstChild(node, 'author');
    const author = (authorNode ? textContent(firstChild(authorNode, 'name')) || textContent(authorNode) : '')
      || textContent(firstChild(node, 'creator'));
    const image =
      links.find((link) => link.rel === IMAGE_REL) ||
      links.find((link) => link.rel === THUMB_REL) ||
      links.find((link) => link.rel === `${IMAGE_REL}/thumbnail`);
    const nav =
      links.find((link) => link.rel === 'subsection') ||
      links.find((link) => /opds-catalog|atom\+xml/i.test(link.type) && !/^http:\/\/opds-spec\.org\/acquisition/.test(link.rel) && !/alternate|self|start|search/.test(link.rel));

    return {
      title: textContent(firstChild(node, 'title')),
      author: author || '',
      summary: textContent(firstChild(node, 'summary')) || textContent(firstChild(node, 'content')),
      language: textContent(firstChild(node, 'language')),
      id: textContent(firstChild(node, 'id')),
      image: image ? image.href : '',
      acquisitions: links.filter((link) => link.rel.startsWith(ACQUISITION_PREFIX)),
      nav: nav ? nav.href : '',
      html: (links.find((link) => link.rel === 'alternate' && /html/.test(link.type)) || {}).href || '',
    };
  }

  /** OPDS 2.0（JSON）：publications + navigation */
  function parseJsonCatalog(json, baseUrl) {
    const links = [];
    const entries = [];
    const pushLink = (raw) => {
      const href = absolutize(raw?.href || raw?.url, baseUrl);
      if (!href) return null;
      return { rel: String(raw?.rel || raw?.properties?.rel || ''), type: String(raw?.type || ''), href, title: String(raw?.title || '') };
    };

    const navigation = Array.isArray(json.navigation) ? json.navigation : [];
    for (const item of navigation) {
      const href = absolutize(item.href || item.url, baseUrl);
      if (href) entries.push({ title: String(item.title || ''), author: '', summary: String(item.summary || ''), image: '', acquisitions: [], nav: href, id: href, html: '' });
    }
    const publications = Array.isArray(json.publications) ? json.publications : [];
    for (const item of publications) {
      const metaInfo = item.metadata || {};
      const rawLinks = Array.isArray(item.links) ? item.links : [];
      const mapped = rawLinks.map(pushLink).filter(Boolean);
      const author = metaInfo.author?.name
        || (Array.isArray(metaInfo.authors) ? metaInfo.authors.map((a) => a?.name).filter(Boolean).join(', ') : '')
        || String(metaInfo.author || '');
      const imageLink = mapped.find((link) => /image/.test(link.rel) || /^image\//.test(link.type));
      const acquisitions = mapped.filter((link) => /acquisition|open-access/i.test(link.rel) || /epub|text\/plain/.test(link.type));
      entries.push({
        title: String(metaInfo.title || ''),
        author,
        summary: String(metaInfo.description || metaInfo.summary || ''),
        language: String(metaInfo.language || ''),
        id: String(metaInfo.identifier || metaInfo['@id'] || ''),
        image: imageLink ? imageLink.href : '',
        acquisitions,
        nav: '',
        html: (mapped.find((link) => /alternate|text\/html/.test(link.type) || link.rel === 'alternate') || {}).href || '',
      });
    }

    for (const raw of Array.isArray(json.links) ? json.links : []) {
      const link = pushLink(raw);
      if (link) links.push(link);
    }
    return {
      title: String(json.metadata?.title || json.title || ''),
      author: String(json.metadata?.author?.name || ''),
      links,
      entries,
      next: (links.find((link) => link.rel === 'next') || {}).href || null,
    };
  }

  /* ------------------------- 条目 → BookCard ------------------------- */

  function toCard(record) {
    if (!record) return null;
    const best = pickAcquisition(record.acquisitions);
    const key = record.nav || (best ? best.href : '') || record.html || record.id;
    if (!key) return null;
    const acquisitions = record ? record.acquisitions : feed.entries.flatMap((entry) => entry.acquisitions);
    const format = best ? formatForType(best.type) : 'stream';
    const card = {
      key,
      title: record.title || titleFromUrl(key) || '未命名',
      author: record.author || '',
      cover: record.image || null,
      format,
      size: best && best.length ? best.length : null,
      summary: record.summary || null,
      url: best ? best.href : record.html || key,
      lang: record.language || (lang === 'multi' ? null : lang),
    };
    if (!best && record.nav) card.catalog = true; // 纯目录项：先浏览、再进书
    if (record.acquisitions.length > 1) card.downloads = record.acquisitions.map((item) => ({ url: item.href, mime: item.type || mimeForFormat(formatForType(item.type)), title: item.title || '' }));
    return card;
  }

  function dedupeCards(cards) {
    const seen = new Set();
    const out = [];
    for (const card of cards) {
      if (!card || seen.has(card.key)) continue;
      seen.add(card.key);
      out.push(card);
    }
    return out;
  }

  /* ------------------------- 搜索模板 ------------------------- */

  function fillTemplate(template, keyword) {
    const encoded = encodeURIComponent(keyword);
    return String(template)
      .replace(/\{[^{}]*\?\}/g, '')
      .replace(/\{\{?searchTerms\}?\}/gi, encoded)
      .replace(/\{\{?q\}?\}/gi, encoded)
      .replace(/\{\{?key\}?\}/gi, encoded)
      .replace(/\{\{?page\}?\}/gi, '1');
  }

  function searchTemplateIn(feed) {
    const candidates = (feed.links || []).filter((link) => link.rel === 'search');
    for (const link of candidates) {
      if (/\{(searchTerms|q)\}/i.test(link.href)) return link.href;
    }
    return null;
  }

  function openSearchLinkIn(feed) {
    return (feed.links || []).find((link) => link.rel === 'search' && /opensearchdescription/i.test(link.type)) || null;
  }

  async function resolveSearchTemplate(ctx) {
    if (source.searchUrl) return String(source.searchUrl);
    if (!catalogUrl) return null;

    let feed;
    try {
      feed = parseCatalog((await fetchDocument(ctx, catalogUrl)).text, catalogUrl);
    } catch {
      return null;
    }
    const direct = searchTemplateIn(feed);
    if (direct) return direct;

    const description = openSearchLinkIn(feed);
    if (!description) return null;
    try {
      const response = await fetchDocument(ctx, description.href);
      const root = parseXml(response.text);
      const urls = descendants(root, 'url').filter((node) => /atom|opds/i.test(node.attrs.type || '') && node.attrs.template);
      const template = urls[0]?.attrs.template || '';
      return template && /\{searchTerms\}|\{q\}/i.test(template) ? absolutize(template, description.href) : null;
    } catch {
      return null;
    }
  }

  /* ------------------------- 对外方法 ------------------------- */

  async function search({ q, limit = 12, ctx } = {}) {
    const keyword = String(q ?? '').trim();
    if (!keyword) throw new Error('搜索关键词为空');
    const template = await resolveSearchTemplate(ctx);
    if (!template) {
      throw new Error('这个 OPDS 目录没有提供搜索接口（没有 search 链接，也没有可用的 OpenSearch 描述），只能浏览目录');
    }
    const target = fillTemplate(template, keyword);
    const first = await fetchDocument(ctx, target);
    const feed = parseCatalog(first.text, first.url);
    let cards = dedupeCards(feed.entries.map(toCard).filter(Boolean));

    if (cards.length < limit && feed.next) {
      try {
        const more = await fetchDocument(ctx, feed.next);
        const nextFeed = parseCatalog(more.text, more.url);
        cards = dedupeCards(cards.concat(nextFeed.entries.map(toCard).filter(Boolean)));
      } catch (error) {
        ctx?.log?.('warn', `OPDS 翻页失败：${error.message}`);
      }
    }
    return cards.slice(0, Math.max(1, limit));
  }

  async function browse({ url, limit = 24, ctx } = {}) {
    const target = absolutize(url || catalogUrl, catalogUrl);
    if (!target) throw new Error('缺少目录地址');
    const response = await fetchDocument(ctx, target);
    const feed = parseCatalog(response.text, response.url);
    const entries = dedupeCards(feed.entries.map(toCard).filter(Boolean)).slice(0, Math.max(1, limit));
    return { title: feed.title || name, url: response.url, entries, links: feed.links, next: feed.next };
  }

  async function explore({ limit = 12, ctx } = {}) {
    if (!catalogUrl) return [];
    const page = await browse({ url: catalogUrl, limit, ctx });
    return page.entries;
  }

  function splitTitleAuthor(title) {
    const hit = /^(.*?)\s+by\s+(.+)$/i.exec(String(title || '').trim());
    return hit ? { title: hit[1].trim(), author: hit[2].trim() } : null;
  }

  async function detail({ key, ctx } = {}) {
    const target = absolutize(key, catalogUrl);
    if (!target) throw new Error('缺少条目地址');

    // 直接指向文件（epub/txt/…）：不下载，只登记成 file 模式
    if (!looksLikeCatalog(target)) {
      const format = formatFromUrl(target);
      return {
        title: titleFromUrl(target) || '未命名',
        author: '',
        cover: null,
        summary: null,
        lang: lang === 'multi' ? null : lang,
        format,
        mode: format === 'stream' ? 'stream' : 'file',
        url: target,
        totalChapters: 0,
        chapters: [],
        fileUrl: target,
        downloads: [{ url: target, mime: mimeForFormat(format), title: '' }],
        cached: false,
      };
    }

    const response = await fetchDocument(ctx, target);
    const feed = parseCatalog(response.text, response.url);
    const withFile = feed.entries.find((entry) => entry.acquisitions.length > 0);
    const record = feed.entries.length === 1 ? feed.entries[0] : withFile || feed.entries[0] || null;
    const best = record ? pickAcquisition(record.acquisitions) : pickAcquisition(feed.entries.flatMap((entry) => entry.acquisitions));

    let title = record?.title || feed.title || titleFromUrl(target);
    let author = record?.author || '';
    if (!author) {
      const guessed = splitTitleAuthor(feed.title);
      if (guessed) {
        title = record?.title || guessed.title;
        author = guessed.author;
      }
    }
    const acquisitions = record ? record.acquisitions : feed.entries.flatMap((entry) => entry.acquisitions);
    const format = best ? formatForType(best.type) : 'stream';
    return {
      title: title || '未命名',
      author,
      cover: record?.image || null,
      summary: record?.summary || null,
      lang: record?.language || (lang === 'multi' ? null : lang),
      format,
      mode: format === 'stream' ? 'stream' : 'file',
      url: response.url,
      totalChapters: 0,
      chapters: [],
      fileUrl: best ? best.href : null,
      downloads: acquisitions.map((item) => ({
        url: item.href,
        mime: item.type || mimeForFormat(formatForType(item.type)),
        title: item.title || '',
      })),
      cached: false,
    };
  }

  async function chapter() {
    throw new Error('OPDS 书源提供的是整本书文件（EPUB/TXT），请用文件模式打开，不支持逐章抓取');
  }

  async function test({ ctx } = {}) {
    if (!/^https?:\/\//i.test(catalogUrl)) {
      return { ok: false, message: 'OPDS 地址需要以 http(s):// 开头', sample: null };
    }
    if (!ctx) return { ok: true, message: '配置检查通过（未联网）', sample: null };
    try {
      const page = await browse({ url: catalogUrl, limit: 5, ctx });
      const books = page.entries.filter((card) => card.format !== 'stream' || !card.catalog);
      if (page.entries.length === 0) {
        return { ok: false, message: `目录「${page.title}」里没有条目`, sample: null };
      }
      const sample = (books[0] || page.entries[0]);
      const kind = books.length > 0 ? `${books.length} 个可下载条目` : '只有子目录，需要继续浏览';
      return { ok: true, message: `目录「${page.title}」解析到 ${page.entries.length} 个条目（${kind}）`, sample };
    } catch (error) {
      return { ok: false, message: String(error?.message || error), sample: null };
    }
  }

  return { meta, search, detail, chapter, explore, browse, test, catalogUrl };
}

/** 转成 CONTRACT 第 4 节的函数式书源模块 */
export function toSourceModule(adapter) {
  return {
    meta: adapter.meta,
    search: adapter.search,
    detail: adapter.detail,
    chapter: adapter.chapter,
    explore: adapter.explore,
    test: adapter.test,
  };
}
