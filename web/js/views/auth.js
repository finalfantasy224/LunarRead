// web/js/views/auth.js —— 登录 / 首次初始化管理员
import * as api from '../api.js';
import { state, refreshSession, setTheme } from '../app.js';
import { h, icon } from '../ui.js';

// api.js 的错误已统一 toast，这里再给一份内联提示（表单类错误更该留在原处）
async function postSilent(path, body) {
  return api.post(path, body, { silent: true });
}

export async function renderAuth({ view }) {
  let registerMode = false; // 「允许注册」时才开放，登录 / 注册切换
  const setup = !state.initialized;

  const errorBox = h('p', { class: 'form-error', role: 'alert', 'aria-live': 'polite' });

  const usernameInput = h('input', { class: 'input', id: 'auth-username', name: 'username', type: 'text', placeholder: '用户名', autocomplete: 'username', maxlength: '64', required: true });
  const passwordInput = h('input', { class: 'input', id: 'auth-password', name: 'password', type: 'password', placeholder: setup ? '设置密码（至少 6 位）' : '密码', autocomplete: setup ? 'new-password' : 'current-password', required: true });
  const confirmInput = h('input', { class: 'input', id: 'auth-confirm', name: 'confirm', type: 'password', placeholder: '确认密码', autocomplete: 'new-password' });

  const confirmField = h('div', { class: 'field' },
    h('label', { class: 'label', for: 'auth-confirm', text: '确认密码' }), confirmInput);
  confirmField.hidden = !setup;

  const submitBtn = h('button', { class: 'btn btn-primary btn-block', type: 'submit' }, setup ? '创建并进入' : '登录');
  const modeSwitch = h('div', { class: 'auth-switch' });

  const showError = (message) => {
    errorBox.textContent = message || '';
    errorBox.hidden = !message;
  };

  const setBusy = (busy) => {
    submitBtn.disabled = busy;
    submitBtn.classList.toggle('is-busy', busy);
    submitBtn.textContent = busy ? '请稍候…' : setup ? '创建并进入' : registerMode ? '注册并登录' : '登录';
  };

  const renderModeSwitch = () => {
    if (setup || !state.allowRegistration) {
      modeSwitch.replaceChildren();
      return;
    }
    modeSwitch.replaceChildren(h('button', {
      class: 'link-btn',
      type: 'button',
      onClick: () => {
        registerMode = !registerMode;
        confirmField.hidden = !registerMode;
        submitBtn.textContent = registerMode ? '注册并登录' : '登录';
        showError('');
        renderModeSwitch();
        (registerMode ? confirmInput : usernameInput).focus();
      },
    }, registerMode ? '已有账号？直接登录' : '还没有账号？注册一个'));
  };

  const onSubmit = async (event) => {
    event.preventDefault();
    showError('');
    const username = usernameInput.value.trim();
    const password = passwordInput.value;
    if (!username) return showError('请填写用户名');
    if (!password) return showError('请填写密码');
    if (password.length < 6) return showError('密码至少 6 位');
    if (setup || registerMode) {
      if (password !== confirmInput.value) return showError('两次输入的密码不一致');
    }
    setBusy(true);
    try {
      if (setup) await postSilent('/api/auth/setup', { username, password });
      else if (registerMode) await postSilent('/api/auth/register', { username, password });
      else await postSilent('/api/auth/login', { username, password });
      await refreshSession();
      if (!state.user) {
        showError('登录状态异常，请重试');
        return;
      }
      location.replace('#/');
    } catch (error) {
      showError(error?.message || '操作失败，请重试');
    } finally {
      setBusy(false);
    }
  };

  const form = h('form', { class: 'auth-form', novalidate: true, onSubmit },
    h('div', { class: 'field' },
      h('label', { class: 'label', for: 'auth-username', text: '用户名' }), usernameInput),
    h('div', { class: 'field' },
      h('label', { class: 'label', for: 'auth-password', text: '密码' }), passwordInput),
    confirmField,
    errorBox,
    submitBtn,
    modeSwitch,
  );

  const themeBtn = h('button', { class: 'icon-btn auth-theme', type: 'button', 'aria-label': '切换主题' },
    icon(document.documentElement.dataset.theme === 'light' ? 'moon' : 'sun', 18));
  themeBtn.addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
    setTheme(next);
    themeBtn.replaceChildren(icon(next === 'light' ? 'moon' : 'sun', 18));
  });

  view.append(h('div', { class: 'auth-wrap' },
    h('div', { class: 'auth-card' },
      themeBtn,
      h('a', { class: 'auth-brand', href: '#/' },
        h('span', { class: 'auth-mark' }, icon('moon', 26)),
        h('h1', { class: 'auth-title', text: '月读' }),
        h('p', { class: 'auth-sub', text: setup ? '第一次见面，先创建一个管理员账号' : '夜深了，挑一本好书' }),
      ),
      form,
      h('p', { class: 'auth-foot', text: setup ? '账号仅保存在你自己的服务器上' : '登录状态会保留 30 天' }),
    ),
  ));

  renderModeSwitch();
  errorBox.hidden = true;
  setTimeout(() => usernameInput.focus(), 60);
  return {};
}
