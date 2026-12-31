// 右侧设置抽屉。只搭一次，之后用 sync() 刷新状态，滚动位置和焦点不会丢。
import { $, h, icon } from './ui-kit.js';

export function createSettings(ctx) {
  const { data, cfg, layers, actions } = ctx;
  const drawer = $('drawer');
  const painters = [];
  const marks = {};
  let built = false;

  function toggle(label, read, write) {
    const node = h('button', { class: 'cell', role: 'switch', onclick: () => write(!read()) },
      h('span', { text: label }), h('i', { class: 'switch' }));
    painters.push(() => node.setAttribute('aria-checked', String(read())));
    return node;
  }

  /** caption 可选：按当前状态改按钮文字 */
  function segment(label, options, read, write, caption) {
    const nodes = options.map(([value, text]) => h('button', { text, onclick: () => write(value) }));
    painters.push(() => nodes.forEach((node, i) => {
      const [value, text] = options[i];
      if (caption) node.textContent = caption(value) ?? text;
      node.setAttribute('aria-pressed', String(value === read()));
    }));
    return h('div', { class: 'cell' }, h('span', { text: label }),
      h('div', { class: 'segment', role: 'group', 'aria-label': label }, nodes));
  }

  const link = (label, onclick, cls = '') => h('button', { class: `cell ${cls}`, onclick },
    h('span', { text: label }), icon('i-next'));

  /** 头像选择块，单选和多选共用 */
  function face(person, name, chosen, onclick) {
    const node = h('button', { class: 'face', onclick, title: name },
      h('span', { class: 'face-pic' }, ctx.avatar(person, 'm'), h('i', { class: 'tick' }, icon('i-check'))),
      h('span', { class: 'face-name clip', text: name }));
    painters.push(() => node.setAttribute('aria-pressed', String(chosen())));
    return node;
  }

  function build() {
    built = true;
    const modeNote = h('p', { class: 'cell-note', role: 'status' });
    const connect = h('button', { class: 'cell center', onclick: () => actions.setMode('cloud') });
    painters.push(() => {
      const state = ctx.linkState();
      connect.textContent = { connecting: '连接中…', ok: 'GPT 服务已连接', failed: '重试连接 GPT' }[state] || '连接 GPT';
      connect.disabled = state === 'ok' || state === 'connecting';
    });
    const pickedCount = h('span', { class: 'group-side' });
    painters.push(() => {
      modeNote.textContent = ctx.modeNote();
      pickedCount.textContent = `${cfg.enabled.length}/${data.roles.length}`;
    });

    const facesOf = (list) => list.map((role) => {
      const who = ctx.person(role.pid);
      return [role.pid, who];
    });
    const roles = facesOf(data.roles);

    marks.identity = h('section', { class: 'group' },
      h('h2', { text: '我是谁' }),
      h('div', { class: 'faces strip' },
        face(ctx.person(0), '游客', () => cfg.self === 0, () => actions.setSelf(0)),
        roles.map(([pid, who]) => face(who, who.name, () => cfg.self === pid, () => actions.setSelf(pid)))));

    marks.mode = h('section', { class: 'group' },
      h('h2', { text: 'AI 回复' }),
      h('div', { class: 'card' },
        connect,
        modeNote,
        toggle('让大家自己聊', () => ctx.autoOn(), actions.setAuto),
        segment('节奏', [['slow', '慢'], ['normal', '正常'], ['fast', '快']], () => cfg.speed,
          (value) => actions.setPref('speed', value))));

    const panel = h('div', { class: 'panel drawer-panel' },
      h('header', { class: 'bar' },
        h('span', { class: 'bar-btn' }),
        h('div', { class: 'bar-title' }, h('h1', { text: '聊天设置' })),
        h('button', { class: 'bar-btn', 'aria-label': '关闭', onclick: () => layers.close(drawer) }, icon('i-close'))),
      h('div', { class: 'drawer-body' },
        h('section', { class: 'group' },
          h('button', { class: 'card people-card', onclick: actions.openMembers },
            h('span', { class: 'people-head' }, h('span', { text: '群成员' }),
              h('span', { class: 'group-side' }, `${data.count} 人`, icon('i-next'))),
            h('span', { class: 'people-row' }, (data.directory ?? []).slice(0, 6).map((item) => ctx.avatar(item, 'm'))))),
        marks.identity,
        h('section', { class: 'group' },
          h('h2', {}, '谁来发言', pickedCount),
          h('div', { class: 'card' },
            h('div', { class: 'faces grid' }, roles.map(([pid, who]) => face(who, who.name,
              () => cfg.enabled.includes(pid), () => actions.toggleRole(pid)))),
            h('button', { class: 'cell center', text: '全选', onclick: actions.enableAll }))),
        marks.mode,
        h('section', { class: 'group' },
          h('div', { class: 'card' },
            link('发起话题', actions.openTopics),
            toggle('动效', () => cfg.motion, (value) => actions.setPref('motion', value)))),
        h('section', { class: 'group' },
          h('h2', { text: '本设备记录' }),
          h('div', { class: 'card' },
            toggle('自动加密保存', () => cfg.autosave, (value) => actions.setPref('autosave', value)),
            link('恢复上次保存', actions.restoreSaved),
            link('清除本设备历史', actions.clearHistory, 'danger'))),
        h('p', { class: 'about', text: '聊天内容均为 AI 虚构，不代表任何真人，也不连接 QQ。' })));
    drawer.append(panel);
  }

  function sync() {
    if (built) painters.forEach((paint) => paint());
  }

  return {
    sync,
    open(section) {
      if (!built) build();
      sync();
      layers.open(drawer);
      const body = drawer.querySelector('.drawer-body');
      body.scrollTop = section && marks[section] ? marks[section].offsetTop - body.offsetTop - 8 : 0;
    },
  };
}
