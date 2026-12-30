// web/js/views/book.js —— 书籍详情页（renderBook）与阅读页（renderRead，挂载阅读器）
import * as api from '../api.js';
import { state } from '../app.js';
import {
  h, icon, cover, skeleton, emptyState, errorState, formatBytes, formatBadge,
  sectionHead, toast, progressPercent,
} from '../ui.js';

const TOC_PAGE = 300; // 目录分页：一次渲染 300 章
const SUMMARY_CLAMP = 180;

/* ==================== 目录条目 ==================== */

function tocItem(chapter, index, currentIndex, bookId) {
  const btn = h('button', {
    class: `toc-item${index === currentIndex ? ' is-current' : ''}`,
    type: 'button',
    title: chapter.title || `第 ${index + 1} 章`,
  },
    h('span', { class: 'toc-num', text: String(index + 1) }),
    h('span', { class: 'toc-title', text: chapter.title || `第 ${index + 1} 章` }),
  );
  btn.addEventListener('click', () => {
    location.hash = `#/read/${encodeURIComponent(bookId)}?c=${index}`;
  });
  return btn;
}

/* ==================== 详情页 ==================== */

export async function renderBook({ view, params }) {
  const bookId = params.id;

  const load = async () => {
    view.replaceChildren(skeleton({ variant: 'hero' }));
    let data;
    try {
      data = await api.book(bookId);
    } catch (error) {
      view.replaceChildren(errorState({
        title: '打不开这本书',
        message: error?.message || '书源可能暂时不可用',
        onRetry: load,
      }));
      return;
    }

    const book = data?.book || {};
    const progress = data?.progress || null;
    let inShelf = !!data?.inShelf;
    const currentChapter = Number.isFinite(Number(progress?.chapter)) ? Number(progress.chapter) : 0;
    const readHash = `#/read/${encodeURIComponent(book.id || bookId)}?c=${currentChapter}`;

    /* ---------- 简介（可展开） ---------- */
    const summaryText = String(book.summary || '').trim();
    const summaryBox = h('div', { class: 'book-summary' });
    if (summaryText) {
      const body = h('p', { class: 'book-summary-text', text: summaryText });
      const short = summaryText.length > SUMMARY_CLAMP;
      if (short) body.classList.add('is-clamped');
      summaryBox.append(body);
      if (short) {
        const toggle = h('button', { class: 'link-btn', type: 'button', text: '展开简介' });
        toggle.addEventListener('click', () => {
          const clamped = body.classList.toggle('is-clamped');
          toggle.textContent = clamped ? '展开简介' : '收起';
        });
        summaryBox.append(toggle);
      }
    }

    /* ---------- 按钮组 ---------- */
    const readBtn = h('button', { class: 'btn btn-primary', type: 'button' },
      icon('play', 16), inShelf || progress ? '继续阅读' : '开始阅读');
    readBtn.addEventListener('click', () => { location.hash = readHash; });

    const shelfBtn = h('button', { class: 'btn btn-ghost', type: 'button' });
    const paintShelfBtn = () => {
      shelfBtn.replaceChildren(...(inShelf ? [] : [icon('plus', 16)]), inShelf ? '移出书架' : '加入书架');
      shelfBtn.classList.toggle('is-on-shelf', inShelf);
    };
    shelfBtn.addEventListener('click', async () => {
      shelfBtn.disabled = true;
      try {
        if (inShelf) {
          await api.removeShelf(book.id || bookId);
          inShelf = false;
          toast('已移出书架', { type: 'ok' });
        } else {
          await api.addShelf(book.id || bookId);
          inShelf = true;
          toast('已加入书架', { type: 'ok' });
        }
        paintShelfBtn();
      } catch {
        /* api 已提示 */
      } finally {
        shelfBtn.disabled = false;
      }
    });
    paintShelfBtn();

    const cacheBtn = h('button', { class: 'btn btn-ghost', type: 'button' });
    const paintCacheBtn = () => {
      const cached = !!book.cached;
      cacheBtn.replaceChildren(icon(cached ? 'check' : 'cloud', 16), cached ? '已缓存' : '下载缓存');
      cacheBtn.disabled = cached;
      cacheBtn.title = cached ? '已缓存到服务器' : '把整本书缓存到服务器，离线也能读';
    };
    paintCacheBtn();
    cacheBtn.addEventListener('click', async () => {
      cacheBtn.disabled = true;
      cacheBtn.replaceChildren(icon('cloud', 16), '缓存中…');
      try {
        const result = await api.cacheBook(book.id || bookId);
        book.cached = true;
        toast(`已缓存到服务器${result?.size ? `，${formatBytes(result.size)}` : ''}`, { type: 'ok' });
      } catch {
        cacheBtn.disabled = false;
      } finally {
        paintCacheBtn();
      }
    });

    const actions = h('div', { class: 'book-actions' }, readBtn, shelfBtn, cacheBtn,
      book.url ? h('a', { class: 'btn btn-ghost', href: book.url, target: '_blank', rel: 'noopener noreferrer' }, icon('external', 16), '源站') : null);

    /* ---------- 进度条 ---------- */
    const percent = progressPercent({ progress, totalChapters: book.totalChapters });
    const progressBox = progress
      ? h('div', { class: 'book-progress' },
        h('div', { class: 'bar' }, h('i', { style: { width: `${Math.max(2, percent)}%` } })),
        h('span', { class: 'book-progress-text', text: `读到第 ${currentChapter + 1} 章 · ${Math.round(percent)}%` }),
      )
      : null;

    /* ---------- 目录 ---------- */
    const tocWrap = h('div', { class: 'section' });
    const chapters = Array.isArray(book.chapters) ? book.chapters : [];
    if (!chapters.length) {
      tocWrap.append(
        sectionHead('目录'),
        h('p', { class: 'hint', text: book.mode === 'file'
          ? '这是一份电子书文件（EPUB/TXT），目录会在阅读器里解析。'
          : '该书源没有提供目录，直接开始阅读即可。' }),
      );
    } else {
      const list = h('div', { class: 'toc' });
      let shown = Math.min(TOC_PAGE, chapters.length);
      const moreBtn = h('button', { class: 'btn btn-ghost toc-more', type: 'button' });
      const paint = () => {
        list.replaceChildren(...chapters.slice(0, shown).map((chapter, index) => tocItem(chapter, index, currentChapter, book.id || bookId)));
        if (shown >= chapters.length) moreBtn.remove();
        else {
          moreBtn.replaceChildren(icon('chevron', 16), `加载更多（剩余 ${chapters.length - shown} 章）`);
        }
      };
      moreBtn.addEventListener('click', () => {
        shown = Math.min(shown + TOC_PAGE, chapters.length);
        paint();
      });
      paint();
      tocWrap.append(sectionHead('目录', h('span', { class: 'section-hint', text: `共 ${chapters.length} 章` })), list, moreBtn);
    }

    view.replaceChildren(
      h('div', { class: 'book-hero' },
        h('div', { class: 'book-hero-cover' }, cover(book, { size: 'lg' })),
        h('div', { class: 'book-hero-body' },
          h('div', { class: 'book-badges' },
            book.sourceName ? h('span', { class: 'badge', text: book.sourceName }) : null,
            formatBadge(book.format),
            book.size ? h('span', { class: 'badge badge-muted', text: formatBytes(book.size) }) : null,
            book.lang ? h('span', { class: 'badge badge-muted', text: String(book.lang).toUpperCase() }) : null,
            book.cached ? h('span', { class: 'badge badge-ok', text: '已缓存' }) : null,
          ),
          h('h1', { class: 'book-title', text: book.title || '未命名' }),
          h('p', { class: 'book-author', text: book.author || '佚名' }),
          summaryBox,
          progressBox,
          actions,
        ),
      ),
      tocWrap,
    );
  };

  await load();
  return {};
}

/* ==================== 阅读页 ==================== */

function readerLoading() {
  return h('div', { class: 'reader-loading' },
    h('div', { class: 'spinner', 'aria-hidden': 'true' }),
    h('p', { text: '正在打开…' }),
  );
}

export async function renderRead({ view, params, query }) {
  const bookId = params.id;
  const host = h('div', { class: 'reader-host' });
  view.append(host);
  host.append(readerLoading());

  let data;
  try {
    data = await api.book(bookId, { silent: true });
  } catch (error) {
    host.replaceChildren(errorState({
      title: '打不开这本书',
      message: error?.message || '书源暂时不可用，返回重试',
      onRetry: () => { location.hash = `#/book/${encodeURIComponent(bookId)}`; },
    }));
    return {};
  }

  const book = data?.book;
  if (!book) {
    host.replaceChildren(emptyState({ title: '书籍不存在', desc: '可能已被书源移除', actionLabel: '返回', onAction: () => { location.hash = '#/'; } }));
    return {};
  }

  const progress = data.progress || null;
  const fromQuery = Number(query.c);
  const hasQueryChapter = Number.isFinite(fromQuery) && fromQuery >= 0;
  const initial = {
    chapter: hasQueryChapter ? fromQuery : Number(progress?.chapter) || 0,
    ratio: hasQueryChapter ? 0 : Number(progress?.ratio) || 0,
    locator: hasQueryChapter ? null : (progress?.locator || null),
  };

  // 阅读器由另一个模块提供，动态导入以便缺失时给出可读提示
  let mod = null;
  try {
    mod = await import('../reader/index.js');
  } catch (error) {
    console.warn('[read] 阅读器模块加载失败', error);
  }
  if (!mod?.createReader) {
    host.replaceChildren(errorState({
      title: '阅读器还没就绪',
      message: '缺少 web/js/reader/index.js，请稍后再试。',
      onRetry: () => { location.hash = `#/book/${encodeURIComponent(book.id)}`; },
    }));
    return {};
  }

  const last = { ...initial };
  let reader = null;
  let closed = false;

  const payload = () => ({
    bookId: book.id,
    chapter: Number(last.chapter) || 0,
    ratio: Number(last.ratio) || 0,
    locator: last.locator || null,
  });

  // 离开时兜底上报（阅读器内部也会节流上报，这里只保证最后一次进度不丢）
  const flush = () => api.saveProgress(payload(), { silent: true }).catch(() => {});

  const onPageHide = () => {
    if (closed) return;
    try {
      const body = JSON.stringify(payload());
      navigator.sendBeacon?.('/api/progress', new Blob([body], { type: 'application/json' }));
    } catch {
      flush();
    }
  };
  window.addEventListener('pagehide', onPageHide);
  const onVisibility = () => {
    if (document.visibilityState === 'hidden') onPageHide();
  };
  document.addEventListener('visibilitychange', onVisibility);

  try {
    reader = await mod.createReader({
      host,
      book,
      api,
      initial,
      prefs: { ...state.prefs },
      onProgress(next) {
        if (!next) return;
        if (Number.isFinite(Number(next.chapter))) last.chapter = Number(next.chapter);
        if (Number.isFinite(Number(next.ratio))) last.ratio = Number(next.ratio);
        last.locator = next.locator ?? last.locator;
        // 阅读器内部已按 1.2s 节流，这里直接落库，避免只能靠退出时的兜底上报
        api.saveProgress(payload(), { silent: true }).catch(() => {});
      },
      onPrefsChange(next) {
        if (!next || typeof next !== 'object') return;
        state.prefs = { ...state.prefs, ...next };
        api.savePrefs(state.prefs).catch(() => {});
      },
      onExit() {
        location.hash = `#/book/${encodeURIComponent(book.id)}`;
      },
    });
  } catch (error) {
    console.error('[read] 阅读器初始化失败', error);
    host.replaceChildren(errorState({
      title: '阅读器启动失败',
      message: error?.message || '未知错误',
      onRetry: () => { location.hash = `#/book/${encodeURIComponent(book.id)}`; },
    }));
    return {};
  }

  // 路由离开时由 app.js 调用
  return {
    destroy: async () => {
      if (closed) return;
      closed = true;
      window.removeEventListener('pagehide', onPageHide);
      document.removeEventListener('visibilitychange', onVisibility);
      try {
        reader?.destroy?.();
      } catch (error) {
        console.warn('[read] 阅读器销毁失败', error);
      }
      await flush();
    },
  };
}
