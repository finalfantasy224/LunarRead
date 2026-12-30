// web/js/views/search.js —— 搜索页：流式逐源渲染（SSE）+ 搜索历史
// 契约见 docs/CONTRACT.md 3.3b：start / group / done / error；接口不存在或一个源都没回来时自动降级为 /api/search。
import * as api from '../api.js';
import { state, navigate } from '../app.js';
import { h, icon, bookCard, skeleton, emptyState, errorState, multiSelect } from '../ui.js';

const MAX_CARDS = 60; // 单组最多渲染多少张卡（再多也没人翻到底）
const HISTORY_KEY = 'lr.searchHistory';
const HISTORY_MAX = 10;
const CSS_HREF = new URL('../../css/search.css', import.meta.url).href;
const NO_TITLE = '未命名书源';

let sourcesPromise = null; // 书源列表只拉一次，搜索与筛选共用

// 搜索页样式独立成文件（app.css 保持不动），首次进入时挂上
function ensureStyles() {
  if (document.querySelector('link[data-search-style]')) return;
  document.head.append(h('link', { rel: 'stylesheet', href: CSS_HREF, 'data-search-style': '1' }));
}

function parseSourceParam(raw) {
  if (!raw || raw === 'all') return null;
  const ids = String(raw).split(',').map((id) => id.trim()).filter(Boolean);
  return ids.length ? ids : null;
}

/* ==================== 书源列表（启用集） ==================== */

const enabledSources = () => state.sources.filter((source) => source.enabled !== false);

function loadSources() {
  if (state.sources.length) return Promise.resolve();
  if (!sourcesPromise) {
    sourcesPromise = api.listSources({ silent: true })
      .then((data) => { state.sources = data?.items || []; })
      .catch(() => { state.sources = []; sourcesPromise = null; });
  }
  return sourcesPromise;
}

/* ==================== 搜索历史（localStorage，只存关键词） ==================== */

function readHistory() {
  try {
    const raw = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]');
    if (!Array.isArray(raw)) return [];
    return raw.filter((row) => row && typeof row.q === 'string' && row.q.trim())
      .map((row) => ({ q: row.q.trim(), at: Number(row.at) || 0 })).slice(0, HISTORY_MAX);
  } catch {
    return []; // 隐私模式 / 脏数据：当作没有历史
  }
}

function writeHistory(list) {
  try { localStorage.setItem(HISTORY_KEY, JSON.stringify(list.slice(0, HISTORY_MAX))); } catch { /* 存不了不影响搜索 */ }
}

// 历史跟着账号走：本地先写，再尽力同步到服务端 prefs（跨设备可见）
let historySyncTimer = 0;
function syncHistoryRemote(list) {
  clearTimeout(historySyncTimer);
  historySyncTimer = setTimeout(() => {
    api.savePrefs({ searchHistory: list.slice(0, HISTORY_MAX) }).catch(() => {});
  }, 800);
}

const clearHistory = () => {
  try { localStorage.removeItem(HISTORY_KEY); } catch { /* 忽略 */ }
  syncHistoryRemote([]);
};

// 最新在前、同词去重、空关键词不记
function pushHistory(q) {
  const text = String(q || '').trim();
  if (!text) return;
  const list = [{ q: text, at: Date.now() }, ...readHistory().filter((row) => row.q !== text)];
  writeHistory(list);
  syncHistoryRemote(list);
}

/** 启动时把服务端的搜索历史并进本地（服务端更新的优先） */
async function loadHistoryRemote() {
  try {
    const prefs = await api.getPrefs({ silent: true });
    const remote = Array.isArray(prefs?.searchHistory) ? prefs.searchHistory : [];
    if (!remote.length) return;
    const merged = [...remote, ...readHistory()]
      .filter((row) => row && typeof row.q === 'string' && row.q.trim())
      .map((row) => ({ q: row.q.trim(), at: Number(row.at) || 0 }))
      .sort((a, b) => b.at - a.at);
    const deduped = [];
    for (const row of merged) {
      if (deduped.some((item) => item.q === row.q)) continue;
      deduped.push(row);
      if (deduped.length >= HISTORY_MAX) break;
    }
    writeHistory(deduped);
  } catch {
    /* 后端不可用就只用本地历史 */
  }
}

/* ==================== 搜索框 + 历史浮层 ==================== */

function searchForm(initial, { onSearch, cleanups }) {
  const input = h('input', {
    class: 'search-input', type: 'search', name: 'q', value: initial, autocomplete: 'off',
    placeholder: '搜索书名、作者…', 'aria-label': '搜索书名或作者',
  });
  const pop = h('div', { class: 'hist-pop', role: 'listbox', 'aria-label': '搜索历史', hidden: true });
  const form = h('form', { class: 'search-bar', role: 'search', onSubmit: (event) => { event.preventDefault(); submit(); } },
    h('span', { class: 'search-bar-ico' }, icon('search', 18)),
    input,
    h('button', { class: 'btn btn-primary btn-sm', type: 'submit' }, '搜索'),
  );
  const box = h('div', { class: 'search-box' }, form, pop);
  const hidePop = () => { pop.hidden = true; };

  // 聚焦且为空时展开历史：每次重读，保证刚搜过的词在列表里
  const openPop = () => {
    const list = readHistory();
    if (!list.length) { hidePop(); return; }
    pop.replaceChildren(
      h('div', { class: 'hist-head' },
        h('span', { text: '搜索历史' }),
        h('button', { class: 'hist-clear', type: 'button', onClick: () => { clearHistory(); hidePop(); } }, '清空历史'),
      ),
      ...list.map((row) => h('button', {
        class: 'hist-item', type: 'button', role: 'option', title: row.q,
        onClick: () => { input.value = row.q; hidePop(); onSearch(row.q); },
      }, icon('clock', 14), h('span', { class: 'hist-text', text: row.q }))),
    );
    pop.hidden = false;
  };
  const submit = () => {
    const text = input.value.trim();
    hidePop();
    if (!text) { input.focus(); return; }
    onSearch(text);
  };

  input.addEventListener('focus', () => { if (!input.value.trim()) openPop(); });
  input.addEventListener('input', () => {
    if (input.value.trim()) hidePop();
    else if (document.activeElement === input) openPop();
  });
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') { hidePop(); input.blur(); }
  });
  // 点浮层外收起；页面切走时由 cleanups 摘掉监听
  const onDocDown = (event) => { if (!box.contains(event.target)) hidePop(); };
  document.addEventListener('mousedown', onDocDown);
  cleanups.push(() => document.removeEventListener('mousedown', onDocDown));

  return { box };
}

/* ==================== 分组与占位 ==================== */

// 单组结果：组头（书源名 + 数量）+ 卡片网格；失败时给可重试的错误行
function groupBlock(group, { onRetry }) {
  const items = (group.items || []).slice(0, MAX_CARDS);
  const head = h('div', { class: 'group-head' },
    h('h3', { class: 'group-title', text: group.sourceName || group.sourceId || NO_TITLE }),
    h('span', { class: 'group-count', text: `${group.items?.length || 0} 个结果` }),
    ...(group.error ? [h('span', { class: 'badge badge-danger', text: '失败' })] : []),
  );
  if (group.error) {
    return h('section', { class: 'group' }, head,
      h('div', { class: 'inline-error' }, icon('alert', 16),
        h('span', { class: 'inline-error-text', text: group.error }),
        h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onClick: onRetry }, icon('refresh', 14), '重试')));
  }
  if (!items.length) {
    return h('section', { class: 'group' }, head, h('div', { class: 'inline-empty', text: '这个书源没有找到相关书籍' }));
  }
  return h('section', { class: 'group' }, head,
    h('div', { class: 'book-grid' }, ...items.map((item) => bookCard(item, { showMeta: true }))));
}

// 一个源的占位条：源名 + shimmer，真实结果到了原地替换
const sourceRow = (name, state = '搜索中…') => h('div', { class: 'sl-row' },
  h('div', { class: 'sl-head' }, h('span', { class: 'sl-dot' }),
    h('span', { class: 'sl-name', text: name }), h('span', { class: 'sl-state', text: state })),
  skeleton({ variant: 'grid', count: 4 }),
);

// 失败的源在原位只留一行小字，细节统一收进底部的「失败汇总」面板
const failStub = (name, text) => h('section', { class: 'group is-failed-stub' },
  h('div', { class: 'group-head' },
    h('h3', { class: 'group-title', text: name || NO_TITLE }),
    h('span', { class: 'group-count', text: '失败' })),
  h('div', { class: 'inline-empty sl-miss', text: text || '这个书源没有返回结果' }));

// 没有任何启用的书源
const sourcesEmpty = () => emptyState({
  artName: 'search', title: '没有启用的书源', actionLabel: '去书源',
  desc: '先到书源页启用或导入一个书源，再回来搜索。',
  onAction: () => { location.hash = '#/sources'; },
});

const NO_QUERY_EMPTY = {
  artName: 'search', title: '想读点什么？',
  desc: '试试「红楼梦」「pride and prejudice」，或者你书架里的作者名。',
};

export async function renderSearch({ view, query }) {
  ensureStyles();
  // 后台加载账号里的搜索历史（跨设备），失败就只用本地
  void loadHistoryRemote();
  const q = String(query.q || '').trim();
  let selected = parseSourceParam(query.s);

  const cleanups = [];
  const summary = h('p', { class: 'page-sub' });
  const progress = h('span', { class: 'stream-progress' });
  const retryBtn = h('button', { class: 'btn btn-ghost btn-sm', type: 'button', hidden: true }, icon('refresh', 14), '重新搜索');
  const metaRow = h('div', { class: 'search-meta', hidden: true }, progress, retryBtn);
  const results = h('div', { class: 'results' });
  const note = h('p', { class: 'stream-note', hidden: true });
  const pickerHost = h('div', { class: 'filter-row' });

  let token = 0;         // 请求序号：切词 / 切书源 / 离开页面都会 ++
  let stream = null;     // 当前 SSE 连接
  let broken = false;    // 本页 SSE 已判定不可用，后续搜索直接走普通接口
  let slots = new Map(); // key -> { el, name, loaded, group }
  let expected = 0; let returned = 0; let itemCount = 0; // 预计源数 / 已返回源数 / 累计条数

  const syncMeta = () => { metaRow.hidden = progress.hidden && retryBtn.hidden; };
  const paintProgress = (text, done = false) => {
    progress.hidden = !text;
    if (text) { progress.textContent = text; progress.classList.toggle('is-done', done); }
    syncMeta();
  };
  const setRetry = (on) => { retryBtn.hidden = !on; syncMeta(); };
  const closeStream = () => { if (stream) { stream.close(); stream = null; } };

  // 失败的书源聚合成一个面板，避免十几个错误行刷屏
  const failures = new Map();
  const failPanel = h('div', { class: 'fail-panel', hidden: true });

  const renderFailPanel = () => {
    if (failures.size === 0) {
      failPanel.hidden = true;
      failPanel.replaceChildren();
      return;
    }
    const rows = [...failures.entries()].map(([key, entry]) => h('div', { class: 'fail-row' },
      h('span', { class: 'fail-name', text: entry.group.sourceName || key }),
      h('span', { class: 'fail-msg', text: entry.group.error || '没有返回结果' }),
      h('button', {
        class: 'btn btn-ghost btn-sm',
        type: 'button',
        onClick: () => retryGroup(entry.group, entry.slot),
      }, icon('refresh', 14), '重试'),
    ));
    failPanel.hidden = false;
    failPanel.replaceChildren(
      h('div', { class: 'fail-head' },
        icon('alert', 16),
        h('span', { class: 'fail-title', text: `${failures.size} 个书源没有返回结果` }),
        h('span', { class: 'fail-hint', text: '结果里只显示成功的书源；点重试可单独再查一次' })),
      h('div', { class: 'fail-list' }, ...rows),
    );
    results.append(failPanel);
  };

  const makeSlot = (source) => {
    const name = source.name || source.id || NO_TITLE;
    const el = h('div', { class: 'group-slot' }, sourceRow(name));
    slots.set(source.id || name, { el, name, loaded: false, group: null });
    return el;
  };

  const fillSlot = (group) => {
    const key = group.sourceId || group.sourceName || NO_TITLE;
    let slot = slots.get(key);
    if (!slot) {
      // 服务端返回了没预渲染的源（例如源列表还没拉到）：补一个槽位
      slot = { el: h('div', { class: 'group-slot' }), name: group.sourceName || key, loaded: false, group: null };
      slots.set(key, slot);
      results.append(slot.el);
    }
    slot.loaded = true;
    slot.group = group;
    const key2 = slot.name || key;
    if (group.error) {
      failures.set(key2, { group, slot });
      slot.el.replaceChildren(failStub(slot.name, group.error));
      renderFailPanel();
      return;
    }
    failures.delete(key2);
    slot.el.replaceChildren(groupBlock(group, { onRetry: () => retryGroup(group, slot) }));
    renderFailPanel();
  };

  // 单源重试：只重跑这一个书源，避免整页重来
  const retryGroup = async (group, slot) => {
    const mine = token;
    slot.el.replaceChildren(sourceRow(group.sourceName || NO_TITLE, '重试中…'));
    try {
      const data = await api.search(q, [group.sourceId]);
      if (mine !== token) return;
      const fresh = (data?.groups || [])[0];
      if (fresh) { group.items = fresh.items || []; group.error = fresh.error || null; }
      else group.error = '该书源没有返回结果';
    } catch (error) {
      if (mine !== token) return;
      group.error = error?.message || '重试失败';
    }
    if (group.error) {
      failures.set(slot.name, { group, slot });
      slot.el.replaceChildren(failStub(slot.name, group.error));
    } else {
      failures.delete(slot.name);
      slot.el.replaceChildren(groupBlock(group, { onRetry: () => retryGroup(group, slot) }));
    }
    renderFailPanel();
  };

  // done 之后仍空的槽位：换成「未返回 / 失败」小字
  const settlePending = (text, error = false) => {
    for (const slot of slots.values()) {
      if (slot.loaded) continue;
      slot.loaded = true;
      const group = { sourceId: null, sourceName: slot.name, items: [], error: text };
      slot.group = group;
      failures.set(slot.name, { group, slot });
      slot.el.replaceChildren(failStub(slot.name, error ? '连接中断或超时' : text));
    }
    renderFailPanel();
  };

  // 普通搜索（降级路径）：与改造前的行为一致
  const plainSearch = async (mine, { degraded = false } = {}) => {
    closeStream();
    try {
      const data = await api.search(q, selected);
      if (mine !== token) return;
      const groups = data?.groups || [];
      slots = new Map(); // 结果以本次为准，重建槽位表
      returned = itemCount = 0;
      if (!groups.length) {
        summary.textContent = '';
        paintProgress('');
        results.replaceChildren(sourcesEmpty());
        return;
      }
      results.replaceChildren();
      for (const group of groups) {
        returned += 1;
        itemCount += group.items?.length || 0;
        fillSlot(group);
      }
      const took = Number.isFinite(Number(data?.tookMs)) ? ` · 用时 ${Number(data.tookMs)}ms` : '';
      summary.textContent = `在 ${groups.length} 个书源中搜索「${q}」 · ${itemCount} 个结果${took}`;
      paintProgress(`已返回 ${returned}/${groups.length} 个源`, true);
      setRetry(true);
      note.hidden = !degraded;
      if (degraded) note.textContent = '已切换为普通搜索';
      pushHistory(q);
    } catch (error) {
      if (mine !== token) return;
      summary.textContent = '';
      paintProgress('');
      setRetry(true);
      results.replaceChildren(errorState({
        title: '搜索失败',
        message: error?.message || '请稍后重试',
        onRetry: () => runSearch(),
      }));
    }
  };

  // 流式搜索：每来一个 group 就替换对应占位条
  const startStream = (mine) => {
    let gotGroup = false;
    let settled = false;
    stream = api.searchStream(q, selected, {
      onStart: (payload) => {
        if (mine !== token) return;
        const total = Number(payload?.totalSources);
        if (Number.isFinite(total) && total > 0) {
          expected = total;
          paintProgress(`已返回 ${returned}/${expected} 个源`);
        }
      },
      onGroup: (group) => {
        if (mine !== token || settled) return;
        gotGroup = true;
        returned += 1;
        itemCount += group.items?.length || 0;
        fillSlot(group);
        paintProgress(returned >= expected ? `共 ${expected} 个书源` : `已返回 ${returned}/${expected} 个源`);
      },
      onDone: (payload) => {
        if (mine !== token || settled) return;
        settled = true;
        const total = Number(payload?.sources);
        if (Number.isFinite(total) && total > 0) expected = total;
        settlePending('该书源没有返回结果');
        const took = Number.isFinite(Number(payload?.tookMs)) ? ` · 用时 ${Number(payload.tookMs)}ms` : '';
        summary.textContent = `在 ${expected} 个书源中搜索「${q}」 · ${itemCount} 个结果${took}`;
        paintProgress(`已返回 ${returned}/${expected} 个源`, true);
        setRetry(true);
        pushHistory(q);
      },
      onError: (error) => {
        if (mine !== token || settled) return;
        if (!gotGroup) {
          // 一个源都没回来（404 / 类型不对 / 被拒）→ 自动降级为普通搜索
          settled = true;
          broken = true;
          closeStream();
          plainSearch(mine, { degraded: true });
          return;
        }
        // 已经拿到部分结果：保留，把没回来的标失败，让用户重搜
        settled = true;
        closeStream();
        settlePending(error?.message || '连接中断', true);
        summary.textContent = `在 ${returned} 个书源中搜索「${q}」 · 连接中断`;
        paintProgress(`已返回 ${returned}/${expected} 个源`);
        setRetry(true);
      },
    });
  };

  const runSearch = async () => {
    const mine = ++token;
    closeStream();
    note.hidden = true;
    setRetry(false);
    slots = new Map(); failures.clear(); failPanel.hidden = true; failPanel.replaceChildren();
    expected = returned = itemCount = 0;

    if (!q) {
      summary.textContent = '输入书名或作者，一次搜完所有书源';
      paintProgress('');
      results.replaceChildren(emptyState(NO_QUERY_EMPTY));
      return;
    }

    summary.textContent = `搜索「${q}」…`;
    results.replaceChildren(skeleton({ variant: 'grid', count: 6 }));
    await loadSources();
    if (mine !== token) return;

    const enabled = enabledSources();
    const active = selected?.length ? enabled.filter((source) => selected.includes(source.id)) : enabled;
    expected = active.length;
    if (!active.length) {
      summary.textContent = '';
      paintProgress('');
      results.replaceChildren(sourcesEmpty());
      return;
    }

    // 立刻按源数量铺占位条，再等流式结果逐个填
    results.replaceChildren(...active.map(makeSlot));
    paintProgress(`已返回 0/${expected} 个源`);
    if (broken) {
      await plainSearch(mine, { degraded: true });
      return;
    }
    startStream(mine);
  };

  const buildPicker = () => {
    const picker = multiSelect({
      options: enabledSources().map((source) => ({ value: source.id, label: source.name || source.id })),
      values: selected,
      onChange: (values) => {
        selected = values;
        const params = new URLSearchParams({ q });
        if (values?.length) params.set('s', values.join(','));
        history.replaceState(null, '', `#/search?${params.toString()}`);
        runSearch(); // 换筛选：旧连接由 runSearch 关闭，序号保证不串台
      },
    });
    pickerHost.replaceChildren(h('span', { class: 'filter-label', text: '书源' }), picker);
  };

  // 回车 / 点搜索按钮 / 点历史词 → 走 hash 路由，整页按新词重建
  const goSearch = (text) => {
    const params = new URLSearchParams({ q: text });
    if (selected?.length) params.set('s', selected.join(','));
    navigate(`#/search?${params.toString()}`);
  };

  const { box } = searchForm(q, { onSearch: goSearch, cleanups });
  retryBtn.addEventListener('click', () => runSearch());

  view.append(
    h('div', { class: 'page-head' }, h('h1', { class: 'page-title', text: '搜索' }), summary),
    box, metaRow, pickerHost, results, note);

  loadSources().then(buildPicker);
  runSearch();

  return {
    destroy: () => {
      token += 1; // 让所有在飞的回调失效
      closeStream();
      cleanups.forEach((fn) => { try { fn(); } catch { /* 忽略清理异常 */ } });
    },
  };
}
