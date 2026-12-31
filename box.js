// 加密房间：浏览器端解密、本地记忆与可选云接口。只使用标准 Web API。
// 封装格式必须与 host/seal.mjs 保持一致，改动后请运行 host/test-box.mjs。

const FORMAT = 'room-box/v1';
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const MAGIC = encoder.encode('RBX1');
const IV_BYTES = 12;
const TAG_BYTES = 16;

const FRAGMENT = /^#k=([A-Za-z0-9_-]{43})$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
// 只接受两个固定隧道域下单级子域的 https 根地址：不允许路径、端口、查询、片段、用户信息和大写。
// 须与 host/seal.mjs 一致；新增域名时还要同步 index.html 的 CSP
const ROUTE = /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(?:trycloudflare\.com|app\.lhr\.life)$/;
const ASSET = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.(?:jpg|jpeg|png|gif|webp)$/;
const CODES = new Set(['OFFLINE', 'QUOTA', 'BUSY', 'AUTH', 'INVALID', 'TIMEOUT', 'UPSTREAM']);
const KINDS = new Set(['open', 'reply', 'seed']);
// 口吻反馈的固定代号，与 ui-tuning.js 和网关一致；这里是外发前的最后一道关
const TUNES = new Set(['long', 'ask', 'advice', 'sure', 'eager', 'more', 'emoji']);
const QUOTE_MAX = 80; // 被引文字的码点上限，与 conductor.js 一致
const MEMORY_LIMIT = 1_500_000;
const LIMITS = Object.freeze({
  resourceMs: 30_000,
  statusMs: 13_000, // 单次状态探测；online() 最多探测两次
  generateMs: 45_000,
  routeTtlMs: 30_000,
});

const boxError = (code) => Object.assign(new Error(code), { code });
// 外部主动取消：code 仍在约定范围内，可用 name 或 signal.aborted 区分
const abortError = () => Object.assign(boxError('TIMEOUT'), { name: 'AbortError' });

function fromBase64(text) {
  const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function toBase64(bytes) {
  let binary = '';
  for (let at = 0; at < bytes.length; at += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  }
  return btoa(binary);
}

const toHex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

/** 从主密钥派生用途互相隔离的子密钥，原始字节不保留 */
async function deriveKeys(master) {
  const { subtle } = globalThis.crypto;
  const material = await subtle.importKey('raw', master, 'HKDF', false, ['deriveBits']);
  const bits = async (purpose) => new Uint8Array(await subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: encoder.encode(FORMAT), info: encoder.encode(purpose) },
    material,
    256,
  ));
  const aes = async (purpose, usages) => subtle.importKey('raw', await bits(purpose), 'AES-GCM', false, usages);
  return {
    resource: await aes('resource', ['decrypt']),
    memory: await aes('memory', ['encrypt', 'decrypt']),
    names: await subtle.importKey('raw', await bits('asset-name'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']),
    slot: toHex((await bits('memory-slot')).subarray(0, 16)),
  };
}

// AAD 绑定类型与资源名，密文挪作他用即校验失败
const cipherParams = (iv, type, name) => ({
  name: 'AES-GCM',
  iv,
  additionalData: encoder.encode(`${FORMAT}|${type}|${name}`),
  tagLength: TAG_BYTES * 8,
});

async function encrypt(key, plain, type, name) {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const body = new Uint8Array(await globalThis.crypto.subtle.encrypt(cipherParams(iv, type, name), key, plain));
  const out = new Uint8Array(MAGIC.length + IV_BYTES + body.length);
  out.set(MAGIC);
  out.set(iv, MAGIC.length);
  out.set(body, MAGIC.length + IV_BYTES);
  return out;
}

async function decrypt(key, sealed, type, name) {
  const head = MAGIC.length + IV_BYTES;
  if (sealed.length < head + TAG_BYTES || MAGIC.some((b, i) => sealed[i] !== b)) throw boxError('LOCKED');
  try {
    const iv = sealed.subarray(MAGIC.length, head);
    return new Uint8Array(await globalThis.crypto.subtle.decrypt(cipherParams(iv, type, name), key, sealed.subarray(head)));
  } catch {
    throw boxError('LOCKED');
  }
}

const decryptJson = async (key, sealed, type, name) =>
  JSON.parse(decoder.decode(await decrypt(key, sealed, type, name)));

/** 按文件头识别图片类型，不信任扩展名 */
function imageType(bytes) {
  const has = (at, ...expected) => expected.every((b, i) => bytes[at + i] === b);
  if (has(0, 0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (has(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (has(0, 0x47, 0x49, 0x46, 0x38)) return 'image/gif';
  if (has(0, 0x52, 0x49, 0x46, 0x46) && has(8, 0x57, 0x45, 0x42, 0x50)) return 'image/webp';
  return null;
}

/** 给异步任务加超时，并串联外部取消信号 */
async function bounded(ms, signal, task) {
  const controller = new AbortController();
  let timedOut = false;
  const cancel = () => controller.abort();
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, ms);
  if (signal?.aborted) cancel();
  else signal?.addEventListener('abort', cancel, { once: true });
  try {
    return await task(controller.signal);
  } catch (error) {
    if (signal?.aborted) throw abortError();
    if (timedOut) throw boxError('TIMEOUT');
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
}

/** 让调用方能从共享任务上提前退出，而不打断任务本身 */
function abortable(promise, signal) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const stop = () => reject(abortError());
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

/** 用户附带的引用：只留被引的人和文字；不是真人消息、对不上人或空白时返回 null */
function cleanQuote({ q, human }, pids) {
  if (!human || !(q?.p === 0 || pids.has(q?.p)) || typeof q.x !== 'string') return null;
  const x = [...q.x.trim()].slice(0, QUOTE_MAX).join('');
  return x ? { p: q.p, x } : null;
}

/** 按协议校验请求，只挑选约定字段，避免多余信息外发；pids 是房间里已有的角色 */
function cleanTurn(body, pids) {
  const { pid, goal, kind, seed = '', history = [], tune = [] } = body ?? {};
  const isText = (value, max) => typeof value === 'string' && [...value].length <= max;
  if (!Number.isInteger(pid) || pid < 1
    || !Number.isInteger(goal) || goal < 1 || goal > 5
    || !KINDS.has(kind) || !isText(seed, 140)
    || !Array.isArray(history) || history.length > 12
    || !Array.isArray(tune) || new Set(tune).size !== tune.length
    || !tune.every((code) => TUNES.has(code))) throw boxError('INVALID');
  return {
    pid,
    goal,
    kind,
    seed,
    history: history.map((item) => {
      if (!Number.isInteger(item?.p) || item.p < 0 || !isText(item.x, 180) || typeof item.human !== 'boolean') {
        throw boxError('INVALID');
      }
      const q = cleanQuote(item, pids);
      return { p: item.p, x: item.x, human: item.human, ...(q ? { q } : {}) }; // 没有引用就不带这个字段
    }),
    ...(tune.length ? { tune: [...tune] } : {}), // 没有偏好就不带这个字段
  };
}

/** 剩余额度：null 表示不限，否则须为非负整数；省略字段视为非法 */
const isRemaining = (value) => value === null || (Number.isInteger(value) && value >= 0);

function cleanReply(reply) {
  const { say, remaining } = reply ?? {};
  if (!Array.isArray(say) || say.length > 8
    || !say.every((line) => typeof line === 'string' && line.length <= 1000)
    || !isRemaining(remaining)) throw boxError('UPSTREAM');
  return { say: say.filter((line) => line.trim()), remaining };
}

function failureCode(status, reply) {
  if (CODES.has(reply?.code)) return reply.code;
  if (status === 401 || status === 403) return 'AUTH';
  if (status === 429) return 'BUSY';
  if ([400, 413, 415, 422].includes(status)) return 'INVALID';
  if (status === 408 || status === 504) return 'TIMEOUT';
  if ([404, 502, 503, 530].includes(status)) return 'OFFLINE';
  return 'UPSTREAM';
}

// 云接口请求的统一安全选项
const apiOptions = (method, token, signal) => ({
  method,
  mode: 'cors',
  credentials: 'omit',
  redirect: 'error',
  referrerPolicy: 'no-referrer',
  cache: 'no-store',
  headers: {
    Authorization: `Bearer ${token}`,
    ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
  },
  signal,
});

function defaultStorage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null; // 隐私模式等场景禁止访问
  }
}

/**
 * 打开房间。页面直接调用 openRoom()；参数仅供测试注入。
 * @param {{hash?:string, base?:string, fetch?:Function, storage?:Storage, now?:()=>number, limits?:object}} [env]
 */
export async function openRoom(env = {}) {
  const match = FRAGMENT.exec(env.hash ?? globalThis.location?.hash ?? '');
  if (!match) throw boxError('LINK');

  const doFetch = env.fetch ?? ((url, options) => globalThis.fetch(url, options));
  const base = env.base ?? new URL('./sealed/', import.meta.url).href;
  const now = env.now ?? (() => Date.now());
  const limits = { ...LIMITS, ...env.limits };
  const storage = env.storage !== undefined ? env.storage : defaultStorage();

  let keys;
  try {
    const master = fromBase64(match[1]);
    keys = await deriveKeys(master);
    master.fill(0);
  } catch {
    throw boxError('LOCKED'); // 包括非安全上下文下没有 WebCrypto
  }

  /** 读取同源密文；fresh 用于绕开浏览器与 CDN 缓存 */
  async function download(file, fresh = false) {
    const url = new URL(file, base);
    if (fresh) url.searchParams.set('t', String(now()));
    try {
      return await bounded(limits.resourceMs, null, async (signal) => {
        const response = await doFetch(url.href, {
          method: 'GET',
          mode: 'same-origin',
          credentials: 'omit',
          redirect: 'error',
          referrerPolicy: 'no-referrer',
          cache: fresh ? 'no-store' : 'no-cache',
          signal,
        });
        if (!response.ok) throw boxError('NETWORK');
        return new Uint8Array(await response.arrayBuffer());
      });
    } catch {
      throw boxError('NETWORK');
    }
  }

  const sealedRoom = await download('room.bin');
  let data;
  try {
    data = await decryptJson(keys.resource, sealedRoom, 'data', 'room');
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw boxError('LOCKED');
  } catch {
    throw boxError('LOCKED');
  }

  // ---------- 图片资源 ----------
  const assets = new Map();

  async function loadAsset(filename) {
    if (typeof filename !== 'string' || !ASSET.test(filename)) throw boxError('INVALID');
    const digest = await globalThis.crypto.subtle.sign('HMAC', keys.names, encoder.encode(filename));
    const sealed = await download(`${toHex(new Uint8Array(digest, 0, 16))}.bin`);
    const plain = await decrypt(keys.resource, sealed, 'asset', filename);
    const type = imageType(plain);
    if (!type) throw boxError('LOCKED');
    return URL.createObjectURL(new Blob([plain], { type }));
  }

  function asset(filename) {
    let pending = assets.get(filename);
    if (!pending) {
      pending = loadAsset(filename);
      assets.set(filename, pending);
      pending.catch(() => assets.delete(filename)); // 失败允许下次重试
    }
    return pending;
  }

  // ---------- 本地加密记忆 ----------
  const storageKey = `${FORMAT}:${keys.slot}`;
  let memoryQueue = Promise.resolve();

  // 串行执行，避免旧进度后写覆盖新进度，或清除后又被写回
  function serial(task, fallback) {
    const run = memoryQueue.then(task).catch(() => fallback);
    memoryQueue = run;
    return run;
  }

  function save(value) {
    let json;
    try {
      json = JSON.stringify(value); // 调用时立即快照
    } catch {
      return Promise.resolve(false);
    }
    if (typeof json !== 'string' || json.length > MEMORY_LIMIT) return Promise.resolve(false);
    return serial(async () => {
      const sealed = await encrypt(keys.memory, encoder.encode(json), 'memory', keys.slot);
      storage.setItem(storageKey, toBase64(sealed));
      return true;
    }, false);
  }

  const restore = () => serial(async () => {
    const text = storage.getItem(storageKey);
    return text ? decryptJson(keys.memory, fromBase64(text), 'memory', keys.slot) : null;
  }, null);

  const wipe = () => serial(() => {
    storage.removeItem(storageKey);
    return true;
  }, false);

  // ---------- 云接口 ----------
  const pids = new Set((Array.isArray(data.roles) ? data.roles : []).map((role) => role?.pid).filter(Number.isInteger));
  let route = null;
  let routeAt = -Infinity;
  let routeLoading = null;
  let generating = false;
  const expireRoute = () => { routeAt = -Infinity; };

  async function refreshRoute() {
    let sealed;
    try {
      sealed = await download('route.bin', true);
    } catch {
      return route; // 暂时读不到时沿用上次有效路由
    }
    try {
      const value = await decryptJson(keys.resource, sealed, 'route', 'route');
      const valid = typeof value?.url === 'string' && (value.url === '' || ROUTE.test(value.url))
        && typeof value.token === 'string' && TOKEN.test(value.token);
      route = valid ? { url: value.url, token: value.token } : null;
    } catch {
      route = null;
    }
    routeAt = now();
    return route;
  }

  /** 路由按有效期刷新，并发调用共享同一次下载 */
  function loadRoute(force = false) {
    if (!force && now() - routeAt < limits.routeTtlMs) return Promise.resolve(route);
    routeLoading ??= refreshRoute().finally(() => { routeLoading = null; });
    return routeLoading;
  }

  /**
   * 探测一次状态。true/false 为后端明确答复；
   * 'refused' 表示收到了无法采用的响应，'unreachable' 表示网络故障或超时。
   */
  async function probe({ url, token }) {
    try {
      return await bounded(limits.statusMs, null, async (signal) => {
        const response = await doFetch(`${url}/v1/status`, apiOptions('GET', token, signal));
        if (!response.ok) return 'refused';
        const status = await response.json();
        return status?.ok === true && isRemaining(status.remaining) && status.remaining !== 0;
      });
    } catch (error) {
      return error instanceof SyntaxError ? 'refused' : 'unreachable';
    }
  }

  async function online() {
    try {
      const current = await loadRoute();
      if (!current?.url) return false;
      const answer = await probe(current);
      if (typeof answer === 'boolean') return answer;
      // 状态查询不计费，最多再查一次：隧道或令牌已更换时查新路由；
      // 路由未变时，仅网络故障或超时才重查同一地址
      const next = await loadRoute(true);
      if (!next?.url) return false;
      const unchanged = next.url === current.url && next.token === current.token;
      if (unchanged && answer !== 'unreachable') return false;
      return (await probe(next)) === true;
    } catch {
      return false;
    }
  }

  /** 付费请求：每次调用最多 POST 一次，任何失败都不自动重发 */
  async function submit(payload, signal) {
    const target = await abortable(loadRoute(), signal);
    if (signal?.aborted) throw abortError();
    if (!target?.url) throw boxError('OFFLINE');
    try {
      return await bounded(limits.generateMs, signal, async (inner) => {
        const response = await doFetch(`${target.url}/v1/turn`, {
          ...apiOptions('POST', target.token, inner),
          body: payload,
        });
        const reply = await response.json().catch((error) => {
          if (inner.aborted) throw error;
          return null;
        });
        if (!response.ok) throw boxError(failureCode(response.status, reply));
        return cleanReply(reply);
      });
    } catch (error) {
      const failure = CODES.has(error?.code) ? error : boxError('OFFLINE');
      if (failure.code === 'OFFLINE' || failure.code === 'AUTH') expireRoute();
      throw failure;
    }
  }

  async function generate(body, signal) {
    const payload = JSON.stringify(cleanTurn(body, pids));
    if (signal?.aborted) throw abortError();
    if (generating) throw boxError('BUSY');
    generating = true;
    try {
      return await submit(payload, signal);
    } finally {
      generating = false;
    }
  }

  return { data, asset, generate, online, save, restore, wipe };
}
