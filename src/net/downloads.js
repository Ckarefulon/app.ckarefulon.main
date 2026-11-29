/**
 * 网页下载 / 导出 → 原生落盘
 * ---------------------------------------------------------------------------
 * 站点里不少「导出 / 下载」是 a[download] + blob: 或 data: URL（例如
 * Tools/DarkPDF 导出 PDF）。桌面浏览器能用，Android WebView 里点了**毫无反应**：
 * WebView 没有下载器，blob:/data: 又没法交给系统 DownloadManager。
 *
 * 三条通道（互不重叠）：
 *   1) blob: / data:            → 页面里 fetch 出字节，分块 base64 交给原生插件落盘
 *   2) 跨域 http(s) + download  → 原生 DownloadManager（通知栏进度、断点续传）
 *      同源 http(s)（相对路径）→ 页面 fetch（可命中 SW 缓存，离线也能存）→ 分块落盘
 *      （同源必须页面自己取：站点跑在 http://localhost 的 WebView 本地服务上，
 *        系统下载器不在 WebView 里，根本连不上）
 *   3) 服务器 Content-Disposition 的导航下载 → 原生 DownloadListener 兜底
 *      （MainActivity 里安装；JS 只接管能识别的用户意图，别的照旧）
 *
 * 只在原生壳里接管；普通浏览器保持浏览器自己的下载行为。
 */

import { Capacitor, registerPlugin } from '@capacitor/core';
import { CkUI } from '../ui/ck-ui.js';

export const CkDownload = registerPlugin('CkDownload');

/** 单块 4MB：base64 之后约 5.3MB，跨桥不吃内存也不至于太慢 */
const CHUNK_BYTES = 4 * 1024 * 1024;
const native = () => Capacitor.isNativePlatform();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------------ *
 * 文件名 / MIME
 * ------------------------------------------------------------------ */

const MIME_EXT = {
  'application/pdf': '.pdf',
  'application/zip': '.zip',
  'application/json': '.json',
  'application/octet-stream': '.bin',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/svg+xml': '.svg',
  'image/webp': '.webp',
  'text/plain': '.txt',
  'text/html': '.html',
  'text/css': '.css',
  'text/csv': '.csv',
  'video/mp4': '.mp4',
  'audio/mpeg': '.mp3',
};

function extForMime(mime) {
  const m = String(mime || '').split(';')[0].trim().toLowerCase();
  return MIME_EXT[m] || '';
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** 去掉路径分隔符 / 控制字符（原生侧还会再净化一次），并限制长度 */
export function safeFileName(name, mime) {
  let s = String(name || '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/\s+/g, ' ').trim();
  if (!s || s === '.' || s === '..') s = `下载-${stamp()}${extForMime(mime) || '.bin'}`;
  if (s.length > 120) {
    const dot = s.lastIndexOf('.');
    const ext = dot > 0 && s.length - dot <= 12 ? s.slice(dot) : '';
    s = s.slice(0, 120 - ext.length) + ext;
  }
  return s;
}

function nameFromUrl(href) {
  try {
    const u = new URL(href, typeof location !== 'undefined' ? location.href : 'https://localhost/');
    const last = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '');
    return last || '';
  } catch (e) { return ''; }
}

/** 优先 a[download] 给的名字；没有就从 URL 猜，再不行用时间戳 */
function fileNameFor(a, href, mime) {
  const attr = a?.getAttribute?.('download');
  if (attr && attr !== 'true') return safeFileName(attr, mime);
  if (/^https?:/i.test(href)) {
    const guess = nameFromUrl(href);
    if (guess) return safeFileName(guess, mime);
  }
  return safeFileName('', mime);
}

/* ------------------------------------------------------------------ *
 * base64（分块，避免 String.fromCharCode 撑爆调用栈）
 * ------------------------------------------------------------------ */

export function bytesToBase64(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = '';
  for (let i = 0; i < arr.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, arr.subarray(i, Math.min(i + 0x8000, arr.length)));
  }
  return btoa(bin);
}

function dataUrlToBytes(href) {
  const comma = href.indexOf(',');
  if (comma < 0) throw new Error('data URL 格式不正确');
  const meta = href.slice(5, comma);
  const payload = href.slice(comma + 1);
  const mime = (meta.split(';')[0] || 'application/octet-stream').toLowerCase();
  if (/;base64/i.test(meta)) {
    const bin = atob(payload.replace(/\s+/g, ''));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return { bytes, mime };
  }
  const text = decodeURIComponent(payload);
  const bytes = typeof TextEncoder !== 'undefined'
    ? new TextEncoder().encode(text)
    : Uint8Array.from(text, (c) => c.charCodeAt(0));
  return { bytes, mime };
}

/* ------------------------------------------------------------------ *
 * 保存
 * ------------------------------------------------------------------ */

/**
 * 把一段字节交给原生落盘（分块）。返回 { uri, name, size }。
 * @param {Blob|Uint8Array|ArrayBuffer} data
 * @param {{name?:string, mime?:string, onProgress?:(ratio:number)=>void}} opts
 */
export async function saveBytes(data, opts = {}) {
  if (!native()) throw new Error('只在 App 内可用');
  const blobLike = data && typeof data.size === 'number' && typeof data.arrayBuffer === 'function';
  const mime = String(opts.mime || (blobLike ? data.type : '') || 'application/octet-stream');
  const name = safeFileName(opts.name, mime);
  const buf = blobLike
    ? new Uint8Array(await data.arrayBuffer())
    : (data instanceof Uint8Array ? data : new Uint8Array(data));
  const { id } = await CkDownload.saveBegin({ name, mime });
  try {
    for (let off = 0; off < buf.length; off += CHUNK_BYTES) {
      const slice = buf.subarray(off, Math.min(off + CHUNK_BYTES, buf.length));
      await CkDownload.saveChunk({ id, base64: bytesToBase64(slice) });
      if (typeof opts.onProgress === 'function') {
        opts.onProgress(buf.length ? Math.min(1, (off + slice.length) / buf.length) : 1);
      }
    }
    return await CkDownload.saveEnd({ id });
  } catch (err) {
    try { await CkDownload.saveAbort({ id }); } catch (e) { /* noop */ }
    throw err;
  }
}

/** 从 blob: / data: URL 取内容并保存；返回 { uri, name, size } */
export async function saveUrl(url, opts = {}) {
  const href = String(url || '');
  let bytes;
  let mime = opts.mime || '';
  if (/^data:/i.test(href)) {
    const got = dataUrlToBytes(href);
    bytes = got.bytes;
    mime = got.mime;
  } else {
    const res = await fetch(href);
    if (!res.ok) throw new Error(`读取文件失败（HTTP ${res.status}）`);
    // 用 arrayBuffer 而不是 res.blob()：少一次 Blob 中转，内存峰值更低，
    // 也不依赖各 WebView 对 Blob 的构造差异
    const buf = await res.arrayBuffer();
    bytes = new Uint8Array(buf);
    mime = (res.headers && res.headers.get && res.headers.get('content-type')) || mime;
  }
  const name = opts.name ? safeFileName(opts.name, mime) : fileNameFor(null, href, mime);
  return saveBytes(bytes, { name, mime, onProgress: opts.onProgress });
}

/* ------------------------------------------------------------------ *
 * 交给系统 DownloadManager 下载 http(s)
 * ------------------------------------------------------------------ */

function cookieHeader() {
  try {
    const raw = String(document.cookie || '');
    // 丢弃过长的 / 非 ASCII 的 cookie：DownloadManager 的请求头不允许
    if (!raw || raw.length > 3500 || /[^\x20-\x7e]/.test(raw)) return '';
    return raw;
  } catch (e) { return ''; }
}

/**
 * 用系统下载器下 http(s) 资源（通知栏有进度、可断点续传）。
 * 返回 { id }；进度用 watchDownload() 轮询。
 */
export async function enqueueUrl(url, opts = {}) {
  if (!native()) throw new Error('只在 App 内可用');
  const mime = String(opts.mime || '');
  const name = safeFileName(opts.name, mime);
  return CkDownload.enqueue({ url: String(url), name, mime, cookie: cookieHeader() });
}

const STATE_TEXT = { successful: '已完成', failed: '失败', paused: '已暂停', running: '下载中' };

/**
 * 轮询一个 DownloadManager 任务的进度，期间用 toast 原地刷新文案；
 * 完成后弹「打开」按钮。返回最终状态。
 */
export async function watchDownload(id, name, mime = '') {
  const label = name || '文件';
  const note = CkUI.toast(`正在下载「${label}」…`, { type: 'info', timeout: 0 });
  let last = '';
  for (let i = 0; i < 1800; i++) { // 最长约 30 分钟
    await sleep(700);
    let st = null;
    try { st = await CkDownload.status({ id }); } catch (e) { break; }
    if (!st || !st.state) break;
    if (st.state === 'successful') {
      try { note?.close?.(); } catch (e) { /* noop */ }
      CkUI.toast(`已保存到「下载」：${st.name || label}`, {
        type: 'ok',
        timeout: 8000,
        actionLabel: st.uri ? '打开' : null,
        onAction: st.uri
          ? () => { CkDownload.open({ uri: st.uri, mime: st.mime || mime }).catch(() => {}); }
          : null,
      });
      return st;
    }
    if (st.state === 'failed') {
      try { note?.close?.(); } catch (e) { /* noop */ }
      CkUI.toast(`下载失败：${st.reason || label}`, { type: 'error', timeout: 6000 });
      return st;
    }
    const pct = st.total > 0 ? Math.floor((st.bytes / st.total) * 100) : null;
    const text = pct == null || pct < 0 || pct > 100
      ? `正在下载「${label}」…`
      : `正在下载「${label}」 ${pct}%`;
    if (text !== last) {
      last = text;
      try { note?.update?.(text); } catch (e) { /* noop */ }
    }
  }
  try { note?.close?.(); } catch (e) { /* noop */ }
  return { state: 'unknown' };
}

/* ------------------------------------------------------------------ *
 * 点击接管
 * ------------------------------------------------------------------ */

function isDownloadIntent(a) {
  const href = a.getAttribute('href') || '';
  if (!href) return false;
  if (/^(blob|data):/i.test(href)) return true;
  // 只有带 download 属性的链接才是「下载」；相对路径（/files/a.pdf）也要认
  if (!a.hasAttribute('download')) return false;
  try {
    return /^https?:/i.test(new URL(href, typeof location !== 'undefined' ? location.href : 'https://localhost/').href);
  } catch (e) { return false; }
}

function absoluteHref(href) {
  try {
    return new URL(href, typeof location !== 'undefined' ? location.href : 'https://localhost/').href;
  } catch (e) { return href; }
}

async function handleAnchor(a, ev) {
  const href = a.getAttribute('href') || '';
  const full = absoluteHref(href);
  // <a type> 不是标准属性，但不少导出代码会写上（例如 type="application/pdf"）；
  // 没写就让响应头/扩展名决定
  const mediaMime = String(a.getAttribute('type') || '');
  // 点击是由用户手势派发的：先拦下默认导航，后面无论成败都不能让 WebView 去碰它
  if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
  if (!native()) return false;

  if (/^https?:/i.test(full)) {
    // 同源（相对路径）的下载必须由页面自己取：站点的相对地址落在 http://localhost，
    // 那是 WebView 的本地服务，系统 DownloadManager 根本连不上（它不在 WebView 里）。
    // 同源 fetch 还能命中 Service Worker 缓存 —— 离线也能把文件存下来。
    let sameOrigin = false;
    try { sameOrigin = new URL(full).origin === location.origin; } catch (e) { /* noop */ }
    if (!sameOrigin) {
      const name = fileNameFor(a, full, mediaMime);
      try {
        CkUI.toast(`开始下载「${name}」…`, { type: 'info', timeout: 2400 });
        const { id } = await enqueueUrl(full, { name, mime: mediaMime });
        void watchDownload(id, name, mediaMime);
      } catch (err) {
        CkUI.toast(`下载失败：${String(err?.message || err)}`, { type: 'error', timeout: 5000 });
      }
      return true;
    }
  }

  // blob: / data: / 同源 http(s)（相对路径落在 WebView 本地服务上，DownloadManager 取不到）
  const name = fileNameFor(a, full, mediaMime);
  const note = CkUI.toast(`正在保存「${name}」…`, { type: 'info', timeout: 0 });
  let last = '';
  try {
    const saved = await saveUrl(full, {
      name,
      mime: mediaMime,
      onProgress: (ratio) => {
        const pct = Math.round(ratio * 100);
        const text = pct >= 100 ? `正在保存「${name}」…` : `正在保存「${name}」 ${pct}%`;
        if (text !== last) { last = text; try { note?.update?.(text); } catch (e) { /* noop */ } }
      },
    });
    try { note?.close?.(); } catch (e) { /* noop */ }
    CkUI.toast(`已保存到「下载」：${saved.name || name}`, {
      type: 'ok',
      timeout: 8000,
      actionLabel: saved.uri ? '打开' : null,
      onAction: saved.uri
        ? () => { CkDownload.open({ uri: saved.uri, mime: saved.mime || mediaMime }).catch(() => {}); }
        : null,
    });
  } catch (err) {
    try { note?.close?.(); } catch (e) { /* noop */ }
    CkUI.toast(`保存失败：${String(err?.message || err)}`, { type: 'error', timeout: 6000 });
  }
  return true;
}

function onClickCapture(ev) {
  try {
    const target = ev.target;
    const a = target && typeof target.closest === 'function' ? target.closest('a[href]') : null;
    if (!a || !isDownloadIntent(a)) return;
    void handleAnchor(a, ev);
  } catch (e) { /* 接管失败不能影响页面 */ }
}

/**
 * 接管 <a download> 的 .click()：站点里大量导出是先创建游离的 <a>（不挂到 DOM）
 * 再 a.click()，这种点击事件不会冒泡到 document，capture 监听器收不到。
 * 只拦「本来就会被浏览器当成下载」的锚点，其余原样放行。
 */
function patchAnchorClick() {
  if (typeof HTMLAnchorElement === 'undefined') return;
  const proto = HTMLAnchorElement.prototype;
  const orig = proto.click;
  if (!orig || orig.__ckPatched) return;
  const patched = function click(...args) {
    try {
      if (isDownloadIntent(this)) {
        void handleAnchor(this, null);
        return;
      }
    } catch (e) { /* 落回原生 click */ }
    return orig.apply(this, args);
  };
  patched.__ckPatched = true;
  proto.click = patched;
}

/**
 * 安装下载接管。只在原生壳里生效；可重复调用（幂等）。
 * 幂等标记必须跟**当前 document** 走，不能只记在 window 上：
 * 壳进站是 `document.write` 落地，document.open() 会把旧文档上的事件监听器
 * 全部清掉（window 不变、document 换了）。只记 window 的话，进站后 ck-site.js
 * 再次调用会被当成"已安装"直接跳过，站点里的下载链接就又变成点了没反应。
 * @returns {boolean} 是否已安装
 */
export function installDownloads() {
  if (typeof document === 'undefined' || !native()) return false;
  if (window.__ckDownloadsDoc === document) return true;
  window.__ckDownloadsDoc = document;
  document.addEventListener('click', onClickCapture, true);
  patchAnchorClick();
  return true;
}

/* ------------------------------------------------------------------ *
 * 对外 API（站点也可以直接调用，例如自己拼好 Blob 再保存）
 * ------------------------------------------------------------------ */
export const downloadApi = {
  available: () => native(),
  /** save(blobOrBytes, { name, mime }) */
  save: async (data, opts = {}) => saveBytes(data, opts),
  /** 保存 blob: / data: URL（站点自己拼的 URL.createObjectURL 结果） */
  saveUrl: async (url, opts = {}) => saveUrl(url, opts),
  /** 交给系统下载器下 http(s)，返回 id，可配合 watch */
  url: async (url, opts = {}) => enqueueUrl(url, opts),
  watch: (id, name, mime) => watchDownload(id, name, mime),
  status: (id) => CkDownload.status({ id }),
  open: (uri, mime) => CkDownload.open({ uri, mime }),
};