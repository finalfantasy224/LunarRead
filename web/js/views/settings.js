// web/js/views/settings.js —— 设置：账号 / 阅读偏好 / 外观 / 站点 / 关于
import * as api from '../api.js';
import { state, setTheme, DEFAULT_PREFS } from '../app.js';
import { h, icon, toast, switchEl, debounce, formatBytes, tabs } from '../ui.js';

/* ==================== 小组件 ==================== */

function panel(title, children, hint = '') {
  return h('section', { class: 'panel' },
    h('h2', { class: 'panel-title', text: title }),
    ...(hint ? [h('p', { class: 'panel-hint', text: hint })] : []),
    h('div', { class: 'panel-body' }, ...children.filter(Boolean)),
  );
}

function kv(key, value) {
  return h('div', { class: 'kv' },
    h('span', { class: 'kv-key', text: key }),
    h('span', { class: 'kv-val', text: value }),
  );
}

function rangeRow({ label, min, max, step = 1, value, format = (v) => String(v), onInput }) {
  const out = h('span', { class: 'range-val', text: format(value) });
  const input = h('input', { class: 'range', type: 'range', min: String(min), max: String(max), step: String(step), value: String(value), 'aria-label': label });
  input.addEventListener('input', () => {
    const next = Number(input.value);
    out.textContent = format(next);
    onInput(next);
  });
  return h('div', { class: 'form-row' },
    h('span', { class: 'form-label', text: label }), input, out);
}

function segRow({ label, items, value, onChange }) {
  const seg = h('div', { class: 'seg' });
  const paint = (current) => {
    seg.replaceChildren(...items.map((item) => h('button', {
      class: `seg-item${item.value === current ? ' is-on' : ''}`,
      type: 'button',
      onClick: () => {
        paint(item.value);
        onChange(item.value);
      },
    }, item.label)));
  };
  paint(value);
  return h('div', { class: 'form-row' }, h('span', { class: 'form-label', text: label }), seg);
}

/* ==================== 页面 ==================== */

export async function renderSettings({ view }) {
  const user = state.user || {};
  const prefs = { ...DEFAULT_PREFS, ...state.prefs };

  // 偏好改动先落本地状态，再防抖同步到后端
  const persist = debounce(async () => {
    try {
      await api.savePrefs(state.prefs);
      toast('阅读偏好已保存', { type: 'ok' });
    } catch (error) {
      toast(error?.message || '偏好保存失败', { type: 'error' });
    }
  }, 600);

  const setPref = (key, value) => {
    state.prefs = { ...state.prefs, [key]: value };
    persist();
  };

  /* ---------- 账号 ---------- */
  const pwdInput = h('input', { class: 'input', type: 'password', placeholder: '新密码（至少 6 位）', autocomplete: 'new-password', 'aria-label': '新密码' });
  const pwdConfirm = h('input', { class: 'input', type: 'password', placeholder: '再次输入新密码', autocomplete: 'new-password', 'aria-label': '确认新密码' });
  const pwdError = h('p', { class: 'form-error', hidden: true, role: 'alert' });
  const pwdBtn = h('button', { class: 'btn btn-primary btn-sm', type: 'submit' }, '修改密码');

  pwdBtn.addEventListener('click', async (event) => {
    event.preventDefault();
    pwdError.hidden = true;
    const password = pwdInput.value;
    if (password.length < 6) {
      pwdError.textContent = '新密码至少 6 位';
      pwdError.hidden = false;
      return;
    }
    if (password !== pwdConfirm.value) {
      pwdError.textContent = '两次输入的密码不一致';
      pwdError.hidden = false;
      return;
    }
    pwdBtn.disabled = true;
    try {
      await api.post('/api/auth/password', { password }, { silent: true });
      toast('密码已更新', { type: 'ok' });
      pwdInput.value = '';
      pwdConfirm.value = '';
    } catch (error) {
      pwdError.textContent = error?.message || '修改失败';
      pwdError.hidden = false;
    } finally {
      pwdBtn.disabled = false;
    }
  });

  const accountPanel = panel('账号', [
    h('div', { class: 'kv-list' },
      kv('用户名', user.username || '—'),
      kv('角色', user.role === 'admin' ? '管理员' : '读者'),
    ),
    // 管理员入口：普通读者看不到这一行
    ...(user.role === 'admin'
      ? [h('div', { class: 'form-row' },
        h('span', { class: 'form-label', text: '管理' }),
        h('a', { class: 'link-btn', href: '#/admin', text: '管理后台 →' }))]
      : []),
    h('form', { class: 'stack', onSubmit: (event) => event.preventDefault() },
      h('p', { class: 'form-title', text: '修改密码' }),
      pwdInput,
      pwdConfirm,
      pwdError,
      h('div', { class: 'form-actions' }, pwdBtn),
    ),
  ]);

  /* ---------- 阅读偏好 ---------- */
  const prefsPanel = panel('阅读偏好', [
    rangeRow({
      label: '字号',
      min: 16, max: 28, step: 1, value: prefs.fontSize,
      format: (v) => `${v}px`,
      onInput: (v) => setPref('fontSize', v),
    }),
    rangeRow({
      label: '行距',
      min: 1.5, max: 2.2, step: 0.1, value: prefs.lineHeight,
      format: (v) => Number(v).toFixed(1),
      onInput: (v) => setPref('lineHeight', v),
    }),
    rangeRow({
      label: '段距',
      min: 0, max: 2, step: 0.1, value: prefs.paragraphSpacing,
      format: (v) => Number(v).toFixed(1),
      onInput: (v) => setPref('paragraphSpacing', v),
    }),
    segRow({
      label: '字体',
      items: [{ value: 'serif', label: '衬线' }, { value: 'sans', label: '黑体' }],
      value: prefs.fontFamily,
      onChange: (v) => setPref('fontFamily', v),
    }),
    segRow({
      label: '页宽',
      items: [
        { value: 640, label: '窄' }, { value: 760, label: '中' },
        { value: 920, label: '宽' }, { value: 0, label: '全宽' },
      ],
      value: Number(prefs.pageWidth),
      onChange: (v) => setPref('pageWidth', v),
    }),
    segRow({
      label: '阅读底色',
      items: [
        { value: 'paper', label: '纸' }, { value: 'day', label: '日' },
        { value: 'night', label: '夜' }, { value: 'eye', label: '护眼' },
      ],
      value: prefs.theme,
      onChange: (v) => setPref('theme', v),
    }),
  ], '偏好保存在服务端，换设备登录后自动生效。');

  /* ---------- 外观 ---------- */
  const themeTabs = tabs({
    items: [{ value: 'dark', label: '深色夜读' }, { value: 'light', label: '亮色米白' }],
    value: document.documentElement.dataset.theme === 'light' ? 'light' : 'dark',
    onChange: (value) => setTheme(value),
  });
  const appearancePanel = panel('外观', [
    h('div', { class: 'form-row' },
      h('span', { class: 'form-label', text: '主题' }),
      h('div', { class: 'theme-switch' }, themeTabs),
    ),
  ], '深色更适合夜间阅读；亮色在白天更清晰。');

  /* ---------- 站点设置（仅管理员） ---------- */
  let sitePanel = null;
  if (user.role === 'admin') {
    const regMsg = h('p', { class: 'hint' });
    const regSwitch = switchEl({
      checked: !!state.allowRegistration,
      label: '允许新用户注册',
      onChange: async (next) => {
        regMsg.textContent = '';
        try {
          const data = await api.put('/api/settings', { allowRegistration: next }, { silent: true });
          state.allowRegistration = !!data?.allowRegistration;
          regSwitch.setAttribute('aria-checked', state.allowRegistration ? 'true' : 'false');
          regMsg.textContent = state.allowRegistration ? '已允许新用户注册' : '已关闭注册';
        } catch (error) {
          regSwitch.setAttribute('aria-checked', next ? 'false' : 'true');
          regMsg.textContent = error?.message || '保存失败';
        }
      },
    });
    sitePanel = panel('站点', [
      h('div', { class: 'form-row' },
        h('span', { class: 'form-label', text: '允许注册' }),
        regSwitch,
      ),
      regMsg,
    ], '关闭后只有已存在的账号可以登录。');
  }

  /* ---------- 关于 ---------- */
  const aboutBox = h('div', { class: 'kv-list' }, kv('版本', '读取中…'));
  const aboutPanel = panel('关于', [
    aboutBox,
    h('p', { class: 'panel-foot' },
      h('span', { text: '月读 LunarRead · 自托管聚合阅读器' }),
    ),
  ]);

  const loadAbout = async () => {
    const [settingsRes, statsRes] = await Promise.allSettled([
      api.get('/api/settings', { silent: true }),
      api.get('/api/stats', { silent: true }),
    ]);
    const settings = settingsRes.status === 'fulfilled' ? settingsRes.value : null;
    const stats = statsRes.status === 'fulfilled' ? statsRes.value : null;
    aboutBox.replaceChildren(
      kv('版本', settings?.version || '—'),
      kv('书源', stats ? `${stats.sources || 0} 个` : '—'),
      kv('书架', stats ? `${stats.shelf || 0} 本` : '—'),
      kv('服务端缓存', stats ? formatBytes(stats.cachedBytes) : '—'),
      kv('用户', stats ? `${stats.users || 0} 位` : '—'),
    );
    if (settings) state.allowRegistration = !!settings.allowRegistration;
  };

  /* ---------- 退出登录 ---------- */
  const logoutBtn = h('button', { class: 'btn btn-danger btn-block', type: 'button' }, icon('logout', 16), '退出登录');
  logoutBtn.addEventListener('click', async () => {
    logoutBtn.disabled = true;
    try {
      await api.logout();
    } catch {
      /* 后端失败也回登录页 */
    }
    state.user = null;
    location.replace('#/auth');
  });

  view.append(
    h('div', { class: 'page-head' },
      h('h1', { class: 'page-title', text: '设置' }),
      h('p', { class: 'page-sub', text: '账号、阅读排版与站点管理' }),
    ),
    h('div', { class: 'settings-grid' },
      accountPanel,
      prefsPanel,
      appearancePanel,
      ...(sitePanel ? [sitePanel] : []),
      aboutPanel,
      panel('会话', [
        h('p', { class: 'hint', text: '退出后需要重新登录，阅读进度保存在服务端不会丢失。' }),
        logoutBtn,
      ]),
    ),
  );

  loadAbout();
  return {};
}
