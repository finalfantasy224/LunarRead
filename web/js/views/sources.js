// web/js/views/sources.js —— 书源管理：启用开关、测试、导入、订阅、查看原始 JSON
import * as api from '../api.js';
import { state } from '../app.js';
import { h, icon, modal, tabs, switchEl, skeleton, emptyState, errorState, confirmDialog, toast, sectionHead } from '../ui.js';

const KIND_LABEL = { builtin: '内置', legado: 'legado', opds: 'OPDS' };
const LANG_LABEL = { zh: '中文', en: '英文', multi: '多语言' };
// 订阅区样式独立成 subscriptions.css；本轮不改 index.html，首次进书源页时按需注入
const SUB_CSS = new URL('../../css/subscriptions.css', import.meta.url).href;

function ensureStyles() {
  if (document.querySelector('link[data-lr-subs]')) return;
  document.head.append(h('link', { rel: 'stylesheet', href: SUB_CSS, dataset: { lrSubs: '1' } }));
}

const kindBadge = (kind) => h('span', { class: `badge badge-kind badge-${kind || 'legado'}`, text: KIND_LABEL[kind] || kind || '未知' });

// 按钮忙碌态：切换文案与可选转圈图标，结束后原样还原
function setBusy(btn, iconName, idle, busyText, on, spin = false) {
  btn.disabled = on;
  btn.classList.toggle('is-spin', on && spin);
  btn.replaceChildren(icon(iconName, 16), h('span', { text: on ? busyText : idle }));
}
/* ==================== 订阅接口与订阅区工具 ==================== */
// 契约：GET/POST /api/subscriptions、POST /:id/refresh、POST /:id/test、PATCH/DELETE /:id。
// 后端未就绪时这些路径回 404 → 整块订阅区隐藏，不刷错误。
const SUB = '/api/subscriptions';
const enc = encodeURIComponent;
const subApi = {
  list: () => api.get(SUB, { silent: true }),
  create: (payload) => api.post(SUB, payload),
  refresh: (id) => api.post(`${SUB}/${enc(id)}/refresh`),
  patch: (id, changes) => api.patch(`${SUB}/${enc(id)}`, changes),
  remove: (id) => api.del(`${SUB}/${enc(id)}`),
  // 契约只定义了保存后的 POST /:id/test；未保存地址没有 id，用同前缀 /test 探测
  probe: (payload) => api.post(`${SUB}/test`, payload, { silent: true }),
};
const isMissing = (error) => error?.status === 404 || error?.status === 405;
const hostOf = (url) => {
  try { return new URL(url).host; } catch { return String(url || '').replace(/^https?:\/\//i, '').split('/')[0] || '未知地址'; }
};
// 相对时间：刚刚 / 12 分钟前 / 3 小时前 / 昨天 / 5 天前 / 具体日期
function relTime(value) {
  const time = Date.parse(value || '');
  if (!Number.isFinite(time)) return '尚未检查';
  const mins = Math.max(0, Math.floor((Date.now() - time) / 60000));
  if (mins < 1) return '刚刚';
  if (mins < 60) return `${mins} 分钟前`;
  if (mins < 1440) return `${Math.floor(mins / 60)} 小时前`;
  const days = Math.floor(mins / 1440);
  return days === 1 ? '昨天' : days < 30 ? `${days} 天前` : new Date(time).toLocaleDateString('zh-CN');
}

function statusOf(item) {
  const status = String(item?.lastStatus || '').toLowerCase();
  if (!item?.lastCheck && !status) return { kind: 'never', text: '从未检查', cls: 'badge-muted' };
  const bad = ['error', 'fail', 'failed'].includes(status) || (item.lastError && !['ok', 'success'].includes(status));
  return bad ? { kind: 'fail', text: '失败', cls: 'badge-danger' } : { kind: 'ok', text: '正常', cls: 'badge-ok' };
}

// 结果块：成功 N 个 · 失败 M 条；失败用原生 details 折叠逐条原因
function importResult(imported, failed) {
  const box = h('div', { class: 'sub-result' }, h('div', { class: 'sub-result-head' },
      h('span', { class: 'sub-result-ok', text: `成功 ${imported.length} 个` }),
      h('span', { class: 'sub-result-sep', text: '·' }),
      h('span', { class: failed.length ? 'sub-result-fail' : 'sub-result-dim', text: `失败 ${failed.length} 条` })));
  if (!failed.length) return box;
  box.append(h('details', { class: 'sub-result-details' },
    h('summary', { class: 'sub-result-more', text: `展开失败原因（${failed.length}）` }),
    ...failed.map((item) => h('p', { class: 'sub-result-line', text: `${item.name || item.id || '未知'} · ${item.error || '导入失败'}` }))));
  return box;
}
/* ==================== 导入弹窗 ==================== */
function openImport({ onDone }) {
  let kind = 'legado';
  const errorBox = h('p', { class: 'form-error', hidden: true, role: 'alert' });
  const resultBox = h('div', { class: 'import-result' });
  const showError = (message) => { errorBox.textContent = message || ''; errorBox.hidden = !message; };
  const legadoArea = h('textarea', {
    class: 'textarea', rows: '9', spellcheck: 'false',
    placeholder: '粘贴 legado 书源 JSON（支持数组或单个对象）\n\n例如：\n{"bookSourceName":"某某书源","bookSourceUrl":"https://…","searchUrl":"…"}',
  });
  const legadoPane = h('div', { class: 'import-pane' }, legadoArea,
    h('p', { class: 'hint', text: '支持阅读 3.0 书源的核心规则；一次最多导入 200 个。' }));
  const opdsUrl = h('input', { class: 'input', type: 'url', placeholder: 'https://example.com/opds', autocomplete: 'off' });
  const opdsName = h('input', { class: 'input', type: 'text', placeholder: '给这个书源起个名字（可选）', maxlength: '60' });
  const opdsPane = h('div', { class: 'import-pane', hidden: true },
    h('div', { class: 'field' }, h('label', { class: 'label', text: 'OPDS 地址' }), opdsUrl),
    h('div', { class: 'field' }, h('label', { class: 'label', text: '名称' }), opdsName));
  const paneTabs = tabs({
    items: [{ value: 'legado', label: 'Legado JSON' }, { value: 'opds', label: 'OPDS 地址' }],
    onChange: (value) => {
      kind = value;
      legadoPane.hidden = value !== 'legado';
      opdsPane.hidden = value !== 'opds';
      showError('');
    },
  });
  const submitBtn = h('button', { class: 'btn btn-primary', type: 'button' }, icon('upload', 16), h('span', { text: '开始导入' }));
  submitBtn.addEventListener('click', async () => {
    showError('');
    let body;
    if (kind === 'legado') {
      const text = legadoArea.value.trim();
      if (!text) return showError('请先粘贴书源 JSON');
      try {
        body = JSON.parse(text);
      } catch { return showError('JSON 解析失败，请检查引号与括号是否配对'); }
      if (!body || (typeof body !== 'object' && !Array.isArray(body))) return showError('书源内容格式不正确');
    } else if (!/^https?:\/\//i.test(opdsUrl.value.trim())) {
      return showError('OPDS 地址需要以 http:// 或 https:// 开头');
    }
    setBusy(submitBtn, 'upload', '开始导入', '导入中…', true);
    try {
      // 契约是 {kind,payload}，当前后端对 opds 读顶层 url/name：两个都带上
      const opds = { url: opdsUrl.value.trim(), name: opdsName.value.trim() };
      const data = kind === 'legado'
        ? await api.importSources('legado', body)
        : await api.importSources('opds', opds, opds);
      const imported = data?.imported || [];
      const failed = data?.failed || [];
      resultBox.replaceChildren(importResult(imported, failed));
      if (imported.length) {
        toast(`成功导入 ${imported.length} 个书源${failed.length ? `，${failed.length} 个失败` : ''}`, { type: 'ok' });
        legadoArea.value = '';
        onDone?.();
      }
      if (failed.length && !imported.length) showError('全部导入失败，请在下方展开原因');
    } catch (error) {
      showError(error?.message || '导入失败');
    } finally {
      setBusy(submitBtn, 'upload', '开始导入', '导入中…', false);
    }
  });
  const body = h('div', { class: 'import-body' }, paneTabs, legadoPane, opdsPane, errorBox,
    h('div', { class: 'import-actions' }, submitBtn), resultBox);
  return modal({ title: '导入书源', body, actions: [{ label: '关闭', variant: 'ghost' }], size: 'lg' });
}
/* ==================== 订阅弹窗 ==================== */
function openSubscribe({ onDone }) {
  const resultBox = h('div', { class: 'sub-result-box' });
  const note = h('p', { class: 'sub-note', hidden: true, role: 'status' });
  const urlInput = h('input', { class: 'input', type: 'url', inputmode: 'url', autocomplete: 'off', placeholder: 'https://example.com/lunarread-sources.json' });
  const nameInput = h('input', { class: 'input', type: 'text', maxlength: '60', placeholder: '留空则由内容里的名称或域名兜底' });
  const autoSwitch = switchEl({ checked: true, label: '自动更新' });
  const testBtn = h('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, icon('refresh', 16), h('span', { text: '先测试' }));
  const submitBtn = h('button', { class: 'btn btn-primary', type: 'button' }, icon('cloud', 16), h('span', { text: '添加订阅' }));
  // 一条提示行复用于校验错误与测试结果，state: '' | ok | warn | fail
  const say = (message, state = '') => {
    note.hidden = !message;
    note.className = `sub-note${state ? ` is-${state}` : ''}`;
    note.textContent = message || '';
  };
  // 地址统一按 https:// 校验；不合法时返回 null，原因已写进提示行
  const takeUrl = () => {
    const url = urlInput.value.trim();
    const ok = /^https:\/\/\S+/i.test(url);
    say(ok ? '' : url ? '订阅地址需要以 https:// 开头' : '请填写订阅地址');
    return ok ? url : null;
  };
  // 「先测试」和「添加订阅」共用取地址、忙碌态与提示；mode: 'test' | 'create'
  const run = async (mode) => {
    const url = takeUrl();
    if (!url) return;
    const isTest = mode === 'test';
    const btn = isTest ? testBtn : submitBtn;
    const [iconName, idle, busyText] = isTest ? ['refresh', '先测试', '测试中…'] : ['cloud', '添加订阅', '添加中…'];
    setBusy(btn, iconName, idle, busyText, true, isTest);
    if (isTest) say('正在测试地址…');
    try {
      if (isTest) {
        const data = await subApi.probe({ url });
        if (data?.ok === false) return say(`测试失败：${data.error || '地址里没有解析到书源'}`, 'fail');
        const names = (data?.sample || []).map((item) => item?.name).filter(Boolean).slice(0, 3);
        const parts = [`格式=${data?.format || '未知'}`, `共 ${Number(data?.count) || 0} 个书源`];
        if (names.length) parts.push(`示例：${names.join('、')}`);
        say(`测试通过 · ${parts.join('、')}`, 'ok');
        return;
      }
      const data = await subApi.create({
        url,
        name: nameInput.value.trim() || undefined,
        autoUpdate: autoSwitch.getAttribute('aria-checked') === 'true',
      });
      const imported = data?.imported || [], failed = data?.failed || [];
      resultBox.replaceChildren(importResult(imported, failed));
      if (!imported.length) {
        const reason = failed.length ? '全部书源导入失败，请在下方展开原因' : data?.error ? `订阅已保存，但同步失败：${data.error}` : '订阅已保存，但内容里没有可用书源';
        say(reason, failed.length || data?.error ? 'fail' : 'warn');
        return;
      }
      toast(`已添加订阅，导入 ${imported.length} 个书源${failed.length ? `、${failed.length} 条失败` : ''}`, { type: 'ok' });
      urlInput.value = '';
      nameInput.value = '';
      onDone?.();
    } catch (error) {
      // 后端还没有未保存地址的测试入口：说明情况，不偷偷创建订阅
      if (isTest && isMissing(error)) say('后端暂不支持测试未保存的地址，可以先添加订阅再验证', 'warn');
      else say(`${isTest ? '测试失败：' : ''}${error?.message || '未知错误'}`, 'fail');
    } finally {
      setBusy(btn, iconName, idle, busyText, false);
    }
  };
  testBtn.addEventListener('click', () => run('test'));
  submitBtn.addEventListener('click', () => run('create'));
  const body = h('div', { class: 'import-body' },
    h('div', { class: 'field' }, h('label', { class: 'label', text: '订阅地址' }), urlInput,
      h('p', { class: 'hint', text: '地址里放一整套书源配置，支持明文 JSON 或 base58 编码。' })),
    h('div', { class: 'field' }, h('label', { class: 'label', text: '名称（可选）' }), nameInput),
    h('div', { class: 'sub-switch-row' },
      h('div', { class: 'sub-switch-text' }, h('span', { class: 'label', text: '自动更新' }),
        h('p', { class: 'hint', text: '每 6 小时自动检查一次' })),
      autoSwitch),
    h('div', { class: 'sub-toolbar' }, testBtn),
    note,
    h('div', { class: 'import-actions' }, submitBtn),
    resultBox);
  return modal({ title: '订阅书源', body, actions: [{ label: '关闭', variant: 'ghost' }], size: 'lg' });
}
/* ==================== 订阅行 ==================== */
function subscriptionRow(item, { onChanged }) {
  const count = Number(item.sourceCount ?? item.importedCount) || 0;
  const label = item.name || '未命名订阅';
  const status = statusOf(item);
  const updateBtn = h('button', { class: 'btn btn-sm sub-act', type: 'button' }, icon('refresh', 16), h('span', { text: '更新' }));
  updateBtn.addEventListener('click', async () => {
    setBusy(updateBtn, 'refresh', '更新', '更新中…', true, true);
    try {
      const data = await subApi.refresh(item.id);
      const imported = (data?.imported || []).length;
      const failed = (data?.failed || []).length;
      toast(`${label} 更新完成：成功 ${imported} 个、失败 ${failed} 条`, { type: failed ? 'error' : 'ok' });
      onChanged?.();
    } catch { /* api 已提示 */ } finally {
      if (updateBtn.isConnected) setBusy(updateBtn, 'refresh', '更新', '更新中…', false);
    }
  });
  const autoSwitch = switchEl({
    checked: item.autoUpdate !== false,
    label: `${label} 自动更新`,
    onChange: async (next) => {
      autoSwitch.setAttribute('disabled', '');
      try {
        const data = await subApi.patch(item.id, { autoUpdate: next });
        item.autoUpdate = data?.subscription?.autoUpdate ?? next;
        toast(next ? '已开启自动更新' : '已关闭自动更新', { type: 'ok' });
      } catch {
        // 回滚到服务端状态，失败原因 api 已 toast
        autoSwitch.setAttribute('aria-checked', item.autoUpdate !== false ? 'true' : 'false');
      } finally {
        autoSwitch.removeAttribute('disabled');
      }
    },
  });
  const delBtn = h('button', { class: 'icon-btn is-danger sub-act', type: 'button', title: '删除订阅', 'aria-label': '删除订阅' }, icon('trash', 16));
  delBtn.addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: '删除订阅',
      message: count
        ? `删除订阅「${label}」会同时删除它导入的 ${count} 个书源，确定继续？`
        : `删除订阅「${label}」后不再自动更新，确定继续？`,
      okText: '删除', danger: true,
    });
    if (!ok) return;
    try {
      await subApi.remove(item.id);
      toast('订阅已删除', { type: 'ok' });
      onChanged?.();
    } catch { /* api 已提示 */ }
  });
  return h('div', { class: `sub-row is-${status.kind}` },
    h('div', { class: 'sub-main' },
      h('div', { class: 'sub-title' },
        h('span', { class: 'sub-name', text: label }),
        h('span', { class: `badge ${status.cls}`, text: status.text })),
      h('div', { class: 'sub-meta', text: `${hostOf(item.url)} · ${count} 个书源 · 上次检查：${relTime(item.lastCheck)}` }),
      ...(status.kind === 'fail' && item.lastError ? [h('p', { class: 'sub-error', text: item.lastError })] : [])),
    h('div', { class: 'sub-actions' }, updateBtn, autoSwitch, delBtn));
}
/* ==================== 书源行 ==================== */
/** 健康度：最近耗时 + 成功率，慢/不稳的源单独标记 */
function healthChip(health) {
  if (!health || (health.okCount === 0 && health.failCount === 0)) return null;
  const total = health.okCount + health.failCount;
  const rate = health.successRate == null ? null : Math.round(health.successRate * 100);
  const ms = Number(health.lastMs);
  const slow = Number.isFinite(ms) && ms > 5000;
  const flaky = rate != null && total >= 3 && rate < 70;
  const parts = [];
  if (Number.isFinite(ms)) parts.push(ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`);
  if (rate != null) parts.push(`成功率 ${rate}%`);
  return h('div', {
    class: `src-health${slow ? ' is-slow' : ''}${flaky ? ' is-flaky' : ''}`,
    title: health.lastError ? `最近错误：${health.lastError}` : '最近一次搜索结果',
  },
    h('span', { class: 'src-health-text', text: `最近 ${parts.join(' · ') || '无数据'}` }),
    slow ? h('span', { class: 'badge badge-warn', text: '慢' }) : null,
    flaky ? h('span', { class: 'badge badge-danger', text: '不稳' }) : null,
    health.lastError ? h('span', { class: 'src-health-err', text: health.lastError }) : null,
  );
}

function sourceRow(source, { onChanged }) {
  const result = h('div', { class: 'src-result' });
  const enabledSwitch = switchEl({
    checked: !!source.enabled,
    label: `${source.name} 启用`,
    onChange: async (next) => {
      try {
        await api.updateSource(source.id, { enabled: next });
        source.enabled = next;
        toast(next ? `已启用 ${source.name}` : `已停用 ${source.name}`, { type: 'ok' });
      } catch {
        enabledSwitch.setAttribute('aria-checked', source.enabled ? 'true' : 'false');
      }
    },
  });
  const testBtn = h('button', { class: 'icon-btn', type: 'button', title: '测试书源', 'aria-label': '测试书源' }, icon('refresh', 16));
  testBtn.addEventListener('click', async () => {
    testBtn.disabled = true; testBtn.classList.add('is-spin');
    result.replaceChildren(h('span', { class: 'src-result-pending', text: '正在测试…' }));
    try {
      const data = await api.testSource(source.id);
      const ok = !!data?.ok;
      result.replaceChildren(h('span', { class: ok ? 'src-result-ok' : 'src-result-fail', text: (ok ? '测试通过：' : '测试失败：') + (data?.message || '') }));
    } catch (error) {
      result.replaceChildren(h('span', { class: 'src-result-fail', text: `测试失败：${error?.message || '未知错误'}` }));
    } finally {
      testBtn.disabled = false; testBtn.classList.remove('is-spin');
    }
  });
  const rawBtn = h('button', { class: 'icon-btn', type: 'button', title: '查看原始 JSON', 'aria-label': '查看原始 JSON' }, icon('list', 16));
  rawBtn.addEventListener('click', async () => {
    try {
      const data = await api.sourceRaw(source.id);
      modal({
        title: `${source.name} · 原始 JSON`, size: 'lg',
        body: h('pre', { class: 'code-block', text: JSON.stringify(data, null, 2) }),
        actions: [{ label: '关闭', variant: 'ghost' }],
      });
    } catch (error) {
      toast(error?.message || '无法读取原始书源', { type: 'error' });
    }
  });
  const delBtn = source.builtin ? null : h('button', { class: 'icon-btn is-danger', type: 'button', title: '删除书源', 'aria-label': '删除书源' }, icon('trash', 16));
  if (delBtn) {
    delBtn.addEventListener('click', async () => {
      const ok = await confirmDialog({
        title: '删除书源',
        message: `删除「${source.name}」后，来自该书的书架条目也会失效，确定继续？`,
        okText: '删除', danger: true,
      });
      if (!ok) return;
      try {
        await api.deleteSource(source.id);
        toast('书源已删除', { type: 'ok' });
        onChanged?.();
      } catch { /* api 已提示 */ }
    });
  }
  const meta = [LANG_LABEL[source.lang] || source.lang, ...(source.capabilities || []).map((cap) => cap),
    Number.isFinite(Number(source.bookCount)) ? `${source.bookCount} 本` : null].filter(Boolean);
  return h('div', { class: `src-row${source.enabled ? '' : ' is-off'}` },
    h('div', { class: 'src-main' },
      h('div', { class: 'src-title' },
        h('span', { class: 'src-name', text: source.name || source.id }),
        kindBadge(source.kind),
        // 订阅导入的书源带小徽章，与手动导入的「自建」区分
        ...(source.subscriptionId ? [h('span', { class: 'badge badge-sub', text: '订阅' })] : []),
        ...(source.builtin || source.subscriptionId ? [] : [h('span', { class: 'badge badge-muted', text: '自建' })]),
      ),
      h('div', { class: 'src-meta', text: meta.join(' · ') || '暂无说明' }),
      h('div', { class: 'src-note', text: source.note || '' }),
      healthChip(source.health),
      result,
    ),
    h('div', { class: 'src-actions' }, enabledSwitch, testBtn, rawBtn, delBtn),
  );
}
/* ==================== 页面 ==================== */
export async function renderSources({ view }) {
  ensureStyles();
  const list = h('div', { class: 'src-list' });
  const summary = h('span', { class: 'page-sub' });
  const subHost = h('div', { class: 'subs-host', hidden: true });
  const importBtn = h('button', { class: 'btn btn-primary btn-sm', type: 'button' }, icon('plus', 16), '导入书源');
  const subBtn = h('button', { class: 'btn btn-ghost btn-sm', type: 'button', hidden: true }, icon('cloud', 16), '订阅书源');
  view.append(
    h('div', { class: 'page-head' },
      h('div', { class: 'page-head-main' }, h('h1', { class: 'page-title', text: '书源' }), summary),
      h('div', { class: 'sub-head-actions' }, importBtn, subBtn)),
    subHost, list,
  );
  const load = async () => {
    list.replaceChildren(skeleton({ variant: 'list', count: 5 }));
    try {
      const data = await api.listSources();
      const items = data?.items || [];
      state.sources = items;
      const enabled = items.filter((item) => item.enabled).length;
      summary.textContent = `共 ${items.length} 个书源 · ${enabled} 个已启用`;
      if (!items.length) {
        list.replaceChildren(emptyState({
          artName: 'moon', title: '还没有书源',
          desc: '导入一个 legado 书源，或添加 OPDS 目录后就能搜索了。',
          actionLabel: '导入书源', onAction: () => openImport({ onDone: load }),
        }));
        return;
      }
      list.replaceChildren(...items.map((source) => sourceRow(source, { onChanged: load })));
    } catch (error) {
      summary.textContent = '';
      list.replaceChildren(errorState({ title: '书源列表加载失败', message: error?.message || '请稍后重试', onRetry: load }));
    }
  };
  // 订阅区：有订阅才显示；接口 404（后端未就绪）时整块隐藏，不报错
  const loadSubs = async () => {
    try {
      const data = await subApi.list();
      const items = data?.items || [];
      subBtn.hidden = false;
      subHost.hidden = !items.length;
      subHost.replaceChildren(...(items.length ? [h('section', { class: 'subs' },
        sectionHead('订阅', h('span', { class: 'section-hint', text: `共 ${items.length} 个` })),
        h('div', { class: 'subs-list' }, ...items.map((item) => subscriptionRow(item, { onChanged: () => { loadSubs(); load(); } }))))] : []));
    } catch (error) {
      if (isMissing(error)) {
        subHost.hidden = subBtn.hidden = true;
        subHost.replaceChildren();
        return;
      }
      subHost.hidden = subBtn.hidden = false;
      subHost.replaceChildren(h('div', { class: 'inline-error' }, icon('alert', 16),
        h('span', { class: 'inline-error-text', text: error?.message || '订阅列表加载失败' }),
        h('button', { class: 'link-btn', type: 'button', onClick: () => loadSubs() }, icon('refresh', 14), '重试')));
    }
  };
  importBtn.addEventListener('click', () => openImport({ onDone: load }));
  subBtn.addEventListener('click', () => openSubscribe({ onDone: () => { loadSubs(); load(); } }));
  await Promise.all([load(), loadSubs()]);
  return {};
}
