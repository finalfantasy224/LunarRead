// web/js/reader/epub.js — EPUB 解析：ZIP 中央目录、OPF/NCX/nav、spine 章节、内嵌图片
// 纯浏览器实现，解压走 DecompressionStream('deflate-raw')，不依赖任何 npm 包。

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

const IMAGE_TYPES = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  avif: 'image/avif',
  bmp: 'image/bmp',
};

/** 不允许出现在正文里的标签（脚本、表单、外框等）。 */
const SKIP_TAGS = new Set([
  'script', 'style', 'head', 'title', 'meta', 'link', 'noscript', 'template', 'base',
  'iframe', 'object', 'embed', 'canvas', 'video', 'audio', 'form', 'input', 'button',
  'select', 'textarea',
]);

/** 保留语义的标签映射；表格一律折成 div，避免小屏横向溢出。 */
const TAG_MAP = {
  p: 'p', div: 'div', section: 'section', article: 'article', header: 'header', footer: 'footer',
  aside: 'aside', nav: 'nav', main: 'main', center: 'center', dl: 'dl', dd: 'dd', dt: 'strong',
  table: 'div', thead: 'div', tbody: 'div', tfoot: 'div', tr: 'div', td: 'div', th: 'div', caption: 'div',
  figure: 'figure', figcaption: 'figcaption', blockquote: 'blockquote', pre: 'pre',
  ul: 'ul', ol: 'ol', li: 'li', h1: 'h1', h2: 'h2', h3: 'h3', h4: 'h4', h5: 'h5', h6: 'h6',
  em: 'em', i: 'em', strong: 'strong', b: 'strong', u: 'u', s: 's', del: 's',
  span: 'span', small: 'small', sup: 'sup', sub: 'sub', code: 'code',
};

function decodeUtf8(bytes) {
  return new TextDecoder('utf-8').decode(bytes);
}

/** 打开 ZIP：解析中央目录，按需解压单个条目。 */
export function openZip(buffer) {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  let eocd = -1;
  const floor = Math.max(0, bytes.length - (0xffff + 22));
  for (let cursor = bytes.length - 22; cursor >= floor; cursor -= 1) {
    if (view.getUint32(cursor, true) === EOCD) { eocd = cursor; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 ZIP/EPUB 文件');
  const total = view.getUint16(eocd + 10, true);
  const directoryOffset = view.getUint32(eocd + 16, true);
  const files = new Map();
  let pointer = directoryOffset;
  for (let index = 0; index < total; index += 1) {
    if (pointer + 46 > bytes.length || view.getUint32(pointer, true) !== CENTRAL) break;
    const method = view.getUint16(pointer + 10, true);
    const compressedSize = view.getUint32(pointer + 20, true);
    const nameLength = view.getUint16(pointer + 28, true);
    const extraLength = view.getUint16(pointer + 30, true);
    const commentLength = view.getUint16(pointer + 32, true);
    const offset = view.getUint32(pointer + 42, true);
    const name = decodeUtf8(bytes.subarray(pointer + 46, pointer + 46 + nameLength));
    files.set(name, { method, compressedSize, offset });
    pointer += 46 + nameLength + extraLength + commentLength;
  }

  async function bytesOf(name) {
    const entry = files.get(name);
    if (!entry) return null;
    const local = entry.offset;
    if (local + 30 > bytes.length || view.getUint32(local, true) !== LOCAL) return null;
    const nameLength = view.getUint16(local + 26, true);
    const extraLength = view.getUint16(local + 28, true);
    const start = local + 30 + nameLength + extraLength;
    const raw = bytes.subarray(start, start + entry.compressedSize);
    if (entry.method === 0) return raw.slice();
    if (entry.method !== 8) throw new Error('不支持的 ZIP 压缩方式');
    if (typeof DecompressionStream !== 'function') throw new Error('当前浏览器无法解压 EPUB');
    const stream = new Blob([raw.slice()]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  async function textOf(name) {
    const data = await bytesOf(name);
    return data === null ? null : decodeUtf8(data);
  }

  return { files, bytesOf, textOf };
}

function parseMarkup(text) {
  const parsed = new DOMParser().parseFromString(text, 'application/xhtml+xml');
  if (parsed && parsed.getElementsByTagName('parsererror').length === 0) return parsed;
  return new DOMParser().parseFromString(text, 'text/html');
}

/** 把书内相对路径解析成 ZIP 内路径（去掉 #片段，处理 ../）。 */
export function resolvePath(base, relative) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(relative)) return relative;
  let clean = relative.split('#')[0];
  try { clean = decodeURIComponent(clean); } catch (error) { /* 保留原样 */ }
  const baseDir = base.slice(0, base.lastIndexOf('/') + 1);
  const stack = [];
  for (const segment of (clean.startsWith('/') ? clean.slice(1) : baseDir + clean).split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') stack.pop();
    else stack.push(segment);
  }
  return stack.join('/');
}

function mimeOf(path) {
  const match = /\.([a-z0-9]+)$/i.exec(path || '');
  return (match && IMAGE_TYPES[match[1].toLowerCase()]) || 'application/octet-stream';
}

function splitHref(href) {
  const hash = href.indexOf('#');
  if (hash < 0) return { file: href, anchor: '' };
  return { file: href.slice(0, hash), anchor: href.slice(hash + 1) };
}

/** 解析章节内链接：本章锚点 / 本书其他章 / 书外链接。 */
function resolveLink(href, context) {
  if (!href) return null;
  if (/^(?:[a-z][a-z0-9+.-]*:)/i.test(href) && !/^\.?\.?\//.test(href)) {
    return { kind: 'external', href };
  }
  const { file, anchor } = splitHref(href);
  const chapters = context.chapters || [];
  const current = context.path;
  if (!file) return anchor ? { kind: 'anchor', anchor } : null;
  const path = resolvePath(current, file);
  if (path === current) return anchor ? { kind: 'anchor', anchor } : null;
  const index = chapters.findIndex((chapter) => chapter.href === path);
  if (index < 0) return null;
  return { kind: 'chapter', index, anchor };
}

/** 把 EPUB 文档节点转成干净 DOM；链接只写 data-lr-* 属性，点击由 view 统一代理。 */
function convertInto(node, context, out) {
  if (node.nodeType === 3) {
    const text = node.nodeValue;
    if (text) out.push(context.doc.createTextNode(text));
    return;
  }
  if (node.nodeType !== 1) return;
  const tag = (node.tagName || '').toLowerCase();
  if (!tag) return;
  if (tag === 'svg') {
    const image = node.getElementsByTagName('image')[0] || node.getElementsByTagName('img')[0];
    const source = image && (image.getAttribute('src') || image.getAttribute('xlink:href') || image.getAttribute('href'));
    if (source) out.push(makeImage(source, image, context));
    return;
  }
  if (SKIP_TAGS.has(tag)) return;
  if (tag === 'br') { out.push(context.doc.createElement('br')); return; }
  if (tag === 'hr') { out.push(context.doc.createElement('hr')); return; }
  if (tag === 'img') {
    const source = node.getAttribute('src');
    if (source) out.push(makeImage(source, node, context));
    return;
  }
  if (tag === 'a') {
    const href = node.getAttribute('href') || '';
    const target = resolveLink(href, context);
    const children = convertChildren(node, context);
    if (!target) {
      const span = context.doc.createElement('span');
      span.className = 'lr-link';
      children.forEach((child) => span.appendChild(child));
      out.push(span);
      return;
    }
    const link = context.doc.createElement('a');
    link.className = 'lr-link' + (target.kind === 'external' ? ' is-external' : '');
    link.setAttribute('href', target.kind === 'external' ? target.href : '#');
    link.dataset.lrLink = target.kind;
    if (target.kind === 'chapter') link.dataset.lrIndex = String(target.index);
    if (target.anchor) link.dataset.lrAnchor = target.anchor;
    if (target.kind === 'external') { link.target = '_blank'; link.rel = 'noopener noreferrer'; }
    children.forEach((child) => link.appendChild(child));
    out.push(link);
    return;
  }
  const mapped = TAG_MAP[tag];
  const element = context.doc.createElement(mapped || 'span');
  const id = node.getAttribute('id');
  if (id) element.id = id;
  if (mapped) element.className = 'lr-' + mapped;
  convertChildren(node, context).forEach((child) => element.appendChild(child));
  out.push(element);
}

function makeImage(source, node, context) {
  const image = context.doc.createElement('img');
  image.src = source;
  image.alt = node.getAttribute('alt') || '';
  image.className = 'lr-img';
  image.loading = 'lazy';
  image.decoding = 'async';
  return image;
}

function convertChildren(node, context) {
  const out = [];
  const children = Array.from(node.childNodes || []);
  for (const child of children) convertInto(child, context, out);
  return out;
}

/**
 * 解析 EPUB 并返回到书源对象。
 * @returns {{kind:'epub', title:string, author:string, chapters:Array, load:Function, destroy:Function}}
 */
export async function loadEpub({ buffer, name = '未命名' }) {
  const zip = openZip(buffer);
  const urls = [];
  let destroyed = false;

  let opfPath = '';
  const containerText = await zip.textOf('META-INF/container.xml');
  if (containerText) {
    const rootfile = parseMarkup(containerText).getElementsByTagName('rootfile')[0];
    if (rootfile) opfPath = rootfile.getAttribute('full-path') || '';
  }
  if (!opfPath) {
    const guess = Array.from(zip.files.keys()).find((entry) => /\.opf$/i.test(entry));
    if (!guess) throw new Error('EPUB 缺少 OPF 包文件');
    opfPath = guess;
  }
  const opfText = await zip.textOf(opfPath);
  if (!opfText) throw new Error('EPUB 缺少 OPF 包文件');
  const opf = parseMarkup(opfText);

  const meta = (tag) => {
    const node = opf.getElementsByTagNameNS('http://purl.org/dc/elements/1.1/', tag)[0]
      || opf.getElementsByTagName('dc:' + tag)[0];
    return node ? (node.textContent || '').trim() : '';
  };

  const manifest = new Map();
  for (const item of Array.from(opf.getElementsByTagName('item'))) {
    const id = item.getAttribute('id');
    const href = item.getAttribute('href');
    if (!id || !href) continue;
    manifest.set(id, {
      href: resolvePath(opfPath, href),
      type: (item.getAttribute('media-type') || '').toLowerCase(),
      properties: item.getAttribute('properties') || '',
    });
  }

  const spineElement = opf.getElementsByTagName('spine')[0] || null;
  const spineTocId = spineElement ? spineElement.getAttribute('toc') || '' : '';
  const order = [];
  if (spineElement) {
    for (const itemref of Array.from(spineElement.getElementsByTagName('itemref'))) {
      const idref = itemref.getAttribute('idref');
      const item = idref ? manifest.get(idref) : null;
      if (!item) continue;
      if (!/xhtml|html/.test(item.type) && !/\.x?html?$/i.test(item.href)) continue;
      order.push(item.href);
    }
  }
  if (!order.length) throw new Error('EPUB 的 spine 为空');

  // 目录标题：EPUB3 优先 nav 文档，其次 NCX。
  const titles = new Map();
  const navItem = Array.from(manifest.values()).find((item) => /\bnav\b/.test(item.properties));
  if (navItem) {
    const navText = await zip.textOf(navItem.href);
    if (navText) {
      const navDoc = parseMarkup(navText);
      let links = [];
      for (const nav of Array.from(navDoc.getElementsByTagName('nav'))) {
        const type = nav.getAttribute('epub:type')
          || nav.getAttributeNS('http://www.idpf.org/2007/ops', 'type')
          || '';
        if (!type || /\btoc\b/.test(type)) { links = Array.from(nav.getElementsByTagName('a')); break; }
      }
      if (!links.length) links = Array.from(navDoc.getElementsByTagName('a'));
      for (const link of links) {
        const href = link.getAttribute('href');
        if (!href) continue;
        const key = resolvePath(navItem.href, href);
        const label = (link.textContent || '').trim().replace(/\s+/g, ' ');
        if (key && label && !titles.has(key)) titles.set(key, label);
      }
    }
  }
  if (!titles.size && spineTocId && manifest.get(spineTocId)) {
    const ncxPath = manifest.get(spineTocId).href;
    const ncxText = await zip.textOf(ncxPath);
    if (ncxText) {
      const ncx = parseMarkup(ncxText);
      for (const navPoint of Array.from(ncx.getElementsByTagName('navPoint'))) {
        const label = navPoint.getElementsByTagName('navLabel')[0];
        const content = navPoint.getElementsByTagName('content')[0];
        if (!label || !content) continue;
        const href = content.getAttribute('src');
        if (!href) continue;
        const key = resolvePath(ncxPath, href);
        const text = (label.textContent || '').trim().replace(/\s+/g, ' ');
        if (key && text && !titles.has(key)) titles.set(key, text);
      }
    }
  }

  // Gutenberg 的中文 EPUB 常把好几回塞进同一个 XHTML，spine 只有几十项。
  // 这里按正文里的「第N回/章/卷」整段标题再切一次，目录才是真正的回目。
  // 回目标题在不同版本里有的包在 <p> 里，有的是裸文本（前面是标签结束或换行），两种都要认
  const SPLIT_MARKER = /(?:^|>|\n)\s*(第[〇零一二三四五六七八九十百千万两\d]{1,8}[回章卷節节篇][^\n<]{0,90})/g;
  const stripTags = (value) => value.replace(/<[^>]*>/g, ' ').replace(/[\s\u3000]+/g, ' ').trim();

  const chapters = [];
  let sawMarker = false; // 第一回之前的封面/目录/版权页都不进目录
  for (const [partIndex, href] of order.entries()) {
    let text = '';
    try {
      text = (await zip.textOf(href)) || '';
    } catch {
      text = '';
    }
    const marks = [];
    if (text) {
      SPLIT_MARKER.lastIndex = 0;
      let match;
      while ((match = SPLIT_MARKER.exec(text))) {
        const title = stripTags(match[1]).slice(0, 80);
        // 标记的起始位置：跳过前面的 '>' 或换行，避免把上一段的结尾切进来
        const index = match.index + (match[0].length - match[1].length);
        if (title) marks.push({ index, title });
      }
    }
    if (marks.length >= 1) {
      sawMarker = true;
      // 第一个回目之前的文字通常属于上一回（跨文件被切开），挂到上一章末尾，避免多出「第 N 章」
      if (marks[0].index > 0) {
        const previous = chapters[chapters.length - 1];
        if (previous) {
          previous.appendments = previous.appendments || [];
          previous.appendments.push({ href, from: 0, to: marks[0].index });
        }
      }
      for (let i = 0; i < marks.length; i += 1) {
        chapters.push({
          href,
          from: marks[i].index,
          to: i + 1 < marks.length ? marks[i + 1].index : text.length,
          title: marks[i].title,
        });
      }
    } else {
      const isLicense = /THE FULL PROJECT GUTENBERG|START OF THE PROJECT GUTENBERG|END OF THE PROJECT GUTENBERG|Gutenberg License/i.test(text);
      if (isLicense) continue;
      // 只跳过最前面几个文件里的封面/目录/题献（内容很短且还没遇到回目）；
      // 没有回目标记的书（如史記的某些排法）必须原样保留，否则整本会被丢光
      if (!sawMarker && partIndex < 3 && text.replace(/<[^>]*>/g, '').trim().length < 1200) continue;
      chapters.push({ href, from: 0, to: text.length, title: titles.get(href) || '' });
    }
  }
  // 没有回目的部分：用卷内标题或序号补名
  chapters.forEach((chapter, index) => {
    if (!chapter.title) chapter.title = '第 ' + (index + 1) + ' 章';
    chapter.index = index;
  });

  /** 图片按需转 blob URL；销毁时统一 revoke。 */
  async function inlineImages(root, chapterPath) {
    const nodes = Array.from(root.querySelectorAll('img, image'));
    for (const node of nodes) {
      const source = node.getAttribute('src') || node.getAttribute('xlink:href') || node.getAttribute('href');
      if (!source) { node.remove(); continue; }
      let data = null;
      try { data = await zip.bytesOf(resolvePath(chapterPath, source)); } catch (error) { data = null; }
      if (!data || destroyed) { node.remove(); continue; }
      const url = URL.createObjectURL(new Blob([data], { type: mimeOf(source) }));
      urls.push(url);
      node.setAttribute('src', url);
    }
  }

  return {
    kind: 'epub',
    title: meta('title') || name.replace(/\.[a-z0-9]+$/i, '') || '未命名',
    author: meta('creator'),
    chapters,
    async load(index) {
      const chapter = chapters[index];
      if (!chapter) throw new Error('章节不存在');
      const data = await zip.bytesOf(chapter.href);
      if (!data) throw new Error('EPUB 内缺少该章节文件');
      let html = decodeUtf8(data);
      if (Number.isFinite(chapter.from) && Number.isFinite(chapter.to)) {
        html = html.slice(chapter.from, chapter.to);
      }
      const documentNode = parseMarkup(html);
      const body = documentNode.body || documentNode.documentElement;
      await inlineImages(body, chapter.href);
      const fragment = documentNode.createDocumentFragment
        ? documentNode.createDocumentFragment()
        : document.createDocumentFragment();
      const context = { path: chapter.href, chapters, doc: document };
      convertChildren(body, context).forEach((child) => fragment.appendChild(child));

      // 跨文件被切开的上一回尾巴：接在本章末尾
      for (const extra of chapter.appendments || []) {
        let extraHtml = decodeUtf8(await zip.bytesOf(extra.href));
        extraHtml = extraHtml.slice(extra.from, extra.to);
        const extraDoc = parseMarkup(extraHtml);
        const extraBody = extraDoc.body || extraDoc.documentElement;
        await inlineImages(extraBody, extra.href);
        convertChildren(extraBody, { ...context, path: extra.href }).forEach((child) => fragment.appendChild(child));
      }
      // 目录缺失时用章节内首个标题补标题。
      if (!titles.get(chapter.href)) {
        const heading = fragment.querySelector('h1, h2, h3');
        const text = heading ? (heading.textContent || '').trim().replace(/\s+/g, ' ') : '';
        if (text) chapter.title = text.slice(0, 60);
      }
      return { fragment, title: chapter.title, anchor: '' };
    },
    destroy() {
      destroyed = true;
      for (const url of urls) {
        try { URL.revokeObjectURL(url); } catch (error) { /* 忽略 */ }
      }
      urls.length = 0;
    },
  };
}
