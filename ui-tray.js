// 输入框下方的托盘（表情相册 / emoji / 话题）与大图预览。
import { $, h, icon, onHold, shuffle } from './ui-kit.js';

const EMOJI = [...new Set(('😀 😄 😁 😆 😅 🤣 😂 🙂 😉 😊 😇 🥰 😍 😘 😋 😜 🤪 🤗 🤭 🤔 🤐 😐 😑 😶 😏 🙄 😬 😌 😔 😪 '
  + '😴 😷 🤧 🥵 🥶 😵 🤯 🥳 😎 🤓 😕 😮 😳 🥺 😨 😰 😢 😭 😱 😣 😓 😩 🥱 😤 😡 💀 💩 🤡 👻 👀 🙈 🙏 👍 👎 👌 ✌️ '
  + '🤝 👏 🙌 💪 👋 ❤️ 💔 💯 ✨ 🔥 🎉 🎁 🌹 🍉 🍚 🍜 🍺 🧋 ☕ 🌙 ☀️ 🌧️').split(' '))];

export function createTray(ctx) {
  const { data, images, actions } = ctx;
  const tray = $('tray');
  const buttons = { stickers: $('t-stickers'), emoji: $('t-emoji'), topic: $('t-topic') };
  const cache = {};
  let current = '';

  function thumb(sticker) {
    const img = h('img', { alt: '', draggable: 'false' });
    const label = sticker.label || '表情';
    const button = h('button', {
      class: 'thumb', 'aria-label': `发送表情 ${label}`, title: label,
      onclick: () => actions.sendSticker(sticker.id),
    }, img);
    images.load(img, sticker.src, () => {
      button.classList.add('failed');
      button.textContent = label;
    });
    onHold(button, () => actions.viewSticker(sticker.id));
    return button;
  }

  const makers = {
    stickers: () => h('div', { class: 'sticker-grid' }, data.stickers.length
      ? data.stickers.map(thumb)
      : h('p', { class: 'empty', text: '还没有表情' })),
    emoji: () => h('div', { class: 'emoji-wrap' },
      h('div', { class: 'emoji-grid' }, EMOJI.map((char) => h('button', {
        text: char, onclick: () => actions.insertText(char),
      }))),
      h('button', { class: 'emoji-erase', 'aria-label': '删除', onclick: actions.eraseText }, icon('i-erase'))),
    topic: () => {
      const list = h('div', { class: 'topic-list' });
      const deal = () => list.replaceChildren(...shuffle(data.seeds).slice(0, 6).map((seed) => h('button', {
        text: seed, onclick: () => actions.startTopic(seed),
      })));
      const own = h('input', {
        type: 'text', maxlength: 140, placeholder: '自己起个头', 'aria-label': '自定义话题', enterkeyhint: 'go', autocomplete: 'off',
      });
      const go = () => {
        const text = own.value.trim();
        if (!text) { own.focus(); return; }
        own.value = '';
        own.blur();
        actions.startTopic(text);
      };
      own.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return;
        event.preventDefault();
        go();
      });
      deal();
      return h('div', { class: 'topic' },
        h('div', { class: 'topic-own' }, own, h('button', { class: 'primary small', text: '开聊', onclick: go })),
        list,
        data.seeds.length > 6 && h('button', { class: 'text-btn', onclick: deal }, icon('i-refresh'), '换一批'));
    },
  };

  function show(kind) {
    current = kind;
    for (const [name, button] of Object.entries(buttons)) button.setAttribute('aria-expanded', String(name === kind));
    tray.hidden = !kind;
    if (!kind) return;
    cache[kind] ??= makers[kind]();
    tray.replaceChildren(cache[kind]);
    tray.scrollTop = 0;
  }

  for (const [kind, button] of Object.entries(buttons)) {
    button.addEventListener('click', () => {
      const next = current === kind ? '' : kind;
      if (next) $('input').blur();
      show(next);
    });
  }

  return { show, close: () => { if (current) show(''); } };
}

export function createViewer(ctx) {
  const { data, images, layers, actions } = ctx;
  const box = $('viewer');
  let at = 0;
  let img;
  let caption;
  let failed;

  function paint() {
    const sticker = data.stickers[at];
    failed.hidden = true;
    img.hidden = false;
    img.alt = sticker.label || '表情';
    caption.textContent = sticker.label || '';
    images.load(img, sticker.src, () => { img.hidden = true; failed.hidden = false; });
  }
  function move(step) {
    at = (at + step + data.stickers.length) % data.stickers.length;
    paint();
  }

  function build() {
    img = h('img', { class: 'viewer-img', draggable: 'false' });
    caption = h('p', { class: 'viewer-label clip' });
    failed = h('button', { class: 'text-btn light', onclick: paint, hidden: true }, icon('i-refresh'), '重新加载');
    const frame = h('div', { class: 'viewer-frame' }, img, failed);
    let startX = null;
    frame.addEventListener('pointerdown', (event) => { startX = event.clientX; });
    frame.addEventListener('pointerup', (event) => {
      const dx = startX == null ? 0 : event.clientX - startX;
      startX = null;
      if (Math.abs(dx) > 45) move(dx < 0 ? 1 : -1);
    });
    box.append(
      h('button', { class: 'viewer-close', 'aria-label': '关闭', onclick: () => layers.close(box) }, icon('i-close')),
      h('button', { class: 'viewer-turn prev', 'aria-label': '上一张', onclick: () => move(-1) }, icon('i-back')),
      frame,
      h('button', { class: 'viewer-turn next', 'aria-label': '下一张', onclick: () => move(1) }, icon('i-next')),
      h('div', { class: 'viewer-foot' }, caption, h('button', {
        class: 'primary', text: '发送',
        onclick: () => { layers.close(box); actions.sendSticker(data.stickers[at].id); },
      })),
    );
    box.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowLeft') move(-1);
      if (event.key === 'ArrowRight') move(1);
    });
  }

  return {
    open(id) {
      const found = data.stickers.findIndex((sticker) => sticker.id === id);
      if (found < 0) return;
      if (!img) build();
      at = found;
      layers.open(box);
      paint();
    },
  };
}
