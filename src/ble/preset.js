/**
 * 换页「无痕」预热
 * ---------------------------------------------------------------------------
 * 问题：6 个魔方页的 HTML 里把连接状态**硬编码**成「未连接」／「连接魔方」
 * （`<span id="btStatus">未连接</span>` 这类）。换页续连再快，页面也必然先画出
 * 这几个字、再翻成「已连接」—— 那一下闪烁，用户读到的就是「刚才断过」，
 * 等于把我们辛苦保持的连接当场否定掉。
 *
 * 做法：这一步跑在**壳运行时里、`<head>` 里同步执行**（比 body 还早），
 * 用一个 MutationObserver 盯着被插入的状态节点，在它们进入文档的那一刻就把
 * 文案/类名改成「已连接」。MutationObserver 的回调在同一帧渲染之前就跑完，
 * 所以用户看不到「未连接」这一帧。
 *
 * 之后页面自己的 init 照常执行并覆盖成它自己的写法（同样也是「已连接」），
 * 两边一致；如果续连失败，页面自己会把真实状态写回来（那时显示「未连接」是对的）。
 */

import { BleSession } from './session.js';

/**
 * 每个魔方页「已连接」时长什么样。
 * 这些 id / 类名是从 6 个页面里逐个核对出来的（见 docs/蓝牙BLE.md §7）。
 */
const RULES = [
  // Cross
  { sel: '#btStatus', text: '已连接' },
  { sel: '#btDot', attr: ['data-state', 'on'] },
  { sel: '#connectBtn', text: '断开', cls: ['isActive'] },
  // Analyzer
  { sel: '#cubeStatus', text: '已连接' },
  { sel: '#connectCubeLabel', text: '智能魔方', unlessConnectedText: true },
  { sel: '#connectCubeBtn', cls: ['connected'] },
  // Music
  { sel: '#statusText', text: '已连接' },
  { sel: '#deviceText', text: '魔方已就绪' },
  // Trainer
  { sel: '#trConnectLabel', text: '智能魔方', unlessConnectedText: true },
  { sel: '#trLiveDevice', text: '已连接' },
  // Formula / Formula Classic
  { sel: '#statusPill', text: '已连接' },
];

/** 同一个节点可能有多个页面共用 id，靠「当前文案像不像未连接」再收一道 */
/**
 * 「还没连上」形态的文案。只要状态位是这些（或空），我们就有权把它按住成
 * 「已连接」；一旦页面写出了别的（具体的设备名、已连接 · xx%），说明真实
 * 状态已经到位，立刻收手。
 */
const LOOKS_DISCONNECTED = /^(未连接|连接魔方|点击右侧按钮选择设备|等待训练|未连接 · 手动计时|未连接魔方 · 可按 Space 手动起停|选择设备…|等待选择设备|正在连接)$/;

let started = false;
/** 续连失败（或用户手动断开）后不再插手，交给页面显示真实状态 */
let released = false;
/** 我们自己的改写正在发生（防止 MutationObserver 被自己的修改反复触发） */
let mutating = false;

/** 续连失败要能「退回真实状态」，否则会骗用户说「已连接」 */
const UNDO = [
  { sel: '#btStatus', text: '未连接' },
  { sel: '#btDot', attr: ['data-state', 'off'] },
  { sel: '#connectBtn', text: '连接魔方', uncls: ['isActive'] },
  { sel: '#cubeStatus', text: '未连接' },
  { sel: '#connectCubeLabel', text: '连接魔方' },
  { sel: '#connectCubeBtn', uncls: ['connected'] },
  { sel: '#statusText', text: '未连接' },
  { sel: '#deviceText', text: '点击右侧按钮选择设备' },
  { sel: '#trConnectLabel', text: '连接魔方' },
  { sel: '#trLiveDevice', text: '未连接 · 手动计时' },
  { sel: '#statusPill', text: '未连接' },
];

/**
 * 续连没成功 → 把预热过的状态位退回真实值。
 * 宁可闪一下「未连接」，也不能显示一个假的「已连接」。
 */
export function undoSessionPreset() {
  released = true;
  if (typeof document === 'undefined') return;
  for (const rule of UNDO) {
    let list = null;
    try { list = document.querySelectorAll(rule.sel); } catch (e) { list = null; }
    if (!list) continue;
    for (const node of list) {
      try {
        if (rule.attr) node.setAttribute(rule.attr[0], rule.attr[1]);
        if (rule.uncls) for (const c of rule.uncls) node.classList.remove(c);
        if (rule.text != null) node.textContent = rule.text;
      } catch (e) { /* noop */ }
    }
  }
}

function paint(node) {
  for (const rule of RULES) {
    if (!node.matches?.(rule.sel)) continue;
    if (rule.attr) {
      try { node.setAttribute(rule.attr[0], rule.attr[1]); } catch (e) { /* noop */ }
      continue;
    }
    if (rule.cls) {
      for (const c of rule.cls) { try { node.classList.add(c); } catch (e) { /* noop */ } }
    }
    if (rule.text != null) {
      const cur = String(node.textContent || '').trim();
      // 只改「看起来还未连接 / 还是默认文案」的；已经是真实状态就别动
      if (cur && !LOOKS_DISCONNECTED.test(cur)) continue;
      try { node.textContent = rule.text; } catch (e) { /* noop */ }
    }
  }
}

/**
 * 按住所有状态位：只在**当前看起来仍是未连接**时才改写。
 * 已经开始显示「已连接」（页面自己写的）就不再插手 —— 我们的职责只是
 * 不让用户在「还没连上」这段时间里看到「未连接」。
 */
function holdAll() {
  if (released || mutating) return;
  let list = null;
  try { list = document.querySelectorAll(RULES.map((r) => r.sel).join(',')); } catch (e) { list = null; }
  if (!list) return;
  /**
   * ⚠️ 防自激：我们改文字/属性本身也会触发 MutationObserver，不挡住就是
   * 「改 → 回调 → 再改 → …」的死循环（页面直接卡死）。改的期间置位，
   * 下一轮微任务再复位（MutationObserver 回调是微任务，复位也必须排在它之后）。
   */
  mutating = true;
  for (const n of list) paint(n);
  Promise.resolve().then(() => { mutating = false; });
}

function scan(root) {
  if (!root || root.nodeType !== 1) return;
  paint(root);
  let list = null;
  try { list = root.querySelectorAll(RULES.map((r) => r.sel).join(',')); } catch (e) { list = null; }
  if (list) for (const n of list) paint(n);
}

/**
 * 装配预热。只有「本页在魔方区 + 会话还活着」才装 —— 否则页面写「未连接」是对的。
 * 幂等，重复调用无副作用。
 */
export function installSessionPreset() {
  if (started) return false;
  if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return false;
  if (!BleSession.willResume()) return false;
  started = true;

  /**
   * ⚠️ 只盯「新增节点」是不够的：页面自己的 init 会在连接完成之前把状态位
   * **再写回**「未连接」（真机回执里那一闪就是这么来的）。所以这里要同时盯
   * `characterData` 与 `attributes`，一旦被改回未连接态就立刻重新按住，
   * 直到真实的连接成功（此时页面会自己写「已连接」，我们自然收手），
   * 或者续连失败（`ckapp:ble-attach-failed` → undo）。
   */
  const mo = new MutationObserver((records) => {
    if (mutating) return;                    // 自己刚改的，不算「页面写回未连接」
    let touched = false;
    for (const rec of records) {
      if (rec.type === 'childList') {
        for (const node of rec.addedNodes) {
          if (node.nodeType !== 1) continue;
          scan(node);
          touched = true;
        }
      } else {
        touched = true;
      }
    }
    if (touched) holdAll();
  });
  /**
   * ⚠️ 监视**document 本身**，不要用 document.documentElement。
   * 注入点在 `<head>` 里、脚本同步执行时 `documentElement` 可能还是 null
   * （真机上不会，但测试/极端时序会），`observe(null)` 会抛 → 整层预热静默失效，
   * 页面就照常闪「未连接」。document 一定存在，子树的 html/body 一插入就收到通知。
   */
  try {
    mo.observe(document, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['data-state', 'class'],
    });
  } catch (e) {
    started = false;
    return false;
  }

  // 已经解析出来的部分（脚本插入得晚时的兜底）
  try { scan(document.documentElement || document); } catch (e) { /* noop */ }

  // 续连失败：把预热撤回去（session.js 会在 attach 失败时广播）
  try {
    window.addEventListener('ckapp:ble-attach-failed', undoSessionPreset);
  } catch (e) { /* noop */ }

  // 页面稳定后再扫一遍：有些页面的状态位是脚本后插的
  const settle = () => { try { scan(document.documentElement || document); } catch (e) { /* noop */ } };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', settle, { once: true });
  } else {
    settle();
  }
  return true;
}

export default installSessionPreset;
