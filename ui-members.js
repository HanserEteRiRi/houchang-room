// 白底成员页：搜索、分组、右侧索引、排序、叫 TA。
import { $, h, icon } from './ui-kit.js';

const ADMIN = '管理';
const rank = (section) => (section === ADMIN ? '0' : section === '#' ? '2' : `1${section}`);

export function createMembers(ctx) {
  const { data, cfg, layers, actions } = ctx;
  const page = $('members');
  const people = data.directory ?? [];
  let byLevel = false;
  let built = false;
  let body;
  let index;
  let search;
  let sortLabel;

  function row(item) {
    const isRole = ctx.isRole(item.pid);
    const isMe = item.pid != null && item.pid === cfg.self;
    return h('div', { class: 'member' },
      h('button', { class: 'member-main', onclick: () => actions.openCard(item.pid, item) },
        ctx.avatar(item, 'm'),
        h('span', { class: 'member-name clip', text: item.name }),
        ctx.badge(item),
        isMe && h('span', { class: 'me-tag', text: '我' })),
      isRole && !isMe && h('button', {
        class: 'call', text: '叫 TA', 'aria-label': `叫 ${item.name}`,
        onclick: () => actions.mention(item.pid),
      }));
  }

  function render() {
    const word = search.value.trim().toLowerCase();
    const found = people.filter((item) => !word
      || `${item.name} ${item.title ?? ''}`.toLowerCase().includes(word));
    sortLabel.textContent = byLevel ? '按等级' : '按字母';

    if (!found.length) {
      body.replaceChildren(h('p', { class: 'empty', text: '没有找到' }));
      index.replaceChildren();
      return;
    }
    if (byLevel) {
      const sorted = [...found].sort((a, b) => (Number(b.level) || 0) - (Number(a.level) || 0));
      body.replaceChildren(h('div', { class: 'member-group' }, sorted.map(row)));
      index.replaceChildren();
      return;
    }

    const groups = new Map();
    for (const item of found) {
      const key = item.section || '#';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(item);
    }
    const keys = [...groups.keys()].sort((a, b) => (rank(a) < rank(b) ? -1 : 1));
    body.replaceChildren(...keys.map((key) => h('section', { class: 'member-group', 'data-key': key },
      h('h2', { text: key === ADMIN ? `群主、管理员（${groups.get(key).length}）` : key }),
      groups.get(key).map(row))));
    index.replaceChildren(...keys.map((key) => h('button', {
      text: key === ADMIN ? '管' : key, 'data-key': key, 'aria-label': `跳到 ${key}`,
      onclick: () => jump(key),
    })));
  }

  function jump(key) {
    const target = [...body.children].find((node) => node.dataset.key === key);
    if (target) body.scrollTop = target.offsetTop - body.offsetTop;
  }

  function build() {
    built = true;
    sortLabel = h('span');
    search = h('input', {
      type: 'search', placeholder: '搜索', 'aria-label': '搜索成员', autocomplete: 'off', oninput: render,
    });
    body = h('div', { class: 'member-body' });
    index = h('nav', { class: 'member-index', 'aria-label': '字母索引' });
    // 按住索引上下滑动也能跳转
    let dragging = false;
    const follow = (event) => {
      const key = document.elementFromPoint(event.clientX, event.clientY)?.dataset?.key;
      if (key && index.contains(document.elementFromPoint(event.clientX, event.clientY))) jump(key);
    };
    index.addEventListener('pointerdown', () => { dragging = true; });
    index.addEventListener('pointermove', (event) => { if (dragging) follow(event); });
    window.addEventListener('pointerup', () => { dragging = false; });
    window.addEventListener('pointercancel', () => { dragging = false; });

    page.append(
      h('header', { class: 'bar' },
        h('button', { class: 'bar-btn', 'aria-label': '返回', onclick: () => layers.close(page) }, icon('i-back')),
        h('div', { class: 'bar-title' }, h('h1', { text: `群成员(${data.count})` })),
        h('button', {
          class: 'bar-sort', 'aria-label': '切换排序',
          onclick: () => { byLevel = !byLevel; body.scrollTop = 0; render(); },
        }, icon('i-sort'), sortLabel)),
      h('label', { class: 'search' }, icon('i-search'), search),
      body,
      index,
    );
  }

  return {
    open() {
      if (!built) build();
      search.value = '';
      render();
      layers.open(page);
      body.scrollTop = 0;
    },
    refresh() { if (built && layers.has(page)) render(); },
  };
}
