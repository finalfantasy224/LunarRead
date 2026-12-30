// web/js/ui.js —— 通用小组件与工具：图标、toast、弹窗、骨架屏、下拉多选、Tab、空状态
// 渲染原则：用户内容一律经 textContent / esc() 写入；innerHTML 只用于本文件内置的常量 SVG。

/* ==================== 基础工具 ==================== */

const SVG_NS = 'http://www.w3.org/2000/svg';

// 极简 DOM 构造器：h('div', { class, text, onClick, dataset, style }, ...子节点)
export function h(tag, attrs, ...kids) {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      if (value === null || value === undefined || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = String(value);
      else if (key === 'html') node.innerHTML = value; // 仅限常量 SVG
      else if (key === 'style' && typeof value === 'object') Object.assign(node.style, value);
      else if (key === 'dataset' && typeof value === 'object') Object.assign(node.dataset, value);
      else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value);
      else if (value === true) node.setAttribute(key, '');
      else node.setAttribute(key, String(value));
    }
  }
  appendAll(node, kids);
  return node;
}

export function appendAll(node, kids) {
  for (const kid of kids.flat(Infinity)) {
    if (kid === null || kid === undefined || kid === false || kid === '') continue;
    node.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return node;
}

// 文本转义（用于必须拼字符串的少数场景，如 title 属性）
export function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

export function debounce(fn, wait = 300) {
  let timer = 0;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), wait);
  };
}

/* ==================== 图标（全部内联 SVG） ==================== */

const ICONS = {
  compass: '<circle cx="12" cy="12" r="9"/><path d="m15.6 8.4-2.1 5.1-5.1 2.1 2.1-5.1z"/>',
  shelf: '<path d="M4 5.5h4.5V20H4zM15.5 5.5H20V20h-4.5z"/><path d="M10.5 5.5h3V20h-3z"/>',
  rss: '<path d="M5 11a8 8 0 0 1 8 8"/><path d="M5 5a14 14 0 0 1 14 14"/><circle cx="5.6" cy="18.4" r="1.3"/>',
  settings: '<circle cx="12" cy="12" r="3.2"/><path d="M12 3.5v2.2M12 18.3v2.2M3.5 12h2.2M18.3 12h2.2M6 6l1.6 1.6M16.4 16.4 18 18M18 6l-1.6 1.6M7.6 16.4 6 18"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.2-4.2"/>',
  close: '<path d="M6 6l12 12M18 6 6 18"/>',
  back: '<path d="M19 12H5M11 18l-6-6 6-6"/>',
  refresh: '<path d="M20 12a8 8 0 1 1-2.6-5.9"/><path d="M20 4.5V11h-6.5"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  download: '<path d="M12 4v10M7.5 10.5 12 15l4.5-4.5M5 20h14"/>',
  trash: '<path d="M4 7h16M9.5 7V4h5v3M6.5 7l.9 13h9.2l.9-13"/>',
  pin: '<path d="M9 4h6l-.8 5.5 2.8 3H7l2.8-3z"/><path d="M12 12.5V20"/>',
  external: '<path d="M14 4h6v6M20 4l-8.5 8.5M18 14v6H4V6h6"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7"/>',
  chevron: '<path d="m6 9.5 6 6 6-6"/>',
  book: '<path d="M4 19V6.5A2.5 2.5 0 0 1 6.5 4H20v13H6.5A2.5 2.5 0 0 0 4 19.5"/><path d="M4 19.5A2.5 2.5 0 0 0 6.5 22H20"/>',
  user: '<circle cx="12" cy="8" r="3.6"/><path d="M4.5 20.5c.6-3.6 3.8-5.5 7.5-5.5s6.9 1.9 7.5 5.5"/>',
  logout: '<path d="M15 12H4M8.5 7.5 4 12l4.5 4.5"/><path d="M13.5 4H19a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-5.5"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6l1.4 1.4M17 17l1.4 1.4M18.4 5.6 17 7M7 17l-1.4 1.4"/>',
  moon: '<path d="M20 14.5A8.2 8.2 0 0 1 9.5 4 8.5 8.5 0 1 0 20 14.5Z"/>',
  upload: '<path d="M12 20V6M7 11l5-5 5 5M5 4h14"/>',
  play: '<path d="m8.5 5.5 10 6.5-10 6.5z"/>',
  alert: '<circle cx="12" cy="12" r="8.5"/><path d="M12 8v5"/><path d="M12 16.2h.01"/>',
  info: '<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5"/><path d="M12 7.8h.01"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
  list: '<path d="M4 6h16M4 12h16M4 18h10"/>',
  cloud: '<path d="M7 18a4 4 0 0 1-.4-8 5.5 5.5 0 0 1 10.6 1.5A3.5 3.5 0 0 1 17 18Z"/>',
  dot: '<circle cx="12" cy="12" r="3"/>',
};

export function icon(name, size = 20) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.6');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML = ICONS[name] || ICONS.dot;
  return svg;
}

/* ==================== 格式化 ==================== */

export function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = n;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const text = value >= 100 || unit === 0 ? String(Math.round(value)) : value.toFixed(1);
  return `${text} ${units[unit]}`;
}

// 源站图片统一走 /api/img 代理（禁内网、带缓存），data:/blob: 原样使用
export function proxyImg(url) {
  if (!url) return '';
  if (/^(data|blob):/i.test(url)) return url;
  return `/api/img?url=${encodeURIComponent(url)}`;
}

// 阅读进度百分比：progress 可能是 {chapter, ratio}，也可能是数字（0–1 或 0–100）
export function progressPercent(item) {
  const raw = item?.progress;
  if (typeof raw === 'number') return Math.max(0, Math.min(100, raw <= 1 ? raw * 100 : raw));
  const total = Number(item?.totalChapters) || 0;
  const ratio = Number(raw?.ratio) || 0;
  if (!total) return Math.max(0, Math.min(100, ratio * 100));
  const chapter = Math.min(Number(raw?.chapter) || 0, total - 1);
  return Math.max(0, Math.min(100, ((chapter + ratio) / total) * 100));
}

/* ==================== toast ==================== */

export function toast(message, { type = 'info', duration = 3200 } = {}) {
  const box = document.getElementById('toasts') || document.body;
  const iconName = type === 'error' ? 'alert' : type === 'ok' ? 'check' : 'info';
  const node = h('div', { class: `toast toast-${type}`, role: type === 'error' ? 'alert' : 'status' },
    icon(iconName, 18),
    h('span', { class: 'toast-text', text: String(message ?? '') }),
  );
  box.append(node);
  requestAnimationFrame(() => node.classList.add('in'));
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    node.classList.remove('in');
    setTimeout(() => node.remove(), 240);
  };
  const timer = setTimeout(close, duration);
  node.addEventListener('click', () => {
    clearTimeout(timer);
    close();
  });
  return close;
}

/* ==================== 弹窗 ==================== */

// modal({title, body, actions:[{label, variant, onClick(close)}], size}) -> {close, body}
const FOCUSABLE =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function modal({ title = '', body = null, actions = [], size = 'md', onClose } = {}) {
  const mask = h('div', { class: 'modal-mask' });
  // 打开前的焦点，关闭时还回去（键盘/读屏用户不会丢失位置）
  const previousFocus = document.activeElement;
  const close = () => {
    if (mask.dataset.closed === '1') return;
    mask.dataset.closed = '1';
    mask.classList.remove('in');
    document.removeEventListener('keydown', onKey);
    setTimeout(() => mask.remove(), 200);
    if (previousFocus && previousFocus.isConnected && typeof previousFocus.focus === 'function') {
      try {
        previousFocus.focus();
      } catch {
        /* 元素已不可聚焦 */
      }
    }
    onClose?.();
  };
  const onKey = (event) => {
    if (event.key === 'Escape') {
      close();
      return;
    }
    if (event.key !== 'Tab' || mask.dataset.closed === '1') return;
    // 焦点陷阱：Tab 只在弹窗内循环
    const list = Array.from(dialog.querySelectorAll(FOCUSABLE)).filter(
      (el) => el.offsetWidth > 0 || el.offsetHeight > 0 || el === document.activeElement,
    );
    if (list.length === 0) {
      event.preventDefault();
      dialog.focus();
      return;
    }
    const first = list[0];
    const last = list[list.length - 1];
    const active = document.activeElement;
    if (!dialog.contains(active)) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
      return;
    }
    if (event.shiftKey && active === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  };
  const bodyEl = h('div', { class: 'modal-body' });
  if (body instanceof Node) bodyEl.append(body);
  else if (body) bodyEl.append(h('p', { class: 'modal-text', text: String(body) }));
  const foot = actions.length
    ? h('div', { class: 'modal-foot' }, ...actions.map((action) =>
      h('button', {
        class: `btn btn-${action.variant || 'ghost'}`,
        type: 'button',
        onClick: () => action.onClick?.(close),
      }, action.label)))
    : null;
  const dialog = h('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': title || '对话框', tabindex: '-1' },
    h('div', { class: 'modal-head' },
      h('h2', { class: 'modal-title', text: title }),
      h('button', { class: 'icon-btn', type: 'button', 'aria-label': '关闭', onClick: close }, icon('close', 18))),
    bodyEl,
    ...(foot ? [foot] : []),
  );
  mask.append(dialog);
  mask.addEventListener('mousedown', (event) => {
    if (event.target === mask) close();
  });
  (document.getElementById('modals') || document.body).append(mask);
  document.addEventListener('keydown', onKey);
  requestAnimationFrame(() => {
    mask.classList.add('in');
    // 默认聚焦第一个可交互元素，没有就聚焦对话框本身
    const first = dialog.querySelector(FOCUSABLE);
    try {
      (first || dialog).focus({ preventScroll: true });
    } catch {
      /* 忽略 */
    }
  });
  return { close, el: mask, body: bodyEl };
}

// 二次确认，返回 Promise<boolean>
export function confirmDialog({ title = '确认操作', message = '', okText = '确定', cancelText = '取消', danger = false } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    modal({
      title,
      body: h('p', { class: 'modal-text', text: message }),
      onClose: () => settle(false),
      actions: [
        { label: cancelText, variant: 'ghost', onClick: (close) => { settle(false); close(); } },
        { label: okText, variant: danger ? 'danger' : 'primary', onClick: (close) => { settle(true); close(); } },
      ],
    });
  });
}

/* ==================== 骨架屏 ==================== */

const skLine = (width) => h('div', { class: 'sk sk-line', style: { width } });
const skCard = () => h('div', { class: 'sk-card' }, h('div', { class: 'sk sk-cover' }), skLine('78%'), skLine('46%'));

export function skeleton({ variant = 'row', count = 6, rows = 1 } = {}) {
  if (variant === 'grid') {
    return h('div', { class: 'sk-grid' }, ...Array.from({ length: count }, skCard));
  }
  if (variant === 'list') {
    return h('div', { class: 'sk-list' }, ...Array.from({ length: count }, () =>
      h('div', { class: 'sk-row' }, h('div', { class: 'sk sk-thumb' }), h('div', { class: 'sk-row-body' }, skLine('40%'), skLine('70%')))));
  }
  if (variant === 'hero') {
    return h('div', { class: 'sk-hero' }, h('div', { class: 'sk sk-poster' }), h('div', { class: 'sk-hero-body' }, skLine('55%'), skLine('30%'), skLine('90%'), skLine('70%')));
  }
  if (variant === 'lines') {
    return h('div', { class: 'sk-lines' }, skLine('92%'), skLine('86%'), skLine('64%'));
  }
  return h('div', { class: 'sk-wrap' }, ...Array.from({ length: rows }, () =>
    h('div', { class: 'hrow hrow-sk' }, ...Array.from({ length: count }, skCard))));
}

/* ==================== 区块标题 / 空状态 / 错误态 ==================== */

export function sectionHead(title, extra = null) {
  return h('div', { class: 'section-head' },
    h('h2', { class: 'section-title', text: title }),
    ...(extra ? [extra] : []));
}

const ART = {
  moon: `<svg viewBox="0 0 168 124" fill="none" aria-hidden="true">
    <defs><radialGradient id="artMoon" cx="50%" cy="50%" r="50%">
      <stop offset="0" stop-color="#e8b06a" stop-opacity=".30"/><stop offset="1" stop-color="#e8b06a" stop-opacity="0"/>
    </radialGradient></defs>
    <circle cx="84" cy="58" r="48" fill="url(#artMoon)"/>
    <path d="M100 30a27 27 0 1 0 0 48 27 27 0 0 1 0-48Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" opacity=".65"/>
    <path d="M48 86c9-6 18-6 27 0 9-6 18-6 27 0" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" opacity=".5"/>
    <path d="M56 96h20M84 96h20" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" opacity=".32"/>
    <circle cx="46" cy="40" r="1.8" fill="currentColor" opacity=".5"/>
    <circle cx="126" cy="72" r="1.5" fill="currentColor" opacity=".4"/>
    <circle cx="118" cy="34" r="1.2" fill="currentColor" opacity=".3"/>
  </svg>`,
  search: `<svg viewBox="0 0 168 124" fill="none" aria-hidden="true">
    <circle cx="84" cy="58" r="48" fill="url(#artMoon)"/>
    <circle cx="78" cy="54" r="21" stroke="currentColor" stroke-width="1.6" opacity=".6"/>
    <path d="m94 70 14 14" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" opacity=".75"/>
    <path d="M70 50h16M70 58h11" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" opacity=".4"/>
    <circle cx="126" cy="34" r="1.6" fill="currentColor" opacity=".45"/>
    <circle cx="44" cy="80" r="1.3" fill="currentColor" opacity=".35"/>
  </svg>`,
  shelf: `<svg viewBox="0 0 168 124" fill="none" aria-hidden="true">
    <circle cx="84" cy="58" r="48" fill="url(#artMoon)"/>
    <rect x="52" y="42" width="12" height="40" rx="2" stroke="currentColor" stroke-width="1.5" opacity=".55"/>
    <rect x="68" y="34" width="12" height="48" rx="2" stroke="currentColor" stroke-width="1.5" opacity=".7"/>
    <path d="m84 44 10 3-12 35-10-3z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" opacity=".5"/>
    <path d="M46 88h76" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" opacity=".45"/>
  </svg>`,
};

export function art(name = 'moon') {
  const box = h('div', { class: 'empty-art' });
  box.innerHTML = ART[name] || ART.moon;
  return box;
}

export function emptyState({ artName = 'moon', title = '这里空空的', desc = '', actionLabel = '', onAction = null } = {}) {
  return h('div', { class: 'empty' },
    art(artName),
    h('h3', { class: 'empty-title', text: title }),
    ...(desc ? [h('p', { class: 'empty-desc', text: desc })] : []),
    ...(actionLabel ? [h('button', { class: 'btn btn-primary', type: 'button', onClick: () => onAction?.() }, actionLabel)] : []),
  );
}

export function errorState({ title = '加载失败', message = '请稍后重试', onRetry = null } = {}) {
  return h('div', { class: 'empty empty-error' },
    h('div', { class: 'empty-icon' }, icon('alert', 26)),
    h('h3', { class: 'empty-title', text: title }),
    h('p', { class: 'empty-desc', text: message }),
    ...(onRetry ? [h('button', { class: 'btn btn-ghost', type: 'button', onClick: () => onRetry() }, icon('refresh', 16), '重试')] : []),
  );
}

/* ==================== 封面 ==================== */

const TINTS = [
  ['#302644', '#171a26'], ['#3b2b22', '#1b1a21'], ['#22303a', '#141a20'],
  ['#33243a', '#171522'], ['#26332c', '#141a17'], ['#3a3126', '#1a1712'],
  ['#2a2f45', '#15161f'], ['#3d2630', '#1a1418'],
];

function tintFor(seed) {
  let hash = 0;
  const text = String(seed || '');
  for (let i = 0; i < text.length; i += 1) hash = (hash * 31 + text.charCodeAt(i)) % 100000;
  const [from, to] = TINTS[hash % TINTS.length];
  return `linear-gradient(150deg, ${from}, ${to})`;
}

export function firstChar(title) {
  const text = String(title || '').replace(/^[《「『\s]+/, '').trim();
  return text ? Array.from(text)[0] : '书';
}

export function placeholderCover(item) {
  const node = h('div', { class: 'cover-ph' },
    h('span', { class: 'cover-ph-char', text: firstChar(item.title) }),
    h('span', { class: 'cover-ph-line' }),
  );
  node.style.background = tintFor(item?.title || item?.id || '');
  return node;
}

export function cover(item, { size = 'md' } = {}) {
  const box = h('div', { class: `cover cover-${size}` });
  if (item?.cover) {
    const img = h('img', {
      src: proxyImg(item.cover),
      alt: `${item.title || '书籍'} 封面`,
      loading: 'lazy',
      decoding: 'async',
      referrerpolicy: 'no-referrer',
    });
    img.addEventListener('error', () => box.replaceChildren(placeholderCover(item)), { once: true });
    box.append(img);
  } else {
    box.append(placeholderCover(item));
  }
  return box;
}

export function formatBadge(format) {
  const map = { epub: 'EPUB', txt: 'TXT', stream: '在线' };
  return h('span', { class: `badge badge-format badge-${format || 'other'}`, text: map[format] || String(format || '未知').toUpperCase() });
}

// 横向书卡（发现页 / 搜索页复用）
export function bookCard(item, { showMeta = false, onOpen = null } = {}) {
  const card = h('button', { class: 'bcard', type: 'button', title: item.title || '未命名' },
    h('div', { class: 'bcard-cover' }, cover(item)),
    h('div', { class: 'bcard-title', text: item.title || '未命名' }),
    h('div', { class: 'bcard-sub', text: item.author || '佚名' }),
    showMeta ? h('div', { class: 'bcard-meta' }, formatBadge(item.format)) : null,
  );
  card.addEventListener('click', () => {
    if (onOpen) onOpen(item);
    else location.hash = `#/book/${encodeURIComponent(item.id)}`;
  });
  return card;
}

/* ==================== 开关 ==================== */

export function switchEl({ checked = false, label = '', onChange = null } = {}) {
  const btn = h('button', {
    class: 'switch',
    type: 'button',
    role: 'switch',
    'aria-checked': checked ? 'true' : 'false',
    'aria-label': label || '开关',
  });
  btn.addEventListener('click', () => {
    const next = btn.getAttribute('aria-checked') !== 'true';
    btn.setAttribute('aria-checked', next ? 'true' : 'false');
    onChange?.(next);
  });
  return btn;
}

/* ==================== Tab ==================== */

export function tabs({ items = [], value = null, onChange = null } = {}) {
  const el = h('div', { class: 'tabs', role: 'tablist' });
  let current = value ?? items[0]?.value;
  const sync = () => el.replaceChildren(...items.map((item) =>
    h('button', {
      class: `tab${item.value === current ? ' is-on' : ''}`,
      type: 'button',
      role: 'tab',
      'aria-selected': item.value === current ? 'true' : 'false',
      onClick: () => {
        if (current === item.value) return;
        current = item.value;
        sync();
        onChange?.(current);
      },
    }, item.label)));
  sync();
  return el;
}

/* ==================== 下拉多选（书源筛选） ==================== */

// values 为 null 表示「全部书源」，否则是 sourceId 数组
export function multiSelect({ options = [], values = null, allLabel = '全部书源', onChange = null } = {}) {
  const sel = { values: values && values.length ? [...values] : null };
  const label = () => {
    if (!sel.values) return allLabel;
    if (sel.values.length === 1) return options.find((opt) => opt.value === sel.values[0])?.label || '已选 1 个书源';
    return `已选 ${sel.values.length} 个书源`;
  };
  const btn = h('button', { class: 'ms-btn', type: 'button', 'aria-haspopup': 'true' });
  const panel = h('div', { class: 'ms-panel', role: 'menu' });
  const wrap = h('div', { class: 'ms' }, btn, panel);
  let onDocClick = null;

  const syncBtn = () => {
    btn.replaceChildren(h('span', { class: 'ms-label', text: label() }), icon('chevron', 16));
    btn.classList.toggle('is-filtered', !!sel.values);
  };
  const syncPanel = () => {
    const rows = [h('button', {
      class: `ms-item${sel.values ? '' : ' is-on'}`,
      type: 'button',
      onClick: () => { sel.values = null; emit(); },
    }, h('span', { class: 'ms-check' }, sel.values ? null : icon('check', 14)), h('span', { class: 'ms-text', text: allLabel }))];
    for (const opt of options) {
      const on = !!sel.values?.includes(opt.value);
      rows.push(h('button', {
        class: `ms-item${on ? ' is-on' : ''}`,
        type: 'button',
        onClick: () => toggle(opt.value),
      }, h('span', { class: 'ms-check' }, on ? icon('check', 14) : null), h('span', { class: 'ms-text', text: opt.label })));
    }
    if (!options.length) rows.push(h('div', { class: 'ms-empty', text: '暂无可用书源' }));
    panel.replaceChildren(...rows);
  };
  const emit = () => {
    syncBtn();
    syncPanel();
    onChange?.(sel.values ? [...sel.values] : null);
  };
  const toggle = (value) => {
    if (!sel.values) sel.values = [value];
    else if (sel.values.includes(value)) {
      sel.values = sel.values.filter((id) => id !== value);
      if (!sel.values.length) sel.values = null;
    } else sel.values = [...sel.values, value];
    emit();
  };
  const close = () => {
    wrap.classList.remove('is-open');
    if (onDocClick) document.removeEventListener('click', onDocClick);
    onDocClick = null;
  };
  const open = () => {
    wrap.classList.add('is-open');
    onDocClick = (event) => {
      if (!wrap.contains(event.target)) close();
    };
    setTimeout(() => document.addEventListener('click', onDocClick), 0);
  };
  btn.addEventListener('click', (event) => {
    event.stopPropagation();
    if (wrap.classList.contains('is-open')) close();
    else open();
  });
  wrap.closeMenu = close;
  syncBtn();
  syncPanel();
  return wrap;
}
