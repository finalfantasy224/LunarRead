import { COOKIE_NAME, hashPassword, newSessionToken, parseCookies, sessionCookie, validateCredentials, verifyPassword } from '../lib/auth.js';
import {
  countUsers,
  createSession,
  createUser,
  deleteSession,
  findUserByName,
  getSetting,
  setSetting,
} from '../lib/db.js';
import { badRequest, conflict, forbidden, HttpError, sendOk, unauthorized } from '../lib/router.js';

/** 登录失败限流：同一 IP 5 分钟内最多 12 次失败 */
const attempts = new Map();
function tooManyAttempts(ip) {
  const now = Date.now();
  const entry = attempts.get(ip) || { count: 0, first: now };
  if (now - entry.first > 5 * 60 * 1000) {
    attempts.set(ip, { count: 0, first: now });
    return false;
  }
  return entry.count >= 12;
}
function noteFailure(ip) {
  const now = Date.now();
  const entry = attempts.get(ip) || { count: 0, first: now };
  entry.count += 1;
  attempts.set(ip, entry);
}

function publicUser(user) {
  if (!user) return null;
  return { id: user.id, username: user.username, role: user.role };
}

export function register(router) {
  router.get(
    '/api/auth/status',
    async ({ res, user }) => {
      const initialized = countUsers() > 0;
      sendOk(res, {
        initialized,
        user: publicUser(user),
        allowRegistration: initialized ? Boolean(getSetting('allowRegistration', true)) : true,
      });
    },
    { public: true },
  );

  router.post(
    '/api/auth/setup',
    async ({ res, body }) => {
      if (countUsers() > 0) throw conflict('已经初始化过了，请直接登录');
      const { username, password } = body || {};
      const problem = validateCredentials(username, password);
      if (problem) throw badRequest(problem);
      const user = createUser({ username, passHash: hashPassword(password), role: 'admin' });
      const token = newSessionToken();
      createSession(user.id, token);
      setSetting('allowRegistration', true);
      res.setHeader('set-cookie', sessionCookie(token));
      sendOk(res, { user: publicUser(user) });
    },
    { public: true },
  );

  router.post(
    '/api/auth/register',
    async ({ res, body }) => {
      if (countUsers() === 0) throw badRequest('请先初始化管理员账号');
      if (!getSetting('allowRegistration', true)) throw forbidden('本站未开放注册');
      const { username, password } = body || {};
      const problem = validateCredentials(username, password);
      if (problem) throw badRequest(problem);
      if (findUserByName(username)) throw conflict('该用户名已被占用');
      const user = createUser({ username, passHash: hashPassword(password), role: 'user' });
      const token = newSessionToken();
      createSession(user.id, token);
      res.setHeader('set-cookie', sessionCookie(token));
      sendOk(res, { user: publicUser(user) });
    },
    { public: true },
  );

  router.post(
    '/api/auth/login',
    async ({ req, res, body }) => {
      const { username, password } = body || {};
      if (!username || !password) throw badRequest('请输入用户名和密码');
      const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '');
      if (tooManyAttempts(ip)) throw new HttpError(429, 'TOO_MANY_ATTEMPTS', '尝试次数过多，请 5 分钟后再试');
      const user = findUserByName(username);
      if (!user || !verifyPassword(password, user.pass_hash)) {
        noteFailure(ip);
        throw new HttpError(401, 'BAD_CREDENTIALS', '用户名或密码不正确');
      }
      const token = newSessionToken();
      createSession(user.id, token);
      res.setHeader('set-cookie', sessionCookie(token));
      sendOk(res, { user: publicUser(user) });
    },
    { public: true },
  );

  router.post(
    '/api/auth/logout',
    async ({ req, res }) => {
      const cookies = parseCookies(req.headers.cookie || '');
      deleteSession(cookies[COOKIE_NAME]);
      res.setHeader('set-cookie', sessionCookie('', { clear: true }));
      sendOk(res, {});
    },
    { public: true },
  );

  router.post('/api/auth/password', async ({ body, user, res }) => {
    if (!user) throw unauthorized();
    const { password } = body || {};
    if (String(password || '').length < 6) throw badRequest('新密码至少 6 位');
    const { db } = await import('../lib/db.js');
    db.prepare('UPDATE users SET pass_hash = ? WHERE id = ?').run(hashPassword(password), user.id);
    sendOk(res, {});
  });
}
