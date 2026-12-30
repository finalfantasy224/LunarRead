// web/js/app.js —— 应用外壳：hash 路由 / 全局状态 / 布局 / 启动流程
import * as api from './api.js';
import { icon, h, emptyState, errorState } from './ui.js';
import { renderAuth } from './views/auth.js';
import { renderHome } from './views/home.js';
import { renderSearch } from './views/search.js';
import { renderBook, renderRead } from './views/book.js';
import { renderShelf } from './views/shelf.js';
import { renderSources } from './views/sources.js';
import { renderSettings } from './views/settings.js';
import { renderAdmin } from './views/admin.js';

// 排版偏好默认值（后端 /api/prefs 覆盖其中存在的字段）
// theme / fontSize / lineHeight / paragraphSpacing / fontFamily / pageWidth 与阅读器
// (web/js/reader/view.js) 的字段和取值范围保持一致；appTheme 只属于外壳。
export const DEFAULT_PREFS = {
  appTheme: 'dark',
  theme: 'paper',
  fontSize: 18,
  lineHeight: 1.8,
  paragraphSpacing: 0.7,
  fontFamily: 'serif',
  pageWidth: 760,
};

export const state = {
  initialized: true,
  allowRegistration: false,
  user: null,
  prefs: { ...DEFAULT_PREFS },
  sources: [],
  version: '',
  bootError: '',
  // 站点配置来自公开接口 GET /api/site：品牌名、公告、是否开放注册
  site: { siteName: '月读', announcement: '' },
};

/* ==================== 路由表 ==================== */

const ROUTES = [
  { name: 'home', label: '发现', re: /^\/$/, render: renderHome, auth: true },
  { name: 'search', label: '搜索', re: /^\/search$/, render: renderSearch, auth: true },
  { name: 'book', label: '书籍详情', re: /^\/book\/([^/]+)$/, keys: ['id'], render: renderBook, auth: true },
  { name: 'read', label: '阅读', re: /^\/read\/([^/]+)$/, keys: ['id'], render: renderRead, auth: true, immersive: true },
  { name: 'shelf', label: '书架', re: /^\/shelf$/, render: renderShelf, auth: true },
  { name: 'sources', label: '书源', re: /^\/sources$/, render: renderSources, auth: true },
  { name: 'settings', label: '设置', re: /^\/settings$/, render: renderSettings, auth: true },
  { name: 'admin', label: '管理后台', re: /^\/admin$/, render: renderAdmin, auth: true },
  { name: 'auth', label: '登录', re: /^\/auth$/, render: renderAuth, auth: false },
];

const NAV = [
  { name: 'home', hash: '#/', label: '发现', icon: 'compass' },
  { name: 'shelf', hash: '#/shelf', label: '书架', icon: 'shelf' },
  { name: 'sources', hash: '#/sources', label: '书源', icon: 'rss' },
  { name: 'settings', hash: '#/settings', label: '设置', icon: 'settings' },
  // adminOnly：只有管理员登录后才出现在侧栏 / 底部导航
  { name: 'admin', hash: '#/admin', label: '后台', icon: 'settings', adminOnly: true },
];

// 阅读 / 详情 / 搜索都归属「发现」这一栏
const NAV_PARENT = { home: 'home', search: 'home', book: 'home', read: 'home', shelf: 'shelf', sources: 'sources', settings: 'settings', admin: 'admin', auth: 'home' };

/* ==================== 布局 ==================== */

const els = {
  sidebar: null, sidebarFoot: null, nav: null, tabbar: null, brandName: null, topbarName: null,
  announce: null, navItems: new Map(), tabItems: new Map(), title: null, viewHost: null, main: null,
  routeName: null, routeLabel: '发现',
};

function brandBlock() {
  els.brandName = h('span', { class: 'brand-name', text: state.site.siteName || '月读' });
  return h('a', { class: 'brand', href: '#/', 'aria-label': `${state.site.siteName || '月读'}首页` },
    h('span', { class: 'brand-mark' }, icon('moon', 20)),
    h('span', { class: 'brand-text' },
      els.brandName,
      h('span', { class: 'brand-sub', text: 'LUNARREAD' })),
  );
}

function navLink(item) {
  const link = h('a', { class: 'nav-item', href: item.hash, dataset: { name: item.name } },
    h('span', { class: 'nav-ico' }, icon(item.icon, 20)),
    h('span', { class: 'nav-label', text: item.label }),
  );
  els.navItems.set(item.name, link);
  return link;
}

function tabLink(item) {
  const link = h('a', { class: 'tab-item', href: item.hash, dataset: { name: item.name } },
    h('span', { class: 'tab-ico' }, icon(item.icon, 22)),
    h('span', { class: 'tab-label', text: item.label }),
  );
  els.tabItems.set(item.name, link);
  return link;
}

// 角色可见的导航项：adminOnly 的条目只对管理员出现
function visibleNav() {
  const isAdmin = state.user?.role === 'admin';
  return NAV.filter((item) => !item.adminOnly || isAdmin);
}

// 按当前角色重建侧栏与底部导航（登录 / 退出 / 角色变化后调用）
export function renderNav() {
  if (!els.nav || !els.tabbar) return;
  els.navItems.clear();
  els.tabItems.clear();
  const items = visibleNav();
  els.nav.replaceChildren(...items.map(navLink));
  els.tabbar.replaceChildren(...items.map(tabLink));
  const parent = NAV_PARENT[els.routeName] || null;
  for (const [name, link] of els.navItems) link.classList.toggle('is-active', name === parent);
  for (const [name, link] of els.tabItems) link.classList.toggle('is-active', name === parent);
}

// 侧栏底部用户区（登录态变化时重建）
export function renderUserBox() {
  if (!els.sidebarFoot) return;
  renderNav();
  if (!state.user) {
    els.sidebarFoot.replaceChildren(h('a', { class: 'btn btn-primary btn-block', href: '#/auth' }, icon('user', 16), '登录'));
    return;
  }
  const name = state.user.username || '读者';
  els.sidebarFoot.replaceChildren(
    h('div', { class: 'userbox' },
      h('span', { class: 'avatar', text: Array.from(name)[0]?.toUpperCase() || '月' }),
      h('div', { class: 'userbox-meta' },
        h('span', { class: 'userbox-name', text: name }),
        h('span', { class: 'userbox-role', text: state.user.role === 'admin' ? '管理员' : '读者' })),
      h('button', { class: 'icon-btn', type: 'button', title: '退出登录', 'aria-label': '退出登录', onClick: doLogout }, icon('logout', 18))),
  );
}

function buildShell() {
  const app = document.getElementById('app');
  els.nav = h('nav', { class: 'nav', 'aria-label': '主导航' });
  els.tabbar = h('nav', { class: 'tabbar', 'aria-label': '底部导航' });
  els.announce = h('div', { class: 'announce-bar', role: 'status', hidden: true });
  els.sidebarFoot = h('div', { class: 'sidebar-foot' });
  els.sidebar = h('aside', { class: 'sidebar' },
    brandBlock(),
    els.nav,
    els.sidebarFoot,
  );
  els.title = h('span', { class: 'topbar-title', text: '发现' });
  els.topbarName = h('span', { text: state.site.siteName || '月读' });
  const topbar = h('header', { class: 'topbar' },
    h('a', { class: 'topbar-brand', href: '#/' }, h('span', { class: 'brand-mark' }, icon('moon', 17)), els.topbarName),
    els.title,
    h('a', { class: 'icon-btn topbar-search', href: '#/search', 'aria-label': '搜索' }, icon('search', 19)),
  );
  els.viewHost = h('div', { class: 'container', id: 'viewHost' });
  els.main = h('main', { class: 'main' }, els.announce, els.viewHost);
  app.replaceChildren(els.sidebar, topbar, els.main, els.tabbar);
  renderUserBox();
}

// 高亮当前路由所属的导航项（admin 单独一栏，其余归父级）
function markActive(name) {
  const parent = NAV_PARENT[name] || null;
  for (const [itemName, link] of els.navItems) link.classList.toggle('is-active', itemName === parent);
  for (const [itemName, link] of els.tabItems) link.classList.toggle('is-active', itemName === parent);
}

function setChrome(route) {
  els.routeName = route.name;
  markActive(route.name);
  if (els.title) els.title.textContent = route.label;
  els.routeLabel = route.label;
  document.title = `${route.label} · ${state.site.siteName || '月读'}`;
  document.body.toggleAttribute('data-immersive', !!route.immersive);
  document.body.toggleAttribute('data-guest', !state.user);
}

/* ==================== 主题 ==================== */

export function applyTheme(theme) {
  const value = theme === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = value;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', value === 'light' ? '#f7f3ea' : '#0e0f13');
  return value;
}

// 主题属于 UI 偏好：localStorage 立即生效，并尽力同步到后端 prefs
export function setTheme(theme) {
  const value = applyTheme(theme);
  state.prefs = { ...state.prefs, appTheme: value };
  try {
    localStorage.setItem('lr.theme', value);
  } catch {
    /* 隐私模式下忽略 */
  }
  api.savePrefs(state.prefs).catch(() => {});
  return value;
}

/* ==================== 站点配置与公告 ==================== */

const ANNOUNCE_KEY = 'lr.announcementDismissed';

// 公告指纹：取前 40 字 + 总长度。公告内容一改，指纹就变，横幅重新出现。
function announceStamp(text) {
  const raw = String(text || '');
  return `${raw.slice(0, 40)}|${raw.length}`;
}

function readDismissed() {
  try {
    return localStorage.getItem(ANNOUNCE_KEY) || '';
  } catch {
    return '';
  }
}

// 顶部公告横幅：可关闭，关闭后记下指纹（沉浸式阅读下由 admin.css 隐藏）
export function renderAnnounce() {
  if (!els.announce) return;
  const text = String(state.site?.announcement || '').trim();
  if (!text || readDismissed() === announceStamp(text)) {
    els.announce.replaceChildren();
    els.announce.hidden = true;
    return;
  }
  els.announce.hidden = false;
  els.announce.replaceChildren(h('div', { class: 'announce-inner' },
    h('span', { class: 'announce-ico' }, icon('info', 16)),
    h('p', { class: 'announce-text', text }),
    h('button', {
      class: 'icon-btn announce-close',
      type: 'button',
      'aria-label': '关闭公告',
      title: '关闭公告',
      onClick: () => {
        try {
          localStorage.setItem(ANNOUNCE_KEY, announceStamp(text));
        } catch {
          /* 隐私模式下忽略 */
        }
        els.announce.hidden = true;
        els.announce.replaceChildren();
      },
    }, icon('close', 16)),
  ));
}

// 把站点配置写到外壳：品牌名、topbar 品牌、document.title、公告横幅
export function applySite(site) {
  if (site && typeof site === 'object') {
    state.site = {
      siteName: String(site.siteName || '').trim() || '月读',
      announcement: String(site.announcement || ''),
    };
    if (Object.hasOwn(site, 'allowRegistration')) state.allowRegistration = !!site.allowRegistration;
  }
  const name = state.site.siteName || '月读';
  if (els.brandName) els.brandName.textContent = name;
  if (els.topbarName) els.topbarName.textContent = name;
  if (els.brandName?.parentElement?.parentElement) {
    els.brandName.parentElement.parentElement.setAttribute('aria-label', `${name}首页`);
  }
  document.title = `${els.routeLabel || '发现'} · ${name}`;
  renderAnnounce();
  return state.site;
}

// 公开接口：拿站点名 / 公告 / 是否开放注册。失败就用默认品牌名，不阻塞启动。
export async function loadSite() {
  try {
    const data = await api.get('/api/site', { silent: true });
    return applySite(data);
  } catch {
    return applySite(null);
  }
}

/* ==================== 会话 ==================== */

export async function loadPrefs({ silent = true } = {}) {
  try {
    const prefs = await api.getPrefs({ silent });
    if (prefs && typeof prefs === 'object') {
      state.prefs = { ...DEFAULT_PREFS, ...prefs };
      applyTheme(state.prefs.appTheme || localStorage.getItem('lr.theme') || 'dark');
    }
  } catch {
    /* 后端还没就绪或字段缺失时用默认值，不阻塞界面 */
  }
  return state.prefs;
}

export async function refreshSession() {
  const data = await api.authStatus();
  state.initialized = !!data?.initialized;
  state.allowRegistration = !!data?.allowRegistration;
  state.user = data?.user || null;
  // 站点名 / 公告与登录态无关，先取回来再刷新外壳
  await loadSite();
  if (state.user) await loadPrefs();
  // authStatus 才是注册开关的权威来源（初始化完成前恒为 true）
  state.allowRegistration = !!data?.allowRegistration;
  renderUserBox();
  return state;
}

async function doLogout() {
  try {
    await api.logout();
  } catch {
    /* 后端失败也要清本地状态 */
  }
  state.user = null;
  renderUserBox();
  location.replace('#/auth');
}

/* ==================== 路由 ==================== */

export function parseHash() {
  const raw = (location.hash || '').replace(/^#/, '') || '/';
  const cut = raw.indexOf('?');
  let path = cut === -1 ? raw : raw.slice(0, cut);
  const query = Object.fromEntries(new URLSearchParams(cut === -1 ? '' : raw.slice(cut + 1)));
  if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
  return { path: path || '/', query };
}

function matchRoute(path) {
  for (const route of ROUTES) {
    const matched = path.match(route.re);
    if (!matched) continue;
    const params = {};
    (route.keys || []).forEach((key, index) => {
      try {
        params[key] = decodeURIComponent(matched[index + 1]);
      } catch {
        params[key] = matched[index + 1];
      }
    });
    return { route, params };
  }
  return null;
}

export function navigate(hash) {
  if (location.hash === hash) handleRoute();
  else location.hash = hash;
}

let cleanup = null;
let navToken = 0;

function renderFatal(view, message, onRetry) {
  view.replaceChildren(errorState({ title: '页面加载失败', message: String(message || '未知错误'), onRetry }));
}

async function handleRoute() {
  const token = ++navToken;
  const { path, query } = parseHash();
  const hit = matchRoute(path);
  if (!hit) {
    location.replace('#/');
    return;
  }
  const { route, params } = hit;

  // 登录守卫
  if (route.auth && !state.user) {
    location.replace('#/auth');
    return;
  }
  if (route.name === 'auth' && state.user) {
    location.replace('#/');
    return;
  }

  setChrome(route);

  // 先清理上一个视图（阅读器 destroy / 上报进度）
  if (cleanup) {
    const previous = cleanup;
    cleanup = null;
    try {
      await previous();
    } catch (error) {
      console.warn('[router] 视图清理失败', error);
    }
  }
  if (token !== navToken) return;

  const view = h('div', { class: route.immersive ? 'view view-immersive' : 'view' });
  els.viewHost.replaceChildren(view);
  if (!route.immersive) window.scrollTo({ top: 0, behavior: 'auto' });

  try {
    const result = await route.render({ view, params, query, route });
    if (token !== navToken) {
      try {
        await (typeof result === 'function' ? result : result?.destroy)?.();
      } catch {
        /* 已被新导航取代 */
      }
      return;
    }
    cleanup = typeof result === 'function' ? result : (result?.destroy || null);
  } catch (error) {
    if (token !== navToken) return;
    console.error('[router] 视图渲染失败', error);
    renderFatal(view, error?.message || error, () => handleRoute());
  }
}

/* ==================== 启动 ==================== */

/** 新版本就绪时在底部弹一条提示，避免用户一直跑旧代码 */
function showUpdateBar() {
  if (document.getElementById('lr-update-bar')) return;
  const bar = h('div', { id: 'lr-update-bar', class: 'update-bar', role: 'status' },
    icon('refresh', 16),
    h('span', { class: 'update-text', text: '新版本已就绪' }),
    h('button', {
      class: 'btn btn-primary btn-sm',
      type: 'button',
      onClick: () => location.reload(),
    }, '刷新页面'),
    h('button', {
      class: 'icon-btn',
      type: 'button',
      'aria-label': '稍后再说',
      onClick: () => bar.remove(),
    }, icon('close', 16)),
  );
  document.body.append(bar);
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator) || location.protocol === 'file:') return;
  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register('./sw.js')
      .then((registration) => {
        // 只有「本来就有 controller」时，新的 SW 接管才意味着确实更新了
        const hadController = Boolean(navigator.serviceWorker.controller);
        let prompted = false;
        navigator.serviceWorker.addEventListener('controllerchange', () => {
          if (!hadController || prompted) return;
          prompted = true;
          showUpdateBar();
        });
        // 长开标签页也能发现更新（默认 30 分钟）
        setInterval(() => registration.update().catch(() => {}), 30 * 60 * 1000);
      })
      .catch((error) => {
        console.warn('[sw] 注册失败', error);
      });
  });
}

function bootFailure(viewHost, message) {
  viewHost.replaceChildren(h('div', { class: 'boot-fail' },
    emptyState({
      artName: 'moon',
      title: '连不上后端服务',
      desc: `${message}。请确认 npm start 已在运行，然后重试。`,
    }),
    h('button', {
      class: 'btn btn-primary',
      type: 'button',
      onClick: async () => {
        try {
          await refreshSession();
          handleRoute();
        } catch (error) {
          bootFailure(viewHost, error?.message || '仍然无法连接');
        }
      },
    }, icon('refresh', 16), '重试连接'),
  ));
}

async function boot() {
  applyTheme(localStorage.getItem('lr.theme') || DEFAULT_PREFS.appTheme);
  buildShell();
  window.addEventListener('hashchange', handleRoute);
  window.addEventListener('lr:unauthorized', () => {
    state.user = null;
    renderUserBox();
    if (location.hash !== '#/auth') location.replace('#/auth');
  });

  try {
    await refreshSession();
  } catch (error) {
    state.bootError = error?.message || '无法连接服务器';
    bootFailure(els.viewHost, state.bootError);
    return;
  }

  if (!location.hash) location.replace(state.user ? '#/' : '#/auth');
  else handleRoute();
  registerServiceWorker();
}

boot();
