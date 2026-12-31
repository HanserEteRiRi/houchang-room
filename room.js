// 主控：开门 → 聊天流 → 单步调度。界面细节在 ui-*.js。
import {
  $, clamp, clock, createImages, createLayers, h, icon, onHold, pick, sleep, within,
} from './ui-kit.js';
import { createMembers } from './ui-members.js';
import { createSettings } from './ui-settings.js?v=31r5';
import { createTray, createViewer } from './ui-tray.js';
import { cleanTuning, createTuning, tuneSummary } from './ui-tuning.js';

const KEEP = 400; // 页面最多保留的消息数
const SAVE = 200; // 本机最多保存的消息数
const TEXT_MAX = 180;
const QUOTE_SHOW = 80; // 引用在界面上显示的长度
const STAMP_GAP = 5 * 60 * 1000;
const STEP_LIMIT = 60 * 1000;
const HANDOVER_LIMIT = 2000; // 换段时等上一步退出的上限，下游不理会中断也不会卡死
const CONNECT_LIMIT = 32 * 1000; // 连接探测的外层上限，要容得下 box 内部的多次尝试
const PACE = { slow: 1.6, normal: 1, fast: 0.55 };
// 自动聊天不限轮数和时长，只控制节奏，避免请求风暴
const CLOUD_GAP = 4000; // 云端自动请求的最小间隔（按发起时刻计）
const REST_MIN = 10 * 1000; // 连续冷场后的休息时长：10–22 秒
const REST_SPREAD = 12 * 1000;
// 后台重连：只查在线状态，不产生付费调用
const RETRY_WAITS = [8 * 1000, 20 * 1000, 45 * 1000, 90 * 1000]; // 之后一直按最后一档
const BEAT = 60 * 1000; // 已连上且空闲时的健康检查间隔
const WAKE_GAP = 5 * 1000; // 刚查过就不因页面事件再查一遍
const SLUMP_LIMIT = 3; // 探测说在线、回复却接连失败到这个次数，就不再自动重连
const RECOVERABLE = new Set(['OFFLINE', 'TIMEOUT', 'AUTH', 'BUSY']); // 配额、配置和上游问题等用户手动重试
const REASONS = {
  OFFLINE: 'GPT 不在线',
  QUOTA: 'GPT 账户配额不足',
  AUTH: 'GPT 授权失效',
  BUSY: 'GPT 正忙',
  TIMEOUT: 'GPT 响应超时',
  INVALID: 'GPT 回复异常',
  UPSTREAM: 'GPT 服务异常',
};
const reasonText = (code) => REASONS[code] ?? 'GPT 暂不可用';

/* ---------- 门厅 ---------- */

const GATES = {
  loading: ['i-topic', '正在打开', ''],
  LINK: ['i-lock', '需要完整的链接', '请让朋友重新发一次，完整复制后再打开。'],
  LOCKED: ['i-lock', '这个链接打不开', '可能没有复制完整，或已经失效。'],
  NETWORK: ['i-wifi', '网络不太顺', '检查一下网络，再试一次。'],
  BROKEN: ['i-refresh', '暂时没能打开', '刷新一下通常就好了。'],
};

function showGate(kind) {
  const [mark, title, text] = GATES[kind];
  $('gate').dataset.kind = kind;
  $('gate-icon').setAttribute('href', `#${mark}`);
  $('gate-title').textContent = title;
  $('gate-text').textContent = text;
  $('gate-retry').hidden = kind === 'loading';
}

async function boot() {
  showGate('loading');
  let modulesReady = false;
  const slow = setTimeout(() => {
    $('gate-text').textContent = '有点慢，可以再等等';
    $('gate-retry').hidden = false;
  }, 12000);
  try {
    const [{ openRoom }, { createConductor }] = await Promise.all([import('./box.js?v=31r5'), import('./conductor.js?v=31r5')]);
    modulesReady = true;
    const box = await openRoom();
    await enterRoom(box, createConductor(box));
    $('gate').remove();
  } catch (error) {
    const known = ['LINK', 'LOCKED', 'NETWORK'].includes(error?.message);
    if (!known) console.error(error);
    $('app').hidden = true;
    showGate(known ? error.message : modulesReady ? 'BROKEN' : 'NETWORK');
  } finally {
    clearTimeout(slow);
  }
}

$('gate-retry').addEventListener('click', () => location.reload());
window.addEventListener('hashchange', () => location.reload());
boot();

/* ---------- 房间 ---------- */

async function enterRoom(box, conductor) {
  const data = {
    ...box.data,
    people: box.data.people ?? {},
    directory: box.data.directory ?? [],
    stickers: box.data.stickers ?? [],
    roles: box.data.roles ?? [],
    seeds: box.data.seeds ?? [],
  };
  const roles = new Map(data.roles.map((role) => [role.pid, role]));
  const stickers = new Map(data.stickers.map((sticker) => [sticker.id, sticker]));
  const images = createImages(box.asset);
  const app = $('app');
  const layers = createLayers(app);
  const list = $('list');
  const feed = $('feed');
  const input = $('input');
  const sessions = $('sessions');
  const wide = matchMedia('(min-width: 860px)');

  const cfg = {
    self: 0,
    enabled: [...roles.keys()],
    mode: '',
    consent: false,
    speed: 'normal',
    motion: !matchMedia('(prefers-reduced-motion: reduce)').matches,
    autosave: true,
    tuning: {}, // 角色 -> 口吻偏好代号，只存在这台设备
  };

  let messages = [];
  let nextId = 1;
  let quoted = null;
  let run = null; // 当前这一段对话
  let auto = false; // 自动聊天开关，进房默认开启，暂停或切到后台后不自行恢复
  let cloudAt = -Infinity; // 上次云端请求的发起时刻，跨对话段共享
  let resume = null; // 切到后台时没聊完的普通回应
  let typing = '';
  let degraded = ''; // GPT 降级原因
  let stick = true; // 是否贴着底部
  let missed = 0;
  let preview;

  /* ---------- 人物 ---------- */

  const isRole = (pid) => roles.has(pid);
  function person(pid) {
    if (pid === 0) return { name: '游客', guest: true };
    return data.people[pid] ?? { name: roles.get(pid)?.name ?? '成员' };
  }
  const speakers = () => cfg.enabled.filter((pid) => pid !== cfg.self);
  const isMine = (m) => m.human || (cfg.self !== 0 && m.p === cfg.self);

  function avatar(who, cls = '') {
    const node = h('span', { class: `avatar ${cls}` });
    if (who.guest) {
      node.classList.add('guest');
      node.append(icon('i-user'));
      return node;
    }
    const name = who.name || '?';
    node.classList.add(`hue-${[...name].reduce((sum, char) => sum + char.codePointAt(0), 0) % 6}`);
    node.append(h('span', { text: [...name][0], 'aria-hidden': 'true' }));
    if (who.avatar) {
      const img = h('img', { alt: '', draggable: 'false' });
      node.append(img);
      images.load(img, who.avatar, () => img.remove());
    }
    return node;
  }

  function badge(who) {
    const text = [who.level != null && who.level !== '' ? `LV${who.level}` : '', who.title].filter(Boolean).join(' ');
    if (!text) return null;
    const tone = ['mint', 'gold', 'violet', 'gray'].includes(who.tone) ? who.tone : 'mint';
    return h('span', { class: `badge ${tone}`, text });
  }

  /* ---------- 提示、确认 ---------- */

  let toastTimer;
  function toast(text) {
    const node = $('toast');
    node.textContent = text;
    node.classList.add('on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => node.classList.remove('on'), 2200);
  }

  /** 聊天流里的灰色提示；带操作的只保留最新一条。 */
  function tip(text, label, action) {
    if (label) feed.querySelectorAll('.tip.act').forEach((node) => node.remove());
    const node = h('div', { class: `tip${label ? ' act' : ''}` }, h('span', { text }));
    if (label) node.append(h('button', { text: label, onclick: () => { node.remove(); action(); } }));
    feed.append(node);
    if (stick) toBottom();
  }

  function ask({ title, text, yes, no = '取消', danger = false }) {
    return new Promise((resolve) => {
      const box2 = $('dialog');
      let answer = false;
      const choose = (value) => () => { answer = value; layers.close(box2); };
      box2.replaceChildren(h('div', { class: 'alert' },
        h('h2', { text: title }), h('p', { text }),
        h('div', { class: 'alert-row' },
          h('button', { text: no, onclick: choose(false) }),
          h('button', { class: danger ? 'danger' : 'strong', text: yes, onclick: choose(true) }))));
      layers.open(box2, { onclose: () => resolve(answer) });
    });
  }

  /* ---------- 消息流 ---------- */

  const names = [...new Set(Object.values(data.people).map((who) => who.name).filter(Boolean))]
    .sort((a, b) => b.length - a.length)
    .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const mentionRule = names.length ? new RegExp(`(@(?:${names.join('|')}))`, 'g') : null;

  function richText(text) {
    const node = h('span', { class: 'text' });
    const parts = mentionRule ? text.split(mentionRule) : [text];
    parts.forEach((part, i) => {
      if (part) node.append(i % 2 ? h('span', { class: 'at', text: part }) : part);
    });
    return node;
  }

  const brief = (m) => (m.sid ? '[表情]' : m.x);

  function stickerNode(sticker) {
    const w = Number(sticker.w) || 1;
    const tall = (Number(sticker.h) || 1) / w;
    const button = h('button', { class: 'sticker', 'aria-label': `查看表情 ${sticker.label ?? ''}` });
    button.style.width = `${Math.round(clamp(170 / Math.max(tall, 0.1), 130, 170))}px`;
    button.style.aspectRatio = `1 / ${clamp(tall, 0.35, 1.9)}`;
    const load = () => {
      const img = h('img', { alt: sticker.label || '表情', draggable: 'false' });
      button.classList.remove('failed');
      button.replaceChildren(img);
      images.load(img, sticker.src, () => {
        button.classList.add('failed');
        button.replaceChildren(icon('i-refresh'), h('span', { text: sticker.label || '点按重试' }));
      });
    };
    load();
    button.addEventListener('click', () => {
      if (button.classList.contains('failed')) load();
      else viewer.open(sticker.id);
    });
    return button;
  }

  function quoteNode(m) {
    const text = `${person(m.q.p).name}：${m.q.x.slice(0, QUOTE_SHOW)}`;
    return h('button', {
      class: 'quoted', text, 'aria-label': `查看被引用的消息 ${text}`,
      onclick: () => {
        const target = feed.querySelector(`[data-id="${m.q.id}"]`);
        if (!target) { toast('原消息已不在列表中'); return; }
        target.scrollIntoView({ block: 'center' });
        target.classList.remove('flash');
        void target.offsetWidth;
        target.classList.add('flash');
      },
    });
  }

  function appendRow(m, previous, fresh) {
    const mine = isMine(m);
    const who = person(m.p);
    const sticker = stickers.get(m.sid);
    // 贴图消息里的 [描述] 只供模型理解，不重复显示
    const showText = m.x && !(sticker && /^\s*\[[^\]]*\]\s*$/.test(m.x));

    const face = h('button', {
      class: 'face-btn', 'aria-label': `${who.name} 的名片`, onclick: () => openCard(m.p),
    }, avatar(who));
    onHold(face, () => (mine || !isRole(m.p) ? openCard(m.p) : mention(m.p)));

    const body = h('div', { class: 'body' }, h('div', { class: 'meta' }, badge(who), h('span', { class: 'nick clip', text: who.name })));
    if (showText || m.q) {
      const blue = who.skin === 'blue';
      const bubble = h('div', { class: `bubble${blue ? ' blue' : ''}`, tabindex: '0' }, m.q && quoteNode(m), showText && richText(m.x));
      if (blue) bubble.append(icon('d-cloud', 'deco deco-cloud'), icon('d-star', 'deco deco-star'));
      onHold(bubble, () => openMenu(m, bubble));
      bubble.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' && event.target === bubble) openMenu(m, bubble);
      });
      body.append(bubble);
    }
    if (sticker) {
      const node = stickerNode(sticker);
      onHold(node, () => openMenu(m, node));
      body.append(node);
    }

    const item = h('div', { class: `item${fresh ? ' fresh-in' : ''}`, 'data-id': m.id });
    if (!previous || m.t - previous.t > STAMP_GAP) item.append(h('time', { class: 'stamp', text: clock(m.t) }));
    item.append(h('div', { class: `row${mine ? ' mine' : ''}` }, face, body));
    feed.append(item);
  }

  function toBottom() {
    list.scrollTop = list.scrollHeight;
    stick = true;
  }

  function paintMissed() {
    $('fresh').hidden = missed === 0 || stick;
    $('fresh-text').textContent = `${missed} 条新消息`;
    preview?.badge(layers.has(sessions) || !stick ? missed : 0);
  }

  function push(message) {
    const m = { sid: '', q: null, ...message, id: nextId };
    nextId += 1;
    const previous = messages.at(-1);
    messages.push(m);
    appendRow(m, previous, true);
    if (messages.length > KEEP && stick) {
      messages.splice(0, messages.length - KEEP);
      while (feed.childElementCount > KEEP) feed.firstElementChild.remove();
    }
    if (m.human) stick = true;
    if (stick) toBottom();
    if (!m.human && (!stick || layers.has(sessions))) missed += 1;
    paintMissed();
    preview?.last(m);
    persist();
  }

  function redraw() {
    feed.replaceChildren();
    messages.forEach((m, i) => appendRow(m, messages[i - 1], false));
    missed = 0;
    toBottom();
    paintMissed();
    preview?.last(messages.at(-1));
  }

  /* ---------- 本机加密保存 ---------- */

  let saved = [];
  let cleared = false; // 用户主动清空过；只要还没有新消息，重新打开也保持空白
  let saveTimer;
  let saving = Promise.resolve();
  let warned = false;

  function persist() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(flush, 700);
  }

  function flush() {
    clearTimeout(saveTimer);
    // 关闭自动保存时只更新设置，旧记录原样留着供恢复
    if (cfg.autosave) saved = messages.slice(-SAVE).map((m) => ({ ...m }));
    const snap = {
      v: 1, cfg: { ...cfg, enabled: [...cfg.enabled] }, messages: saved, cleared: cleared && !messages.length,
    };
    saving = saving.then(() => box.save(snap)).catch(() => {
      if (!warned) toast('这台设备暂时无法保存记录');
      warned = true;
    });
    return saving;
  }

  function cleanMessages(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (const m of raw.slice(-SAVE)) {
      if (!m || !(m.p === 0 || data.people[m.p]) || !Number.isFinite(m.t)) continue;
      const x = typeof m.x === 'string' ? m.x.slice(0, 500) : '';
      const sid = stickers.has(m.sid) ? m.sid : '';
      if (!x && !sid) continue;
      const q = m.q && Number.isInteger(m.q.id) && (m.q.p === 0 || data.people[m.q.p])
        ? { id: m.q.id, p: m.q.p, x: String(m.q.x ?? '').slice(0, 500) } : null;
      out.push({ id: Number.isInteger(m.id) ? m.id : out.length + 1, p: m.p, x, sid, q, t: m.t, human: Boolean(m.human),
        source: ['gpt', 'fallback', 'local', 'sticker', 'opening'].includes(m.source) ? m.source : '' });
    }
    return out;
  }

  function useMessages(next) {
    messages = next;
    nextId = messages.reduce((max, m) => Math.max(max, m.id), 0) + 1;
    redraw();
  }

  function useConfig(raw) {
    if (!raw || typeof raw !== 'object') return;
    if (raw.self === 0 || isRole(raw.self)) cfg.self = raw.self;
    if (Array.isArray(raw.enabled)) {
      const kept = [...new Set(raw.enabled)].filter(isRole);
      if (kept.length) cfg.enabled = kept;
    }
    if (raw.speed in PACE) cfg.speed = raw.speed;
    for (const key of ['consent', 'motion', 'autosave']) if (typeof raw[key] === 'boolean') cfg[key] = raw[key];
    cfg.consent = raw.mode === 'cloud' && raw.consent === true;
    if (cfg.consent) cfg.mode = 'cloud';
    cfg.tuning = cleanTuning(raw.tuning, roles.keys());
  }

  async function restoreSaved() {
    await flush();
    let snap = null;
    try { snap = await box.restore(); } catch { /* 下面统一提示 */ }
    const next = cleanMessages(snap?.messages);
    if (!next.length) { toast('还没有保存过的记录'); return; }
    stopAll();
    layers.closeAll();
    useMessages(next);
    toast(`已恢复 ${next.length} 条`);
  }

  async function clearHistory() {
    const sure = await ask({
      title: '清除本设备历史？',
      text: '聊天记录清除后无法恢复，聊天页会留空。设置、身份和调过的语气会保留。',
      yes: '清除',
      danger: true,
    });
    if (!sure) return;
    stopAll();
    clearTimeout(saveTimer);
    await saving;
    const wiped = await Promise.resolve(box.wipe()).catch(() => false);
    if (wiped === false) { // 存储不可用时 wipe 不抛错，只返回 false
      toast('没能清除，请再试一次');
      return;
    }
    clearTimeout(saveTimer);
    saved = [];
    cleared = true;
    setQuote(null);
    layers.closeAll();
    useMessages([]);
    await flush(); // 整份存档都已删除，立刻补存设置和“已清空”标记，免得马上关页时丢掉
    toast('已清除');
  }

  /* ---------- 状态栏 ---------- */

  function paintStatus() {
    const state = linkState();
    let extra = '';
    if (state === 'connecting') extra = '正在连接…';
    else if (typing) extra = typing;
    else if (state === 'failed') extra = `${reasonText(degraded)}，${canHeal() ? '将自动重连' : '可重试'}`;
    else if (state !== 'ok') extra = '待连接';
    else if (auto) extra = '自动聊天中';
    else extra = '自动聊天已暂停';
    $('status-text').textContent = 'AI模拟 · GPT · ' + extra;
    $('status').dataset.state = state === 'failed' ? 'warn' : run || state === 'connecting' ? 'busy' : 'idle';
    $('t-auto').setAttribute('aria-pressed', String(auto));
    $('t-auto').setAttribute('aria-label', auto ? '暂停自动聊天' : '让大家自己聊');
    $('t-auto').title = auto ? '暂停自动聊天' : '让大家自己聊';
    $('auto-icon').setAttribute('href', auto ? '#i-pause' : '#i-play');
    settings.sync();
  }

  function setTyping(text) {
    if (typing === text) return;
    typing = text;
    paintStatus();
  }

  /* ---------- 调度 ---------- */

  function stopRun() {
    const old = run;
    run = null;
    resume = null;
    typing = '';
    old?.ctrl.abort();
    paintStatus();
  }

  function stopAll() {
    auto = false;
    pending = null;
    stopRun();
  }

  // 引用只在真人消息上带，且不带本地消息 id。host/test-conductor.mjs 会按这一行取出来测，请保持单行
  const toConductor = (source) => source.map(({ p, x, human, t, sid, q }) => ({ p, x, human, t, sid, ...(human && q ? { q: { p: q.p, x: q.x } } : {}) }));

  let flying = null; // 尚未落定的 conductor.step，跨对话段共享

  /**
   * 中断只能让 stepOnce 提前返回，下游那一步可能还在收尾；新的一段要等它退出再请求。
   * 只在对话循环里等，setMode / retune 不等它，所以下游在一步之内改设置也不会等到自己。
   */
  async function handover(signal) {
    const last = flying;
    let timer;
    let relay;
    try {
      await Promise.race([
        last,
        new Promise((resolve) => {
          relay = resolve;
          signal.addEventListener('abort', relay, { once: true });
          timer = setTimeout(resolve, HANDOVER_LIMIT);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', relay);
    }
    signal.throwIfAborted();
    if (flying === last) flying = null; // 超时仍没退出就放弃它
  }

  /** 跑一步；即使下游不理会中断或一直不返回，这里也会准时收场。 */
  async function stepOnce(args, signal) {
    const ctrl = new AbortController();
    let timer;
    let relay;
    // 先登记再执行：下游一开跑就可能触发换段
    const call = Promise.resolve().then(() => conductor.step({ ...args, signal: ctrl.signal }));
    const release = () => { if (flying === settled) flying = null; };
    const settled = call.then(release, release);
    flying = settled;
    try {
      return await Promise.race([
        call,
        new Promise((resolve, reject) => {
          relay = () => { reject(new DOMException('Aborted', 'AbortError')); ctrl.abort(); };
          signal.addEventListener('abort', relay, { once: true });
          timer = setTimeout(() => {
            resolve({ p: 0, lines: [], source: 'silent', reason: 'TIMEOUT' });
            ctrl.abort();
          }, STEP_LIMIT);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', relay);
    }
  }

  const restTime = () => REST_MIN + Math.random() * REST_SPREAD;

  let pending = null;
  let firstVisit = false;

  function startPending() {
    if (!cloudReady() || away || document.hidden || run || !pending) return;
    const args = pending;
    pending = null;
    startRun(args);
  }

  function noteFailure(reason, args) {
    degraded = reason;
    link = '';
    tries = slumps++;
    if (!canHeal()) auto = false;
    pending = auto ? args : null;
    const last = messages.at(-1);
    tip(reasonText(reason) + (canHeal() ? '，正在等待重连' : '，回复已暂停'), '重试', () => {
      if (run || messages.at(-1) !== last) return;
      startRun(args);
    });
    watch();
  }

  /**
   * 开始一段对话，并打断上一段。每步只有一人说话；
   * 逐条送出时随时可中断，所以用户能在连发的空隙插话。
   */
  async function startRun({ turns = 1, seed = '', only = 0, warm = 0 } = {}) {
    stopRun();
    if (!only && !speakers().length) {
      pending = null;
      auto = false;
      paintStatus();
      tip('现在没有人能发言', '去选人', () => settings.open('identity'));
      return;
    }
    if (document.hidden || away) return;
    if (!cloudReady()) {
      pending = { turns, seed, only, warm };
      if (link !== 'connecting' && link !== 'asking') await setMode('cloud');
      return;
    }
    pending = null;
    const me = { ctrl: new AbortController(), left: turns, seed, only, quiet: 0 };
    run = me;
    const { signal } = me.ctrl;
    paintStatus();
    try {
      if (warm) await sleep(warm, signal);
      for (;;) {
        if (!auto && me.left <= 0) break;
        if (flying) {
          await handover(signal);
          continue; // 等待期间模式和消息可能变了，重新判断
        }

        if (!cloudReady() || document.hidden || away) return;
        if (auto) {
          // 只补足还差的时间；气泡和停顿已经花掉的不重复等
          const gap = cloudAt + CLOUD_GAP - performance.now();
          if (gap > 0) {
            await sleep(gap, signal);
            continue; // 等待期间模式可能变了，重新判断
          }
        }
        const began = performance.now();
        cloudAt = began;
        setTyping('正在回复');
        const res = await stepOnce({
          messages: toConductor(messages),
          self: cfg.self,
          enabled: me.only ? [me.only] : speakers(),
          seed: me.seed,
          auto,
          cloud: true,
          tuning: cfg.tuning,
        }, signal);
        if (signal.aborted) return;
        me.left -= 1;
        if (res.reason || (res.lines?.length && res.source !== 'gpt')) {
          noteFailure(res.reason || 'INVALID', { turns: 1, seed: me.seed, only: me.only });
          return;
        }
        if (res.source === 'gpt') slumps = 0;

        if (!res.p || !res.lines?.length) {
          setTyping('');
          me.quiet += 1;
          if (!auto) {
            if (me.quiet >= 2) break;
            me.left = Math.max(me.left, 1);
            await sleep(500, signal);
          } else if (me.quiet < 3) {
            await sleep(2500, signal);
          } else {
            // 连续冷场：安静歇一会儿，再换个话题或原样再试，不关自动
            me.quiet = 0;
            me.only = 0;
            me.seed = data.seeds.length && Math.random() < 0.7 ? pick(data.seeds) : '';
            await sleep(restTime(), signal);
          }
          continue;
        }
        me.quiet = 0;
        me.seed = '';
        me.only = 0;
        await deliver(res, performance.now() - began, signal);
        if (!auto && me.left <= 0) break;
        if (!speakers().length) break;
        await sleep((auto ? 1300 + Math.random() * 2400 : 700 + Math.random() * 1500) * PACE[cfg.speed], signal);
      }
    } catch (error) {
      if (signal.aborted) return;
      console.error(error);
      auto = false;
      tip('刚才没接上话', '再试一次', () => startRun({ turns: 1 }));
    } finally {
      if (run === me) {
        run = null;
        typing = '';
        paintStatus();
      }
    }
  }

  async function deliver(res, spent, signal) {
    let first = true;
    for (const line of res.lines.slice(0, 8)) {
      const after = clamp(Number(line.after) || 0, 0, 12000) * PACE[cfg.speed];
      const wait = first ? Math.max(200, after - spent) : Math.max(250, after);
      first = false;
      setTyping(wait > 500 ? `${person(res.p).name} 正在输入` : '');
      await sleep(wait, signal);
      setTyping('');
      const sid = stickers.has(line.sid) ? line.sid : '';
      const x = String(line.x ?? '');
      if (x || sid) {
        const source = sid ? 'sticker' : 'gpt';
        push({ p: res.p, x, sid, human: false, source, t: Date.now() });
      }
    }
  }

  /** 设定变化后重新接上：自动聊天继续，普通回应到此为止。 */
  function retune() {
    if (auto) startRun({ warm: 400 });
    else stopAll();
  }

  /** 页面被隐藏时停下，回来后由用户决定是否继续。 */
  function pauseAway() {
    stopAll();
    tip('你离开后，自动聊天已停', '继续', () => setAuto(true));
  }

  function setAuto(on) {
    if (!on) {
      stopAll();
      toast('自动聊天已暂停');
      return;
    }
    if (!speakers().length) { startRun(); return; } // 由 startRun 提示去选人
    auto = true;
    if (cloudReady()) toast('自动聊天已开启，GPT 按实际用量计费');
    startRun();
  }

  const replyTurns = () => pick([1, 1, 2, 2, 3]);

  /* 连接状态：cfg.mode 是偏好，只有探测成功（link 为 ok）才算真的在用 GPT */
  let link = ''; // '' | 'asking'（等用户同意） | 'connecting' | 'ok'
  let modeTicket = 0; // 每次改选加一，过期的异步回调据此作废
  let probing = null; // 进行中的探测；取消后再点也复用它，不会并发
  let checkedAt = -Infinity; // 上次探测结束的时刻

  /* 后台看护：断线时退避重连，连上后定期检查。同一时刻只有一个定时器 */
  let away = false; // 页面已隐藏或离开
  let watchTimer = 0;
  let watchTicket = 0; // 重新安排或停止看护时加一，过期的检查结果据此作废
  let tries = 0; // 退避到第几档
  let misses = 0; // 健康检查连续失败次数
  let slumps = 0; // 上次成功回复之后降级过几次

  const wantsCloud = () => cfg.mode === 'cloud' && cfg.consent;
  const cloudReady = () => wantsCloud() && link === 'ok' && !degraded;
  const canHeal = () => wantsCloud() && RECOVERABLE.has(degraded) && slumps < SLUMP_LIMIT;
  const canWatch = () => wantsCloud() && !away && !document.hidden;

  /** 给界面用的状态：'' | 'connecting' | 'ok' | 'failed' */
  function linkState() {
    if (link === 'connecting') return link;
    if (degraded) return 'failed';
    return cloudReady() ? 'ok' : '';
  }

  /** 只查询在线状态，不产生付费调用。 */
  function probe() {
    probing ??= within(Promise.resolve().then(() => box.online()), CONNECT_LIMIT)
      .then(Boolean, () => false)
      .finally(() => { probing = null; checkedAt = performance.now(); });
    return probing;
  }

  async function connect(ticket) {
    const spent = degraded === 'QUOTA';
    link = 'connecting';
    degraded = '';
    paintStatus();
    const ok = await probe();
    if (ticket !== modeTicket) return null;
    link = ok ? 'ok' : '';
    if (!ok) degraded = spent ? 'QUOTA' : 'OFFLINE'; // 额度用完时探测也是失败，别当成断线去反复重连
    return ok;
  }

  function unwatch() {
    clearTimeout(watchTimer);
    watchTicket += 1;
  }

  /** 按当前状态安排下一次检查；不该查时只清掉旧的。 */
  function watch() {
    unwatch();
    if (!canWatch()) return;
    let wait = 0;
    if (canHeal()) wait = RETRY_WAITS[Math.min(tries, RETRY_WAITS.length - 1)];
    else if (link === 'ok') wait = misses ? RETRY_WAITS[0] : BEAT;
    if (wait) watchTimer = setTimeout(check, wait);
  }

  /** 后台探测成功时，恢复等待联网的对话。 */
  async function check() {
    unwatch();
    if (!canWatch()) return;
    const healing = canHeal();
    // GPT 回合进行中不查，通不通由回合自己知道
    if (!healing && (link !== 'ok' || run)) {
      misses = 0;
      watch();
      return;
    }
    const ticket = watchTicket;
    const ok = await probe();
    if (ticket !== watchTicket) return;
    if (healing && ok) {
      degraded = '';
      misses = 0;
      tries = 0;
      link = 'ok';
      conductor.resetCloud();
    } else if (healing) tries += 1;
    else if (ok || (link === 'ok' && run)) misses = 0;
    else {
      misses += 1;
      if (misses > 1) { // 连续两次都不通才算断线，避免来回跳
        link = '';
        degraded = 'OFFLINE';
        misses = 0;
        tries = 0;
      }
    }
    startPending();
    paintStatus();
    watch();
  }

  /** 页面隐藏或离开：停掉看护，进行中的检查结果作废。 */
  function leave() {
    away = true;
    pending = null;
    unwatch();
  }

  /** 回到前台或网络恢复：马上查一次；同时来的几个事件共用一次探测。 */
  function wake() {
    if (document.hidden) return;
    away = false;
    if (firstVisit) { enterChat(); return; }
    if (!wantsCloud() || link === 'asking' || link === 'connecting') return;
    if (!link && !degraded) { rejoinCloud(); return; } // 进门时页面在后台，还没连过
    startPending();
    tries = 0;
    paintStatus();
    if (!probing && performance.now() - checkedAt < WAKE_GAP) watch();
    else check();
  }

  function enterChat() {
    if (!firstVisit || document.hidden || away) return;
    firstVisit = false;
    auto = true;
    pending = { warm: 450 };
    if (wantsCloud()) rejoinCloud();
    else setMode('cloud');
  }

  async function setMode() {
    if (cloudReady() || link === 'asking' || link === 'connecting') return;
    modeTicket += 1;
    const ticket = modeTicket;
    if (!cfg.consent) {
      link = 'asking';
      const agreed = await ask({
        title: '连接 GPT 并开始聊天？',
        text: '每次最多发送最近 12 条模拟文字，以及你在其中引用的原话（每段最多 80 字）。使用群主的 API，按实际用量计费。自动聊天不限轮数，离开页面会暂停。进房后自动聊天，点暂停即可停止。断线时不生成回复，重连后继续。',
        yes: '同意并使用',
        no: '暂不连接',
      });
      if (ticket !== modeTicket) return;
      if (!agreed) { link = ''; stopAll(); return; }
      cfg.consent = true;
    }
    // 同意并选了 GPT 就记住，这次没连上也保留
    unwatch();
    cfg.mode = 'cloud';
    tries = 0;
    misses = 0;
    slumps = 0;
    persist();
    toast('正在连接 GPT…');
    const ok = await connect(ticket);
    if (ok === null) return;
    if (ok) {
      conductor.resetCloud(); // 手动探测成功，旧的故障冷却作废
      startPending();
    } else toast('GPT 暂时连不上，请稍后重试');
    paintStatus();
    watch();
  }

  /** 进门时恢复上次的 GPT 偏好：先显示连接中，连上了才算数。页面在后台时等回到前台再连。 */
  async function rejoinCloud() {
    if (!canWatch() || await connect(modeTicket) === null) return;
    startPending();
    paintStatus();
    watch();
  }

  function modeNote() {
    const state = linkState();
    if (state === 'connecting') return '正在连接 GPT，请稍候。';
    if (state === 'failed') return reasonText(degraded) + (canHeal()
      ? '，将自动重连。也可以点上方重试。' : '，请点上方重试。');
    if (state === 'ok') return '每次最多发送最近 12 条模拟文字，以及你在其中引用的原话（每段最多 80 字）。使用群主的 API，按实际用量计费。';
    return '连接后由 GPT 生成回复。';
  }

  /* ---------- 发送与输入 ---------- */

  function say(message) {
    push({ p: cfg.self, human: true, t: Date.now(), q: quoted, ...message });
    setQuote(null);
    // 稍等一下再回应，连发几条只触发一次
    startRun({ turns: replyTurns(), warm: 750 });
  }

  function sendInput() {
    const text = input.value.trim().slice(0, TEXT_MAX);
    if (!text) { input.focus(); return; }
    input.value = '';
    fitInput();
    say({ x: text });
  }

  function sendSticker(sid) {
    const sticker = stickers.get(sid);
    if (sticker) say({ x: `[表情：${sticker.label || '表情'}]`, sid });
  }

  function fitInput() {
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, 110)}px`;
    $('send').classList.toggle('ready', Boolean(input.value.trim()));
  }

  const isTouch = () => matchMedia('(pointer: coarse)').matches;

  function insertText(text) {
    if (input.value.length + text.length > TEXT_MAX) { toast(`最多 ${TEXT_MAX} 字`); return; }
    input.setRangeText(text, input.selectionStart, input.selectionEnd, 'end');
    fitInput();
    if (!isTouch()) input.focus();
  }

  function eraseText() {
    const end = input.selectionEnd;
    let start = input.selectionStart;
    if (start === end) {
      const before = input.value.slice(0, start);
      const last = 'Segmenter' in Intl
        ? [...new Intl.Segmenter('zh', { granularity: 'grapheme' }).segment(before)].at(-1)?.segment
        : [...before].at(-1);
      start -= last?.length ?? 0;
    }
    input.setRangeText('', start, end, 'end');
    fitInput();
  }

  function ensureRole(pid) {
    if (cfg.enabled.includes(pid)) return;
    cfg.enabled.push(pid);
    persist();
    settings.sync();
  }

  function mention(pid) {
    if (!isRole(pid) || pid === cfg.self) return;
    ensureRole(pid);
    layers.closeAll();
    tray.close();
    const before = input.value.slice(0, input.selectionStart);
    insertText(`${before.endsWith('@') ? '' : '@'}${person(pid).name} `);
    input.focus();
  }

  function setQuote(m) {
    // 本机留全文，外发前先隐去昵称再截短；先截短会留下认不出的半个昵称
    quoted = m ? { id: m.id, p: m.p, x: brief(m).slice(0, 500) } : null;
    $('quote').hidden = !quoted;
    if (quoted) $('quote-text').textContent = `${person(m.p).name}：${quoted.x.slice(0, QUOTE_SHOW)}`;
  }

  function quote(m) {
    layers.closeAll();
    tray.close();
    setQuote(m);
    const tag = `@${person(m.p).name}`;
    if (!isMine(m) && isRole(m.p) && !input.value.includes(tag)) mention(m.p);
    else input.focus();
  }

  function startTopic(seed) {
    layers.closeAll();
    tray.close();
    toBottom();
    tip(`新话题 · ${seed}`);
    startRun({ turns: 3, seed: seed.slice(0, 140) });
  }

  function nudge(pid) {
    ensureRole(pid);
    layers.closeAll();
    startRun({ turns: pick([1, 2]), only: pid });
  }

  /* ---------- 身份与偏好 ---------- */

  function setSelf(pid) {
    if (pid === cfg.self) return;
    cfg.self = pid;
    retune();
    redraw();
    members.refresh();
    persist();
    paintStatus();
    preview?.me();
    toast(pid ? `你现在是 ${person(pid).name}` : '你现在是游客');
  }

  function toggleRole(pid) {
    if (cfg.enabled.includes(pid)) {
      if (cfg.enabled.length === 1) { toast('至少留一个人'); return; }
      cfg.enabled = cfg.enabled.filter((id) => id !== pid);
    } else cfg.enabled = [...cfg.enabled, pid];
    retune();
    persist();
    settings.sync();
  }

  function enableAll() {
    cfg.enabled = [...roles.keys()];
    retune();
    persist();
    settings.sync();
  }

  function setPref(key, value) {
    if (key === 'autosave' && !value) flush(); // 先存好此刻，再停止保存
    cfg[key] = value;
    if (key === 'motion') paintMotion();
    persist();
    settings.sync();
  }

  /** 口吻偏好：即点即存，下一步调度时生效，不打断正在说的话。 */
  function setTuning(pid, codes) {
    if (!isRole(pid)) return;
    cfg.tuning = cleanTuning({ ...cfg.tuning, [pid]: codes }, roles.keys());
    persist();
  }

  const paintMotion = () => { document.documentElement.dataset.motion = cfg.motion ? 'on' : 'off'; };

  /* ---------- 名片、@ 选择、消息菜单 ---------- */

  function openCard(pid, account) {
    if (pid === 0) { settings.open('identity'); return; }
    const who = account ?? person(pid);
    const role = roles.get(pid);
    const sheet = $('sheet');
    const actionsRow = h('div', { class: 'sheet-actions' });
    if (!role) {
      actionsRow.append(h('button', { text: '好的', onclick: () => layers.close(sheet) }));
    } else if (pid === cfg.self) {
      actionsRow.append(h('button', { text: '不再扮演', onclick: () => { layers.close(sheet); setSelf(0); } }));
    } else {
      actionsRow.append(
        h('button', { class: 'strong', text: '@ TA', onclick: () => mention(pid) }),
        h('button', { text: '请 TA 说两句', onclick: () => nudge(pid) }),
        h('button', { text: '扮演 TA', onclick: () => { layers.close(sheet); setSelf(pid); } }));
    }
    sheet.replaceChildren(h('div', { class: 'panel sheet-panel' },
      h('div', { class: 'sheet-who' }, avatar(who, 'l'),
        h('div', { class: 'sheet-text' },
          h('h2', { class: 'clip', text: who.name }), badge(who),
          h('p', { text: role ? `AI 虚构角色${role.tagline ? ` · ${role.tagline}` : ''}` : '仅展示，不参与发言' }))),
      actionsRow,
      role && pid !== cfg.self && h('button', { class: 'sheet-link', 'data-act': 'tune', onclick: () => tuning.open(pid) },
        h('span', { text: '调语气' }), h('span', { class: 'clip', text: tuneSummary(cfg.tuning[pid]) }), icon('i-next'))));
    layers.open(sheet);
  }

  function openPicker() {
    const sheet = $('sheet');
    const choices = data.roles.filter((role) => role.pid !== cfg.self);
    sheet.replaceChildren(h('div', { class: 'panel sheet-panel' },
      h('header', { class: 'sheet-head' }, h('h2', { text: '提到谁' }),
        h('button', { class: 'bar-btn', 'aria-label': '关闭', onclick: () => layers.close(sheet) }, icon('i-close'))),
      h('div', { class: 'pick-list' }, choices.map((role) => h('button', { onclick: () => mention(role.pid) },
        avatar(person(role.pid), 'm'), h('span', { class: 'clip', text: person(role.pid).name }))))));
    layers.open(sheet);
  }

  async function copy(text) {
    layers.closeAll();
    try {
      await navigator.clipboard.writeText(text);
      toast('已复制');
    } catch {
      toast('浏览器不允许复制');
    }
  }

  function openMenu(m, anchor) {
    const menu = $('menu');
    const other = !isMine(m) && isRole(m.p);
    const panel = h('div', { class: 'menu-panel' },
      h('button', { text: '引用', onclick: () => quote(m) }),
      m.sid
        ? h('button', { text: '预览', onclick: () => { layers.close(menu); viewer.open(m.sid); } })
        : h('button', { text: '复制', onclick: () => copy(m.x) }),
      h('button', {
        text: '+1',
        onclick: () => { layers.close(menu); if (m.sid) sendSticker(m.sid); else say({ x: m.x.slice(0, TEXT_MAX) }); },
      }),
      other && h('button', { text: '@ TA', onclick: () => mention(m.p) }),
      other && h('button', {
        text: '不像 TA', 'data-act': 'tune', onclick: () => { layers.close(menu); tuning.open(m.p); },
      }));
    if (!m.human) {
      const label = { gpt: 'GPT 生成', local: '本地模拟', opening: '本地开场', fallback: 'GPT 未返回，已用本地回复', sticker: '本地表情' };
      const caption = label[m.source] || '旧消息，未记录来源';
      panel.dataset.source = caption;
      panel.setAttribute('aria-label', caption);
    }
    menu.replaceChildren(panel);
    layers.open(menu);
    const frame = app.getBoundingClientRect();
    const spot = anchor.getBoundingClientRect();
    const { offsetWidth: w, offsetHeight: height } = panel;
    const above = spot.top - frame.top - height - 8;
    const y = above > 60 ? above : spot.bottom - frame.top + 8;
    panel.style.left = `${clamp(spot.left - frame.left + (spot.width - w) / 2, 8, Math.max(8, frame.width - w - 8))}px`;
    panel.style.top = `${clamp(y, 8, Math.max(8, frame.height - height - 8))}px`;
  }

  /* ---------- 会话页 ---------- */

  function buildSessions() {
    const last = h('span', { class: 'talk-last clip' });
    const when = h('time');
    const unread = h('span', { class: 'unread', hidden: true });
    const meName = h('span', { class: 'clip' });
    const meFace = h('span', { class: 'me-face' });
    const faces = data.roles.slice(0, 4).map((role) => avatar(person(role.pid), 'q'));
    const row = (name, label, onclick) => h('button', { class: 'side-link', onclick }, icon(name), h('span', { text: label }), icon('i-next'));
    sessions.append(
      h('header', { class: 'side-head' },
        h('button', { class: 'side-me', 'aria-label': '切换身份', onclick: () => settings.open('identity') }, meFace, meName)),
      h('h2', { class: 'side-title', text: '消息' }),
      h('button', { class: 'talk', onclick: () => { layers.closeAll(); toBottom(); missed = 0; paintMissed(); } },
        h('span', { class: `group-face n${faces.length}` }, faces),
        h('span', { class: 'talk-main' },
          h('span', { class: 'talk-top' }, h('strong', { class: 'clip', text: data.name }), when),
          h('span', { class: 'talk-top' }, last, unread))),
      h('nav', { class: 'side-links', 'aria-label': '快捷入口' },
        row('i-people', '群成员', () => members.open()),
        row('i-topic', '发起话题', openTopics),
        row('i-more', '聊天设置', () => settings.open())),
      h('p', { class: 'side-note', text: 'AI 虚构群聊' }));
    const api = {
      last(m) {
        last.textContent = m ? `${person(m.p).name}：${brief(m)}` : '';
        when.textContent = m ? clock(m.t) : '';
      },
      badge(count) {
        unread.hidden = !count;
        unread.textContent = count > 99 ? '99+' : String(count);
      },
      me() {
        meFace.replaceChildren(avatar(person(cfg.self), 's'));
        meName.textContent = person(cfg.self).name;
      },
    };
    api.me();
    return api;
  }

  // 宽屏时会话页常驻，窄屏时才作为弹层
  function fitColumns() {
    if (wide.matches) {
      sessions.dataset.pinned = '1';
      layers.close(sessions);
      sessions.hidden = false;
    } else {
      delete sessions.dataset.pinned;
      sessions.hidden = !layers.has(sessions);
    }
  }

  function openTopics() {
    layers.closeAll();
    tray.show('topic');
  }

  /* ---------- 组装 ---------- */

  const actions = {
    openCard, mention, sendSticker, insertText, eraseText, startTopic, openTopics,
    setSelf, setMode, setAuto, setPref, setTuning, toggleRole, enableAll, restoreSaved, clearHistory,
    openMembers: () => members.open(),
    viewSticker: (id) => viewer.open(id),
  };
  const ctx = {
    data, cfg, images, layers, actions, person, avatar, badge, isRole, modeNote, linkState, autoOn: () => auto,
  };
  const settings = createSettings(ctx);
  const members = createMembers(ctx);
  const tray = createTray(ctx);
  const viewer = createViewer(ctx);
  const tuning = createTuning(ctx);

  /* ---------- 事件 ---------- */

  $('room-name').textContent = data.name;
  $('room-count').textContent = `(${data.count})`;
  $('back').addEventListener('click', () => {
    input.blur();
    layers.open(sessions, { onclose: () => { if (stick) missed = 0; paintMissed(); } });
  });
  $('open-menu').addEventListener('click', () => settings.open());
  $('status').addEventListener('click', () => settings.open('mode'));
  $('t-more').addEventListener('click', () => settings.open());
  $('t-at').addEventListener('click', openPicker);
  $('t-auto').addEventListener('click', () => setAuto(!auto));
  $('quote-off').addEventListener('click', () => setQuote(null));
  $('fresh').addEventListener('click', () => { toBottom(); missed = 0; paintMissed(); });

  // 发送时不收起键盘
  for (const type of ['pointerdown', 'mousedown']) $('send').addEventListener(type, (event) => event.preventDefault());
  $('send').addEventListener('click', sendInput);
  input.addEventListener('focus', () => { if (isTouch()) tray.close(); });
  input.addEventListener('input', (event) => {
    fitInput();
    if (event.data === '@' && !event.isComposing) openPicker();
  });
  input.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    sendInput();
  });

  list.addEventListener('scroll', () => {
    stick = list.scrollHeight - list.scrollTop - list.clientHeight < 60;
    if (stick && !layers.has(sessions)) missed = 0;
    paintMissed();
  }, { passive: true });
  // 键盘、托盘、图片改变高度时，只有原本贴底才跟随
  if ('ResizeObserver' in window) {
    const watcher = new ResizeObserver(() => { if (stick) toBottom(); });
    watcher.observe(list);
    watcher.observe(feed);
  }

  const view = window.visualViewport;
  function fitViewport() {
    if (!view || view.scale > 1.02) return; // 用户放大页面时不干预
    const root = document.documentElement;
    root.style.setProperty('--vh', `${view.height}px`);
    root.style.setProperty('--vt', `${view.offsetTop}px`);
    root.classList.toggle('keyboard', window.innerHeight - view.height > 120);
  }
  view?.addEventListener('resize', fitViewport);
  view?.addEventListener('scroll', fitViewport);
  wide.addEventListener('change', fitColumns);

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      leave();
      if (auto) pauseAway();
      else if (run) {
        const { left, seed, only } = run;
        stopRun();
        if (left > 0) resume = { turns: left, seed, only, warm: 600 };
      }
      flush();
    } else {
      wake();
      if (resume) startRun(resume);
    }
  });
  window.addEventListener('pagehide', () => { leave(); stopAll(); flush(); });
  window.addEventListener('pageshow', (event) => { if (event.persisted) wake(); });
  window.addEventListener('online', wake);

  /* ---------- 进门 ---------- */

  const snap = await within(box.restore(), 5000).catch(() => null);
  useConfig(snap?.cfg);
  saved = cleanMessages(snap?.messages);
  cleared = snap?.cleared === true;
  paintMotion();
  preview = buildSessions();
  fitColumns();
  fitViewport();

  const past = cfg.autosave ? saved.map((m) => ({ ...m })) : [];
  app.hidden = false;
  fitInput();
  useMessages(past);
  paintStatus();
  firstVisit = true;
  enterChat();
}
