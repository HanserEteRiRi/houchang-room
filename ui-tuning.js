// 个人调音：“这句不像他”。偏好只有固定代号，按角色存在本机，不含任何聊天文字。
// 上半部分是纯函数，调度器和测试也会用到；下半部分是底部面板。
import { $, h } from './ui-kit.js';

/** [代号, 标签]。代号须与 box.js 和 host/gateway.py 一致。 */
export const TUNES = Object.freeze([
  ['long', '太长了'],
  ['ask', '太爱提问'],
  ['advice', '老给建议'],
  ['sure', '语气太满'],
  ['eager', '接话太勤'],
  ['more', '希望多说点'],
  ['emoji', '表情太多'],
]);

// 互相矛盾的选择：后选的顶掉先选的
const CLASH = { long: ['more'], eager: ['more'], more: ['long', 'eager'] };

/** 只留认识的代号，去重并按固定顺序排列；矛盾时去掉“多说点”。 */
export function cleanTunes(raw) {
  if (!Array.isArray(raw)) return [];
  const kept = TUNES.map(([code]) => code).filter((code) => raw.includes(code));
  return kept.some((code) => CLASH.more.includes(code)) ? kept.filter((code) => code !== 'more') : kept;
}

/** 选中或取消一项，返回新的列表。 */
export function toggleTune(raw, code) {
  const now = cleanTunes(raw);
  if (now.includes(code)) return now.filter((item) => item !== code);
  return cleanTunes([...now.filter((item) => !CLASH[code]?.includes(item)), code]);
}

/** 从本机存档读回 { 角色: [代号] }，只认现有角色。 */
export function cleanTuning(raw, pids) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const pid of pids) {
    const codes = Object.hasOwn(raw, pid) ? cleanTunes(raw[pid]) : [];
    if (codes.length) out[pid] = codes;
  }
  return out;
}

/** 名片上的一行小结。 */
export function tuneSummary(raw) {
  const codes = cleanTunes(raw);
  return TUNES.filter(([code]) => codes.includes(code)).map(([, label]) => label).join('、') || '原样';
}

export function createTuning(ctx) {
  const { cfg, layers, actions } = ctx;
  const sheet = $('sheet');

  function open(pid) {
    const who = ctx.person(pid);
    const read = () => cfg.tuning[pid] ?? [];

    const chips = TUNES.map(([code, label]) => h('button', {
      text: label, 'data-tune': code, onclick: () => apply(toggleTune(read(), code)),
    }));
    const reset = h('button', { class: 'tune-reset', text: '恢复原样', onclick: () => apply([]) });

    function paint() {
      const codes = read();
      chips.forEach((chip) => chip.setAttribute('aria-pressed', String(codes.includes(chip.dataset.tune))));
      // 不用 disabled：点完就禁用会让键盘焦点丢失
      reset.setAttribute('aria-disabled', String(!codes.length));
    }

    function apply(codes) {
      actions.setTuning(pid, codes);
      paint();
    }

    paint();
    sheet.replaceChildren(h('div', { class: 'panel sheet-panel tune-panel', 'data-pid': pid },
      h('div', { class: 'sheet-who' }, ctx.avatar(who, 'm'),
        h('div', { class: 'sheet-text' },
          h('h2', { text: '哪里不像 TA？' }), h('p', { class: 'clip', text: who.name }))),
      h('div', { class: 'tune-list', role: 'group', 'aria-label': `调整 ${who.name} 的语气` }, chips),
      h('p', { class: 'tune-note', text: '再点一下就取消。只在这台设备上生效，从 TA 的下一句开始。' }),
      h('div', { class: 'sheet-actions' }, reset,
        h('button', { class: 'strong', text: '好了', onclick: () => layers.close(sheet) }))));
    layers.open(sheet);
    sheet.focus({ preventScroll: true }); // 从名片切过来时弹层已开着，需要补一次焦点
  }

  return { open };
}
