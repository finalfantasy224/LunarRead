import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { nowIso } from './util.js';

const DATA_DIR = process.env.LUNARREAD_DATA
  ? path.resolve(process.env.LUNARREAD_DATA)
  : path.resolve(import.meta.dirname, '../../data');

fs.mkdirSync(path.join(DATA_DIR, 'books'), { recursive: true });
fs.mkdirSync(path.join(DATA_DIR, 'covers'), { recursive: true });

export const paths = {
  root: DATA_DIR,
  db: path.join(DATA_DIR, 'lunarread.db'),
  books: path.join(DATA_DIR, 'books'),
  covers: path.join(DATA_DIR, 'covers'),
};

export const db = new DatabaseSync(paths.db);

db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');
db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL,
  pass_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user',
  prefs_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sources (
  id TEXT PRIMARY KEY,
  owner_id INTEGER,
  builtin INTEGER NOT NULL DEFAULT 0,
  kind TEXT NOT NULL DEFAULT 'legado',
  name TEXT NOT NULL,
  spec_json TEXT NOT NULL DEFAULT '{}',
  enabled INTEGER NOT NULL DEFAULT 1,
  lang TEXT DEFAULT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS books (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  source_id TEXT NOT NULL,
  key TEXT NOT NULL,
  title TEXT NOT NULL,
  author TEXT DEFAULT '',
  cover TEXT DEFAULT NULL,
  summary TEXT DEFAULT NULL,
  lang TEXT DEFAULT NULL,
  format TEXT NOT NULL DEFAULT 'stream',
  url TEXT DEFAULT NULL,
  downloads_json TEXT DEFAULT NULL,
  chapters_json TEXT DEFAULT NULL,
  total_chapters INTEGER DEFAULT 0,
  file_path TEXT DEFAULT NULL,
  cached INTEGER NOT NULL DEFAULT 0,
  pinned INTEGER NOT NULL DEFAULT 0,
  in_shelf INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(user_id, source_id, key)
);
CREATE TABLE IF NOT EXISTS progress (
  user_id INTEGER NOT NULL,
  book_id TEXT NOT NULL,
  chapter INTEGER NOT NULL DEFAULT 0,
  ratio REAL NOT NULL DEFAULT 0,
  locator TEXT DEFAULT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, book_id)
);
CREATE TABLE IF NOT EXISTS chapter_cache (
  book_id TEXT NOT NULL,
  idx INTEGER NOT NULL,
  title TEXT DEFAULT '',
  html TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  PRIMARY KEY (book_id, idx)
);
CREATE INDEX IF NOT EXISTS idx_books_user ON books(user_id, updated_at DESC);
CREATE TABLE IF NOT EXISTS subscriptions (
  id TEXT PRIMARY KEY,
  owner_id INTEGER NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL,
  auto_update INTEGER NOT NULL DEFAULT 1,
  last_check TEXT DEFAULT NULL,
  last_status TEXT DEFAULT NULL,
  last_error TEXT DEFAULT NULL,
  imported_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sources_owner ON sources(owner_id, enabled);
`);

/** 轻量迁移：老库补列（SQLite 不支持 ADD COLUMN IF NOT EXISTS） */
function addColumnIfMissing(table, column, definition) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all();
  if (columns.some((item) => item.name === column)) return;
  try {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  } catch (error) {
    console.warn(`[db] 迁移 ${table}.${column} 失败：${error.message}`);
  }
}
addColumnIfMissing('books', 'in_shelf', 'INTEGER NOT NULL DEFAULT 1');
addColumnIfMissing('books', 'pinned', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('books', 'downloads_json', 'TEXT DEFAULT NULL');
addColumnIfMissing('sources', 'subscription_id', 'TEXT DEFAULT NULL');
// 书源健康度：最近一次搜索的耗时/成败，用于「哪本书源最慢/最不稳」
addColumnIfMissing('sources', 'last_ms', 'INTEGER DEFAULT NULL');
addColumnIfMissing('sources', 'last_ok_at', 'TEXT DEFAULT NULL');
addColumnIfMissing('sources', 'last_error_at', 'TEXT DEFAULT NULL');
addColumnIfMissing('sources', 'last_error', 'TEXT DEFAULT NULL');
addColumnIfMissing('sources', 'ok_count', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('sources', 'fail_count', 'INTEGER NOT NULL DEFAULT 0');

/* ---------------- settings ---------------- */

export function getSetting(key, fallback = null) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  if (!row) return fallback;
  try {
    return JSON.parse(row.value);
  } catch {
    return row.value;
  }
}

export function setSetting(key, value) {
  db.prepare('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(
    key,
    JSON.stringify(value),
  );
}

/* ---------------- users ---------------- */

export function countUsers() {
  return db.prepare('SELECT COUNT(*) AS c FROM users').get().c;
}

export function findUserByName(username) {
  return db.prepare('SELECT * FROM users WHERE username = ?').get(String(username || '').trim()) || null;
}

export function findUserById(id) {
  return db.prepare('SELECT * FROM users WHERE id = ?').get(Number(id)) || null;
}

export function createUser({ username, passHash, role = 'user' }) {
  const info = db
    .prepare('INSERT INTO users(username, pass_hash, role, prefs_json, created_at) VALUES(?,?,?,?,?)')
    .run(String(username).trim(), passHash, role, '{}', nowIso());
  return findUserById(info.lastInsertRowid);
}

export function userPrefs(user) {
  try {
    return JSON.parse(user?.prefs_json || '{}') || {};
  } catch {
    return {};
  }
}

export function saveUserPrefs(userId, prefs) {
  db.prepare('UPDATE users SET prefs_json = ? WHERE id = ?').run(JSON.stringify(prefs || {}), userId);
}

/* ---------------- sessions ---------------- */

export function createSession(userId, token, ttlDays = 30) {
  const createdAt = nowIso();
  const expiresAt = new Date(Date.now() + ttlDays * 86400_000).toISOString();
  db.prepare('INSERT INTO sessions(token, user_id, created_at, expires_at) VALUES(?,?,?,?)').run(
    token,
    userId,
    createdAt,
    expiresAt,
  );
  return { token, expiresAt };
}

export function sessionUser(token) {
  if (!token) return null;
  const row = db.prepare('SELECT * FROM sessions WHERE token = ?').get(String(token));
  if (!row) return null;
  if (row.expires_at < nowIso()) {
    db.prepare('DELETE FROM sessions WHERE token = ?').run(row.token);
    return null;
  }
  return findUserById(row.user_id);
}

export function deleteSession(token) {
  if (!token) return;
  db.prepare('DELETE FROM sessions WHERE token = ?').run(String(token));
}

/* ---------------- sources ---------------- */

export function listSourceRows(ownerId) {
  return db
    .prepare('SELECT * FROM sources WHERE builtin = 1 OR owner_id = ? ORDER BY builtin DESC, name')
    .all(Number(ownerId) || 0);
}

export function getSourceRow(id) {
  return db.prepare('SELECT * FROM sources WHERE id = ?').get(String(id)) || null;
}

export function upsertBuiltinSource({ id, name, kind = 'builtin', lang = null, spec = {}, enabled = true }) {
  const existing = getSourceRow(id);
  if (existing) {
    let oldSpec = {};
    try {
      oldSpec = JSON.parse(existing.spec_json || '{}');
    } catch {
      oldSpec = {};
    }
    // 用户手动开关过就尊重用户选择；否则跟随代码里的默认值（有些内置源默认停用）
    const nextSpec = oldSpec.userSet ? { ...spec, userSet: true } : spec;
    const nextEnabled = oldSpec.userSet ? existing.enabled : enabled ? 1 : 0;
    db.prepare('UPDATE sources SET name = ?, lang = ?, kind = ?, builtin = 1, spec_json = ?, enabled = ? WHERE id = ?').run(
      name,
      lang,
      kind,
      JSON.stringify(nextSpec),
      nextEnabled,
      id,
    );
    return getSourceRow(id);
  }
  db.prepare(
    'INSERT INTO sources(id, owner_id, builtin, kind, name, spec_json, enabled, lang, created_at) VALUES(?,?,?,?,?,?,?,?,?)',
  ).run(id, null, 1, kind, name, JSON.stringify(spec), enabled ? 1 : 0, lang, nowIso());
  return getSourceRow(id);
}

export function insertUserSource({ id, ownerId, kind, name, spec, lang = null, enabled = true, subscriptionId = null }) {
  db.prepare(
    'INSERT INTO sources(id, owner_id, builtin, kind, name, spec_json, enabled, lang, created_at, subscription_id) VALUES(?,?,?,?,?,?,?,?,?,?)',
  ).run(id, ownerId, 0, kind, name, JSON.stringify(spec), enabled ? 1 : 0, lang, nowIso(), subscriptionId);
  return getSourceRow(id);
}

export function listSourcesBySubscription(subscriptionId) {
  return db.prepare('SELECT * FROM sources WHERE subscription_id = ?').all(String(subscriptionId));
}

export function deleteSourceRowById(id) {
  db.prepare('DELETE FROM sources WHERE id = ?').run(String(id));
}

/** 订阅刷新时更新书源内容，保留启用状态与用户改过的名字 */
export function updateSourceSpec(id, { name, spec, lang }) {
  db.prepare('UPDATE sources SET name = ?, spec_json = ?, lang = ? WHERE id = ?').run(
    name,
    JSON.stringify(spec),
    lang ?? null,
    String(id),
  );
}

/**
 * 书源 id 变化后把书架里的书挂到新 id 上。
 * 同名书已存在时保留新记录、删掉旧记录，避免 UNIQUE(user_id, source_id, key) 冲突。
 */
export function remapBookSourceId(userId, oldSourceId, newSourceId) {
  if (!userId || !oldSourceId || !newSourceId || oldSourceId === newSourceId) return 0;
  const moved = db
    .prepare('UPDATE OR IGNORE books SET source_id = ? WHERE user_id = ? AND source_id = ?')
    .run(newSourceId, userId, oldSourceId);
  // 没搬动的是因为目标 id 下已有同一本书：把这些残留记录连同进度清掉
  db.prepare(
    `DELETE FROM progress WHERE book_id IN (
       SELECT id FROM books WHERE user_id = ? AND source_id = ?)`,
  ).run(userId, oldSourceId);
  db.prepare('DELETE FROM books WHERE user_id = ? AND source_id = ?').run(userId, oldSourceId);
  return moved.changes || 0;
}

/** 统计某个用户书架里挂在不存在的书源上的书（孤儿书） */
export function countOrphanBooks(userId) {
  return db
    .prepare(
      `SELECT COUNT(*) AS c FROM books b
       WHERE b.user_id = ? AND b.source_id <> 'local'
         AND NOT EXISTS (SELECT 1 FROM sources s WHERE s.id = b.source_id)`,
    )
    .get(Number(userId) || 0).c;
}

export function deleteSourcesBySubscription(subscriptionId) {
  db.prepare('DELETE FROM sources WHERE subscription_id = ?').run(String(subscriptionId));
}

export function updateSourceRow(id, patch) {
  const row = getSourceRow(id);
  if (!row) return null;
  const next = {
    name: patch.name ?? row.name,
    enabled: patch.enabled == null ? row.enabled : patch.enabled ? 1 : 0,
  };
  let spec = {};
  try {
    spec = JSON.parse(row.spec_json || '{}');
  } catch {
    spec = {};
  }
  // 标记用户显式设置过开关，后续升级不再覆盖
  if (patch.enabled != null) spec.userSet = true;
  db.prepare('UPDATE sources SET name = ?, enabled = ?, spec_json = ? WHERE id = ?').run(
    next.name,
    next.enabled,
    JSON.stringify(spec),
    id,
  );
  return getSourceRow(id);
}

export function deleteSourceRow(id) {
  db.prepare('DELETE FROM sources WHERE id = ? AND builtin = 0').run(String(id));
}

/** 记录一次书源搜索的表现（成功/失败都要记，失败原因留最近一条） */
export function recordSourceStat(id, { ok, ms, error = null }) {
  const now = nowIso();
  if (ok) {
    db.prepare(
      `UPDATE sources SET last_ms = ?, last_ok_at = ?, last_error = NULL,
         ok_count = ok_count + 1 WHERE id = ?`,
    ).run(Math.max(0, Math.round(Number(ms) || 0)), now, String(id));
  } else {
    db.prepare(
      `UPDATE sources SET last_ms = ?, last_error_at = ?, last_error = ?,
         fail_count = fail_count + 1 WHERE id = ?`,
    ).run(Math.max(0, Math.round(Number(ms) || 0)), now, String(error || '').slice(0, 200), String(id));
  }
}

/** 章节缓存按天清理（0 表示不清理），返回删除行数 */
export function pruneChapterCache(days) {
  const keep = Number(days);
  if (!Number.isFinite(keep) || keep <= 0) return 0;
  const cutoff = new Date(Date.now() - keep * 86400 * 1000).toISOString();
  const removed = db.prepare('DELETE FROM chapter_cache WHERE fetched_at < ?').run(cutoff);
  // 顺手清掉指向已不存在书籍的缓存（删书时的兜底）
  db.prepare(
    'DELETE FROM chapter_cache WHERE book_id NOT IN (SELECT id FROM books)',
  ).run();
  return removed.changes || 0;
}

/** 缓存目录里没有任何书引用的文件（例如导入后又被删掉的残留） */
export function pruneOrphanBookFiles(booksDir) {
  let removed = 0;
  try {
    const known = new Set(
      db
        .prepare('SELECT file_path FROM books WHERE file_path IS NOT NULL')
        .all()
        .map((row) => String(row.file_path).split('/').pop()),
    );
    for (const name of fs.readdirSync(booksDir)) {
      if (name.endsWith('.part')) {
        fs.rmSync(`${booksDir}/${name}`, { force: true });
        removed += 1;
        continue;
      }
      if (known.has(name)) continue;
      fs.rmSync(`${booksDir}/${name}`, { force: true });
      removed += 1;
    }
  } catch {
    /* 目录不存在等情况忽略 */
  }
  return removed;
}

/* ---------------- 订阅 ---------------- */

export function listSubscriptions(ownerId) {
  return db.prepare('SELECT * FROM subscriptions WHERE owner_id = ? ORDER BY created_at DESC').all(Number(ownerId) || 0);
}

export function getSubscription(id) {
  return db.prepare('SELECT * FROM subscriptions WHERE id = ?').get(String(id)) || null;
}

export function insertSubscription({ id, ownerId, name, url, autoUpdate = true }) {
  db.prepare(
    'INSERT INTO subscriptions(id, owner_id, name, url, auto_update, created_at) VALUES(?,?,?,?,?,?)',
  ).run(id, ownerId, String(name || '').trim(), url, autoUpdate ? 1 : 0, nowIso());
  return getSubscription(id);
}

export function updateSubscription(id, patch) {
  const row = getSubscription(id);
  if (!row) return null;
  db.prepare(
    `UPDATE subscriptions SET name = ?, auto_update = ?, last_check = ?, last_status = ?,
     last_error = ?, imported_count = ? WHERE id = ?`,
  ).run(
    patch.name ?? row.name,
    patch.autoUpdate == null ? row.auto_update : patch.autoUpdate ? 1 : 0,
    patch.lastCheck ?? row.last_check,
    patch.lastStatus ?? row.last_status,
    patch.lastError === undefined ? row.last_error : patch.lastError,
    patch.importedCount ?? row.imported_count,
    id,
  );
  return getSubscription(id);
}

export function deleteSubscription(id) {
  db.prepare('DELETE FROM sources WHERE subscription_id = ?').run(String(id));
  db.prepare('DELETE FROM subscriptions WHERE id = ?').run(String(id));
}

export function listSubscriptionsDue(hours = 6) {
  const cutoff = new Date(Date.now() - hours * 3600 * 1000).toISOString();
  return db
    .prepare("SELECT * FROM subscriptions WHERE auto_update = 1 AND (last_check IS NULL OR last_check < ?)")
    .all(cutoff);
}

/* ---------------- books ---------------- */

export function findBookForUser(userId, sourceId, key) {
  return (
    db.prepare('SELECT * FROM books WHERE user_id = ? AND source_id = ? AND key = ?').get(userId, sourceId, key) ||
    null
  );
}

export function getBookById(bookId) {
  return db.prepare('SELECT * FROM books WHERE id = ?').get(String(bookId)) || null;
}

export function listShelf(userId) {
  return db
    .prepare(
      `SELECT b.*, p.chapter AS p_chapter, p.ratio AS p_ratio, p.updated_at AS p_updated,
              c.title AS p_title
       FROM books b
       LEFT JOIN progress p ON p.book_id = b.id AND p.user_id = b.user_id
       LEFT JOIN chapter_cache c ON c.book_id = b.id AND c.idx = p.chapter
       WHERE b.user_id = ? AND b.in_shelf = 1
       ORDER BY b.pinned DESC, COALESCE(p.updated_at, b.updated_at) DESC`,
    )
    .all(userId);
}

export function insertBook(book) {
  const now = nowIso();
  db.prepare(
    `INSERT INTO books(id, user_id, source_id, key, title, author, cover, summary, lang, format, url,
                       downloads_json, chapters_json, total_chapters, file_path, cached, in_shelf,
                       created_at, updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    book.id,
    book.userId,
    book.sourceId,
    book.key,
    book.title || '未命名',
    book.author || '',
    book.cover || null,
    book.summary || null,
    book.lang || null,
    book.format || 'stream',
    book.url || null,
    book.downloads ? JSON.stringify(book.downloads) : null,
    book.chapters ? JSON.stringify(book.chapters) : null,
    book.totalChapters || 0,
    book.filePath || null,
    book.cached ? 1 : 0,
    book.inShelf === false ? 0 : 1,
    now,
    now,
  );
  return getBookById(book.id);
}

export function updateBook(bookId, patch) {
  const row = getBookById(bookId);
  if (!row) return null;
  const next = {
    title: patch.title ?? row.title,
    author: patch.author ?? row.author,
    cover: patch.cover ?? row.cover,
    summary: patch.summary ?? row.summary,
    chapters_json: patch.chapters ? JSON.stringify(patch.chapters) : row.chapters_json,
    total_chapters: patch.totalChapters ?? row.total_chapters,
    file_path: patch.filePath ?? row.file_path,
    cached: patch.cached == null ? row.cached : patch.cached ? 1 : 0,
    pinned: patch.pinned == null ? row.pinned : patch.pinned ? 1 : 0,
    url: patch.url ?? row.url,
    downloads_json: patch.downloads ? JSON.stringify(patch.downloads) : row.downloads_json,
    format: patch.format ?? row.format,
    in_shelf: patch.inShelf == null ? row.in_shelf : patch.inShelf ? 1 : 0,
  };
  db.prepare(
    `UPDATE books SET title=?, author=?, cover=?, summary=?, chapters_json=?, total_chapters=?,
                      file_path=?, cached=?, pinned=?, in_shelf=?, url=?, downloads_json=?, format=?,
                      updated_at=? WHERE id=?`,
  ).run(
    next.title,
    next.author,
    next.cover,
    next.summary,
    next.chapters_json,
    next.total_chapters,
    next.file_path,
    next.cached,
    next.pinned,
    next.in_shelf,
    next.url,
    next.downloads_json,
    next.format,
    nowIso(),
    bookId,
  );
  return getBookById(bookId);
}

export function deleteBook(bookId, userId) {
  const row = getBookById(bookId);
  if (!row || row.user_id !== userId) return false;
  db.prepare('DELETE FROM books WHERE id = ?').run(bookId);
  db.prepare('DELETE FROM progress WHERE book_id = ?').run(bookId);
  db.prepare('DELETE FROM chapter_cache WHERE book_id = ?').run(bookId);
  if (row.file_path) {
    try {
      fs.rmSync(row.file_path, { force: true });
    } catch {
      /* 文件已不存在 */
    }
  }
  return true;
}

/* ---------------- progress ---------------- */

export function getProgress(userId, bookId) {
  return db.prepare('SELECT * FROM progress WHERE user_id = ? AND book_id = ?').get(userId, bookId) || null;
}

export function saveProgress(userId, bookId, { chapter, ratio, locator }) {
  db.prepare(
    `INSERT INTO progress(user_id, book_id, chapter, ratio, locator, updated_at) VALUES(?,?,?,?,?,?)
     ON CONFLICT(user_id, book_id) DO UPDATE SET
       chapter = excluded.chapter, ratio = excluded.ratio,
       locator = excluded.locator, updated_at = excluded.updated_at`,
  ).run(userId, bookId, Math.max(0, Number(chapter) || 0), Math.min(1, Math.max(0, Number(ratio) || 0)), locator || null, nowIso());
  db.prepare('UPDATE books SET updated_at = ? WHERE id = ?').run(nowIso(), bookId);
}

/* ---------------- chapter cache ---------------- */

export function readChapterCache(bookId, idx) {
  return db
    .prepare('SELECT * FROM chapter_cache WHERE book_id = ? AND idx = ?')
    .get(String(bookId), Number(idx)) || null;
}

export function writeChapterCache(bookId, idx, title, html) {
  db.prepare(
    `INSERT INTO chapter_cache(book_id, idx, title, html, fetched_at) VALUES(?,?,?,?,?)
     ON CONFLICT(book_id, idx) DO UPDATE SET title = excluded.title, html = excluded.html, fetched_at = excluded.fetched_at`,
  ).run(String(bookId), Number(idx), title || '', html || '', nowIso());
  // 只保留每本书最近 120 章，避免数据库无限增长
  db.prepare(
    `DELETE FROM chapter_cache WHERE book_id = ? AND idx NOT IN (
       SELECT idx FROM chapter_cache WHERE book_id = ? ORDER BY fetched_at DESC LIMIT 120)`,
  ).run(String(bookId), String(bookId));
}

/* ---------------- stats ---------------- */

export function statsSnapshot(userId) {
  const sources = db.prepare('SELECT COUNT(*) AS c FROM sources WHERE builtin = 1 OR owner_id = ?').get(userId).c;
  const shelf = db.prepare('SELECT COUNT(*) AS c FROM books WHERE user_id = ?').get(userId).c;
  const users = countUsers();
  let cachedBytes = 0;
  for (const row of db.prepare('SELECT file_path FROM books WHERE user_id = ? AND file_path IS NOT NULL').all(userId)) {
    try {
      cachedBytes += fs.statSync(row.file_path).size;
    } catch {
      /* 忽略已删除文件 */
    }
  }
  return { sources, shelf, users, cachedBytes };
}
