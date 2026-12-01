/**
 * 跨页蓝牙会话（BLE session）
 * ---------------------------------------------------------------------------
 * 站点是「一个页面一个文档」：魔方工具页之间互跳 = 换文档，旧页面的 JS 上下文
 * 整体销毁。但**原生那条 GATT 链路并不会跟着断**（@capacitor-community/bluetooth-le
 * 的连接挂在 Bridge 的插件实例上，换文档只清 JS 监听 —— Bridge.reset() 只做
 * `removeAllListeners()`，插件对象和 deviceMap 都还在）。
 *
 * 问题在于新页面不认识这条连接：表现为「一跳页就像断了，得重新选设备」。
 * 这一层负责三件事：
 *
 *   1. **记住刚才连的是哪台设备**（写 localStorage，跨文档存活）；
 *   2. **让新页面零点击把会话接回去**：polyfill 的 requestDevice 直接吐出同一台
 *      设备（不弹选择器、不扫描），站点照常走它自己的 init 流程；
 *   3. **决定什么时候真断**（产品口径，2026-11 与用户确认）：
 *        · 还在魔方区（/Cube/ 下的工具页）→ 一直留着；
 *        · 退到 /Cube/ 目录页、站点其他区域、或 App 切后台 → 满 1 分钟才断；
 *        · 1 分钟内回到魔方区 → 宽限撤销，连接照旧。
 *
 * 宽限用「持久化的截止时间」而不是光靠 setTimeout：换页会把页面里的定时器一起
 * 带走，所以截止时间写进 localStorage，任何一页加载时先对账，到期就当场断。
 * （App 切后台时 JS 定时器不会被暂停 —— Capacitor 的 KeepRunning 默认为 true，
 *   MockCordovaWebViewImpl.handlePause 不会 setPaused，见 node_modules 里的实现。）
 */

import { BleClient } from '@capacitor-community/bluetooth-le';

/* ============================ 常量 ============================ */

const STORAGE_KEY = 'ck-ble-session-v1';

/** 离开魔方区 / 切后台的宽限时间（产品口径：1 分钟） */
export const GRACE_MS = 60 * 1000;

/**
 * 会话最大存活时间。
 * 防的是「存储里躺着一台早就不在的设备」：那种记录会让新页面先显示一阵
 * 「正在连接」再去弹选择器。超过这个时长的一律按无会话处理（宽限本身只有
 * 1 分钟，这个值只是兜底上限）。
 */
export const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * 站点「魔方区」：/Cube/ 下的**具体页面**。
 * 目录页 /Cube/（只有一张卡片列表）按用户口径算区外 —— 退到那里就是要走了。
 * 允许大小写（Netlify 会把路径强制小写），所以用 i 标志。
 */
const CUBE_ZONE = /^\/cube\/[^/]/i;

/* ============================ 状态 ============================ */

/**
 * 「原生蓝牙可用性」钩子（由 polyfill 在安装时注入）。
 *
 * 为什么要它：会话恢复会直接动原生 API，而原生侧没 `initialize` 时
 * `BleClient.connect` 会以 "Bluetooth LE not initialized." 拒绝 —— 我们就会把
 * 一条其实还活着的连接误判成「丢了」并把会话清掉。
 *
 * 注意这里**不要**用 `ensureReady()`：那是给用户点连接用的，会弹系统权限框、
 * 弹「蓝牙未开启」，而且它自己也要 initialize。自动续连是后台动作，只能
 * **只读**地问一句「适配器能不能用」，不能打扰用户。
 */
let availableHook = null;
let bootHook = null;

/** @param {() => Promise<boolean>} fn */
export function setAvailableHook(fn) {
  availableHook = typeof fn === 'function' ? fn : null;
}

/** 静默初始化原生 BLE（不弹框）。App 重启后必跑一次才谈得上续连。 */
export function setBootHook(fn) {
  bootHook = typeof fn === 'function' ? fn : null;
}

/**
 * 诊断日志（环形，最多 60 条）。
 * 只在真机上出问题时用：`CkApp.bluetooth.session.log()` 直接看全过程，
 * 不用连电脑翻 console。记的是「发生了什么」，不含用户数据。
 */
const LOG_MAX = 60;
const logRing = [];
function trace(msg) {
  logRing.push(String(new Date().toISOString().slice(11, 23)) + ' ' + msg);
  if (logRing.length > LOG_MAX) logRing.shift();
}

const state = {
  /** { id, name } | null —— 当前「还活着」的设备 */
  device: null,
  /** 计划断开的绝对时间戳；0 = 没有宽限在跑（正在用） */
  deadline: 0,
};

let dueTimer = null;
let releasing = null;
let attachFn = null;
let attachState = 'idle'; // idle | running | done

/* ============================ 存储 ============================ */

function ls() {
  try { return window.localStorage; } catch (e) { return null; }
}

/** 从 localStorage 读一份（唯一的真相源：同一个 window 里可能同时活着两份运行时） */
function readStored() {
  const store = ls();
  if (!store) return null;
  let raw = null;
  try { raw = JSON.parse(store.getItem(STORAGE_KEY) || 'null'); } catch (e) { raw = null; }
  const d = raw && raw.device;
  if (!d || !d.id) return null;
  const savedAt = Number(raw.savedAt) || 0;
  if (savedAt && Date.now() - savedAt > SESSION_TTL_MS) return null;   // 陈年老记录：当没有会话
  return {
    device: { id: String(d.id), name: String(d.name || '') },
    deadline: Number(raw.deadline) || 0,
  };
}

function load() {
  const cur = readStored();
  state.device = cur ? cur.device : null;
  state.deadline = cur ? cur.deadline : 0;
}

function save() {
  const store = ls();
  if (!store) return;
  try {
    if (!state.device) { store.removeItem(STORAGE_KEY); return; }
    store.setItem(STORAGE_KEY, JSON.stringify({
      device: state.device,
      deadline: state.deadline,
      savedAt: Date.now(),
    }));
  } catch (e) { /* 隐私模式 / 配额：会话退化成单页，不影响连接本身 */ }
}

/* ============================ 区域判定 ============================ */

export function inCubeZone(pathname) {
  const p = String(pathname || '/');
  return CUBE_ZONE.test(p);
}

function nowInCubeZone() {
  try { return inCubeZone(window.location.pathname); } catch (e) { return false; }
}

/* ============================ 宽限计时 ============================ */

function clearTimer() {
  if (dueTimer) { clearTimeout(dueTimer); dueTimer = null; }
}

/**
 * 宽限到点时的动作。
 * ⚠️ 一定要重新读一次 localStorage：壳的启动页（role=shell）和站点页可能在
 * **同一个 window** 里各跑着一份运行时（document.write 落地，window 不换），
 * 两份各有各的定时器。用户回到魔方页时是站点那份撤销宽限（把 deadline 清零），
 * 启动页那份的定时器并不知道 —— 只看自己内存里的 deadline 就会把连接误断掉。
 */
function onGraceDue() {
  dueTimer = null;
  const cur = readStored();
  state.device = cur ? cur.device : null;
  state.deadline = cur ? cur.deadline : 0;
  if (!cur || !cur.deadline) return;                 // 已被另一份运行时撤销
  if (Date.now() < cur.deadline) { scheduleTimer(); return; }
  release('grace');
}

function scheduleTimer() {
  clearTimer();
  if (!state.device || !state.deadline) return;
  const left = state.deadline - Date.now();
  if (left <= 0) { onGraceDue(); return; }
  // setTimeout 的上限是 2^31-1ms，宽限只有 1 分钟，这里不必分段
  dueTimer = setTimeout(onGraceDue, left);
}

/** 开始（或保持更早的）宽限：到点就断开 */
function armGrace(ms = GRACE_MS) {
  if (!state.device) return;
  const at = Date.now() + Math.max(0, Number(ms) || 0);
  state.deadline = state.deadline && state.deadline < at ? state.deadline : at;
  save();
  scheduleTimer();
}

/** 撤销宽限（回到魔方区 / 重新用上了） */
function cancelGrace() {
  clearTimer();
  if (!state.deadline) return;
  state.deadline = 0;
  save();
}

/* ============================ 真正断开 ============================ */

/**
 * 立刻断开并清掉会话。
 * @param {'grace'|'expired'|'lost'|'manual'} reason
 */
export function release(reason = 'manual') {
  if (releasing) return releasing;
  const id = state.device && state.device.id;
  const name = state.device && state.device.name;
  clearTimer();
  state.device = null;
  state.deadline = 0;
  save();
  attachState = 'idle';
  releasing = (async () => {
    try {
      if (id) await BleClient.disconnect(id);
    } catch (err) {
      // 链路已经没了 / 插件没初始化：都当断开成功，会话本来就清掉了
      console.warn('[ck-ble] 断开失败（按已断开处理）', err && (err.message || err));
    } finally {
      releasing = null;
      try {
        window.dispatchEvent(new CustomEvent('ckapp:ble-released', {
          detail: { reason, deviceId: id || '', name: name || '' },
        }));
      } catch (e) { /* noop */ }
    }
  })();
  return releasing;
}

/* ============================ 探活 / 恢复 ============================ */

/**
 * 原生链路还在不在。
 * Android 侧 `getConnectedDevices(GATT)` 读的是系统里真实连着的 GATT 设备
 * （跨页面、跨进程都在），比「我们记着连过」可靠得多。
 * 读不到（权限还没给、适配器没起来）时按「还连着」处理 —— 真正的判定交给
 * 后面那次 BleClient.connect，那一步的失败才是可信的。
 */
export async function probe(deviceId) {
  trace('probe()');
  const id = deviceId || (state.device && state.device.id);
  if (!id) return false;
  try {
    const list = await BleClient.getConnectedDevices([]);
    const arr = Array.isArray(list) ? list : (list && list.devices) || [];
    if (!arr.length) return false;
    return arr.some((d) => d && d.deviceId === id);
  } catch (err) {
    console.warn('[ck-ble] getConnectedDevices 不可用，按已连接处理', err && (err.message || err));
    return true;
  }
}

/**
 * 会话是否还能用；能用就返回 {id,name}。
 * 链路被系统回收/超时断掉时，按 deviceId 直接重连一次（不扫描、不出选择器）——
 * 这也是「退到目录页 1 分钟内又回来」能续上的兜底。
 *
 * 并发去重：自动接续（页面加载）和用户手点「连接魔方」可能同时走到这里，
 * 两边都去 connect 会打架，所以在飞的这次直接复用。
 */
let ensuring = null;

export function ensureLive() {
  if (ensuring) return ensuring;
  ensuring = (async () => {
    try {
      load();                                   // 以存储为准（可能已被另一份运行时改过）
      if (!state.device) return null;
      if (state.deadline && Date.now() >= state.deadline) {
        await release('expired');
        return null;
      }
      /**
       * 续连前先让原生侧就绪（静默 initialize，不弹权限框 —— 权限在前一次连接时
       * 已经给过了；这里只是 App 重启后进程里的插件状态还没建起来）。
       * 之后 availableHook 再只读地问一句「适配器能不能用」。
       */
      if (bootHook) {
        try { await bootHook(); } catch (err) {
          console.warn('[ck-ble] 原生 BLE 初始化失败，保留会话稍后再试', err && (err.message || err));
          return null;
        }
      }
      if (availableHook) {
        // 蓝牙关着 / 没有适配器：**保留**会话（用户可能只是临时关了蓝牙），
        // 本次按「暂不可用」返回 —— 不弹框、不清会话。等回到前台 / 下次换页再说。
        if (!(await availableHook())) {
          console.warn('[ck-ble] 蓝牙暂不可用，本次不自动恢复会话');
          return null;
        }
      }
      if (await probe(state.device.id)) { trace('ensureLive: 链路还活着'); return { ...state.device }; }
      try {
        trace('ensureLive: 链路断了，尝试直连');
        await BleClient.connect(state.device.id, () => {}, { timeout: 8000 });
        trace('ensureLive: 直连成功');
        return { ...state.device };
      } catch (err) {
        const msg = String((err && (err.message || err)) || '');
        /**
         * ⚠️ 「还没初始化」不等于「设备没了」（真机回执的根因就在这）。
         * App 重启后进程是新的：原生插件还没 initialize，`BleClient.connect` 会以
         * `Bluetooth LE not initialized.` 拒绝。以前一律 `release('lost')` 把会话
         * 清掉 —— 于是「退出重进」永远接不回来，用户点连接时只能看到设备选择器。
         * 这类错误必须**保留会话**：它只说明现在还不能用，不代表那台设备不存在。
         */
        if (/not initialized|not initialized|no adapter|adapter/i.test(msg)) {
          console.warn('[ck-ble] 原生 BLE 尚未就绪，保留会话稍后再续', msg);
          return null;
        }
        console.warn('[ck-ble] 会话恢复失败（魔方关机 / 断开太久）', msg);
        await release('lost');
        return null;
      }
    } finally {
      ensuring = null;
    }
  })();
  return ensuring;
}

/* ============================ 会话生命周期 ============================ */

/** 连接成功：记下来，并撤销任何在跑的宽限 */
export function remember(device) {
  if (!device) return;
  const id = device.deviceId || device.id;
  if (!id) return;
  state.device = { id: String(id), name: String(device.name || device.localName || '') };
  state.deadline = 0;
  clearTimer();
  attachState = 'done';
  save();
}

/** 主动断开 / 掉线：清掉会话（deviceId 对不上就不动，避免误清新会话） */
export function forget(deviceId) {
  if (!state.device) return;
  if (deviceId && state.device.id !== deviceId) return;
  state.device = null;
  state.deadline = 0;
  clearTimer();
  attachState = 'idle';
  save();
}

/* ============================ 站点接续 ============================ */

/**
 * 魔方页初始化完、拿到自己的「连接」函数后调一次。
 * 本页在魔方区且会话还活着 → 立刻用站点自己的连接流程接上（页面 UI 全由站点
 * 自己的代码更新，壳只负责把设备选择器跳过）。
 */
export async function attach(fn) {
  trace('attach() 收到页面连接函数');
  if (typeof fn === 'function') attachFn = fn;
  if (!attachFn || attachState !== 'idle') return;
  if (!nowInCubeZone()) return;
  load();
  if (!state.device) return;

  attachState = 'running';
  trace('attach: 开始 ensureLive');
  const live = await ensureLive();
  if (!live) {
    trace('attach: ensureLive 失败 → 不接续');
    attachState = 'idle';
    try { window.dispatchEvent(new CustomEvent('ckapp:ble-attach-failed')); } catch (e) { /* noop */ }
    return;
  }
  try {
    await attachFn();
  } catch (err) {
    console.warn('[ck-ble] 页面接续失败', err && (err.message || err));
    attachState = 'idle';
    // 预热过的「已连接」是假的，必须撤回去（宁可闪「未连接」也不能骗用户）
    try { window.dispatchEvent(new CustomEvent('ckapp:ble-attach-failed')); } catch (e) { /* noop */ }
    return;
  }
  trace('attach: 已回调页面连接函数');
  attachState = 'done';
}

/* ============================ App 前后台 ============================ */

/**
 * 切后台满 1 分钟断开；回到前台时如果仍在魔方区，撤销宽限。
 * @param {boolean} isActive
 */
export function onAppState(isActive) {
  if (!state.device) return;
  if (!isActive) { armGrace(GRACE_MS); return; }
  if (state.deadline && Date.now() >= state.deadline) { release('expired'); return; }
  if (nowInCubeZone()) cancelGrace();
}

/* ============================ 初始化 ============================ */

/**
 * 任何一页加载都先对账：过期就断；在魔方区就撤销宽限；离开魔方区就开始宽限。
 * 必须在站点脚本之前跑（`ck-app.js` 注入在 <head> 里、同步执行），
 * 这样页面一问 `willResume()` 就是准的。
 */
export function init() {
  load();
  trace('init path=' + (typeof location !== 'undefined' ? location.pathname : '?') + ' zone=' + (nowInCubeZone() ? 'cube' : 'other') + ' session=' + (state.device ? state.device.id : 'none'));
  if (!state.device) return;
  if (state.deadline && Date.now() >= state.deadline) { release('expired'); return; }
  if (nowInCubeZone()) cancelGrace();
  else if (!state.deadline) armGrace(GRACE_MS);
  else scheduleTimer();
}

/* ============================ 对外 ============================ */

export const BleSession = {
  GRACE_MS,
  SESSION_TTL_MS,
  STORAGE_KEY,
  inCubeZone,
  init,
  attach,
  remember,
  forget,
  release,
  armGrace,
  cancelGrace,
  probe,
  ensureLive,
  setAvailableHook,
  setBootHook,
  onAppState,

  /** 有没有一条（未过期的）会话 */
  isLive() {
    return !!state.device && !(state.deadline && Date.now() >= state.deadline);
  },
  /** 会话里的设备 {id,name}（可能为 null） */
  device() { return state.device ? { ...state.device } : null; },
  /** 本页是否会被自动接续（站点可用来先显示「正在恢复连接…」） */
  willResume() { return this.isLive() && nowInCubeZone(); },
  /** 诊断日志（真机排查用） */
  log() { return logRing.slice(); },
  /** 调试/面板用快照 */
  snapshot() {
    return {
      device: state.device ? { ...state.device } : null,
      deadline: state.deadline,
      graceMsLeft: state.deadline ? Math.max(0, state.deadline - Date.now()) : 0,
      zone: nowInCubeZone() ? 'cube' : 'other',
      attachState,
    };
  },
};

/* ---------------------------------------------------------------------------
 * 提前挂到 window.CkApp.bluetooth.session
 * 注入点在 <head> 且是同步脚本，这里先挂一份：站点脚本（defer）会在这之后才
 * 跑，所以它们第一帧就能拿到 session（`ck-app.js` 的 main() 之后 exposeApi
 * 会用同一份对象覆盖，两边一致）。
 * ------------------------------------------------------------------------- */
try {
  if (typeof window !== 'undefined' && window.CkApp) {
    window.CkApp.bluetooth = Object.assign(window.CkApp.bluetooth || {}, { session: BleSession });
  } else if (typeof window !== 'undefined') {
    window.CkApp = Object.assign(window.CkApp || {}, { bluetooth: { session: BleSession } });
  }
  init();
} catch (err) {
  console.warn('[ck-ble] 会话初始化失败', err);
}

export default BleSession;
