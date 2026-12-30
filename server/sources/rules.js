/**
 * 阅读 3.0（Legado）书源规则求值引擎 —— 纯函数，无全局状态，无额外依赖。
 * ==========================================================================
 * 输入：规则字符串 + 上下文（当前 HTML 元素 / JSON 值 / 字符串）+ ctx{baseUrl, vars}
 * 输出：string | Array（元素或值）| RuleError{ ok:false, unsupported, reason }
 *
 * ── 支持的语法 ─────────────────────────────────────────────────────────────
 * 前缀（写在某一段规则最前面）
 *   @css:<selector>      CSS 选择器（默认前缀，可以不写）
 *   @json:<path>         JSONPath 子集：$.a.b[0].c、$..name、$[*]、$.*、$['k']、$[-1]
 *   @regex:<pattern>     正则取第 1 个捕获组（没有捕获组时取整体匹配）
 *                        也可写成 /pattern/flags
 *   @attr:<name>         取属性（作用在 JSON 对象上时取同名字段）
 *   @text                全文本（含子节点；块级元素之间保留换行）
 *   @ownText             只取自身直接文本节点（不含子元素）
 *   @html                取 innerHTML（章节正文用）
 *
 * 选择器简写（阅读 3.0 惯例）
 *   tag.a → a        class.book → .book        id.content → #content
 *   末尾 jQuery 伪类按结果集下标近似：:eq(n) / :first / :last
 *
 * 串联
 *   A@B@C                在 A 的结果上继续执行 B、C（A@text、.list@li@a@attr:href）
 *
 * 组合
 *   A&&B                 多字段拼接，结果用换行连接
 *   A||B                 依次兜底，取第一个非空结果
 *
 * 替换
 *   A##regex##replacement   正则替换，$1 引用捕获组，可以连续写多段
 *
 * 排除
 *   A!B                  从 A 的结果里剔除匹配 B 的项（段落内任意位置都可以写）
 *
 * 模板变量（替换发生在解析规则之前）
 *   {{key}} {{page}} {{baseUrl}} {{$.key}} {{$.a.b}}
 *   取值来自调用方传入的 ctx.vars / ctx.baseUrl，缺失时替换为空串
 *
 * ── 不支持（返回结构化错误，绝不抛英文栈）─────────────────────────────────
 *   <js>…</js>、@js:、@jsoup:、@xpath:、@put:、@get:、@filter
 *   {{ }} 里的方法调用与运算，例如 {{java.encodeURI(key)}}、{{$.a + 1}}
 *   JSONPath 过滤表达式 $..book[?(@.price<10)]、XPath、CSS :has() 等超集选择器
 *
 * 上层拿到错误对象后应提示「该字段使用了不支持的规则」，而不是当成空值静默吞掉。
 */

import { parse as parseHtml } from 'node-html-parser';

/* ============================ 结构化错误 ============================ */

/** 构造结构化错误（不抛异常） */
export function ruleError(reason, unsupported = false) {
  return { ok: false, unsupported: Boolean(unsupported), reason: String(reason || '规则求值失败') };
}

/** 判断某个返回值是不是结构化错误 */
export function isRuleError(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value) && value.ok === false;
}

/* ============================ 文本工具 ============================ */

function normalizeText(raw) {
  return String(raw ?? '')
    .replace(/\u00a0/g, ' ')
    .replace(/\u200b|\u200c|\u200d|\ufeff/g, '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t\u3000]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
    .trim();
}

/** 单行化 + 去空白的文本（书名/作者这类字段用） */
export function cleanText(value) {
  return normalizeText(value).replace(/\n+/g, ' ').replace(/\s{2,}/g, ' ').trim();
}

export function isHtmlNode(value) {
  return Boolean(value) && typeof value === 'object' && value.nodeType === 1 && typeof value.querySelectorAll === 'function';
}

/** 解析一份 HTML，返回可 querySelector 的根元素 */
export function parseDocument(html) {
  return parseHtml(String(html ?? ''), { comment: false });
}

/** 相对地址补全（无法补全时原样返回） */
export function resolveUrl(href, baseUrl) {
  const value = String(href ?? '').trim();
  if (!value) return '';
  if (/^(data|javascript|vbscript|mailto|tel):/i.test(value)) return value;
  try {
    return new URL(value, baseUrl || undefined).href;
  } catch {
    return value;
  }
}

// 取文本时跳过的标签（脚本/样式内容绝不能进书名或正文）
const SKIP_TEXT_TAGS = new Set(['script', 'style', 'noscript', 'template', 'iframe', 'svg', 'canvas']);
const BLOCK_TAGS = new Set([
  'p', 'div', 'br', 'li', 'tr', 'td', 'th', 'dd', 'dt', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'blockquote', 'section', 'article', 'pre', 'hr', 'ul', 'ol', 'table', 'figure', 'figcaption',
]);

function collectText(node, out) {
  for (const child of node.childNodes || []) {
    if (child.nodeType === 3) {
      out.push(child.rawText ?? child.text ?? '');
      continue;
    }
    if (child.nodeType !== 1) continue;
    const tag = String(child.rawTagName || '').toLowerCase();
    if (SKIP_TEXT_TAGS.has(tag)) continue;
    const block = BLOCK_TAGS.has(tag);
    if (block) out.push('\n');
    collectText(child, out);
    if (block) out.push('\n');
  }
}

function nodeText(node) {
  if (!isHtmlNode(node)) return String(node ?? '');
  const parts = [];
  collectText(node, parts);
  return normalizeText(parts.join(''));
}

function nodeOwnText(node) {
  if (!isHtmlNode(node)) return String(node ?? '');
  const parts = [];
  for (const child of node.childNodes || []) {
    if (child.nodeType === 3) parts.push(child.rawText || child.text || '');
    else if (child.nodeType === 1 && String(child.rawTagName || '').toLowerCase() === 'br') parts.push('\n');
  }
  return normalizeText(parts.join(''));
}

/** 任意值 → 字符串 */
function valueToString(item) {
  if (item == null) return '';
  if (typeof item === 'string') return item;
  if (typeof item === 'number' || typeof item === 'boolean') return String(item);
  if (isHtmlNode(item)) return nodeText(item);
  return '';
}

function toArray(value) {
  if (Array.isArray(value)) return value;
  if (value === '' || value == null) return [];
  return [value];
}

function isEmptyValue(value) {
  if (value === '' || value == null) return true;
  if (Array.isArray(value)) {
    return value.every((item) => item === '' || item == null || (typeof item === 'string' && !item.trim()));
  }
  if (typeof value === 'string') return !value.trim();
  return false;
}

/* ============================ 不支持的语法检测 ============================ */

const UNSUPPORTED_TAGS = [
  { test: /<\/?\s*js[\s>]/i, reason: 'JS 规则（<js>…</js>）' },
  { test: /<\/?\s*xpath[\s>]/i, reason: 'XPath 规则（<xpath>…</xpath>）' },
  { test: /(^|[|&@!])\s*@?(js|jsoup|xpath|put|get|filter|regexReplace)\s*:/i, reason: 'JS/XPath 类扩展规则' },
];

/** 静态检查：返回 null 表示语法在支持范围内，否则返回结构化错误 */
export function checkUnsupported(rule) {
  const text = String(rule ?? '');
  if (!text) return null;
  for (const entry of UNSUPPORTED_TAGS) {
    if (entry.test.test(text)) {
      return ruleError(`${entry.reason}不在支持范围内`, true);
    }
  }
  const template = /\{\{([\s\S]*?)\}\}/g;
  let hit = template.exec(text);
  while (hit) {
    const expr = hit[1].trim();
    if (!isSimpleVar(expr)) {
      return ruleError(`不支持的模板表达式 {{${expr}}}（只支持 {{key}} 与 {{$.key}} 形式）`, true);
    }
    hit = template.exec(text);
  }
  return null;
}

/* ============================ 模板变量 ============================ */

function isSimpleVar(expr) {
  return /^(?:[A-Za-z_$][\w$-]*|\$\.(?:[\w$-]+)(?:\.[\w$-]+)*|\$\[['"]?[\w$-]+['"]?\])$/.test(expr);
}

function readPath(source, path) {
  let cur = source;
  for (const key of path) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[key];
  }
  return cur;
}

function readVar(expr, ctx) {
  const vars = ctx.vars || {};
  if (expr.startsWith('$.')) {
    const path = expr.slice(2).split('.').filter(Boolean);
    const fromVars = readPath(vars, path);
    if (fromVars !== undefined) return fromVars;
    return readPath(ctx.data || {}, path);
  }
  if (expr.startsWith('$[')) {
    const name = expr.slice(2, -1).replace(/^['"]|['"]$/g, '');
    return vars[name];
  }
  if (expr === 'baseUrl') return ctx.baseUrl ?? vars.baseUrl ?? '';
  if (Object.prototype.hasOwnProperty.call(vars, expr)) return vars[expr];
  if (Object.prototype.hasOwnProperty.call(ctx, expr)) {
    const value = ctx[expr];
    if (typeof value !== 'function') return value;
  }
  return '';
}

/**
 * 渲染 {{…}} 模板。返回渲染后的字符串，或结构化错误。
 */
export function renderTemplate(text, ctx = {}) {
  if (typeof text !== 'string' || !text.includes('{{')) return text;
  let failure = null;
  const out = text.replace(/\{\{([\s\S]*?)\}\}/g, (whole, rawExpr) => {
    const expr = String(rawExpr).trim();
    if (!isSimpleVar(expr)) {
      failure = ruleError(`不支持的模板表达式 {{${expr}}}（只支持 {{key}} 与 {{$.key}} 形式）`, true);
      return '';
    }
    const value = readVar(expr, ctx);
    return value == null ? '' : String(value);
  });
  return failure || out;
}

/* ============================ 规则切分 ============================ */

/** 在顶层（忽略 {{}}、[]、()、引号内部）按分隔符切分 */
function splitTop(source, separator) {
  const out = [];
  let brace = 0;
  let square = 0;
  let paren = 0;
  let quote = null;
  let start = 0;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '{' && source[i + 1] === '{') {
      brace += 1;
      i += 1;
      continue;
    }
    if (ch === '}' && source[i + 1] === '}' && brace > 0) {
      brace -= 1;
      i += 1;
      continue;
    }
    if (ch === '[') square += 1;
    else if (ch === ']') square = Math.max(0, square - 1);
    else if (ch === '(') paren += 1;
    else if (ch === ')') paren = Math.max(0, paren - 1);

    if (brace === 0 && square === 0 && paren === 0 && source.startsWith(separator, i)) {
      out.push(source.slice(start, i));
      start = i + separator.length;
      i += separator.length - 1;
    }
  }
  out.push(source.slice(start));
  return out;
}

const OPERATORS = { css: 'css:', json: 'json:', regex: 'regex:', attr: 'attr:' };

const WHOLE_TEMPLATE = /^\{\{[\s\S]*?\}\}$/;

/** 单段规则 → 操作符对象 */
function parseOp(raw) {
  const segment = String(raw || '').trim();
  if (!segment) return null;
  // 整段就是一个模板变量：求值时替换成字面量字符串
  if (WHOLE_TEMPLATE.test(segment)) return { kind: 'template', raw: segment };
  const lower = segment.toLowerCase();

  if (lower.startsWith('css:')) return { kind: 'css', selector: segment.slice(4).trim() };
  if (lower.startsWith('json:')) return { kind: 'json', path: segment.slice(5).trim() };
  if (lower.startsWith('regex:')) return { kind: 'regex', pattern: segment.slice(6) };
  if (lower.startsWith('attr:')) return { kind: 'attr', name: segment.slice(5).trim() };

  if (lower === 'text') return { kind: 'text' };
  if (lower === 'owntext') return { kind: 'ownText' };
  if (lower === 'html' || lower === 'innerhtml') return { kind: 'html' };
  if (lower === 'href') return { kind: 'attr', name: 'href' };
  if (lower === 'src') return { kind: 'attr', name: 'src' };

  if (lower.startsWith('tag.')) return { kind: 'css', selector: segment.slice(4).trim() };
  if (lower.startsWith('class.')) return { kind: 'css', selector: `.${segment.slice(6).trim()}` };
  if (lower.startsWith('id.')) return { kind: 'css', selector: `#${segment.slice(3).trim()}` };

  if (segment.startsWith('$')) return { kind: 'json', path: segment };
  return { kind: 'css', selector: segment };
}

/** 一段规则 → 操作符数组（处理 @ 串联、! 排除、## 替换） */
function parseChain(source) {
  const ops = [];
  for (const rawSegment of splitTop(source, '@')) {
    const segment = rawSegment.trim();
    if (!segment) continue;

    // ## 替换：A##regex##replacement##regex2##replacement2
    const replacementParts = splitTop(segment, '##');
    const head = replacementParts[0];
    const pairs = [];
    for (let i = 1; i + 1 < replacementParts.length; i += 2) {
      pairs.push({ from: replacementParts[i], to: replacementParts[i + 1] });
    }
    if (!head.trim() && pairs.length > 0) {
      return ruleError('## 替换前面缺少规则', false);
    }

    // ! 排除
    const pieces = splitTop(head, '!');
    pieces.forEach((piece, index) => {
      const op = parseOp(piece);
      if (!op) return;
      op.raw = String(piece).trim();
      if (index > 0) op.exclude = true;
      ops.push(op);
    });

    for (const pair of pairs) {
      ops.push({ kind: 'replace', raw: `##${pair.from}##${pair.to}`, from: pair.from, to: pair.to });
    }
  }
  if (ops.length === 0) return ruleError('规则为空');
  return ops;
}

/** 规则字符串 → AST */
function parseRule(source) {
  const orParts = splitTop(source, '||');
  if (orParts.length > 1) {
    return { type: 'or', parts: orParts.map((part) => parseRule(part)) };
  }
  const andParts = splitTop(source, '&&');
  if (andParts.length > 1) {
    return { type: 'and', parts: andParts.map((part) => parseRule(part)) };
  }
  const ops = parseChain(source);
  if (isRuleError(ops)) return ops;
  return { type: 'chain', ops };
}

/* ============================ JSONPath 子集 ============================ */

function parseJsonPath(path) {
  let text = String(path || '').trim();
  if (!text) return { steps: [] };
  if (!text.startsWith('$')) text = `$.${text.replace(/^\./, '')}`;
  const steps = [];
  let i = 1;
  while (i < text.length) {
    if (text.startsWith('..', i)) {
      i += 2;
      const match = /^[^.[\]]+/.exec(text.slice(i));
      if (!match) return ruleError(`JSONPath 路径不完整：${path}`);
      steps.push(match[0] === '*' ? { type: 'deepAll' } : { type: 'deep', key: match[0] });
      i += match[0].length;
      continue;
    }
    if (text[i] === '.') {
      i += 1;
      if (text[i] === '*') {
        steps.push({ type: 'all' });
        i += 1;
        continue;
      }
      const match = /^[^.[\]]+/.exec(text.slice(i));
      if (!match) return ruleError(`JSONPath 路径不完整：${path}`);
      steps.push({ type: 'key', key: match[0] });
      i += match[0].length;
      continue;
    }
    if (text[i] === '[') {
      const end = text.indexOf(']', i);
      if (end < 0) return ruleError(`JSONPath 方括号未闭合：${path}`);
      const inner = text.slice(i + 1, end).trim();
      i = end + 1;
      if (inner === '*') steps.push({ type: 'all' });
      else if (/^-?\d+$/.test(inner)) steps.push({ type: 'index', index: Number(inner) });
      else if (/^(['"]).*\1$/.test(inner)) steps.push({ type: 'key', key: inner.slice(1, -1) });
      else if (inner.startsWith('?')) return ruleError(`不支持 JSONPath 过滤表达式 [${inner}]（只支持取键与取下标）`, true);
      else return ruleError(`不支持 JSONPath 片段 [${inner}]`, true);
      continue;
    }
    return ruleError(`不支持 JSONPath 片段 ${text.slice(i)}`, true);
  }
  return { steps };
}

function deepCollect(value, key, out) {
  if (value == null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) deepCollect(item, key, out);
    return;
  }
  for (const [prop, child] of Object.entries(value)) {
    if (prop === key) out.push(child);
    deepCollect(child, key, out);
  }
}

function deepCollectAll(value, out) {
  if (value == null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) deepCollectAll(item, out);
    return;
  }
  for (const child of Object.values(value)) {
    if (child != null && typeof child === 'object') out.push(child);
    deepCollectAll(child, out);
  }
}

function applyJsonSteps(value, steps) {
  let current = [value];
  for (const step of steps) {
    const next = [];
    for (const item of current) {
      if (step.type === 'key') {
        if (item != null && typeof item === 'object' && !Array.isArray(item) && step.key in item) next.push(item[step.key]);
      } else if (step.type === 'index') {
        if (Array.isArray(item)) {
          const index = step.index < 0 ? item.length + step.index : step.index;
          if (index >= 0 && index < item.length) next.push(item[index]);
        }
      } else if (step.type === 'all') {
        if (Array.isArray(item)) next.push(...item);
        else if (item != null && typeof item === 'object') next.push(...Object.values(item));
      } else if (step.type === 'deep') {
        deepCollect(item, step.key, next);
      } else if (step.type === 'deepAll') {
        deepCollectAll(item, next);
      }
    }
    current = next;
  }
  return current;
}

/* ============================ CSS 求值 ============================ */

const JQUERY_TAIL = /:((?:eq|nth)\(\s*(-?\d+)\s*\)|first|last)\s*$/i;

function pickByIndex(nodes, index) {
  if (nodes.length === 0) return [];
  const real = index < 0 ? nodes.length + index : index;
  return real >= 0 && real < nodes.length ? [nodes[real]] : [];
}

function querySelector(root, selector) {
  let sel = String(selector || '').trim();
  let index = null;
  const tail = JQUERY_TAIL.exec(sel);
  if (tail) {
    sel = sel.slice(0, tail.index).trim();
    if (/^first$/i.test(tail[1])) index = 0;
    else if (/^last$/i.test(tail[1])) index = -1;
    else index = Number(tail[2]);
  }
  let nodes;
  try {
    nodes = sel ? root.querySelectorAll(sel) : root;
  } catch {
    return ruleError(`CSS 选择器无效：${selector}`);
  }
  const list = nodes === root ? [root] : [...nodes];
  return index == null ? list : pickByIndex(list, index);
}

function selectFromJson(item, selector) {
  if (typeof selector === 'string' && selector.startsWith('$')) {
    const parsed = parseJsonPath(selector);
    if (isRuleError(parsed)) return parsed;
    return applyJsonSteps(item, parsed.steps);
  }
  if (item != null && typeof item === 'object' && !Array.isArray(item) && /^[\w$-]+$/.test(selector)) {
    return selector in item ? [item[selector]] : [];
  }
  return [];
}

function selectFromItem(item, selector) {
  if (isHtmlNode(item)) return querySelector(item, selector);
  if (typeof item === 'string') {
    const root = parseDocument(item);
    return querySelector(root, selector);
  }
  return selectFromJson(item, selector);
}

/* ============================ 单步求值 ============================ */

function compileRegex(pattern) {
  const source = String(pattern ?? '');
  const slashed = /^\/([\s\S]*)\/([gimsuy]*)$/.exec(source);
  try {
    return slashed ? new RegExp(slashed[1], slashed[2]) : new RegExp(source);
  } catch {
    return null;
  }
}

/** 含 {{}} 的操作符在求值时再渲染一次，渲染后重新解析 */
function resolveOp(op, ctx) {
  if (!op.raw || !op.raw.includes('{{')) return op;
  if (op.kind === 'template' || op.kind === 'replace') return op;
  const rendered = renderTemplate(op.raw, ctx);
  if (isRuleError(rendered)) return rendered;
  if (!rendered.trim()) return null;
  const next = parseOp(rendered);
  if (!next) return null;
  if (op.exclude) next.exclude = true;
  next.raw = rendered;
  return next;
}

function applyOp(items, op, ctx = {}) {
  const out = [];
  switch (op.kind) {
    case 'template': {
      const value = renderTemplate(op.raw, ctx);
      if (isRuleError(value)) return value;
      if (value && value.trim()) out.push(value.trim());
      return out;
    }
    case 'css': {
      for (const item of items) {
        const nodes = selectFromItem(item, op.selector);
        if (isRuleError(nodes)) return nodes;
        out.push(...nodes);
      }
      return out;
    }
    case 'json': {
      const parsed = parseJsonPath(op.path);
      if (isRuleError(parsed)) return parsed;
      for (const item of items) {
        if (isHtmlNode(item)) continue;
        const next = applyJsonSteps(item, parsed.steps);
        out.push(...next);
      }
      return out;
    }
    case 'regex': {
      const re = compileRegex(op.pattern);
      if (!re) return ruleError(`正则表达式无效：${op.pattern}`);
      for (const item of items) {
        const text = valueToString(item);
        if (!text) continue;
        re.lastIndex = 0;
        const match = re.exec(text);
        if (match) out.push(match[1] !== undefined ? match[1] : match[0]);
      }
      return out;
    }
    case 'text':
      for (const item of items) {
        const text = valueToString(item);
        if (text) out.push(text);
      }
      return out;
    case 'ownText':
      for (const item of items) {
        const text = isHtmlNode(item) ? nodeOwnText(item) : valueToString(item);
        if (text) out.push(text);
      }
      return out;
    case 'html':
      for (const item of items) {
        if (isHtmlNode(item)) out.push(item.innerHTML || '');
        else {
          const text = valueToString(item);
          if (text) out.push(text);
        }
      }
      return out;
    case 'attr': {
      for (const item of items) {
        if (isHtmlNode(item)) {
          const value = item.getAttribute(op.name);
          if (value != null && value !== '') out.push(value);
        } else if (item != null && typeof item === 'object' && !Array.isArray(item)) {
          const value = item[op.name];
          if (value != null) out.push(value);
        }
      }
      return out;
    }
    case 'replace': {
      const re = compileRegex(op.from);
      const target = renderTemplate(String(op.to ?? ''), ctx);
      if (!re) return ruleError(`替换正则无效：${op.from}`);
      const flagAll = re.flags.includes('g') ? re : new RegExp(re.source, `${re.flags}g`);
      for (const item of items) {
        const text = valueToString(item);
        if (!text) continue;
        out.push(text.replace(flagAll, isRuleError(target) ? '' : String(target)));
      }
      return out;
    }
    default:
      return ruleError(`未实现的规则类型：${op.kind}`);
  }
}

function evalChain(ops, input, ctx) {
  let items = toArray(input);
  for (const rawOp of ops) {
    const op = resolveOp(rawOp, ctx);
    if (isRuleError(op)) return op;
    if (!op) continue;
    if (items.length === 0) {
      if (op.kind === 'template') {
        const value = applyOp(items, op, ctx);
        if (isRuleError(value)) return value;
        items = value;
      }
      continue;
    }
    if (op.exclude) {
      const matched = applyOp(items, op, ctx);
      if (isRuleError(matched)) return matched;
      const drop = new Set(matched);
      items = items.filter((item) => !drop.has(item));
      continue;
    }
    const next = applyOp(items, op, ctx);
    if (isRuleError(next)) return next;
    items = next;
  }
  return items;
}

function evalNode(ast, input, ctx) {
  if (isRuleError(ast)) return ast;
  if (ast.type === 'or') {
    let last = '';
    for (const part of ast.parts) {
      const value = evalNode(part, input, ctx);
      if (isRuleError(value)) return value;
      if (!isEmptyValue(value)) return value;
      last = value;
    }
    return last;
  }
  if (ast.type === 'and') {
    const chunks = [];
    for (const part of ast.parts) {
      const value = evalNode(part, input, ctx);
      if (isRuleError(value)) return value;
      const text = cleanText(toArray(value).map(valueToString).join('\n'));
      if (text) chunks.push(text);
    }
    return chunks.join('\n');
  }
  return evalChain(ast.ops, input, ctx);
}

/* ============================ 对外接口 ============================ */

/**
 * 求值一条规则。
 * @param {string} rule  规则字符串
 * @param {*} input      HTML 元素 / JSON 值 / 字符串 / 数组
 * @param {{baseUrl?:string, vars?:object, data?:object}} ctx
 * @returns {string|Array|object} 字符串、元素或值的数组、或结构化错误
 */
export function evalRule(rule, input, ctx = {}) {
  if (rule == null) return '';
  const source = String(rule).trim();
  if (!source) return '';

  const unsupported = checkUnsupported(source);
  if (unsupported) return unsupported;

  const ast = parseRule(source);
  if (isRuleError(ast)) return ast;

  const value = evalNode(ast, input, ctx);
  if (isRuleError(value)) return value;

  // 收敛：0 项 → ''；1 个字符串 → 字符串；其余 → 数组（列表规则保持数组语义）
  if (value.length === 0) return '';
  if (value.length === 1 && typeof value[0] === 'string') return value[0];
  return value;
}

/** 求值成单个字符串（多值取第一个非空；出错返回空串） */
export function evalString(rule, input, ctx = {}) {
  const value = evalRule(rule, input, ctx);
  if (isRuleError(value)) return '';
  for (const item of toArray(value)) {
    const text = cleanText(valueToString(item));
    if (text) return text;
  }
  return '';
}

/** 求值成元素/值数组（出错返回空数组） */
export function evalList(rule, input, ctx = {}) {
  const value = evalRule(rule, input, ctx);
  if (isRuleError(value)) return [];
  return toArray(value).filter((item) => item != null && item !== '');
}

/** 求值成 HTML 片段（正文用：元素取 innerHTML，字符串原样） */
export function evalHtml(rule, input, ctx = {}) {
  const value = evalRule(rule, input, ctx);
  if (isRuleError(value)) return value;
  return toArray(value)
    .map((item) => (isHtmlNode(item) ? item.innerHTML || '' : valueToString(item)))
    .filter((part) => part && part.trim())
    .join('\n');
}

/** 只做语法检查：返回 null 或结构化错误（书源测试接口用） */
export function validateRule(rule) {
  const unsupported = checkUnsupported(rule);
  if (unsupported) return unsupported;
  if (!String(rule || '').trim()) return null;
  const ast = parseRule(String(rule));
  if (isRuleError(ast)) return ast;
  const walk = (node) => {
    if (isRuleError(node)) return node;
    if (node.parts) {
      for (const part of node.parts) {
        const hit = walk(part);
        if (hit) return hit;
      }
      return null;
    }
    for (const op of node.ops || []) {
      if (op.kind === 'json') {
        const parsed = parseJsonPath(op.path);
        if (isRuleError(parsed)) return parsed;
      } else if (op.kind === 'regex' || op.kind === 'replace') {
        if (!compileRegex(op.kind === 'regex' ? op.pattern : op.from)) {
          return ruleError(`正则表达式无效：${op.kind === 'regex' ? op.pattern : op.from}`);
        }
      }
    }
    return null;
  };
  return walk(ast);
}

export { parseRule as parseRuleAst, parseJsonPath, splitTop };
