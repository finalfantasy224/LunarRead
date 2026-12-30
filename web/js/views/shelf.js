// web/js/views/shelf.js —— 书架：网格卡片、置顶、移出、继续阅读
import * as api from '../api.js';
import { h, icon, cover, skeleton, emptyState, errorState, confirmDialog, toast, progressPercent } from '../ui.js';

const SORTS = {
  pinned: (a, b) => Number(!!b.pinned) - Number(!!a.pinned),
};

function sortItems(items) {
  return [...items].sort((a, b) => {
    const byPin = SORTS.pinned(a, b);
    if (byPin) return byPin;
    return String(b.addedAt || '').localeCompare(String(a.addedAt || ''));
  });
}

function progressText(item) {
  const total = Number(item.totalChapters) || 0;
  const chapter = Number(item.progress?.chapter) || 0;
  const percent = Math.round(progressPercent(item));
  // 整本文件（EPUB/TXT）的章节要在浏览器里解析，服务端只有一个占位章节，不显示章节数
  if (item.format !== 'stream') return percent > 0 ? `已读 ${percent}%` : '未开始';
  if (total > 0) return `第 ${Math.min(chapter + 1, total)} 章 / 共 ${total} 章`;
  return `已读 ${percent}%`;
}

/* ==================== 书架卡片 ==================== */

function shelfCard(item, { onPin, onRemove }) {
  const bookId = item.bookId || item.id;
  const chapter = Number(item.progress?.chapter) || 0;
  const percent = progressPercent(item);

  const broken = Boolean(item.broken);
  const main = h('button', {
    class: `scard-main${broken ? ' is-broken' : ''}`,
    type: 'button',
    title: broken ? `《${item.title || '未命名'}》的书源已不可用` : `继续阅读《${item.title || '未命名'}》`,
  },
    h('div', { class: 'scard-cover' }, cover(item)),
    h('div', { class: 'scard-body' },
      h('div', { class: 'scard-title', text: item.title || '未命名' }),
      h('div', { class: 'scard-sub', text: item.author || '佚名' }),
      h('div', { class: 'bar' }, h('i', { style: { width: `${Math.max(2, percent)}%` } })),
      h('div', { class: 'scard-meta' },
        broken
          ? h('span', { class: 'scard-broken', text: '书源已失效 · 可移出后重新搜索' })
          : h('span', { text: progressText(item) })),
    ),
  );
  main.addEventListener('click', () => {
    if (broken) {
      toast('这本书原来的书源已经不可用了，移出书架后重新搜索即可', { type: 'warn' });
      return;
    }
    location.hash = `#/read/${encodeURIComponent(bookId)}?c=${chapter}`;
  });

  const pinBtn = h('button', {
    class: `icon-btn scard-tool${item.pinned ? ' is-on' : ''}`,
    type: 'button',
    title: item.pinned ? '取消置顶' : '置顶',
    'aria-label': item.pinned ? '取消置顶' : '置顶',
    onClick: (event) => {
      event.stopPropagation();
      onPin(item);
    },
  }, icon('pin', 16));

  const delBtn = h('button', {
    class: 'icon-btn scard-tool is-danger',
    type: 'button',
    title: '移出书架',
    'aria-label': '移出书架',
    onClick: (event) => {
      event.stopPropagation();
      onRemove(item);
    },
  }, icon('trash', 16));

  return h('article', { class: `scard${item.pinned ? ' is-pinned' : ''}` },
    main,
    h('div', { class: 'scard-tools' }, pinBtn, delBtn),
  );
}

/* ==================== 页面 ==================== */

export async function renderShelf({ view }) {
  const grid = h('div', { class: 'shelf-grid' });
  const count = h('span', { class: 'page-sub' });
  const head = h('div', { class: 'page-head' },
    h('div', { class: 'page-head-main' },
      h('h1', { class: 'page-title', text: '书架' }),
      count,
    ),
    h('a', { class: 'btn btn-ghost btn-sm', href: '#/' }, icon('compass', 16), '去发现'),
  );
  view.append(head, grid);

  const load = async () => {
    grid.replaceChildren(skeleton({ variant: 'grid', count: 10 }));
    let items = [];
    try {
      const data = await api.shelf();
      items = sortItems(data?.items || []);
    } catch (error) {
      count.textContent = '';
      grid.replaceChildren(errorState({ title: '书架加载失败', message: error?.message || '请稍后重试', onRetry: load }));
      return;
    }
    count.textContent = items.length ? `共 ${items.length} 本 · ${items.filter((item) => item.progress).length} 本在读` : '';
    if (!items.length) {
      grid.replaceChildren(emptyState({
        artName: 'shelf',
        title: '书架还是空的',
        desc: '去发现页逛逛，把想读的书加进来，进度会自动同步。',
        actionLabel: '去发现',
        onAction: () => { location.hash = '#/'; },
      }));
      return;
    }

    const onPin = async (item) => {
      const next = !item.pinned;
      try {
        await api.patchShelf(item.bookId || item.id, { pinned: next });
        item.pinned = next;
        toast(next ? '已置顶' : '已取消置顶', { type: 'ok' });
        await load();
      } catch {
        /* api 已提示 */
      }
    };

    const onRemove = async (item) => {
      const ok = await confirmDialog({
        title: '移出书架',
        message: `确定把《${item.title || '未命名'}》移出书架吗？`,
        okText: '移出',
        danger: true,
      });
      if (!ok) return;
      try {
        await api.removeShelf(item.bookId || item.id);
        toast('已移出书架', { type: 'ok' });
        await load();
      } catch {
        /* api 已提示 */
      }
    };

    grid.replaceChildren(...items.map((item) => shelfCard(item, { onPin, onRemove })));
  };

  await load();
  return {};
}
