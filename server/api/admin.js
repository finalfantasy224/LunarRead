import fs from 'node:fs';
import { hashPassword, validateCredentials } from '../lib/auth.js';
import {
  db,
  createUser,
  findUserById,
  findUserByName,
  getSetting,
  listShelf,
  listSourceRows,
  listSubscriptions,
  insertUserSource,
  insertSubscription,
  paths,
  setSetting,
  statsSnapshot,
} from '../lib/db.js';
import { badRequest, conflict, forbidden, notFound, sendOk } from '../lib/router.js';
import { randomId } from '../lib/util.js';

export const SITE_KEYS = {
  siteName: 'siteName',
  announcement: 'announcement',
  allowRegistration: 'allowRegistration',
  searchCacheTtl: 'searchCacheTtlHours',
};

function requireAdmin(user) {
  if (!user || user.role !== 'admin') throw forbidden('只有管理员可以访问后台');
  return user;
}

function siteConfig() {
  return {
    siteName: String(getSetting(SITE_KEYS.siteName, '月读 LunarRead')),
    announcement: String(getSetting(SITE_KEYS.announcement, '')),
    allowRegistration: Boolean(getSetting(SITE_KEYS.allowRegistration, true)),
    searchCacheTtlHours: Number(getSetting(SITE_KEYS.searchCacheTtl, 10)),
  };
}

function userRow(user) {
  const books = db.prepare('SELECT COUNT(*) AS c FROM books WHERE user_id = ? AND in_shelf = 1').get(user.id).c;
  const last = db
    .prepare('SELECT MAX(updated_at) AS at FROM progress WHERE user_id = ?')
    .get(user.id).at;
  return {
    id: user.id,
    username: user.username,
    role: user.role,
    createdAt: user.created_at,
    books,
    lastReadAt: last || null,
  };
}

function exportPayload(user) {
  const sources = listSourceRows(user.id).filter((row) => !row.builtin);
  const books = listShelf(user.id);
  return {
    app: 'lunarread',
    version: 1,
    exportedAt: new Date().toISOString(),
    site: siteConfig(),
    subscriptions: listSubscriptions(user.id).map((row) => ({
      name: row.name,
      url: row.url,
      autoUpdate: Boolean(row.auto_update),
    })),
    sources: sources.map((row) => ({
      id: row.id,
      kind: row.kind,
      name: row.name,
      lang: row.lang,
      spec: safeJson(row.spec_json),
    })),
    books: books.map((row) => {
      const progress = db
        .prepare('SELECT chapter, ratio, locator FROM progress WHERE user_id = ? AND book_id = ?')
        .get(user.id, row.id);
      return {
        sourceId: row.source_id,
        key: row.key,
        title: row.title,
        author: row.author,
        cover: row.cover,
        summary: row.summary,
        lang: row.lang,
        format: row.format,
        url: row.url,
        downloads: safeJson(row.downloads_json) || [],
        chapters: safeJson(row.chapters_json) || [],
        totalChapters: row.total_chapters,
        pinned: Boolean(row.pinned),
        progress: progress || null,
      };
    }),
    prefs: safeJson(user.prefs_json) || {},
  };
}

function safeJson(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function registerAdminRoutes(router) {
  router.get('/api/admin/overview', async ({ res, user }) => {
    requireAdmin(user);
    sendOk(res, {
      site: siteConfig(),
      stats: statsSnapshot(user.id),
      version: '0.1.0',
      dataDir: paths.root,
      counts: {
        users: db.prepare('SELECT COUNT(*) AS c FROM users').get().c,
        sources: listSourceRows(user.id).length,
        subscriptions: listSubscriptions(user.id).length,
      },
    });
  });

  router.put('/api/admin/site', async ({ body, res, user }) => {
    requireAdmin(user);
    if (body && Object.hasOwn(body, 'siteName')) {
      const name = String(body.siteName || '').trim().slice(0, 40);
      setSetting(SITE_KEYS.siteName, name || '月读 LunarRead');
    }
    if (body && Object.hasOwn(body, 'announcement')) {
      setSetting(SITE_KEYS.announcement, String(body.announcement || '').slice(0, 500));
    }
    if (body && Object.hasOwn(body, 'allowRegistration')) {
      setSetting(SITE_KEYS.allowRegistration, Boolean(body.allowRegistration));
    }
    if (body && Object.hasOwn(body, 'searchCacheTtlHours')) {
      const hours = Math.min(168, Math.max(0, Number(body.searchCacheTtlHours) || 0));
      setSetting(SITE_KEYS.searchCacheTtl, hours);
    }
    sendOk(res, { site: siteConfig() });
  });

  router.get('/api/admin/users', async ({ res, user }) => {
    requireAdmin(user);
    const rows = db.prepare('SELECT * FROM users ORDER BY id').all();
    sendOk(res, { items: rows.map(userRow) });
  });

  router.post('/api/admin/users', async ({ body, res, user }) => {
    requireAdmin(user);
    const { username, password } = body || {};
    const problem = validateCredentials(username, password);
    if (problem) throw badRequest(problem);
    if (findUserByName(username)) throw conflict('该用户名已存在');
    const created = createUser({
      username,
      passHash: hashPassword(password),
      role: body?.role === 'admin' ? 'admin' : 'user',
    });
    sendOk(res, { user: userRow(created) });
  });

  router.patch('/api/admin/users/:id', async ({ params, body, res, user }) => {
    requireAdmin(user);
    const target = findUserById(params.id);
    if (!target) throw notFound('用户不存在');
    if (body && Object.hasOwn(body, 'role')) {
      const role = body.role === 'admin' ? 'admin' : 'user';
      if (target.id === user.id && role !== 'admin') throw badRequest('不能取消自己的管理员身份');
      db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, target.id);
    }
    if (body && body.password) {
      const problem = validateCredentials(target.username, body.password);
      if (problem) throw badRequest(problem);
      db.prepare('UPDATE users SET pass_hash = ? WHERE id = ?').run(hashPassword(body.password), target.id);
      // 改密后踢掉该用户的其它会话
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(target.id);
    }
    sendOk(res, { user: userRow(findUserById(target.id)) });
  });

  router.del('/api/admin/users/:id', async ({ params, res, user }) => {
    requireAdmin(user);
    const target = findUserById(params.id);
    if (!target) throw notFound('用户不存在');
    if (target.id === user.id) throw badRequest('不能删除自己');
    const remainingAdmins = db.prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'admin'").get().c;
    if (target.role === 'admin' && remainingAdmins <= 1) throw badRequest('至少要保留一个管理员');
    db.prepare('DELETE FROM progress WHERE user_id = ?').run(target.id);
    db.prepare('DELETE FROM books WHERE user_id = ?').run(target.id);
    db.prepare('DELETE FROM sources WHERE owner_id = ?').run(target.id);
    db.prepare('DELETE FROM subscriptions WHERE owner_id = ?').run(target.id);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(target.id);
    db.prepare('DELETE FROM users WHERE id = ?').run(target.id);
    sendOk(res, {});
  });

  router.get('/api/admin/export', async ({ res, user }) => {
    requireAdmin(user);
    const payload = exportPayload(user);
    const body = JSON.stringify(payload, null, 2);
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'content-disposition': `attachment; filename="lunarread-backup-${new Date().toISOString().slice(0, 10)}.json"`,
      'content-length': Buffer.byteLength(body),
    });
    res.end(body);
  });

  router.post('/api/admin/import', async ({ body, res, user }) => {
    requireAdmin(user);
    const payload = body?.payload || body;
    if (!payload || payload.app !== 'lunarread') throw badRequest('这不是月读的备份文件');
    let sourcesAdded = 0;
    let booksAdded = 0;

    for (const item of payload.subscriptions || []) {
      if (!item?.url) continue;
      const id = `sub-${randomId(6)}`;
      insertSubscription({ id, ownerId: user.id, name: item.name || '订阅书源', url: item.url, autoUpdate: item.autoUpdate !== false });
    }

    for (const item of payload.sources || []) {
      if (!item?.name || !item?.spec || !['legado', 'opds'].includes(item.kind)) continue;
      insertUserSource({
        id: `legado-${randomId(6)}`,
        ownerId: user.id,
        kind: item.kind,
        name: item.name,
        lang: item.lang || null,
        spec: item.spec,
      });
      sourcesAdded += 1;
    }

    for (const item of payload.books || []) {
      if (!item?.sourceId || !item?.key) continue;
      const exists = db
        .prepare('SELECT id FROM books WHERE user_id = ? AND source_id = ? AND key = ?')
        .get(user.id, item.sourceId, item.key);
      const bookId = exists?.id || randomId(12);
      if (exists) continue;
      db.prepare(
        `INSERT INTO books(id, user_id, source_id, key, title, author, cover, summary, lang, format, url,
                           downloads_json, chapters_json, total_chapters, cached, in_shelf, pinned, created_at, updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        bookId,
        user.id,
        item.sourceId,
        item.key,
        item.title || '未命名',
        item.author || '',
        item.cover || null,
        item.summary || null,
        item.lang || null,
        item.format || 'stream',
        item.url || null,
        JSON.stringify(item.downloads || []),
        JSON.stringify(item.chapters || []),
        item.totalChapters || (item.chapters || []).length,
        0,
        1,
        item.pinned ? 1 : 0,
        new Date().toISOString(),
        new Date().toISOString(),
      );
      if (item.progress) {
        db.prepare(
          `INSERT INTO progress(user_id, book_id, chapter, ratio, locator, updated_at) VALUES(?,?,?,?,?,?)
           ON CONFLICT(user_id, book_id) DO UPDATE SET chapter = excluded.chapter, ratio = excluded.ratio,
             locator = excluded.locator, updated_at = excluded.updated_at`,
        ).run(user.id, bookId, item.progress.chapter || 0, item.progress.ratio || 0, item.progress.locator || null, new Date().toISOString());
      }
      booksAdded += 1;
    }

    if (payload.prefs && typeof payload.prefs === 'object') {
      db.prepare('UPDATE users SET prefs_json = ? WHERE id = ?').run(JSON.stringify(payload.prefs), user.id);
    }

    sendOk(res, { subscriptions: (payload.subscriptions || []).length, sources: sourcesAdded, books: booksAdded });
  });

  router.post('/api/admin/reset', async ({ body, res, user }) => {
    requireAdmin(user);
    if (body?.confirm !== 'RESET') throw badRequest('请传入 confirm: "RESET" 确认清空');
    db.prepare('DELETE FROM progress WHERE user_id = ?').run(user.id);
    db.prepare('DELETE FROM books WHERE user_id = ?').run(user.id);
    db.prepare('DELETE FROM chapter_cache').run();
    db.prepare('DELETE FROM sources WHERE owner_id = ?').run(user.id);
    db.prepare('DELETE FROM subscriptions WHERE owner_id = ?').run(user.id);
    for (const dir of [paths.books, paths.covers]) {
      try {
        for (const file of fs.readdirSync(dir)) fs.rmSync(`${dir}/${file}`, { force: true });
      } catch {
        /* 目录不存在时忽略 */
      }
    }
    sendOk(res, { cleared: true });
  });

  // 供前端启动时读取站点名与公告（公开）
  router.get(
    '/api/site',
    async ({ res }) => {
      const config = siteConfig();
      sendOk(res, {
        siteName: config.siteName,
        announcement: config.announcement,
        allowRegistration: config.allowRegistration,
      });
    },
    { public: true },
  );

  // 断开某个用户的全部会话（管理员踢人）
  router.post('/api/admin/users/:id/logout', async ({ params, res, user }) => {
    requireAdmin(user);
    const target = findUserById(params.id);
    if (!target) throw notFound('用户不存在');
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(target.id);
    sendOk(res, {});
  });
}
