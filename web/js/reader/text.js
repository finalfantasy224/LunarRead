// web/js/reader/text.js — TXT / Markdown 解码、分章与排版
// 纯函数 + 一个 book source（{chapters, load(index), destroy}），不碰全局状态。

/** 章节标题行：中文「第N章/节/回/卷/篇」「Chapter N」「## 标题」。 */
const CHAPTER_HEADING = /^(?:第\s*[0-9零一二三四五六七八九十百千两]+\s*[章节回卷篇]|(?:Chapter|CHAPTER|chapter)\s*(?:[0-9]+|[IVXLCivxlc]+)\b|#{1,6}\s+\S)/;

/** 少于这个字数的章节并入相邻章节，避免「目录」被切成一堆碎片。 */
const MIN_CHAPTER_CHARS = 220;

/**
 * 解码原始字节：先按严格 UTF-8，失败回退 GBK / GB18030，最后宽松 UTF-8。
 * 带 BOM 的 UTF-16 直接按 BOM 解，避免把双字节文本当单字节乱码。
 */
export function decodeBookText(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (bytes.length >= 2) {
    if (bytes[0] === 0xff && bytes[1] === 0xfe) return strip(new TextDecoder('utf-16le').decode(bytes));
    if (bytes[0] === 0xfe && bytes[1] === 0xff) return strip(new TextDecoder('utf-16be').decode(bytes));
  }
  try {
    return strip(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch (error) {
    for (const encoding of ['gbk', 'gb18030', 'big5']) {
      try {
        return strip(new TextDecoder(encoding).decode(bytes));
      } catch (inner) {
        continue;
      }
    }
  }
  return strip(new TextDecoder('utf-8').decode(bytes));
}

function strip(text) {
  return text.replace(/^\uFEFF/, '').replace(/\u0000/g, '');
}

/**
 * 按标题行切章。命中不足 3 处时视为没有章节结构，整本作为一章。
 * 过短的章节并入前一章（首章则并入后一章），并保留被并章节标题为独立小标题。
 */
export function splitTextChapters(text, name) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const marks = [];
  lines.forEach((line, index) => {
    const trimmed = line.trim();
    if (trimmed && trimmed.length <= 40 && CHAPTER_HEADING.test(trimmed)) marks.push(index);
  });
  if (marks.length < 3) return [{ title: name, text }];

  const parts = [];
  const preamble = lines.slice(0, marks[0]).join('\n').trim();
  if (preamble) parts.push({ title: name, text: preamble });
  for (let cursor = 0; cursor < marks.length; cursor += 1) {
    const start = marks[cursor];
    const end = cursor + 1 < marks.length ? marks[cursor + 1] : lines.length;
    parts.push({ title: lines[start].trim(), text: lines.slice(start + 1, end).join('\n') });
  }
  return mergeShortChapters(parts);
}

function mergeShortChapters(parts) {
  if (parts.length < 2) return parts;
  const merged = [];
  for (const part of parts) {
    const previous = merged[merged.length - 1];
    if (previous && part.text.trim().length < MIN_CHAPTER_CHARS && part.title !== '') {
      previous.text += '\n\n' + part.title + '\n' + part.text;
      continue;
    }
    merged.push({ title: part.title, text: part.text });
  }
  // 首章太短时并进后一章，避免开篇只剩一个标题。
  if (merged.length > 1 && merged[0].text.trim().length < MIN_CHAPTER_CHARS) {
    const first = merged.shift();
    merged[0] = { title: merged[0].title, text: (first.text + '\n\n' + first.title + '\n' + merged[0].text).trim() };
  }
  return merged;
}

/** 把纯文本/Markdown 行转成 DOM：标题、引用、分隔线、段落。全部用 textContent，不拼 HTML。 */
export function textToFragment(text, doc) {
  const document_ = doc || document;
  const fragment = document_.createDocumentFragment();
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '');
    if (!line.trim()) continue;
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      const level = Math.min(3, heading[1].length);
      const node = document_.createElement('h' + level);
      node.textContent = heading[2].trim();
      node.className = 'lr-h' + level;
      fragment.appendChild(node);
      continue;
    }
    if (/^\s*([-*_])\s*\1\s*\1[\s-*_]*$/.test(line)) {
      fragment.appendChild(document_.createElement('hr'));
      continue;
    }
    if (/^\s*>/.test(line)) {
      const node = document_.createElement('blockquote');
      node.textContent = line.replace(/^\s*>\s?/, '');
      fragment.appendChild(node);
      continue;
    }
    const node = document_.createElement('p');
    node.textContent = line.trim();
    fragment.appendChild(node);
  }
  return fragment;
}

/**
 * TXT / MD 书源。
 * @returns {{kind:'text', title:string, author:string, chapters:Array, load:Function, destroy:Function}}
 */
export function loadText({ buffer, name = '未命名' }) {
  const text = decodeBookText(buffer);
  const parts = splitTextChapters(text, name);
  const chapters = parts.map((part, index) => ({
    index,
    title: part.title || '第' + (index + 1) + '章',
  }));
  return {
    kind: 'text',
    title: name.replace(/\.[a-z0-9]+$/i, '').trim() || '未命名',
    author: '',
    chapters,
    async load(index) {
      const part = parts[index];
      if (!part) throw new Error('章节不存在');
      return { fragment: textToFragment(part.text), title: part.title || '' };
    },
    destroy() {
      parts.length = 0;
    },
  };
}
