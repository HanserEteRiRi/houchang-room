// 界面基础件：建节点、图标、图片懒加载、弹层栈、长按、时间。
// 所有动态文字都走 textContent / 文本节点，不解析 HTML。

export const $ = (id) => document.getElementById(id);
export const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
export const pick = (list) => list[Math.floor(Math.random() * list.length)];

export function shuffle(list) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** 建节点。on* 传函数即监听；null / false 的属性和子节点会被忽略。 */
export function h(tag, props = {}, ...kids) {
  const node = document.createElement(tag);
  if (tag === 'button') node.type = 'button';
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? '' : String(value));
  }
  node.append(...kids.flat().filter((kid) => kid != null && kid !== false));
  return node;
}

const SVG = 'http://www.w3.org/2000/svg';
export function icon(name, cls = 'icon') {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('class', cls);
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(SVG, 'use');
  use.setAttribute('href', `#${name}`);
  svg.append(use);
  return svg;
}

/** 可中断的等待；中断时抛 AbortError。 */
export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', stop);
      resolve();
    }, ms);
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', stop, { once: true });
  });
}

/** 超时即拒绝，不取消原任务。 */
export function within(promise, ms) {
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('TIMEOUT')), ms);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

export function clock(t) {
  const date = new Date(t);
  const hm = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  const day = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const now = new Date();
  const gap = Math.round((day(now) - day(date)) / 86400000);
  if (gap === 0) return hm;
  if (gap === 1) return `昨天 ${hm}`;
  const md = `${date.getMonth() + 1}月${date.getDate()}日 ${hm}`;
  return date.getFullYear() === now.getFullYear() ? md : `${date.getFullYear()}年${md}`;
}

/** 图片懒加载：进入视野才解密，失败时交给调用方显示替代内容。 */
export function createImages(asset) {
  const jobs = new WeakMap();

  async function start(img) {
    const job = jobs.get(img);
    if (!job) return;
    try {
      const url = await asset(job.file);
      if (jobs.get(img) !== job) return;
      img.onload = () => img.classList.add('ready');
      img.onerror = () => job.fail?.();
      img.src = url;
    } catch {
      if (jobs.get(img) === job) job.fail?.();
    }
  }

  const eye = 'IntersectionObserver' in window
    ? new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        eye.unobserve(entry.target);
        start(entry.target);
      }
    }, { rootMargin: '240px' })
    : null;

  return {
    load(img, file, fail) {
      img.classList.remove('ready');
      jobs.set(img, { file, fail });
      if (eye) {
        eye.unobserve(img);
        eye.observe(img);
      } else start(img);
    },
  };
}

/** 弹层栈：Esc、点遮罩、系统返回手势都只关最上面一层。 */
export function createLayers(app) {
  const stack = [];
  const timers = new WeakMap();
  const homeHash = location.hash;
  // 有弹层时在历史里垫一格，让手机返回键先关弹层
  let padded = Boolean(history.state?.layer);

  const pad = () => {
    if (padded) return;
    history.pushState({ layer: 1 }, '');
    padded = true;
  };

  function sync() {
    const top = stack.at(-1)?.el;
    const page = top && !top.classList.contains('layer'); // 整页视图不遮住桌面端常驻左栏
    for (const view of app.children) {
      if (!view.hasAttribute('data-view')) continue;
      view.inert = Boolean(top) && view !== top && !(page && view.dataset.pinned);
    }
  }

  function open(el, { onclose } = {}) {
    const existing = stack.find((entry) => entry.el === el);
    if (existing) {
      const previous = existing.onclose;
      existing.onclose = onclose;
      previous?.();
      return;
    }
    clearTimeout(timers.get(el));
    el.hidden = false;
    stack.push({ el, onclose, from: document.activeElement });
    el.style.zIndex = String(20 + stack.length);
    void el.offsetWidth; // 触发一次布局，让入场过渡生效
    el.classList.add('on');
    pad();
    sync();
    el.focus({ preventScroll: true });
  }

  function close(el = stack.at(-1)?.el) {
    const at = stack.findIndex((entry) => entry.el === el);
    if (at < 0) return;
    const [{ onclose, from }] = stack.splice(at, 1);
    el.classList.remove('on');
    timers.set(el, setTimeout(() => {
      if (!el.dataset.pinned) el.hidden = true;
      el.style.zIndex = '';
    }, 240));
    sync();
    const touchInput = from?.tagName === 'TEXTAREA' && matchMedia('(pointer: coarse)').matches;
    if (from?.isConnected && !touchInput) from.focus?.({ preventScroll: true });
    onclose?.();
  }

  for (const el of app.querySelectorAll('.layer')) {
    // 必须在遮罩上按下并松开才算关闭，避免长按抬手误关
    let pressed = false;
    el.addEventListener('pointerdown', (event) => { pressed = event.target === el; });
    el.addEventListener('click', (event) => {
      if (pressed && event.target === el) close(el);
      pressed = false;
    });
  }

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !event.isComposing && stack.length) {
      event.preventDefault();
      close();
    }
  });

  window.addEventListener('popstate', (event) => {
    if (location.hash !== homeHash) return; // 换了链接，由页面重载处理
    if (event.state?.layer) { padded = true; return; }
    if (!padded) return;
    padded = false;
    if (!stack.length) { history.back(); return; }
    close();
    if (stack.length) pad();
  });

  return {
    open,
    close,
    closeAll() { while (stack.length) close(); },
    has: (el) => stack.some((entry) => entry.el === el),
  };
}

/** 触屏长按 / 鼠标右键。长按之后的那次 click 会被吃掉。 */
export function onHold(node, fn) {
  let timer = 0;
  let held = false;
  let touch = false;
  let x = 0;
  let y = 0;
  const cancel = () => clearTimeout(timer);
  node.addEventListener('pointerdown', (event) => {
    held = false;
    touch = event.pointerType !== 'mouse';
    if (!touch) return;
    x = event.clientX;
    y = event.clientY;
    cancel();
    timer = setTimeout(() => { held = true; fn(); }, 430);
  });
  node.addEventListener('pointermove', (event) => {
    if (Math.hypot(event.clientX - x, event.clientY - y) > 9) cancel();
  });
  for (const type of ['pointerup', 'pointercancel', 'pointerleave']) node.addEventListener(type, cancel);
  node.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    cancel();
    if (held) return;
    held = touch;
    fn();
  });
  node.addEventListener('click', (event) => {
    if (!held) return;
    held = false;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
}
