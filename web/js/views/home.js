// web/js/views/home.js —— 发现页：搜索框 + 「为你发现」书源分组 + 最近在读
import * as api from '../api.js';
import { h, icon, bookCard, cover, skeleton, sectionHead, emptyState, errorState, progressPercent } from '../ui.js';

function searchBar(initial = '') {
  const input = h('input', {
    class: 'search-input',
    type: 'search',
    name: 'q',
    placeholder: '搜索书名、作者…',
    'aria-label': '搜索书名或作者',
    value: initial,
  });
  const submit = () => {
    const q = input.value.trim();
    if (!q) {
      input.focus();
      return;
    }
    location.hash = `#/search?q=${encodeURIComponent(q)}`;
  };
  return h('form', {
    class: 'search-bar',
    role: 'search',
    onSubmit: (event) => {
      event.preventDefault();
      submit();
    },
  },
    h('span', { class: 'search-bar-ico' }, icon('search', 18)),
    input,
    h('button', { class: 'btn btn-primary btn-sm', type: 'submit' }, '搜索'),
  );
}

function recentCard(item) {
  const percent = progressPercent(item);
  const card = h('button', { class: 'bcard bcard-recent', type: 'button', title: item.title || '' },
    h('div', { class: 'bcard-cover' }, cover(item)),
    h('div', { class: 'bcard-title', text: item.title || '未命名' }),
    h('div', { class: 'bcard-sub', text: item.author || '佚名' }),
    h('div', { class: 'mini-bar', title: `已读 ${Math.round(percent)}%` }, h('i', { style: { width: `${Math.max(3, percent)}%` } })),
  );
  card.addEventListener('click', () => {
    const id = item.bookId || item.id;
    const chapterIdx = Number(item.progress?.chapter ?? 0) || 0;
    location.hash = `#/read/${encodeURIComponent(id)}?c=${chapterIdx}`;
  });
  return card;
}

function groupBlock(group, onRetry) {
  const head = h('div', { class: 'group-head' },
    h('h3', { class: 'group-title', text: group.sourceName || group.sourceId || '未命名书源' }),
    h('span', { class: 'group-count', text: `${group.items?.length || 0} 本` }),
  );
  if (group.error) {
    return h('section', { class: 'group' },
      head,
      h('div', { class: 'inline-error' },
        icon('alert', 16),
        h('span', { class: 'inline-error-text', text: `这个书源暂时不可用：${group.error}` }),
        h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onClick: onRetry }, icon('refresh', 14), '重试'),
      ),
    );
  }
  return h('section', { class: 'group' },
    head,
    h('div', { class: 'hrow' }, ...group.items.map((item) => bookCard(item))),
  );
}

export async function renderHome({ view }) {
  const exploreWrap = h('div', { class: 'section' });
  const recentWrap = h('div', { class: 'section' });

  view.append(
    h('div', { class: 'page-head' },
      h('h1', { class: 'page-title', text: '发现' }),
      h('p', { class: 'page-sub', text: '在书源里，找一本今晚想读的书' }),
    ),
    searchBar(),
    // 最近在读放前面：老用户进来第一眼就能继续
    recentWrap,
    exploreWrap,
  );

  const loadExplore = async () => {
    exploreWrap.replaceChildren(sectionHead('为你发现'), skeleton({ variant: 'row', count: 5, rows: 2 }));
    try {
      const data = await api.explore();
      const groups = (data?.groups || []).filter((group) => group.items?.length || group.error);
      if (!groups.length) {
        exploreWrap.replaceChildren(
          sectionHead('为你发现'),
          emptyState({
            artName: 'search',
            title: '书源里还没有内容',
            desc: '去书源页看看内置书源是否已启用，或导入一个 legado 书源。',
            actionLabel: '去书源',
            onAction: () => { location.hash = '#/sources'; },
          }),
        );
        return;
      }
      exploreWrap.replaceChildren(
        sectionHead('为你发现', h('span', { class: 'section-hint', text: '左右滑动查看更多' })),
        ...groups.map((group) => groupBlock(group, loadExplore)),
      );
    } catch (error) {
      exploreWrap.replaceChildren(
        sectionHead('为你发现'),
        errorState({ title: '没能取到推荐', message: error?.message || '请稍后重试', onRetry: loadExplore }),
      );
    }
  };

  const loadRecent = async () => {
    recentWrap.replaceChildren(sectionHead('最近在读'), skeleton({ variant: 'row', count: 5 }));
    try {
      const data = await api.shelf({ silent: true });
      const items = (data?.items || []).slice(0, 10);
      if (!items.length) {
        recentWrap.replaceChildren();
        return;
      }
      recentWrap.replaceChildren(
        sectionHead('最近在读', h('a', { class: 'section-link', href: '#/shelf' }, '全部书架')),
        h('div', { class: 'hrow' }, ...items.map(recentCard)),
      );
    } catch {
      // 书架为空或接口暂不可用时不打扰发现页
      recentWrap.replaceChildren();
    }
  };

  loadExplore();
  loadRecent();
  return {};
}
