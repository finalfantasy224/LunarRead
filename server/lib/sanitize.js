import { parse } from 'node-html-parser';
import { escapeHtml } from './util.js';

const ALLOWED = new Set([
  'p','div','br','hr','h1','h2','h3','h4','h5','h6','em','strong','i','b','u','s','sub','sup',
  'blockquote','pre','code','ul','ol','li','dl','dt','dd','img','a','span','table','thead','tbody',
  'tr','th','td','caption','figure','figcaption','small','mark','ruby','rt','rp','article','section',
]);

const DROP_WITH_CONTENT = new Set([
  'script','style','iframe','object','embed','noscript','svg','canvas','form','input','button',
  'select','textarea','video','audio','link','meta','template','nav','footer','header','aside',
]);

const BLOCK = new Set(['p','div','br','h1','h2','h3','h4','h5','h6','blockquote','li','tr','hr','table']);

/** node-html-parser 的 attributes 是只读 getter，改属性必须走 set/removeAttribute */
function setAttrs(node, attrs) {
  for (const key of Object.keys(node.attributes || {})) {
    if (!Object.hasOwn(attrs, key)) node.removeAttribute(key);
  }
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
}

function absoluteUrl(href, base) {
  if (!href) return null;
  const value = String(href).trim();
  if (!value || value.startsWith('#') || /^(javascript|data|vbscript):/i.test(value)) return null;
  try {
    return new URL(value, base || undefined).href;
  } catch {
    return null;
  }
}

function proxied(src, base) {
  const url = absoluteUrl(src, base);
  if (!url) return null;
  if (url.startsWith('/api/')) return url;
  return `/api/img?url=${encodeURIComponent(url)}`;
}

/**
 * 把抓来的章节 HTML 净化成阅读器可直接渲染的安全 HTML。
 * 用「自底向上重新序列化」而不是改 DOM：node-html-parser 的节点没有 insertBefore，
 * 直接搬节点容易出错，重写字符串既简单又可预测。
 */
export function sanitizeChapterHtml(rawHtml, baseUrl = '') {
  if (!rawHtml) return '';
  const root = parse(`<div id="lr-root">${rawHtml}</div>`, { comment: false });
  const inner = root.querySelector('#lr-root') || root;

  const serialise = (node) => {
    if (node.nodeType === 3) {
      return escapeHtml(node.rawText.replace(/\u00a0/g, ' ').replace(/[\u200b\u200c\u200d\ufeff]/g, ''));
    }
    if (node.nodeType !== 1) return '';

    const tag = (node.rawTagName || '').toLowerCase();
    if (DROP_WITH_CONTENT.has(tag)) return '';
    const kids = () => node.childNodes.map(serialise).join('');

    if (!ALLOWED.has(tag)) return kids(); // 未知容器：保留内容、丢掉标签

    if (tag === 'img') {
      const src = proxied(node.getAttribute('src') || node.getAttribute('data-src'), baseUrl);
      if (!src) return '';
      return `<img src="${escapeHtml(src)}" alt="${escapeHtml(node.getAttribute('alt') || '')}" loading="lazy">`;
    }
    if (tag === 'a') {
      const href = absoluteUrl(node.getAttribute('href'), baseUrl);
      const body = kids();
      if (!href) return body;
      return `<a href="${escapeHtml(href)}" rel="noopener noreferrer" target="_blank">${body}</a>`;
    }
    if (tag === 'br') return '<br>';
    if (tag === 'hr') return '<hr>';

    const style = node.getAttribute('style') || '';
    const align = /text-align\s*:\s*(left|right|center|justify)/i.exec(style);
    const indent = /text-indent\s*:\s*(-?[\d.]+(?:px|em|rem|%))/i.exec(style);
    const attrs = (align ? ` data-align="${align[1].toLowerCase()}"` : '') + (indent ? ` data-indent="${indent[1]}"` : '');

    const body = kids();
    // 块级元素空了就整块丢掉（图片除外）
    if (body.replace(/<[^>]+>/g, '').trim() === '' && !body.includes('<img')) return '';
    if (tag === 'table') return `<table>${body}</table>`;
    return `<${tag}${attrs}>${body}</${tag}>`;
  };

  return inner.childNodes.map(serialise).join('').trim();
}

/** 纯文本 → 段落 HTML（保底排版） */
export function textToHtml(text) {
  const normalized = String(text || '')
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ')
    .trim();
  if (!normalized) return '';
  return normalized
    .split(/\n{2,}/)
    .map((block) => {
      const lines = block
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => escapeHtml(line))
        .join('<br>');
      return lines ? `<p>${lines}</p>` : '';
    })
    .filter(Boolean)
    .join('');
}

/**
 * 从整页 HTML 里猜正文容器：按文本密度挑最像正文的节点。
 * 给没有 ruleContent 的书源、或目录页兜底用。
 */
export function extractMainText(html) {
  const root = parse(String(html || ''), { comment: false });
  for (const node of root.querySelectorAll('script,style,noscript,header,footer,nav,aside,form')) node.remove();

  const candidates = [...root.querySelectorAll('div,article,section,main,td')];
  let best = null;
  let bestScore = 0;
  for (const node of candidates) {
    const text = node.text || '';
    const paragraphs = node.querySelectorAll('p').length;
    if (text.length < 300) continue;
    // 文本量 + 段落数奖励，链接密度惩罚
    const linkText = node.querySelectorAll('a').reduce((sum, a) => sum + (a.text?.length || 0), 0);
    const density = linkText / Math.max(text.length, 1);
    const score = text.length * (1 - Math.min(density, 0.9)) + paragraphs * 40;
    if (score > bestScore) {
      bestScore = score;
      best = node;
    }
  }
  if (best) return best.innerHTML;
  const body = root.querySelector('body') || root;
  return body.innerHTML;
}

/** 粗略统计「看起来像正文」的字符数，用于拒绝广告页/登录页 */
export function readableLength(html) {
  const root = parse(String(html || ''), { comment: false });
  for (const node of root.querySelectorAll('script,style,noscript')) node.remove();
  return (root.text || '').replace(/\s+/g, '').length;
}

export { BLOCK };
