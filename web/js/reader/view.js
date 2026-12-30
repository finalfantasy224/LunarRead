// web/js/reader/view.js — 阅读器视图层：正文渲染、滚动进度、主题与排版、目录、书内查找、键盘/触摸
// 只操作 host 内部 DOM；沉浸式由外壳的 data-immersive 表示，这里只管自身顶栏/底栏的显隐。

import { createTts } from './tts.js';

const THEMES = ['paper', 'day', 'night', 'eye'];
const FAMILIES = ['serif', 'sans'];
const WIDTHS = [640, 760, 920, 0];
const MAX_FIND_MARKS = 500;
const NOT_TEXT_TAGS = /^(script|style|link|meta|iframe|object|embed|form|input|button|select|textarea|noscript|template|base)$/i;

export const DEFAULT_PREFS = {
  theme: 'paper', fontSize: 18, lineHeight: 1.8, fontFamily: 'serif', pageWidth: 760, paragraphSpacing: 0.7,
  ttsRate: 1, ttsVoice: '' };

const pairUp = (pairs) => pairs.map(([value, label]) => ({ value, label }));
const THEME_OPTIONS = pairUp([['paper', '纸'], ['day', '日'], ['night', '夜'], ['eye', '护眼']]);
const FAMILY_OPTIONS = pairUp([['serif', '衬线'], ['sans', '黑体']]);
const WIDTH_OPTIONS = WIDTHS.map((width) => ({ value: width, label: width ? String(width) : '全宽' }));

function clampNumber(value, min, max, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
}

/** 合并并纠正排版偏好：非法值一律回落默认值，避免外壳传坏数据把界面搞崩。 */
export function normalizePrefs(patch, base) {
  const source = patch && typeof patch === 'object' ? patch : {};
  const previous = base || DEFAULT_PREFS;
  const pick = (key) => (source[key] === undefined ? previous[key] : source[key]);
  const width = Number(pick('pageWidth'));
  return {
    theme: THEMES.includes(pick('theme')) ? pick('theme') : DEFAULT_PREFS.theme,
    fontSize: Math.round(clampNumber(pick('fontSize'), 16, 28, DEFAULT_PREFS.fontSize)),
    lineHeight: Math.round(clampNumber(pick('lineHeight'), 1.5, 2.2, DEFAULT_PREFS.lineHeight) * 100) / 100,
    paragraphSpacing: Math.round(clampNumber(pick('paragraphSpacing'), 0, 2, DEFAULT_PREFS.paragraphSpacing) * 100) / 100,
    fontFamily: FAMILIES.includes(pick('fontFamily')) ? pick('fontFamily') : DEFAULT_PREFS.fontFamily,
    pageWidth: WIDTHS.includes(width) ? width : DEFAULT_PREFS.pageWidth,
    ttsRate: Math.round(clampNumber(pick('ttsRate'), 0.6, 1.8, DEFAULT_PREFS.ttsRate) * 10) / 10,
    ttsVoice: typeof pick('ttsVoice') === 'string' ? pick('ttsVoice').slice(0, 120) : '',
  };
}

function el(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(doc, className, label, aria) {
  const node = el(doc, 'button', className, label);
  node.type = 'button';
  if (aria) node.setAttribute('aria-label', aria);
  return node;
}

/** 服务端已净化，这里再做一层兜底：去掉脚本类标签、on* 事件与 javascript: 链接。 */
function insertHtml(container, html) {
  container.innerHTML = String(html);
  for (const node of Array.from(container.querySelectorAll('*'))) {
    if (NOT_TEXT_TAGS.test(node.tagName)) { node.remove(); continue; }
    for (const attribute of Array.from(node.attributes)) {
      const name = attribute.name.toLowerCase();
      if (name.startsWith('on') || name === 'srcdoc') node.removeAttribute(attribute.name);
      else if ((name === 'href' || name === 'xlink:href') && /^\s*javascript:/i.test(attribute.value)) {
        node.removeAttribute(attribute.name);
      }
    }
  }
}

/**
 * 创建视图。
 * @param {object} options {host, prefs, handlers}
 * handlers: onExit / onPrev / onNext / onSeek / onLinkChapter / onPrefsChange / onScroll
 */
export function createView({ host, prefs, handlers = {} }) {
  const doc = host.ownerDocument || document;
  const win = doc.defaultView || window;
  let current = normalizePrefs(prefs, DEFAULT_PREFS);
  let chapters = [];
  let ratio = 0;
  let chapterIndex = 0;
  let destroyed = false;
  let restoring = false;
  let dragging = false;
  let lastScrollTop = 0;
  let chromeHidden = false;
  let drawerOpen = false;
  let panelOpen = false;
  let findOpen = false;
  let findQuery = '';
  let findMarks = [];
  let findActive = 0;
  let rafId = 0;
  let toastTimer = 0;
  let tapStart = null;

  const listeners = [];
  const timers = new Set();
  const on = (target, type, handler, options) => {
    target.addEventListener(type, handler, options);
    listeners.push([target, type, handler, options]);
  };
  const schedule = (fn, delay) => {
    const id = win.setTimeout(() => { timers.delete(id); if (!destroyed) fn(); }, delay);
    timers.add(id);
    return id;
  };
  const fire = (name, ...args) => {
    if (typeof handlers[name] !== 'function') return;
    try { handlers[name](...args); } catch (error) { console.error('[lr-reader] ' + name, error); }
  };
  /* ------------------------------------------------------------ 骨架 DOM */
  const root = el(doc, 'div', 'lr-reader');
  root.dataset.theme = current.theme;
  const scroller = el(doc, 'div', 'lr-scroll');
  const content = el(doc, 'article', 'lr-content');
  scroller.appendChild(content);
  const statusText = el(doc, 'div', 'lr-status-text');
  const statusRetry = button(doc, 'lr-btn lr-retry', '重试');
  const status = el(doc, 'div', 'lr-status');
  status.append(statusText, statusRetry);
  const backBtn = button(doc, 'lr-btn lr-back', '←', '返回');
  const titleEl = el(doc, 'div', 'lr-booktitle', '');
  const tocBtn = button(doc, 'lr-btn lr-toc-btn', '☰', '目录');
  const aaBtn = button(doc, 'lr-btn lr-aa-btn', 'Aa', '排版设置');
  const ttsBtn = button(doc, 'lr-btn lr-tts-btn', '听', '朗读本章');
  const topbar = el(doc, 'header', 'lr-topbar');
  topbar.append(backBtn, titleEl, ttsBtn, tocBtn, aaBtn);
  const prevBtn = button(doc, 'lr-btn lr-prev', '上一章');
  const nextBtn = button(doc, 'lr-btn lr-next', '下一章');
  const slider = Object.assign(el(doc, 'input', 'lr-slider'), { type: 'range', min: '0', max: '1000', step: '1', value: '0' });
  slider.setAttribute('aria-label', '全书进度');
  const percentEl = el(doc, 'span', 'lr-percent', '0.0%');
  const bottombar = el(doc, 'footer', 'lr-bottombar');
  bottombar.append(prevBtn, slider, percentEl, nextBtn);
  const scrim = el(doc, 'div', 'lr-scrim');
  const drawerClose = button(doc, 'lr-btn lr-close', '×', '关闭目录');
  const drawerHead = el(doc, 'div', 'lr-drawer-head');
  drawerHead.append(el(doc, 'span', 'lr-drawer-title', '目录'), drawerClose);
  const tocList = el(doc, 'ol', 'lr-toc');
  const drawer = el(doc, 'aside', 'lr-drawer');
  drawer.append(drawerHead, tocList);
  const findInput = Object.assign(el(doc, 'input', 'lr-find-input'), { type: 'search', placeholder: '本章查找' });
  findInput.setAttribute('aria-label', '本章查找');
  const findCount = el(doc, 'span', 'lr-find-count', '0/0');
  const findPrev = button(doc, 'lr-btn', '↑', '上一个匹配');
  const findNext = button(doc, 'lr-btn', '↓', '下一个匹配');
  const findClose = button(doc, 'lr-btn lr-close', '×', '关闭查找');
  const findBar = el(doc, 'div', 'lr-find');
  findBar.append(findInput, findCount, findPrev, findNext, findClose);
  const toastEl = el(doc, 'div', 'lr-toast');
  const panel = el(doc, 'div', 'lr-panel');

  /* --------------------------------------------------------------- 朗读条 */
  const ttsPlay = button(doc, 'lr-btn lr-tts-play', '播放', '播放或暂停朗读');
  const ttsStop = button(doc, 'lr-btn lr-tts-close', '停止');
  const ttsRateLabel = el(doc, 'span', 'lr-tts-label', '语速 1.0×');
  const ttsRate = Object.assign(el(doc, 'input', 'lr-tts-rate'), {
    type: 'range', min: '0.6', max: '1.8', step: '0.1', value: '1',
  });
  ttsRate.setAttribute('aria-label', '朗读语速');
  const ttsVoiceSel = el(doc, 'select', 'lr-tts-voice');
  ttsVoiceSel.setAttribute('aria-label', '朗读音色');
  const ttsSample = button(doc, 'lr-btn lr-tts-sample', '试听');
  ttsSample.title = '用当前音色念一句，先确认有没有声音';
  const ttsBar = el(doc, 'div', 'lr-ttsbar');
  ttsBar.hidden = true;
  ttsBar.append(ttsPlay, ttsRate, ttsRateLabel, ttsVoiceSel, ttsSample, ttsStop);
  /* ------------------------------------------------------------- Aa 面板 */
  function segmented(options, apply) {
    const wrap = el(doc, 'div', 'lr-seg');
    const buttons = options.map((option) => {
      const node = Object.assign(el(doc, 'button', 'lr-seg-btn', option.label), { type: 'button' });
      node.dataset.value = String(option.value);
      wrap.appendChild(node);
      return node;
    });
    on(wrap, 'click', (event) => {
      const node = event.target.closest('button');
      if (node) apply(node.dataset.value);
    });
    return {
      wrap,
      sync: (value) => buttons.forEach((node) => node.classList.toggle('is-active', node.dataset.value === String(value))),
    };
  }

  function rangeRow(label, { min, max, step, unit, value, key }) {
    const input = Object.assign(el(doc, 'input', 'lr-range'), { type: 'range', min, max, step, value });
    input.setAttribute('aria-label', label);
    const display = el(doc, 'span', 'lr-range-value', String(value) + unit);
    const wrap = el(doc, 'div', 'lr-range-wrap');
    wrap.append(input, display);
    on(input, 'input', () => setPrefs({ [key]: Number(input.value) }));
    return { wrap, sync: (next) => { input.value = String(next); display.textContent = String(next) + unit; } };
  }

  const themeSeg = segmented(THEME_OPTIONS, (value) => setPrefs({ theme: value }));
  const familySeg = segmented(FAMILY_OPTIONS, (value) => setPrefs({ fontFamily: value }));
  const widthSeg = segmented(WIDTH_OPTIONS, (value) => setPrefs({ pageWidth: Number(value) }));
  const fontSizeRange = rangeRow('字号', { min: 16, max: 28, step: 1, unit: 'px', value: current.fontSize, key: 'fontSize' });
  const lineHeightRange = rangeRow('行距', { min: 1.5, max: 2.2, step: 0.1, unit: '', value: current.lineHeight, key: 'lineHeight' });
  const gapRange = rangeRow('段距', { min: 0, max: 2, step: 0.1, unit: '', value: current.paragraphSpacing, key: 'paragraphSpacing' });
  const panelRows = [['主题', themeSeg.wrap], ['字号', fontSizeRange.wrap], ['行距', lineHeightRange.wrap],
    ['字体', familySeg.wrap], ['页宽', widthSeg.wrap], ['段距', gapRange.wrap]];
  for (const [label, control] of panelRows) {
    const row = el(doc, 'div', 'lr-row');
    row.append(el(doc, 'span', 'lr-row-label', label), control);
    panel.appendChild(row);
  }
  for (const node of [status, drawer, findBar, panel, toastEl, scrim]) node.hidden = true;
  root.append(scroller, topbar, bottombar, ttsBar, scrim, findBar, drawer, panel, status, toastEl);
  host.replaceChildren(); // 清掉外壳的占位骨架，别让转圈动画留在阅读器下面
  host.appendChild(root);
  /* ----------------------------------------------------------- 排版应用 */
  function applyPrefs() {
    const style = root.style;
    style.setProperty('--lr-font-size', current.fontSize + 'px');
    style.setProperty('--lr-line-height', String(current.lineHeight));
    style.setProperty('--lr-para-gap', current.paragraphSpacing + 'em');
    style.setProperty('--lr-font-family', current.fontFamily === 'sans' ? 'var(--lr-font-sans)' : 'var(--lr-font-serif)');
    style.setProperty('--lr-page-width', current.pageWidth ? current.pageWidth + 'px' : '100%');
    root.dataset.theme = current.theme;
    for (const [control, value] of [[themeSeg, current.theme], [familySeg, current.fontFamily],
      [widthSeg, current.pageWidth], [fontSizeRange, current.fontSize],
      [lineHeightRange, current.lineHeight], [gapRange, current.paragraphSpacing]]) control.sync(value);
    ttsRate.value = String(current.ttsRate);
    ttsRateLabel.textContent = `语速 ${current.ttsRate.toFixed(1)}×`;
  }

  function setPrefs(patch) {
    current = normalizePrefs(patch, current);
    applyPrefs();
    fire('onPrefsChange', { ...current });
    return { ...current };
  }
  /* --------------------------------------------------------------- 进度 */
  const maxScroll = () => Math.max(0, scroller.scrollHeight - scroller.clientHeight);

  /** 当前章内滚动比例；不可滚动（短章/空章）时按 1 记，表示本章已读完。 */
  function readRatio() {
    const max = maxScroll();
    return max > 0 ? Math.min(1, Math.max(0, scroller.scrollTop / max)) : 1;
  }

  function applyRatio(value) {
    const target = Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
    ratio = target;
    const max = maxScroll();
    if (max > 0) scroller.scrollTop = target * max;
    syncProgress();
  }

  function syncProgress() {
    const total = Math.max(1, chapters.length);
    const percent = Math.min(100, Math.max(0, ((chapterIndex + (Number.isFinite(ratio) ? ratio : 0)) / total) * 100));
    if (!dragging) slider.value = String(Math.round(percent * 10));
    percentEl.textContent = percent.toFixed(1) + '%';
  }

  function scrollToLocator(locator) {
    const id = String(locator || '').replace(/^#/, '');
    const found = id ? Array.from(content.querySelectorAll('[id]')).find((node) => node.id === id) : null;
    if (!found) return false;
    found.scrollIntoView({ block: 'start' });
    return true;
  }

  /** 视口顶部第一个带 id 的元素，作为比 ratio 更稳的续读定位。 */
  function readLocator() {
    const frame = scroller.getBoundingClientRect();
    let currentId = '';
    for (const node of content.querySelectorAll('[id]')) {
      if (node.getBoundingClientRect().top - frame.top > 8) break;
      currentId = node.id;
    }
    return currentId;
  }
  /* --------------------------------------------------------------- 渲染 */
  function render(payload, options = {}) {
    if (Number.isFinite(options.index)) chapterIndex = options.index;
    stopTts(); // 换章就停下来，避免念着上一章
    clearFindMarks();
    content.replaceChildren();
    if (typeof payload === 'string') insertHtml(content, payload);
    else if (payload) content.appendChild(payload);
    scroller.scrollTop = 0;
    ratio = 0;
    lastScrollTop = 0;
    restoring = true;
    const startRatio = Number.isFinite(options.ratio) ? options.ratio : 0;
    const locator = options.locator || '';
    if (rafId) win.cancelAnimationFrame(rafId);
    rafId = win.requestAnimationFrame(() => {
      rafId = 0;
      if (destroyed) return;
      restoring = false;
      if (locator && scrollToLocator(locator)) ratio = readRatio();
      else applyRatio(startRatio);
      // 图片陆续加载会改变高度，稍后按比例再校正一次，并恢复章内查找高亮。
      schedule(() => {
        if (destroyed) return;
        applyRatio(ratio);
        if (findOpen && findQuery) runFind(findQuery, findActive);
      }, 180);
    });
  }

  /** message 为空表示收起；loading 时转圈，retry 给的就是错误态。 */
  function setStatus(message, retry, loading) {
    const hasRetry = typeof retry === 'function';
    statusText.textContent = message || '';
    statusRetry.hidden = !hasRetry;
    statusRetry.onclick = hasRetry ? retry : null;
    status.hidden = !message;
    root.classList.toggle('is-busy', !!message && !!loading);
  }
  /* --------------------------------------------------------------- 目录 */
  function renderToc() {
    const fragment = doc.createDocumentFragment();
    chapters.forEach((chapter, index) => {
      const entry = Object.assign(el(doc, 'button', 'lr-toc-item' + (index === chapterIndex ? ' is-current' : '')), { type: 'button' });
      entry.dataset.index = String(index);
      entry.append(el(doc, 'span', 'lr-toc-num', String(index + 1)),
        el(doc, 'span', 'lr-toc-title', chapter.title || '第' + (index + 1) + '章'));
      const item = doc.createElement('li');
      item.appendChild(entry);
      fragment.appendChild(item);
    });
    tocList.replaceChildren(fragment);
  }

  function setChrome(visible) {
    chromeHidden = !visible;
    root.classList.toggle('is-chrome-hidden', chromeHidden);
  }

  function toggleChrome() { setChrome(chromeHidden); }

  /** 目录与 Aa 面板互斥；name 为空表示全部收起。 */
  function setOverlay(name) {
    drawerOpen = name === 'toc';
    panelOpen = name === 'panel';
    drawer.hidden = !drawerOpen;
    panel.hidden = !panelOpen;
    scrim.hidden = !name;
    if (name) setChrome(true);
  }

  function toggleToc() {
    if (drawerOpen) { setOverlay(''); return; }
    closeFind();
    renderToc();
    setOverlay('toc');
    const active = tocList.querySelector('.lr-toc-item.is-current');
    if (active) active.scrollIntoView({ block: 'center' });
  }

  function togglePanel() {
    if (panelOpen) setOverlay('');
    else { closeFind(); setOverlay('panel'); }
  }
  /* --------------------------------------------------------------- 查找 */
  function clearFindMarks() {
    for (const mark of Array.from(content.querySelectorAll('mark.lr-find'))) {
      const parent = mark.parentNode;
      if (!parent) continue;
      parent.replaceChild(doc.createTextNode(mark.textContent || ''), mark);
      parent.normalize(); // 合并相邻文本节点
    }
    findMarks = [];
    findActive = 0;
  }

  const updateFindCount = () => { findCount.textContent = (findMarks.length ? findActive + 1 : 0) + '/' + findMarks.length; };

  function runFind(query, startIndex = 0) {
    findQuery = String(query || '');
    clearFindMarks();
    if (!findQuery) { updateFindCount(); return 0; }
    const needle = findQuery.toLowerCase();
    const texts = [];
    const walker = doc.createTreeWalker(content, NodeFilter.SHOW_TEXT, null);
    let node = walker.nextNode();
    while (node && texts.length < MAX_FIND_MARKS) {
      if (node.nodeValue && node.nodeValue.trim()) texts.push(node);
      node = walker.nextNode();
    }
    // 先收集后改写：改写会拆分文本节点，边走边改会让 walker 失效。
    for (const textNode of texts) {
      const lower = (textNode.nodeValue || '').toLowerCase();
      const offsets = [];
      let from = 0;
      for (;;) {
        const at = lower.indexOf(needle, from);
        if (at < 0 || offsets.length >= MAX_FIND_MARKS) break;
        offsets.push(at);
        from = at + needle.length;
      }
      // 从后往前包 <mark>，前面的偏移量才不会被 splitText 打乱。
      for (let index = offsets.length - 1; index >= 0; index -= 1) {
        const range = doc.createRange();
        range.setStart(textNode, offsets[index]);
        range.setEnd(textNode, offsets[index] + needle.length);
        try { range.surroundContents(el(doc, 'mark', 'lr-find')); } catch (error) { /* 跨元素时跳过 */ }
      }
    }
    findMarks = Array.from(content.querySelectorAll('mark.lr-find'));
    goToMatch(startIndex);
    return findMarks.length;
  }

  function goToMatch(index) {
    findActive = findMarks.length ? ((index % findMarks.length) + findMarks.length) % findMarks.length : 0;
    findMarks.forEach((mark, position) => mark.classList.toggle('is-active', position === findActive));
    const active = findMarks[findActive];
    if (active) {
      const box = active.getBoundingClientRect();
      const frame = scroller.getBoundingClientRect();
      scroller.scrollTop += box.top - frame.top - frame.height / 3;
    }
    updateFindCount();
  }

  function openFind() {
    setOverlay('');
    findBar.hidden = false;
    findOpen = true;
    setChrome(true);
    findInput.focus();
    findInput.select();
  }

  function closeFind() {
    findBar.hidden = true;
    findOpen = false;
    findQuery = '';
    findInput.value = '';
    clearFindMarks();
    updateFindCount();
  }
  /* --------------------------------------------------------- 滚动/沉浸 */
  function onScroll() {
    if (restoring) return;
    ratio = readRatio();
    syncProgress();
    if (!drawerOpen && !panelOpen && !findOpen) {
      const top = scroller.scrollTop;
      const delta = top - lastScrollTop;
      if (delta > 6 && top > 48) setChrome(false);
      else if (delta < -6) setChrome(true);
      lastScrollTop = top;
    }
    fire('onScroll', ratio);
  }

  function toast(text) {
    toastEl.textContent = text;
    toastEl.hidden = false;
    if (toastTimer) win.clearTimeout(toastTimer);
    toastTimer = win.setTimeout(() => { toastEl.hidden = true; toastTimer = 0; }, 1600);
  }

  function scrollByPage(direction) {
    scroller.scrollBy({ top: direction * scroller.clientHeight * 0.88, behavior: 'auto' });
  }
  /* ------------------------------------------------------------ 交互绑定 */
  function onKeyDown(event) {
    if (destroyed) return;
    const key = event.key;
    const withModifier = event.ctrlKey || event.metaKey;
    if (withModifier && (key === 'f' || key === 'F')) { event.preventDefault(); openFind(); return; }
    if (withModifier || event.altKey) return;
    const target = event.target;
    const editing = !!target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);
    if (key === 'Escape') {
      if (findOpen) closeFind();
      else if (drawerOpen || panelOpen) setOverlay('');
      else fire('onExit');
      return;
    }
    if (editing) return;
    if (target && target.closest && target.closest('button')) return;
    if (key === 't' || key === 'T') {
      event.preventDefault();
      toggleTts();
      return;
    }
    const down = key === 'ArrowDown' || key === 'PageDown' || key === ' ' || key === 'Spacebar';
    const up = key === 'ArrowUp' || key === 'PageUp';
    if (key === 'ArrowLeft') fire('onPrev');
    else if (key === 'ArrowRight') fire('onNext');
    else if (down) scrollByPage(1);
    else if (up) scrollByPage(-1);
    else if (key === 'Home') scroller.scrollTop = 0;
    else if (key === 'End') scroller.scrollTop = maxScroll();
    else return;
    event.preventDefault();
  }

  function onPointerDown(event) {
    if (event.button > 0) return;
    tapStart = { x: event.clientX, y: event.clientY, at: Date.now(), id: event.pointerId };
  }

  function onPointerUp(event) {
    if (!tapStart || tapStart.id !== event.pointerId) { tapStart = null; return; }
    const moved = Math.abs(event.clientX - tapStart.x) + Math.abs(event.clientY - tapStart.y);
    const quick = Date.now() - tapStart.at < 600;
    tapStart = null;
    if (moved > 12 || !quick) return;
    // 桌面鼠标不翻页，免得干扰选中文字；触摸或窄屏才按 1/4 区域翻章。
    const coarse = win.matchMedia ? win.matchMedia('(pointer: coarse)').matches : false;
    if ((event.pointerType || 'mouse') === 'mouse' && !coarse && win.innerWidth >= 720) return;
    if (win.getSelection && String(win.getSelection())) return;
    const target = event.target;
    if (target && target.closest && target.closest('a, button, input, mark.lr-find')) return;
    const frame = scroller.getBoundingClientRect();
    const x = event.clientX - frame.left;
    if (x < frame.width * 0.25) fire('onPrev');
    else if (x > frame.width * 0.75) fire('onNext');
    else toggleChrome();
  }

  function onContentClick(event) {
    const link = event.target.closest ? event.target.closest('a.lr-link') : null;
    if (!link || !link.dataset.lrLink || link.dataset.lrLink === 'external') return;
    event.preventDefault();
    const anchor = link.dataset.lrAnchor || '';
    if (link.dataset.lrLink === 'anchor') { scrollToLocator(anchor); return; }
    const index = Number(link.dataset.lrIndex);
    if (Number.isFinite(index)) fire('onLinkChapter', index, anchor);
  }

  function onSliderChange() {
    dragging = false;
    const total = Math.max(1, chapters.length);
    const position = Math.min(0.999999, Number(slider.value) / 1000) * total;
    const index = Math.min(chapters.length - 1, Math.floor(position));
    if (index < 0) { syncProgress(); return; }
    fire('onSeek', { index, ratio: position - index });
  }

  on(backBtn, 'click', () => fire('onExit'));
  on(tocBtn, 'click', () => toggleToc());
  on(aaBtn, 'click', () => togglePanel());
  on(drawerClose, 'click', () => setOverlay(''));
  on(scrim, 'click', () => setOverlay(''));
  on(prevBtn, 'click', () => fire('onPrev'));
  on(nextBtn, 'click', () => fire('onNext'));
  on(slider, 'input', () => { dragging = true; percentEl.textContent = (Number(slider.value) / 10).toFixed(1) + '%'; });
  on(slider, 'change', onSliderChange);
  on(tocList, 'click', (event) => {
    const entry = event.target.closest('button.lr-toc-item');
    if (!entry) return;
    setOverlay('');
    fire('onSeek', { index: Number(entry.dataset.index), ratio: 0 });
  });
  on(findInput, 'input', () => runFind(findInput.value, 0));
  on(findInput, 'keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      goToMatch(event.shiftKey ? findActive - 1 : findActive + 1);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      closeFind();
    }
  });
  on(findNext, 'click', () => goToMatch(findActive + 1));
  on(findPrev, 'click', () => goToMatch(findActive - 1));
  on(findClose, 'click', () => closeFind());
  on(scroller, 'scroll', onScroll, { passive: true });
  on(content, 'click', onContentClick);
  // 轻点挂在滚动容器上：窄屏正文两侧留白里的点击也算命中区域。
  on(scroller, 'pointerdown', onPointerDown);
  on(scroller, 'pointerup', onPointerUp);
  on(win, 'keydown', onKeyDown);

  applyPrefs();
  syncProgress();
  /* ------------------------------------------------------------------ API */

  /* --------------------------------------------------------------- 朗读 */
  // 用浏览器原生 speechSynthesis，零依赖；不支持时把入口藏掉
  const ttsSupported = Boolean(win.speechSynthesis && win.SpeechSynthesisUtterance);
  if (!ttsSupported) ttsBtn.hidden = true;

  let tts = null;
  let ttsRawText = '';
  let ttsOffset = 0;

  function textNodesWithOffsets() {
    const items = [];
    const walker = doc.createTreeWalker(content, 4 /* NodeFilter.SHOW_TEXT */, null);
    let acc = 0;
    while (walker.nextNode()) {
      const node = walker.currentNode;
      items.push({ node, start: acc });
      acc += node.nodeValue.length;
    }
    return items;
  }

  /** 把「段落文本 + 起始偏移」映射成 DOM Range；找不到就返回 null（只影响高亮，不影响朗读） */
  function rangeForSegment(text, fromOffset) {
    const start = ttsRawText.indexOf(text, fromOffset);
    if (start < 0) return { range: null, next: fromOffset };
    const items = textNodesWithOffsets();
    const locate = (pos) => {
      for (const item of items) {
        const len = item.node.nodeValue.length;
        if (pos <= item.start + len) return { node: item.node, offset: Math.max(0, pos - item.start) };
      }
      return null;
    };
    const from = locate(start);
    const to = locate(start + text.length);
    if (!from || !to) return { range: null, next: start + text.length };
    const range = doc.createRange();
    try {
      range.setStart(from.node, from.offset);
      range.setEnd(to.node, to.offset);
    } catch {
      return { range: null, next: start + text.length };
    }
    return { range, next: start + text.length };
  }

  function paintSegment(range) {
    if (!(win.CSS && win.CSS.highlights && win.Highlight)) return; // Safari 17+/Chrome 105+
    if (!range) {
      win.CSS.highlights.delete('lr-tts');
      return;
    }
    win.CSS.highlights.set('lr-tts', new win.Highlight(range));
  }

  function revealRange(range) {
    if (!range) return;
    const rect = range.getBoundingClientRect();
    const frame = scroller.getBoundingClientRect();
    if (rect.top < frame.top + 40 || rect.bottom > frame.bottom - 40) {
      scroller.scrollTop += rect.top - frame.top - frame.height * 0.28;
    }
  }

  function fillVoices() {
    if (!tts) return;
    const list = tts.voices();
    if (!list.length) return;
    const zh = list.filter((voice) => /^zh|chinese|中文|普通话/i.test(`${voice.lang} ${voice.name}`));
    const rest = list.filter((voice) => !zh.includes(voice));
    const options = [...zh, ...rest].map((voice) =>
      Object.assign(doc.createElement('option'), {
        value: voice.name,
        // 标出「网络」语音：这类声音要靠外网，断网就是静音
        textContent: `${voice.name} · ${voice.lang}${voice.localService ? '' : ' · 网络'}`,
      }));
    ttsVoiceSel.replaceChildren(...options);
    const known = current.ttsVoice && list.some((voice) => voice.name === current.ttsVoice);
    const preferred = known ? current.ttsVoice : (zh[0] && zh[0].name) || '';
    if (preferred) ttsVoiceSel.value = preferred;
    // 没选过音色时记住自动挑的那个，换设备朗读音色也能一致
    if (!known && preferred) {
      current = { ...current, ttsVoice: preferred };
      fire('onPrefsChange', { ...current });
    }
  }

  function ensureTts() {
    if (tts) return tts;
    tts = createTts({
      doc,
      onState(state) {
        ttsPlay.textContent = state === 'playing' ? '暂停' : '播放';
        ttsBtn.classList.toggle('is-on', state === 'playing');
        if (state === 'idle') paintSegment(null);
      },
      onSegment(index, text) {
        const found = rangeForSegment(text, ttsOffset);
        ttsOffset = found.next;
        paintSegment(found.range);
        revealRange(found.range);
      },
      onError(code, info) {
        paintSegment(null);
        toast(ttsErrorMessage(code, info), { duration: 5200 });
      },
      onEnd() {
        toast('本章读完了');
        paintSegment(null);
      },
    });
    tts.setRate(current.ttsRate);
    tts.setVoice(current.ttsVoice);
    fillVoices();
    if (win.speechSynthesis && typeof win.speechSynthesis.onvoiceschanged !== 'undefined') {
      win.speechSynthesis.onvoiceschanged = fillVoices;
    }
    return tts;
  }

  /** 把 speechSynthesis 的错误码翻译成能照着做的中文提示 */
  function ttsErrorMessage(code) {
    const info = tts ? tts.voiceInfo() : { total: 0, local: 0, network: 0 };
    switch (code) {
      case 'not-allowed':
        return '浏览器拦住了播放：先点一下页面任意位置，再按「听」或 T';
      case 'not-started':
        return info.local === 0
          ? '语音没有响起来：本机只有网络语音（Google），而这个网络连不上它的服务器'
          : '语音没有响起来，检查系统音量与语音包后重试';
      case 'network':
      case 'synthesis-failed':
        return info.local === 0
          ? '这台机器只有「网络语音」，而它连不上服务器，所以没有声音。装本地语音包，或用 Chrome 的 --enable-speech-dispatcher 启动'
          : '语音合成失败，换个音色再试';
      case 'voice-unavailable':
      case 'language-unavailable':
        return '所选语音不可用，换一个音色试试';
      case 'audio-busy':
        return '音频设备被占用，稍后再试';
      default:
        return `朗读失败（${code || '未知原因'}），可以点「试听」排查`;
    }
  }

  /** 没有可用语音时不要假装在播，直接告诉用户缺什么 */
  function ttsReadyOrWarn() {
    const info = tts.voiceInfo();
    if (info.total === 0) {
      toast('系统里没有可用的语音包：macOS 在「系统设置 → 辅助功能 → 朗读内容」下载；Linux 装 speech-dispatcher + espeak-ng 后用 --enable-speech-dispatcher 启动 Chrome', { duration: 6000 });
      return false;
    }
    if (info.local === 0 && info.network > 0) {
      toast('当前只有网络语音（Google），外网不通时没有声音。建议安装本地语音包，详见 README 的「朗读没声音」', { duration: 6000 });
    }
    return true;
  }

  async function startTts() {
    if (!ttsSupported) {
      toast('当前浏览器不支持朗读');
      return;
    }
    const text = content.textContent || '';
    if (!text.trim()) {
      toast('这一章没有可朗读的文字');
      return;
    }
    const engine = ensureTts();
    if (engine.state === 'idle' && !ttsReadyOrWarn()) return;
    if (engine.state === 'idle' && engine.voiceInfo().local === 0) {
      // 只有网络语音时先静音探测一次，避免"按了没反应又没提示"
      toast('正在检查语音服务…', { duration: 2000 });
      const ok = await engine.probe({ timeoutMs: 4000 });
      if (!ok) {
        toast('语音服务连不上：本机没有本地语音包，网络语音又访问不到服务器。装本地语音包或换用支持的浏览器', { duration: 6000 });
        return;
      }
    }
    if (engine.state === 'idle') {
      ttsRawText = text;
      ttsOffset = 0;
      const count = engine.load(text);
      if (!count) {
        toast('这一章没有可朗读的文字');
        return;
      }
    }
    ttsBar.hidden = false;
    engine.play();
  }

  function stopTts() {
    if (!tts) return;
    tts.stop();
    paintSegment(null);
  }

  function toggleTts() {
    if (!tts) {
      startTts();
      return;
    }
    if (tts.state === 'idle') {
      startTts();
      return;
    }
    tts.toggle();
    if (tts.state === 'idle') ttsBar.hidden = true;
  }

  ttsBtn.addEventListener('click', toggleTts);
  ttsPlay.addEventListener('click', () => {
    if (!tts) startTts();
    else tts.toggle();
  });
  ttsStop.addEventListener('click', () => {
    stopTts();
    ttsBar.hidden = true;
  });
  ttsRate.addEventListener('input', () => {
    const rate = tts ? tts.setRate(ttsRate.value) : Number(ttsRate.value) || 1;
    ttsRateLabel.textContent = `语速 ${rate.toFixed(1)}×`;
    setPrefs({ ttsRate: rate });
  });
  ttsSample.addEventListener('click', () => {
    if (!ttsSupported) {
      toast('当前浏览器不支持朗读');
      return;
    }
    const engine = ensureTts();
    if (!ttsReadyOrWarn()) return;
    engine.stop();
    const sample = /[\u4e00-\u9fa5]/.test(content.textContent || '') ? '朗读测试，一二三四五。' : 'This is a speech test.';
    engine.load(sample);
    engine.play();
  });
  ttsVoiceSel.addEventListener('change', () => {
    if (tts) tts.setVoice(ttsVoiceSel.value);
    setPrefs({ ttsVoice: ttsVoiceSel.value });
  });

  return {
    root,
    content,
    render,
    readRatio,
    readLocator,
    applyRatio,
    syncProgress,
    setPrefs,
    openFind,
    closeFind,
    toggleToc,
    togglePanel,
    toggleChrome,
    toggleTts,
    stopTts,
    scrollToAnchor: scrollToLocator,
    getPrefs: () => ({ ...current }),
    setLoading(message) { setStatus(message || '加载中…', null, true); },
    setError(message, retry) { setStatus(message || '加载失败', retry, false); },
    clearStatus() { setStatus(''); },
    setBook(book) { titleEl.textContent = book && book.title ? book.title : ''; titleEl.title = titleEl.textContent; },
    setChapters(list) {
      chapters = Array.isArray(list) ? list : [];
      if (drawerOpen) renderToc();
      syncProgress();
    },
    setIndex(index) { chapterIndex = Number.isFinite(index) ? index : 0; syncProgress(); },
    toast,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      if (rafId) { win.cancelAnimationFrame(rafId); rafId = 0; }
      if (toastTimer) { win.clearTimeout(toastTimer); toastTimer = 0; }
      for (const id of timers) win.clearTimeout(id);
      timers.clear();
      for (const [target, type, handler, options] of listeners) {
        try { target.removeEventListener(type, handler, options); } catch (error) { /* 忽略 */ }
      }
      listeners.length = 0;
      statusRetry.onclick = null;
      if (tts) {
        try { tts.destroy(); } catch { /* 忽略 */ }
        tts = null;
      }
      findMarks = [];
      content.replaceChildren();
      if (root.parentNode) root.parentNode.removeChild(root);
    },
  };
}
