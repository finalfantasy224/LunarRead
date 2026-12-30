// web/sw.js —— 应用外壳离线缓存：静态资源 stale-while-revalidate，/api 一律走网络
const CACHE = 'lunarread-v1';

// 逐个缓存，单个 404（例如阅读器模块尚未就绪）不影响整体安装
const SHELL = [
  './',
  './index.html',
  './css/app.css',
  './css/reader.css',
  './css/search.css',
  './css/admin.css',
  './css/subscriptions.css',
  './js/app.js',
  './js/api.js',
  './js/ui.js',
  './js/views/auth.js',
  './js/views/home.js',
  './js/views/search.js',
  './js/views/book.js',
  './js/views/shelf.js',
  './js/views/sources.js',
  './js/views/settings.js',
  './js/views/admin.js',
  './js/reader/index.js',
  './js/reader/epub.js',
  './js/reader/text.js',
  './js/reader/view.js',
  './manifest.webmanifest',
  './icons/icon.svg',
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await Promise.all(SHELL.map((url) => cache.add(url).catch(() => {})));
    self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // 接口数据永远走网络，避免读到过期书架 / 进度
  if (url.pathname.startsWith('/api/')) return;

  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const cached = await cache.match(request);
    const network = fetch(request).then((response) => {
      if (response && response.ok) cache.put(request, response.clone());
      return response;
    }).catch(() => null);
    // 有缓存先给缓存（快），同时后台更新；没有就等网络
    if (cached) {
      event.waitUntil(network);
      return cached;
    }
    const response = await network;
    if (response) return response;
    // 离线兜底：导航请求返回外壳
    if (request.mode === 'navigate') {
      const shell = await cache.match('./index.html');
      if (shell) return shell;
    }
    return new Response('离线且没有缓存', { status: 504, statusText: 'Offline' });
  })());
});
