/**
 * 更新管理面板（点悬浮球进来）
 * ---------------------------------------------------------------------------
 * 一块面板管三件事：
 *   · 看：当前在检查 / 下载 / 已下载 / 失败 / 暂停，进度几比几、百分比；
 *   · 控：暂停 / 继续 / 重试 / 立即刷新 / 立即检查；
 *   · 配置：自动检查更新开关（关掉后只有本面板能触发检查）。
 * 面板一直订阅 updater 的事件原地刷新，不用关掉重开。
 * APK 客户端更新（第三件事）后面也并进这块面板。
 */

import { CkUI } from './ck-ui.js';

function fmtWhen(ts) {
  if (!ts) return '尚未检查';
  const diff = Date.now() - ts;
  if (diff < 60e3) return '刚刚';
  if (diff < 3600e3) return `${Math.max(1, Math.round(diff / 60e3))} 分钟前`;
  if (diff < 86400e3) return `${Math.round(diff / 3600e3)} 小时前`;
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}-${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fmtBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function statusView(st) {
  if (st.paused) {
    return {
      state: 'paused',
      title: '更新已暂停',
      sub: st.total ? `已下载 ${st.ok}/${st.total} 个文件，点「继续更新」接着下` : '点「继续更新」开始下载',
    };
  }
  if (st.phase === 'downloading') {
    const pct = st.ratio != null ? ` · ${Math.round(st.ratio * 100)}%` : '';
    return { state: 'busy', title: '正在下载更新', sub: `${st.ok}/${st.total} 个文件${pct}（不影响当前使用）` };
  }
  if (st.phase === 'checking') {
    return { state: 'busy', title: '正在检查更新…', sub: '正在对比站点内容' };
  }
  if (st.phase === 'downloaded') {
    return { state: 'done', title: '新版内容已下载完成', sub: '刷新页面即可生效' };
  }
  if (st.phase === 'failed') {
    return {
      state: 'error',
      title: '更新没有下载完',
      sub: st.lastError ? `进度已保存，将自动重试：${st.lastError}` : '进度已保存，将自动重试',
    };
  }
  if (st.phase === 'error') {
    return { state: 'error', title: '检查更新失败', sub: st.lastError || '请稍后重试' };
  }
  if (st.pending) {
    return { state: 'busy', title: '有未完成的更新', sub: '点「检查更新」接着下载（已下的文件不会重下）' };
  }
  return {
    state: 'idle',
    title: st.lastCheckAt ? '已是最新内容' : '尚未检查更新',
    sub: st.lastCheckAt ? `上次检查 ${fmtWhen(st.lastCheckAt)}` : '',
  };
}

function infoRow(label) {
  const row = CkUI.el('div', 'ck-row');
  const key = CkUI.el('div', 'ck-row-label', label);
  const val = CkUI.el('div', 'ck-row-value');
  row.append(key, val);
  return { row, val };
}

function apkView(st) {
  if (!st) return null;
  if (st.phase === 'checking') return { state: 'busy', title: '正在检查客户端更新…', sub: '', indet: true };
  if (st.phase === 'downloading') {
    const p = st.progress || {};
    const pct = p.ratio != null ? Math.round(p.ratio * 100) : null;
    const parts = [];
    if (p.bytes) parts.push(`${fmtBytes(p.bytes)}${p.total > 0 ? ` / ${fmtBytes(p.total)}` : ''}`);
    if (p.speed) parts.push(`${fmtBytes(p.speed)}/s`);
    if (p.sourceCount > 1) parts.push(`源 ${p.sourceIndex || 1}/${p.sourceCount}`);
    return {
      state: 'busy',
      title: `正在下载安装包${pct != null ? ` ${pct}%` : ''}`,
      sub: parts.join(' · '),
      ratio: p.ratio,
    };
  }
  if (st.phase === 'downloaded') {
    return {
      state: 'done',
      title: '安装包已下载完成',
      sub: `${st.downloaded?.versionName || ''} (${st.downloaded?.versionCode || ''}) · ${fmtBytes(st.downloaded?.bytes)}；点「安装」交给系统`,
      ratio: 1,
    };
  }
  if (st.phase === 'error') {
    return { state: 'error', title: '客户端更新失败', sub: st.error || '可点「检查客户端更新」重试' };
  }
  if (st.available) {
    return {
      state: 'available',
      title: `发现新版本 ${st.manifest?.versionName || ''} (${st.manifest?.versionCode || ''})`,
      sub: `安装包 ${fmtBytes(st.manifest?.size)}，下载后再安装`,
    };
  }
  return { state: 'idle', title: '客户端已是最新', sub: `当前 ${st.currentVersion} (${st.currentBuild})` };
}

/**
 * @param {object} updater createUpdater() 的返回值
 * @param {object} meta 运行时的 __CK_META__（取客户端版本号）
 * @param {object|null} apk createApkUpdater() 的返回值（非原生壳时为空）
 */
export function openUpdatePanel(updater, meta = {}, apk = null) {
  if (!updater || typeof updater.progress !== 'function') {
    CkUI.toast('更新模块还没就绪', { type: 'warn' });
    return null;
  }
  // 面板已经开着（连点悬浮球）就别叠第二个
  if (typeof document !== 'undefined' && document.querySelector('.ck-overlay .ck-upd')) return null;
  let off = null;
  let offApk = null;
  const s = CkUI.sheet({
    title: '更新管理',
    subtitle: '站点内容与 App 客户端',
    onClose: () => {
      try { off?.(); } catch (e) { /* noop */ }
      try { offApk?.(); } catch (e) { /* noop */ }
    },
  });

  /* ---- 状态卡 ---- */
  const card = CkUI.el('div', 'ck-upd');
  const head = CkUI.el('div', 'ck-upd-head');
  const dot = CkUI.el('span', 'ck-upd-dot');
  const headText = CkUI.el('div');
  headText.style.minWidth = '0';
  const title = CkUI.el('div', 'ck-upd-title');
  const sub = CkUI.el('div', 'ck-upd-sub');
  headText.append(title, sub);
  head.append(dot, headText);
  const prog = CkUI.el('div', 'ck-prog ck-upd-prog');
  prog.appendChild(CkUI.el('i'));
  const acts = CkUI.el('div', 'ck-upd-acts');

  const btnPause = CkUI.el('button', '', '暂停更新');
  const btnResume = CkUI.el('button', 'ck-primary', '继续更新');
  const btnRefresh = CkUI.el('button', 'ck-primary', '立即刷新');
  const btnCheck = CkUI.el('button', '', '检查更新');
  acts.append(btnPause, btnResume, btnRefresh, btnCheck);
  card.append(head, prog, acts);
  s.body.appendChild(card);

  /* ---- 设置与信息 ---- */
  const section = CkUI.el('div', 'ck-section');
  const autoBtn = CkUI.el('button', 'ck-toggle');
  autoBtn.type = 'button';
  autoBtn.setAttribute('role', 'switch');
  const autoRow = infoRow('自动检查更新');
  autoRow.val.appendChild(autoBtn);
  const verRow = infoRow('客户端版本');
  const tagRow = infoRow('内容指纹');
  const lastRow = infoRow('上次检查');
  section.append(autoRow.row, verRow.row, tagRow.row, lastRow.row);
  s.body.appendChild(section);

  const hint = CkUI.el('div', 'ck-upd-hint');
  hint.textContent = '更新在后台下载，不阻塞当前页面；暂停后进度会保留，下次「继续更新」只补未下载的文件。';
  s.body.appendChild(hint);

  /* ---- App 客户端（APK）更新 ---- */
  // 原生层变化（插件/权限/壳 JS）只能换 APK；清单与安装包都是多源，
  // 下载进度与内容更新共用悬浮球。
  let apkCard = null;
  let apkTitle = null;
  let apkSub = null;
  let apkProg = null;
  let apkFill = null;
  let btnApkCheck = null;
  let btnApkDownload = null;
  let btnApkCancel = null;
  let btnApkInstall = null;
  let btnApkSettings = null;
  let btnApkBrowser = null;
  if (apk && apk.enabled) {
    apkCard = CkUI.el('div', 'ck-upd ck-upd-apk');
    const apkHead = CkUI.el('div', 'ck-upd-head');
    const apkDot = CkUI.el('span', 'ck-upd-dot');
    const apkHeadText = CkUI.el('div');
    apkHeadText.style.minWidth = '0';
    apkTitle = CkUI.el('div', 'ck-upd-title');
    apkSub = CkUI.el('div', 'ck-upd-sub');
    apkHeadText.append(apkTitle, apkSub);
    apkHead.append(apkDot, apkHeadText);

    apkProg = CkUI.el('div', 'ck-prog ck-upd-prog');
    apkFill = CkUI.el('i');
    apkProg.appendChild(apkFill);

    const apkActs = CkUI.el('div', 'ck-upd-acts');
    btnApkCheck = CkUI.el('button', '', '检查客户端更新');
    btnApkDownload = CkUI.el('button', 'ck-primary', '下载并安装');
    btnApkCancel = CkUI.el('button', '', '取消下载');
    btnApkInstall = CkUI.el('button', 'ck-primary', '安装');
    btnApkSettings = CkUI.el('button', '', '去设置授权');
    btnApkBrowser = CkUI.el('button', '', '浏览器下载');
    apkActs.append(btnApkCheck, btnApkDownload, btnApkCancel, btnApkInstall, btnApkSettings, btnApkBrowser);

    const apkHint = CkUI.el('div', 'ck-upd-hint');
    apkHint.textContent = '客户端更新只在原生层变化时才需要；安装时系统会要求允许「安装未知应用」。';
    apkCard.append(apkHead, apkProg, apkActs);
    s.body.append(apkCard, apkHint);

    btnApkCheck.addEventListener('click', async () => {
      if (btnApkCheck.disabled) return;
      btnApkCheck.disabled = true;
      btnApkCheck.textContent = '检查中…';
      try { await apk.check({ force: true }); } catch (e) { /* 错误由 apk 模块记录 */ }
      btnApkCheck.disabled = false;
      btnApkCheck.textContent = '检查客户端更新';
      refresh();
    });
    btnApkDownload.addEventListener('click', () => { void apk.download(); refresh(); });
    btnApkCancel.addEventListener('click', () => { void apk.cancel(); refresh(); });
    btnApkInstall.addEventListener('click', () => { void apk.install(); refresh(); });
    // 未授权「安装未知应用」时 install() 会先跳系统设置，回来再点一次
    btnApkSettings.addEventListener('click', () => { void apk.install(); });
    btnApkBrowser.addEventListener('click', () => { apk.openReleases(); });
  }

  /* ---- 底部 ---- */
  s.foot.appendChild(CkUI.el('div', 'ck-spacer'));
  const reset = CkUI.el('button', '', '重置本地内容');
  const close = CkUI.el('button', 'ck-primary', '关闭');
  s.foot.append(reset, close);

  /* ---- 行为 ---- */
  btnPause.addEventListener('click', () => { updater.pause(); refresh(); });
  btnResume.addEventListener('click', () => { updater.resume(); refresh(); });
  btnRefresh.addEventListener('click', () => { s.close('refresh'); updater.applyNow(); });
  btnCheck.addEventListener('click', async () => {
    if (btnCheck.disabled) return;
    if (updater.progress().paused) { updater.resume(); refresh(); return; }
    btnCheck.disabled = true;
    btnCheck.textContent = '检查中…';
    try { await updater.check({ force: true, silent: false }); } catch (e) { /* 错误由 updater 提示 */ }
    btnCheck.disabled = false;
    btnCheck.textContent = '检查更新';
    refresh();
  });
  autoBtn.addEventListener('click', () => {
    updater.setAutoCheck(!updater.progress().autoCheck);
    refresh();
  });
  reset.addEventListener('click', () => { s.close('reset'); updater.resetToShell(); });
  close.addEventListener('click', () => s.close('close'));

  function refresh() {
    const st = updater.progress();
    const view = statusView(st);
    card.dataset.state = view.state;
    title.textContent = view.title;
    sub.textContent = view.sub;
    const indet = st.phase === 'checking' || (st.phase === 'downloading' && st.ratio == null);
    prog.classList.toggle('ck-indet', indet);
    const fill = prog.querySelector('i');
    if (fill) {
      if (!indet && st.ratio != null) fill.style.width = `${Math.round(st.ratio * 100)}%`;
      else if (!indet) fill.style.width = '0%';
    }

    const showPause = st.phase === 'downloading' || (st.phase === 'checking' && !st.paused);
    btnPause.style.display = showPause ? '' : 'none';
    btnResume.style.display = st.paused ? '' : 'none';
    btnRefresh.style.display = st.phase === 'downloaded' ? '' : 'none';
    btnCheck.style.display = st.paused || st.phase === 'downloaded' ? 'none' : '';
    btnCheck.disabled = !!st.checking;
    btnCheck.textContent = st.phase === 'failed' ? '重试下载' : '检查更新';

    autoBtn.dataset.on = st.autoCheck ? '1' : '0';
    autoBtn.setAttribute('aria-checked', st.autoCheck ? 'true' : 'false');
    autoBtn.setAttribute('aria-label', st.autoCheck ? '自动检查更新：已开启' : '自动检查更新：已关闭');

    verRow.val.textContent = `${meta.nativeVersion || '—'}${meta.nativeBuild ? ` (${meta.nativeBuild})` : ''}`;
    tagRow.val.textContent = st.contentTag ? String(st.contentTag).slice(0, 16) : '—';
    lastRow.val.textContent = fmtWhen(st.lastCheckAt);

    if (apkCard) refreshApk();
  }

  function refreshApk() {
    if (!apkCard || !apk) return;
    const st = apk.progress();
    const view = apkView(st);
    if (!view) return;
    apkCard.dataset.state = view.state;
    apkTitle.textContent = view.title;
    apkSub.textContent = view.sub;
    const indet = !!view.indet || (st.phase === 'downloading' && view.ratio == null);
    apkProg.classList.toggle('ck-indet', indet);
    if (apkFill) {
      if (!indet && view.ratio != null) apkFill.style.width = `${Math.round(view.ratio * 100)}%`;
      else if (!indet) apkFill.style.width = '0%';
    }
    btnApkCheck.style.display = st.phase === 'downloading' ? 'none' : '';
    btnApkDownload.style.display = st.available && st.phase !== 'downloading' && st.phase !== 'downloaded' ? '' : 'none';
    btnApkCancel.style.display = st.phase === 'downloading' ? '' : 'none';
    btnApkInstall.style.display = st.phase === 'downloaded' ? '' : 'none';
    btnApkSettings.style.display = st.needsPermission ? '' : 'none';
    btnApkBrowser.style.display = st.releasesUrl ? '' : 'none';
    btnApkCheck.disabled = !!st.checking;
  }

  off = updater.on(() => refresh());
  if (apk && apk.on) offApk = apk.on(() => refresh());
  refresh();
  return s;
}

export default openUpdatePanel;