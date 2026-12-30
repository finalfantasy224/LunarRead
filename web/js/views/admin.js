// web/js/views/admin.js —— 管理后台：站点设置 / 用户管理 / 备份与数据
// 三个 Tab 共用一次 /api/admin/overview；写操作成功后就地刷新，不整页跳转。
import * as api from '../api.js';
import { state, applySite } from '../app.js';
import { h, icon, toast, modal, confirmDialog, tabs, switchEl, skeleton, emptyState, errorState, formatBytes } from '../ui.js';

/* ==================== 工具 ==================== */

// admin.css 只在进入后台时注入：index.html 不用改，普通读者也不会下载它
function ensureStyles() {
  if (document.head.querySelector('link[data-admin-css]')) return;
  document.head.append(h('link', { rel: 'stylesheet', href: 'css/admin.css', 'data-admin-css': '' }));
}

const pad2 = (n) => String(n).padStart(2, '0');
// 紧凑时间：2026-12-30 10:45（后端给 ISO 字符串）
function fmtTime(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value).slice(0, 16);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function exportName() {
  const date = new Date();
  return `lunarread-backup-${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}.json`;
}

const kv = (key, value) => h('div', { class: 'kv' },
  h('span', { class: 'kv-key', text: key }), h('span', { class: 'kv-val', text: value }));

const formRow = (label, control, hintText = '') => h('div', { class: 'form-row admin-form-row' },
  h('span', { class: 'form-label', text: label }), control,
  hintText ? h('span', { class: 'hint', text: hintText }) : null);

function panel(title, hint, children) {
  return h('section', { class: 'panel admin-panel' },
    h('h2', { class: 'panel-title', text: title }),
    hint ? h('p', { class: 'panel-hint', text: hint }) : null,
    h('div', { class: 'panel-body' }, ...children.filter(Boolean)));
}

/* ==================== 站点 Tab ==================== */

function siteTab(model) {
  const site = model.site || {};
  const nameInput = h('input', {
    class: 'input', type: 'text', maxlength: '40', value: site.siteName || '', 'aria-label': '站点名称', placeholder: '例如：月读 LunarRead',
  });
  const annInput = h('textarea', {
    class: 'input admin-textarea', rows: '4', maxlength: '500', 'aria-label': '首页公告',
    placeholder: '例如：本周书源维护，搜索可能变慢。留空则不显示公告。',
  });
  annInput.value = site.announcement || '';
  const ttlInput = h('input', {
    class: 'input admin-num', type: 'number', min: '0', max: '168', step: '1',
    value: String(Number(site.searchCacheTtlHours) || 0), 'aria-label': '搜索缓存时长（小时）',
  });

  const cacheDaysInput = h('input', {
    class: 'input admin-num', type: 'number', min: '0', max: '365', step: '1',
    value: String(Number(site.chapterCacheDays ?? 14)), 'aria-label': '章节缓存保留天数',
  });

  let allowRegistration = !!site.allowRegistration;
  const regSwitch = switchEl({ checked: allowRegistration, label: '开放注册', onChange: (next) => { allowRegistration = next; } });

  const saveBtn = h('button', { class: 'btn btn-primary', type: 'button' }, icon('check', 16), '保存站点设置');
  saveBtn.addEventListener('click', async () => {
    const siteName = nameInput.value.trim();
    if (!siteName) {
      toast('站点名不能为空', { type: 'error' });
      nameInput.focus();
      return;
    }
    const searchCacheTtlHours = Math.max(0, Math.min(168, Math.round(Number(ttlInput.value) || 0)));
    ttlInput.value = String(searchCacheTtlHours);
    const chapterCacheDays = Math.max(0, Math.min(365, Math.round(Number(cacheDaysInput.value) || 0)));
    cacheDaysInput.value = String(chapterCacheDays);
    const announcement = annInput.value.trim().slice(0, 500);
    saveBtn.disabled = true;
    saveBtn.replaceChildren(icon('check', 16), '保存中…');
    try {
      const data = await api.put('/api/admin/site', { siteName, announcement, allowRegistration, searchCacheTtlHours, chapterCacheDays }, { silent: true });
      model.site = data?.site || { siteName, announcement, allowRegistration, searchCacheTtlHours, chapterCacheDays };
      // 侧栏品牌名 / document.title / 公告横幅都读 state.site，这里就地刷新外壳
      applySite(model.site);
      toast('站点设置已保存', { type: 'ok' });
    } catch (error) {
      toast(error?.message || '保存失败', { type: 'error' });
    } finally {
      saveBtn.disabled = false;
      saveBtn.replaceChildren(icon('check', 16), '保存站点设置');
    }
  });

  return panel('站点设置', '站点名显示在侧栏与浏览器标题；公告会以横幅出现在所有页面顶部。', [
    formRow('站点名', nameInput),
    h('div', { class: 'field' },
      h('span', { class: 'label', text: '首页公告' }), annInput,
      h('span', { class: 'hint', text: '读者可在页面上关闭；公告内容改动后会重新出现。' })),
    formRow('开放注册', regSwitch, '关闭后只有已存在的账号可以登录。'),
    formRow('搜索缓存', ttlInput, '小时，0 表示不缓存；最多 168 小时。'),
    formRow('章节缓存', cacheDaysInput, '天，过期章节会被清理；0 表示不清理。每 6 小时检查一次。'),
    h('div', { class: 'form-actions' }, saveBtn),
  ]);
}

/* ==================== 用户 Tab ==================== */

const roleBadge = (role) => h('span', {
  class: `badge ${role === 'admin' ? 'badge-admin' : 'badge-muted'}`, text: role === 'admin' ? '管理员' : '读者',
});

// 新建用户：用户名 + 初始密码 + 角色
function openCreateUser({ onDone }) {
  const username = h('input', { class: 'input', type: 'text', maxlength: '32', autocomplete: 'off', placeholder: '用户名（3–32 位）', 'aria-label': '用户名' });
  const password = h('input', { class: 'input', type: 'password', autocomplete: 'new-password', placeholder: '初始密码（至少 6 位）', 'aria-label': '初始密码' });
  const error = h('p', { class: 'form-error', hidden: true, role: 'alert' });
  let role = 'user';
  const roleTabs = tabs({
    items: [{ value: 'user', label: '普通用户' }, { value: 'admin', label: '管理员' }],
    value: role,
    onChange: (value) => { role = value; },
  });
  const submit = h('button', { class: 'btn btn-primary', type: 'button' }, icon('plus', 16), '创建');
  submit.addEventListener('click', async () => {
    error.hidden = true;
    const name = username.value.trim();
    const problem = name.length < 3 ? '用户名至少 3 位' : (password.value.length < 6 ? '密码至少 6 位' : '');
    if (problem) {
      error.textContent = problem;
      error.hidden = false;
      return;
    }
    submit.disabled = true;
    try {
      await api.post('/api/admin/users', { username: name, password: password.value, role }, { silent: true });
      toast(`已创建用户 ${name}`, { type: 'ok' });
      box.close();
      onDone?.();
    } catch (err) {
      error.textContent = err?.message || '创建失败';
      error.hidden = false;
    } finally {
      submit.disabled = false;
    }
  });
  const box = modal({
    title: '新建用户',
    body: h('div', { class: 'stack' },
      h('div', { class: 'field' }, h('span', { class: 'label', text: '用户名' }), username),
      h('div', { class: 'field' }, h('span', { class: 'label', text: '密码' }), password),
      h('div', { class: 'field' }, h('span', { class: 'label', text: '角色' }), roleTabs),
      error),
    actions: [{ label: '取消', variant: 'ghost' }, { label: '创建', variant: 'primary', onClick: () => submit.click() }],
  });
  username.focus();
}

// 重置密码：两次输入，成功后后端会踢掉该用户的所有会话
function openResetPassword(user, { onDone }) {
  const pwd = h('input', { class: 'input', type: 'password', autocomplete: 'new-password', placeholder: '新密码（至少 6 位）', 'aria-label': '新密码' });
  const pwd2 = h('input', { class: 'input', type: 'password', autocomplete: 'new-password', placeholder: '再次输入新密码', 'aria-label': '确认新密码' });
  const error = h('p', { class: 'form-error', hidden: true, role: 'alert' });
  const submit = h('button', { class: 'btn btn-primary', type: 'button' }, '重置密码');
  submit.addEventListener('click', async () => {
    error.hidden = true;
    const problem = pwd.value.length < 6 ? '新密码至少 6 位' : (pwd.value !== pwd2.value ? '两次输入的密码不一致' : '');
    if (problem) {
      error.textContent = problem;
      error.hidden = false;
      return;
    }
    submit.disabled = true;
    try {
      await api.patch(`/api/admin/users/${user.id}`, { password: pwd.value }, { silent: true });
      toast(`已重置 ${user.username} 的密码`, { type: 'ok' });
      box.close();
      onDone?.();
    } catch (err) {
      error.textContent = err?.message || '重置失败';
      error.hidden = false;
    } finally {
      submit.disabled = false;
    }
  });
  const box = modal({
    title: `重置密码 · ${user.username}`,
    body: h('div', { class: 'stack' },
      h('p', { class: 'hint', text: '重置后该用户的所有登录会话会失效，需要用新密码重新登录。' }), pwd, pwd2, error),
    actions: [{ label: '取消', variant: 'ghost' }, { label: '重置密码', variant: 'primary', onClick: () => submit.click() }],
  });
  pwd.focus();
}

// 单行用户卡片：角色徽章 + 书架/阅读/创建时间 + 四个操作
function userRow(user, { reload }) {
  const isSelf = state.user?.id === user.id;
  const isAdmin = user.role === 'admin';
  const guard = (error, fallback) => toast(error?.message || fallback, { type: 'error' });

  const roleBtn = h('button', {
    class: 'btn btn-ghost btn-sm admin-act', type: 'button',
    title: isSelf && isAdmin ? '不能取消自己的管理员身份' : '', disabled: isSelf && isAdmin,
  }, icon('user', 15), isAdmin ? '设为普通用户' : '设为管理员');
  roleBtn.addEventListener('click', async () => {
    roleBtn.disabled = true;
    try {
      await api.patch(`/api/admin/users/${user.id}`, { role: isAdmin ? 'user' : 'admin' }, { silent: true });
      toast(`已把 ${user.username} 设为${isAdmin ? '普通用户' : '管理员'}`, { type: 'ok' });
      reload();
    } catch (error) {
      guard(error, '修改角色失败');
      roleBtn.disabled = false;
    }
  });

  const pwdBtn = h('button', { class: 'btn btn-ghost btn-sm admin-act', type: 'button' }, icon('refresh', 15), '重置密码');
  pwdBtn.addEventListener('click', () => openResetPassword(user, { onDone: reload }));

  const kickBtn = h('button', { class: 'btn btn-ghost btn-sm admin-act', type: 'button' }, icon('logout', 15), '强制下线');
  kickBtn.addEventListener('click', async () => {
    kickBtn.disabled = true;
    try {
      await api.post(`/api/admin/users/${user.id}/logout`, {}, { silent: true });
      toast(`已让 ${user.username} 下线`, { type: 'ok' });
    } catch (error) {
      guard(error, '操作失败');
    } finally {
      kickBtn.disabled = false;
    }
  });

  const delBtn = h('button', {
    class: 'btn btn-danger btn-sm admin-act', type: 'button', title: isSelf ? '不能删除自己' : '', disabled: isSelf,
  }, icon('trash', 15), '删除');
  delBtn.addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: '删除用户',
      message: `删除「${user.username}」会同时清除其书架、进度、自建书源与订阅，无法恢复。确定继续？`,
      okText: '删除',
      danger: true,
    });
    if (!ok) return;
    try {
      await api.del(`/api/admin/users/${user.id}`, { silent: true });
      toast('用户已删除', { type: 'ok' });
      reload();
    } catch (error) {
      guard(error, '删除失败');
    }
  });

  return h('div', { class: 'user-row' },
    h('span', { class: 'avatar', text: Array.from(user.username || '读')[0].toUpperCase() }),
    h('div', { class: 'user-main' },
      h('div', { class: 'user-top' },
        h('span', { class: 'user-name', text: user.username || '未命名' }), roleBadge(user.role),
        isSelf ? h('span', { class: 'badge badge-muted', text: '我' }) : null),
      h('div', { class: 'user-meta', text: `书架 ${Number(user.books) || 0} 本 · 最后阅读 ${fmtTime(user.lastReadAt)}` }),
      h('div', { class: 'user-meta', text: `创建于 ${fmtTime(user.createdAt)}` })),
    h('div', { class: 'user-acts' }, roleBtn, pwdBtn, kickBtn, delBtn));
}

function usersTab(model) {
  const list = h('div', { class: 'user-list' }, skeleton({ variant: 'list', count: 3 }));
  const summary = h('span', { class: 'hint' });
  const addBtn = h('button', { class: 'btn btn-primary btn-sm admin-act', type: 'button' }, icon('plus', 16), '新建用户');

  const reload = async () => {
    list.replaceChildren(skeleton({ variant: 'list', count: 3 }));
    try {
      const data = await api.get('/api/admin/users', { silent: true });
      const items = data?.items || [];
      model.users = items;
      summary.textContent = `共 ${items.length} 位用户`;
      list.replaceChildren(...(items.length
        ? items.map((item) => userRow(item, { reload }))
        : [emptyState({ title: '还没有用户', desc: '点右上角「新建用户」创建第一个账号。' })]));
    } catch (error) {
      summary.textContent = '';
      list.replaceChildren(errorState({ title: '用户列表加载失败', message: error?.message || '请稍后重试', onRetry: reload }));
    }
  };

  addBtn.addEventListener('click', () => openCreateUser({ onDone: reload }));
  reload();
  return h('div', { class: 'admin-pane' }, h('div', { class: 'admin-bar' }, summary, addBtn), list);
}
/* ==================== 备份与数据 Tab ==================== */

function dataTab(model) {
  const info = h('div', { class: 'kv-list' }, skeleton({ variant: 'lines' }));
  const note = h('p', { class: 'hint' });

  const load = async () => {
    try {
      const data = await api.get('/api/admin/overview', { silent: true });
      model.overview = data || null;
      const stats = data?.stats || {};
      const counts = data?.counts || {};
      info.replaceChildren(
        kv('数据目录', data?.dataDir || '—'),
        kv('缓存占用', formatBytes(stats.cachedBytes)),
        kv('书源', `${counts.sources ?? stats.sources ?? 0} 个`),
        kv('用户', `${counts.users ?? stats.users ?? 0} 位`),
        kv('订阅', `${counts.subscriptions ?? 0} 个`),
        kv('版本', data?.version || '—'));
    } catch (error) {
      info.replaceChildren(h('p', { class: 'form-error', text: error?.message || '读取失败' }));
    }
  };

  // 导出：<a download> 直接触发浏览器下载，链接同时留在页面上可复制
  const exportLink = h('a', { class: 'btn btn-primary admin-act', href: '/api/admin/export', download: exportName() },
    icon('download', 16), '导出备份');

  const fileInput = h('input', { type: 'file', accept: 'application/json,.json', hidden: true, 'aria-label': '选择备份文件' });
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files && fileInput.files[0];
    if (!file) return;
    note.textContent = '';
    let payload = null;
    try {
      payload = JSON.parse(await file.text());
    } catch {
      note.textContent = 'JSON 解析失败，请确认文件是月读导出的备份。';
      fileInput.value = '';
      return;
    }
    fileInput.value = '';
    if (!payload || payload.app !== 'lunarread') {
      note.textContent = '这不是月读的备份文件（缺少 app:"lunarread" 标记）。';
      return;
    }
    const subs = (payload.subscriptions || []).length;
    const sources = (payload.sources || []).length;
    const books = (payload.books || []).length;
    const ok = await confirmDialog({
      title: '导入备份',
      message: `备份包含 ${subs} 个订阅、${sources} 个书源、${books} 本书，导入后合并到当前账号（已存在的书跳过）。确定继续？`,
      okText: '开始导入',
    });
    if (!ok) return;
    try {
      const result = await api.post('/api/admin/import', { payload }, { silent: true });
      toast(`导入完成：书源 ${result?.sources || 0} 个、书籍 ${result?.books || 0} 本、订阅 ${result?.subscriptions || 0} 个`, { type: 'ok' });
      note.textContent = '导入完成，书架与书源列表会立即反映新数据。';
      load();
    } catch (error) {
      note.textContent = error?.message || '导入失败';
    }
  });
  const importBtn = h('button', { class: 'btn admin-act', type: 'button' }, icon('upload', 16), '导入备份');
  importBtn.addEventListener('click', () => fileInput.click());

  // 危险区：必须手输 RESET 解锁按钮，点击后还有一次确认弹窗
  const confirmInput = h('input', {
    class: 'input', type: 'text', autocomplete: 'off', spellcheck: 'false',
    placeholder: '输入 RESET 以解锁按钮', 'aria-label': '输入 RESET 确认',
  });
  const resetBtn = h('button', { class: 'btn btn-danger admin-act', type: 'button', disabled: true }, icon('trash', 16), '清空我的数据');
  confirmInput.addEventListener('input', () => { resetBtn.disabled = confirmInput.value.trim() !== 'RESET'; });
  resetBtn.addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: '清空我的数据',
      message: '会删除当前账号的书架、阅读进度、自建书源、订阅与缓存，且无法恢复。确定继续？',
      okText: '确认清空',
      danger: true,
    });
    if (!ok) return;
    resetBtn.disabled = true;
    try {
      await api.post('/api/admin/reset', { confirm: 'RESET' }, { silent: true });
      toast('已清空本站数据', { type: 'ok' });
      confirmInput.value = '';
      load();
    } catch (error) {
      toast(error?.message || '清空失败', { type: 'error' });
    }
  });

  load();
  return h('div', { class: 'admin-pane admin-data' },
    panel('数据概览', '内容来自 GET /api/admin/overview。', [info]),
    panel('备份与恢复', '导出的是当前账号的订阅、自建书源、书架与阅读偏好；导入是合并，不会覆盖。', [
      h('div', { class: 'admin-actions' }, exportLink, importBtn, fileInput), note,
    ]),
    h('section', { class: 'danger-zone' },
      h('h2', { class: 'panel-title', text: '危险操作' }),
      h('p', { class: 'panel-hint', text: '清空后书架、进度、自建书源与订阅都会被删除，内置书源不受影响。' }),
      h('div', { class: 'admin-actions' }, confirmInput, resetBtn)));
}

/* ==================== 页面 ==================== */

// 非管理员：提示后 1.5 秒回设置页；离开本页会清掉定时器
function forbiddenView(view) {
  view.replaceChildren(
    h('div', { class: 'page-head' },
      h('div', { class: 'page-head-main' },
        h('h1', { class: 'page-title', text: '管理后台' }),
        h('p', { class: 'page-sub', text: '站点、用户与数据' }))),
    errorState({
      title: '无权访问',
      message: '管理后台只对管理员开放，1.5 秒后返回设置页。',
      onRetry: () => location.replace('#/settings'),
    }));
  const timer = setTimeout(() => { if (location.hash.startsWith('#/admin')) location.replace('#/settings'); }, 1500);
  return { destroy: () => clearTimeout(timer) };
}

export async function renderAdmin({ view, query }) {
  if (state.user?.role !== 'admin') return forbiddenView(view);
  ensureStyles();

  const model = { overview: null, site: state.site || {}, users: [] };
  const host = h('div', { class: 'admin-body' });
  const builders = { site: siteTab, users: usersTab, data: dataTab };
  const labels = { site: '站点', users: '用户', data: '备份与数据' };
  // ?tab=users 这样的深链直接落到对应 Tab；未知值回落到站点
  const initial = Object.hasOwn(builders, query?.tab) ? query.tab : 'site';

  const paint = (name) => host.replaceChildren((builders[name] || builders.site)(model));
  const tabBar = tabs({
    items: Object.keys(labels).map((value) => ({ value, label: labels[value] })),
    value: initial,
    onChange: (value) => {
      paint(value);
      // 刷新后保持当前 Tab
      const next = value === 'site' ? '#/admin' : `#/admin?tab=${value}`;
      if (location.hash !== next) history.replaceState(null, '', next);
    },
  });

  view.append(
    h('div', { class: 'page-head' },
      h('div', { class: 'page-head-main' },
        h('h1', { class: 'page-title', text: '管理后台' }),
        h('p', { class: 'page-sub', text: '站点、用户与数据' })),
      h('span', { class: 'badge', text: state.user?.username || 'admin' })),
    h('div', { class: 'admin-tabs' }, tabBar),
    host,
  );

  // 站点 Tab 需要 overview（缓存时长等），先取一次再画
  try {
    model.overview = await api.get('/api/admin/overview', { silent: true });
    model.site = model.overview?.site || model.site;
  } catch (error) {
    if (error?.status === 403) return forbiddenView(view);
    toast(error?.message || '后台数据加载失败', { type: 'error' });
  }
  paint(initial);
  return {};
}
