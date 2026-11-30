/**
 * App 客户端（APK）更新
 * ---------------------------------------------------------------------------
 * 内容更新是「网页热更新」，不需要重装 APK；但原生层（插件/权限/壳 JS）变了就必须换 APK。
 * 这里负责：查最新版清单 → 下载安装包 → 交给系统安装器。
 *
 * 国内 GitHub 慢，版本清单与安装包都是多源：
 *   清单：jsDelivr（fastly，通常最快）→ raw.githubusercontent → GitHub Releases API
 *   安装包：清单里的 apkUrls（jsDelivr builds 分支 → raw → GitHub Release 资产），
 *          由原生插件逐个尝试（原生线程下载，不受 CORS / WebView 网络栈影响）
 *
 * 下载进度由 JS 轮询 CkApk.status()（400ms），不依赖插件事件通道：
 * 跨页面重建后还能接着显示，测试也好桩。
 */

import { Capacitor, registerPlugin } from '@capacitor/core';
import { nativeGet } from '../net/native-http.js';

export const CkApk = registerPlugin('CkApk');

const CHECK_KEY = 'ck.apk.checkedAt';
const PENDING_KEY = 'ck.apk.pending';
const NOTIFIED_KEY = 'ck.apk.notified';
const POLL_MS = 400;
const DOWNLOAD_DEADLINE_MS = 15 * 60 * 1000;

const native = () => Capacitor.isNativePlatform();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseJson(text) {
  try { return JSON.parse(text); } catch (e) { return null; }
}

async function fetchJson(url, timeoutMs = 12000) {
  if (Capacitor.isNativePlatform()) {
    const r = await nativeGet(url, { forceText: true, timeoutMs });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    // CapacitorHttp 遇到 application/json 会直接返回**已解析的对象**（HANDOFF 里有记），
    // 所以字符串/对象两种形态都要收
    const data = typeof r.data === 'string' ? parseJson(r.data) : r.data;
    if (!data || typeof data !== 'object') throw new Error('返回内容不是 JSON');
    return data;
  }
  const res = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function safeName(name) {
  const s = String(name || '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim();
  return s || 'Ckarefulon';
}

function normalizeManifest(m) {
  if (!m || typeof m !== 'object') throw new Error('清单格式不对');
  const urls = (Array.isArray(m.apkUrls) ? m.apkUrls : [m.apkUrl || m.url]).filter(Boolean);
  const versionCode = Number(m.versionCode) || 0;
  if (!versionCode || !urls.length) throw new Error('清单缺少 versionCode / 下载地址');
  return {
    versionName: String(m.versionName || ''),
    versionCode,
    size: Number(m.size) || 0,
    sha256: String(m.sha256 || ''),
    notes: String(m.notes || ''),
    apkUrls: urls.slice(),
  };
}

function normalizeRelease(rel) {
  if (!rel || typeof rel !== 'object') throw new Error('Release 数据不对');
  const assets = (Array.isArray(rel.assets) ? rel.assets : [])
    .filter((a) => /\.apk$/i.test(a?.name || ''))
    .sort((a, b) => (Number(b.size) || 0) - (Number(a.size) || 0));
  if (!assets.length) throw new Error('Release 里没有 APK 资产');
  const asset = assets[0];
  const tag = String(rel.tag_name || rel.name || '');
  const name = String(rel.name || tag);
  const codeMatch = /\((\d+)\)/.exec(name) || /-(\d+)$/.exec(tag);
  const nameMatch = /(\d+\.\d+\.\d+)/.exec(name) || /(\d+\.\d+\.\d+)/.exec(tag);
  const versionCode = codeMatch ? Number(codeMatch[1]) : 0;
  if (!versionCode) throw new Error('解析不出版本号');
  return normalizeManifest({
    versionName: nameMatch ? nameMatch[1] : tag,
    versionCode,
    size: asset.size,
    sha256: '',
    notes: rel.body || '',
    apkUrls: [asset.browser_download_url].filter(Boolean),
  });
}

/**
 * @param {object} meta __CK_META__（使用 ota.apkUpdate / nativeVersion / nativeBuild）
 */
export function createApkUpdater(meta = {}) {
  const cfg = (meta.ota && meta.ota.apkUpdate) || {};
  const enabled = cfg.enabled !== false && native();
  const currentBuild = Number(meta.nativeBuild) || 0;
  const currentVersion = String(meta.nativeVersion || '');
  // 「浏览器下载」兜底：优先走加速线路（直连 github.com 的 release 页在国内经常打不开）
  const releasesUrl = cfg.releasesProxyUrl || cfg.releasesUrl || meta.ota?.apkReleasesUrl || '';
  const state = {
    /** idle | checking | available | downloading | downloaded | error */
    phase: 'idle',
    checking: false,
    available: false,
    manifest: null,
    progress: null,
    error: null,
    downloaded: null,
    needsPermission: false,
    /** 最后一次失败的环节：check | download | install */
    errorKind: null,
  };
  const listeners = new Set();
  let canceled = false;
  let polling = false;

  const emit = (event, data) => {
    for (const fn of [...listeners]) {
      try { fn(event, data); } catch (e) { console.error('[ck-apk] listener error', e); }
    }
  };

  function progressInfo() {
    return {
      enabled,
      phase: state.phase,
      checking: state.checking,
      available: state.available,
      manifest: state.manifest,
      progress: state.progress,
      error: state.error,
      downloaded: state.downloaded,
      needsPermission: state.needsPermission,
      errorKind: state.errorKind,
      currentVersion,
      currentBuild,
      releasesUrl,
    };
  }

  const repoName = () => cfg.repo || 'Ckarefulon/app.ckarefulon.main';
  const branchName = () => cfg.branch || 'builds';

  /**
   * 清单候选：jsDelivr + 几条 GitHub 加速线路 + raw 直链。
   * 国内直连 raw / api.github.com 基本不通，所以「加速线路」是主力，jsDelivr 最快但
   * 对分支文件有 ~12h 缓存（可能返回旧版本），必须多源并行、取版本号最大的。
   * 模板里的 {repo} / {branch} 在运行时替换，换仓库只改 app.config.json。
   */
  const normProxy = (p) => (String(p).endsWith('/') ? String(p) : `${p}/`);

  function allProxyPrefixes() {
    const def = ['https://gh-proxy.com/', 'https://ghfast.top/', 'https://ghproxy.net/'];
    return (Array.isArray(cfg.proxyPrefixes) && cfg.proxyPrefixes.length ? cfg.proxyPrefixes : def)
      .filter(Boolean)
      .map(normProxy);
  }

  function downloadProxyPrefixes() {
    const all = allProxyPrefixes();
    const list = Array.isArray(cfg.downloadProxyPrefixes) && cfg.downloadProxyPrefixes.length
      ? cfg.downloadProxyPrefixes
      : all;
    return list.filter(Boolean).map(normProxy);
  }

  /**
   * 清单候选 = 显式 manifestUrls（jsDelivr / raw）+ 每条加速线路代理的 raw 清单。
   * 24 条线路是用户提供的一份公开加速列表：并行探测（各 6s 超时），
   * 谁能通、谁的版本新就用谁；死的线路不会拖住整体（Promise.all 最多等 6s）。
   */
  function manifestSources() {
    const repo = repoName();
    const branch = branchName();
    const fill = (tpl) => String(tpl).replace(/\{repo\}/g, repo).replace(/\{branch\}/g, branch);
    const rawUrl = `https://raw.githubusercontent.com/${repo}/${branch}/apk.json`;
    const explicit = (Array.isArray(cfg.manifestUrls) && cfg.manifestUrls.length
      ? cfg.manifestUrls
      : [`https://fastly.jsdelivr.net/gh/${repo}@${branch}/apk.json`, rawUrl]).map(fill);
    const viaProxy = allProxyPrefixes().map((p) => `${p}${rawUrl}`);
    return [...new Set([...explicit, ...viaProxy].filter(Boolean))];
  }

  /**
   * 安装包候选：清单里的直链 + 给 GitHub 直链套上加速前缀。
   * 顺序：jsDelivr（最快、免缓存问题，文件名带版本号）→ 各加速线路 → GitHub 直链。
   */
  function downloadCandidates(m) {
    const proxies = downloadProxyPrefixes();
    const out = [];
    const add = (u) => { if (u && !out.includes(u)) out.push(u); };
    for (const u of (m.apkUrls || [])) {
      if (/^https:\/\/github\.com\//i.test(u)) {
        // Release 资产：GitHub 直链国内基本不通，先套全部加速线路，再直连兜底
        for (const p of proxies) add(`${p}${u}`);
        add(u);
      } else if (/^https:\/\/raw\.githubusercontent\.com\//i.test(u)) {
        // builds 分支里的同一个文件 jsDelivr 已经覆盖，raw 只留前 4 条线路探测，别把候选撑爆
        for (const p of proxies.slice(0, 4)) add(`${p}${u}`);
        add(u);
      } else {
        add(u);
      }
    }
    return out;
  }

  /**
   * 清单多源**并行**取，选 versionCode 最大的那份。
   * 不能像内容源那样"第一个成功就返回"：jsDelivr 对分支文件有 ~12h 缓存，
   * 它返回的清单可能落后一版；只认它会让用户最多晚 12h 才看到新 APK。
   * 几个源都很小（<1KB），并发取完再比代价可以接受；全失败才算失败。
   */
  /**
   * 清单多源**并行**取，选 versionCode 最大的那份；一旦发现比当前安装版本更新的，
   * 立刻返回（国内大量加速线路不能通，等所有死线路超时会让检查白等 5~6 秒）。
   * jsDelivr 对分支文件有 ~12h 缓存，可能返回旧版本 —— 所以不能"第一个成功就返回"，
   * 必须比较所有返回的版本号。
   */
  async function fetchManifest() {
    const repo = repoName();
    const branch = branchName();
    const sourceTimeout = Number(cfg.manifestTimeoutMs) || 5000;
    const jobs = manifestSources().map(async (url) => {
      try { return { url, manifest: normalizeManifest(await fetchJson(url, sourceTimeout)) }; } catch (e) { return { url, error: e }; }
    });
    if (cfg.apiUrl) {
      jobs.push((async () => {
        try { return { url: cfg.apiUrl, manifest: normalizeRelease(await fetchJson(cfg.apiUrl, sourceTimeout)) }; } catch (e) { return { url: cfg.apiUrl, error: e }; }
      })());
    }
    return new Promise((resolve, reject) => {
      let best = null;
      let firstError = null;
      let pending = jobs.length;
      let done = false;
      const finish = (value, error) => {
        if (done) return;
        done = true;
        if (value) resolve(value); else reject(error || new Error('没有可用的版本清单'));
      };
      for (const job of jobs) {
        job.then((res) => {
          if (done) return;
          if (res.manifest) {
            if (!best || res.manifest.versionCode > best.versionCode) best = res.manifest;
            // 已经确认「有比当前更新的版本」就不必等其余线路了
            if (best.versionCode > currentBuild) { finish(best); return; }
          } else if (res.error && !firstError) {
            firstError = res.error;
          }
          pending -= 1;
          if (pending === 0) finish(best, firstError);
        }, (err) => {
          if (!firstError) firstError = err;
          pending -= 1;
          if (pending === 0) finish(best, firstError);
        });
      }
    });
  }

  function readPending() {
    try {
      const v = JSON.parse(localStorage.getItem(PENDING_KEY) || 'null');
      return v && typeof v === 'object' ? v : null;
    } catch (e) { return null; }
  }
  function writePending(p) {
    try { p ? localStorage.setItem(PENDING_KEY, JSON.stringify(p)) : localStorage.removeItem(PENDING_KEY); } catch (e) { /* noop */ }
  }

  function ratioOf(bytes, total) {
    return total > 0 ? Math.max(0, Math.min(1, bytes / total)) : null;
  }

  async function pollDownload() {
    if (polling) return { ok: false, error: new Error('已经在轮询') };
    polling = true;
    const deadline = Date.now() + DOWNLOAD_DEADLINE_MS;
    try {
      while (Date.now() < deadline) {
        if (canceled) return { ok: false, canceled: true };
        await sleep(POLL_MS);
        if (canceled) return { ok: false, canceled: true };
        let st = null;
        try { st = await CkApk.status(); } catch (e) { return { ok: false, error: e }; }
        if (!st || !st.state) continue;
        if (st.state === 'running') {
          const total = Number(st.total) > 0 ? Number(st.total) : (state.manifest?.size || -1);
          const bytes = Number(st.bytes) || 0;
          state.progress = {
            bytes,
            total,
            ratio: ratioOf(bytes, total),
            speed: Number(st.speed) || 0,
            sourceIndex: Number(st.sourceIndex) || 1,
            sourceCount: Number(st.sourceCount) || 1,
          };
          emit('progress', progressInfo());
        } else if (st.state === 'done') {
          return { ok: true, path: st.path, name: st.name, bytes: Number(st.bytes) || 0 };
        } else if (st.state === 'error') {
          return { ok: false, error: new Error(st.error || '下载失败') };
        }
      }
      return { ok: false, error: new Error('下载超时') };
    } finally {
      polling = false;
    }
  }

  /** 页面重建后接上正在进行的下载 / 已完成待安装的包 */
  async function attach() {
    if (!enabled) return;
    let st = null;
    try { st = await CkApk.status(); } catch (e) { return; }
    if (!st || !st.state) return;
    const pending = readPending();
    // 客户端已经升到 pending 里的版本（装完重启）：残留状态一律作废
    if (pending && pending.versionCode && currentBuild >= pending.versionCode) {
      writePending(null);
      try { await CkApk.cancel(); } catch (e) { /* noop */ }
      return;
    }
    if (st.state === 'running') {
      const p = readPending();
      const total = Number(st.total) > 0 ? Number(st.total) : (p?.size || -1);
      const bytes = Number(st.bytes) || 0;
      state.phase = 'downloading';
      state.progress = {
        bytes, total, ratio: ratioOf(bytes, total),
        speed: Number(st.speed) || 0,
        sourceIndex: Number(st.sourceIndex) || 1,
        sourceCount: Number(st.sourceCount) || 1,
      };
      emit('progress', progressInfo());
      const res = await pollDownload();
      if (res.ok) {
        state.downloaded = {
          path: res.path,
          name: res.name || p?.name || 'update.apk',
          bytes: res.bytes || 0,
          versionName: p?.versionName || '',
          versionCode: p?.versionCode || 0,
        };
        state.phase = 'downloaded';
        state.progress = { bytes: res.bytes || 0, total: res.bytes || 0, ratio: 1, speed: 0, sourceIndex: st.sourceIndex || 1, sourceCount: st.sourceCount || 1 };
        writePending(null);
        emit('downloaded', progressInfo());
      } else if (!res.canceled) {
        state.phase = 'error';
        state.errorKind = 'download';
        state.error = String(res.error?.message || res.error || '下载失败');
        writePending(null);
        emit('error', res.error);
      }
    } else if (st.state === 'done' && st.path) {
      const p = readPending();
      if (p) {
        state.downloaded = {
          path: st.path,
          name: p.name || st.name || 'update.apk',
          bytes: Number(st.bytes) || 0,
          versionName: p.versionName || '',
          versionCode: p.versionCode || 0,
        };
        state.phase = 'downloaded';
        state.progress = { bytes: state.downloaded.bytes, total: state.downloaded.bytes, ratio: 1, speed: 0, sourceIndex: 1, sourceCount: 1 };
        writePending(null);
        emit('downloaded', progressInfo());
      }
    }
  }

  async function check(options = {}) {
    const { force = false } = options;
    if (!enabled) return { status: 'disabled' };
    if (state.checking || state.phase === 'downloading') return { status: 'busy' };
    const ttl = (cfg.checkTtlMinutes ?? 360) * 60 * 1000;
    let last = 0;
    try { last = Number(localStorage.getItem(CHECK_KEY)) || 0; } catch (e) { /* noop */ }
    if (!force && Date.now() - last < ttl) return { status: 'throttled' };
    state.checking = true;
    state.phase = 'checking';
    state.error = null;
    state.errorKind = null;
    emit('checking', progressInfo());
    try {
      const m = await fetchManifest();
      try { localStorage.setItem(CHECK_KEY, String(Date.now())); } catch (e) { /* noop */ }
      if (state.downloaded && state.downloaded.versionCode >= m.versionCode) {
        state.manifest = m;
        state.available = false;
        state.phase = 'downloaded';
        emit('none', m);
        return { status: 'up-to-date' };
      }
      state.manifest = m;
      state.available = m.versionCode > currentBuild;
      state.phase = state.available ? 'available' : 'idle';
      emit(state.available ? 'available' : 'none', m);
      return { status: state.available ? 'available' : 'up-to-date', manifest: m };
    } catch (e) {
      state.error = String(e?.message || e);
      state.errorKind = 'check';
      state.phase = 'error';
      emit('error', e);
      return { status: 'error', error: e };
    } finally {
      state.checking = false;
    }
  }

  async function download() {
    if (!enabled) return { status: 'disabled' };
    if (!state.available || !state.manifest) return { status: 'no-update' };
    if (state.phase === 'downloading') return { status: 'busy' };
    const m = state.manifest;
    const urls = downloadCandidates(m);
    if (!urls.length) {
      state.error = '清单里没有下载地址';
      state.phase = 'error';
      emit('error', new Error(state.error));
      return { status: 'error' };
    }
    const name = `Ckarefulon-${safeName(m.versionName)}-${m.versionCode}.apk`;
    canceled = false;
    state.phase = 'downloading';
    state.error = null;
    state.needsPermission = false;
    state.progress = { bytes: 0, total: m.size || -1, ratio: 0, speed: 0, sourceIndex: 1, sourceCount: urls.length };
    writePending({ name, versionName: m.versionName, versionCode: m.versionCode, size: m.size || 0 });
    emit('progress', progressInfo());
    try {
      const started = await CkApk.download({
        urls, name, sha256: m.sha256 || '', size: m.size || 0,
        certSha256: cfg.certSha256 || '',
      });
      if (!started || started.started === false) throw new Error('下载没有启动');
      const res = await pollDownload();
      if (!res.ok) {
        if (res.canceled) throw Object.assign(new Error('已取消'), { canceled: true });
        throw res.error || new Error('下载失败');
      }
      state.downloaded = {
        path: res.path,
        name: res.name || name,
        bytes: res.bytes || state.progress?.bytes || 0,
        versionName: m.versionName,
        versionCode: m.versionCode,
      };
      state.available = false;
      state.phase = 'downloaded';
      state.progress = {
        bytes: state.downloaded.bytes,
        total: state.downloaded.bytes,
        ratio: 1,
        speed: 0,
        sourceIndex: urls.length,
        sourceCount: urls.length,
      };
      // 安装包留在 cache/apk，pending 也先保留：用户切页/重启后还能直接「安装」，
      // 不必重下。等检查发现当前客户端版本已经追上 pending 里的版本号才清。
      writePending({
        name: state.downloaded.name,
        versionName: m.versionName,
        versionCode: m.versionCode,
        size: m.size || 0,
        downloadedPath: state.downloaded.path,
        downloadedBytes: state.downloaded.bytes,
      });
      emit('downloaded', progressInfo());
      return { status: 'downloaded', ...state.downloaded };
    } catch (e) {
      if (e?.canceled || canceled) {
        state.phase = 'available';
        state.progress = null;
        writePending(null);
        emit('cancelled', progressInfo());
        return { status: 'cancelled' };
      }
      state.error = String(e?.message || e);
      state.errorKind = 'download';
      state.phase = 'error';
      writePending(null);
      emit('error', e);
      return { status: 'error', error: e };
    }
  }

  async function cancel() {
    canceled = true;
    try { await CkApk.cancel(); } catch (e) { /* noop */ }
    // 等原生线程真的退出（读到非 running）再允许下一次下载，否则用户马上点重试
    // 会被插件的「已经在下载中了」挡住
    for (let i = 0; i < 15; i++) {
      await sleep(200);
      let st = null;
      try { st = await CkApk.status(); } catch (e) { break; }
      if (!st || st.state !== 'running') break;
    }
    emit('cancelled', progressInfo());
  }

  async function install() {
    if (!enabled) return { status: 'disabled' };
    if (!state.downloaded?.path) return { status: 'none' };
    state.needsPermission = false;
    try {
      const r = await CkApk.install({ path: state.downloaded.path });
      if (r && r.needsPermission) {
        state.needsPermission = true;
        emit('permission', progressInfo());
        return { status: 'permission' };
      }
      emit('install', progressInfo());
      return { status: 'install' };
    } catch (e) {
      state.error = String(e?.message || e);
      state.errorKind = 'install';
      state.phase = 'error';
      emit('error', e);
      return { status: 'error', error: e };
    }
  }

  function openReleases() {
    if (!releasesUrl) return false;
    try { CkApk.openUrl({ url: releasesUrl }).catch(() => {}); } catch (e) { /* noop */ }
    return true;
  }

  function init() {
    if (!enabled) return;
    void attach();
    if (cfg.checkOnLaunch !== false) setTimeout(() => { void check({ silent: true }); }, 3000);
  }

  return {
    meta, enabled, state, init, check, download, cancel, install, openReleases,
    progress: progressInfo,
    on: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    notifiedVersion: () => {
      try { return Number(localStorage.getItem(NOTIFIED_KEY)) || 0; } catch (e) { return 0; }
    },
    markNotified: (code) => { try { localStorage.setItem(NOTIFIED_KEY, String(code)); } catch (e) { /* noop */ } },
  };
}

export default createApkUpdater;