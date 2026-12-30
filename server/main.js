import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRouter, HttpError, sendError } from './lib/router.js';
import { pruneChapterCache, pruneOrphanBookFiles, paths } from './lib/db.js';
import { readSite, writeSite } from './lib/site.js';
import { register as registerAuth } from './api/auth.js';
import { registerSourceRoutes } from './api/sources.js';
import { registerBookRoutes } from './api/books.js';
import { registerShelfRoutes } from './api/shelf.js';
import { registerSettingsRoutes } from './api/settings.js';
import { registerAdminRoutes } from './api/admin.js';
import { initBuiltins } from './sources/index.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(HERE, '../web');
const PORT = Number(process.env.PORT || 7788);
const HOST = process.env.HOST || '0.0.0.0';
const VERSION = '0.1.0';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const target = path.join(WEB_ROOT, path.normalize(rel).replace(/^([/\\])+/, ''));
  if (!target.startsWith(WEB_ROOT)) {
    res.writeHead(403).end('forbidden');
    return true;
  }
  let stat;
  try {
    stat = fs.statSync(target);
  } catch {
    return false;
  }
  if (stat.isDirectory()) return false;
  const ext = path.extname(target).toLowerCase();
  const etag = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
  const lastModified = new Date(stat.mtimeMs).toUTCString();
  // HTML 与 sw.js 必须每次校验；其余静态资源用 ETag 做协商缓存（命中 304，不重复下载）
  const noStore = ext === '.html' || path.basename(target) === 'sw.js';
  const cacheControl = noStore ? 'no-store' : 'public, max-age=60, must-revalidate';

  if (!noStore && req.headers['if-none-match'] === etag) {
    res.writeHead(304, { etag, 'cache-control': cacheControl });
    res.end();
    return true;
  }

  const headers = {
    'content-type': MIME[ext] || 'application/octet-stream',
    'content-length': stat.size,
    'cache-control': cacheControl,
    etag,
    'last-modified': lastModified,
    'x-content-type-options': 'nosniff',
  };
  res.writeHead(200, headers);
  if (req.method === 'HEAD') {
    res.end();
    return true;
  }
  fs.createReadStream(target).pipe(res);
  return true;
}

function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const item of list || []) {
      if (item.family === 'IPv4' && !item.internal) out.push(item.address);
    }
  }
  return out;
}

async function main() {
  // 某些网络下 IPv6 无法连通，Node 默认优先 IPv6 会让外站抓取随机失败
  try {
    dns.setDefaultResultOrder('ipv4first');
  } catch {
    /* 老版本 Node 忽略 */
  }

  // 首次启动把站点设置写入默认值（旧库升级时也走这里补齐新字段）
  writeSite(readSite());

  const router = createRouter();
  registerAuth(router);
  registerSourceRoutes(router);
  registerBookRoutes(router);
  registerShelfRoutes(router);
  registerSettingsRoutes(router);
  registerAdminRoutes(router);

  // 书源订阅：拉取 URL 上的整套书源配置（base58/JSON），可选定时刷新
  try {
    const { registerSubscriptionRoutes } = await import('./api/subscriptions.js');
    registerSubscriptionRoutes(router);
  } catch (error) {
    console.warn('[subscriptions] 接口未就绪：', error.message);
  }

  const loaded = await initBuiltins();

  try {
    const { startSubscriptionTimer } = await import('./sources/subscribe-timer.js');
    startSubscriptionTimer();
  } catch (error) {
    console.warn('[subscriptions] 定时任务未启动：', error.message);
  }

  // 日常维护：章节缓存按天清理、清掉没有书引用的残留文件（启动时跑一次，之后每 6 小时）
  function runMaintenance() {
    try {
      const site = readSite();
      const chapters = pruneChapterCache(site.chapterCacheDays);
      const files = pruneOrphanBookFiles(paths.books);
      if (chapters > 0 || files > 0) {
        console.log(`[maintenance] 清理章节缓存 ${chapters} 条、残留文件 ${files} 个`);
      }
    } catch (error) {
      console.warn('[maintenance] 清理失败：', error.message);
    }
  }
  runMaintenance();
  const maintenanceTimer = setInterval(runMaintenance, 6 * 3600 * 1000);
  maintenanceTimer.unref();

  const server = http.createServer(async (req, res) => {
    const started = Date.now();
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    res.setHeader('x-frame-options', 'SAMEORIGIN');
    res.setHeader('referrer-policy', 'no-referrer');

    try {
      if (url.pathname.startsWith('/api/')) {
        await router.handle(req, res, url);
      } else {
        const served = serveStatic(req, res, url.pathname);
        if (!served) {
          // 前端使用 hash 路由，未知路径统一回首页
          const indexPath = path.join(WEB_ROOT, 'index.html');
          if (fs.existsSync(indexPath)) {
            const html = fs.readFileSync(indexPath);
            res.writeHead(200, { 'content-type': MIME['.html'], 'cache-control': 'no-cache' });
            res.end(html);
          } else {
            res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
            res.end('前端资源缺失：web/index.html 不存在');
          }
        }
      }
    } catch (error) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      sendError(res, error instanceof HttpError ? error : Object.assign(error, { status: 500 }));
    } finally {
      if (process.env.LUNARREAD_DEBUG) {
        console.log(`${req.method} ${url.pathname} → ${res.statusCode} (${Date.now() - started}ms)`);
      }
    }
  });

  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 70_000;

  server.listen(PORT, HOST, () => {
    const lan = lanAddresses();
    console.log('');
    console.log('  月读 LunarRead  ' + VERSION);
    console.log('  ─────────────────────────────');
    console.log(`  本机    http://127.0.0.1:${PORT}`);
    for (const ip of lan) console.log(`  局域网  http://${ip}:${PORT}`);
    console.log(`  书源    ${loaded.length} 个内置：${loaded.join(', ') || '无'}`);
    console.log(`  数据    ${paths.root}`);
    console.log('');
  });

  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((error) => {
  console.error('[fatal]', error);
  process.exit(1);
});
