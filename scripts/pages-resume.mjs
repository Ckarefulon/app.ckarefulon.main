/**
 * 站点侧「跨页蓝牙续连」检查（真浏览器，jsdom 测不出）
 * ---------------------------------------------------------------------------
 * 壳的跨页续连（src/ble/session.js）要在站点页面上落地，靠的是每个魔方页在蓝牙
 * 初始化末尾调一行 `CkBleResume.attach(connect)`。这条链路用 utest 测不了
 * （utest 只跑壳的纯逻辑），所以这里用真 Chrome 走一遍：
 *
 *   1) 在页面脚本之前注入一个「壳里已有活会话」的桩（CkApp.bluetooth.session）；
 *   2) 打开 6 个魔方页，确认每页都**注册了**接续回调（且只有一次）；
 *   3) 手动触发接续（桩不会自己调），确认页面走的是**自己的连接流程** ——
 *      按钮文字、状态点、设备名都跟着变，而不是壳自己画一套「已连接」。
 *
 * 用法：
 *   node scripts/pages-resume.mjs                 # 用 app.config.json 的 site.localPath
 *   CK_SITE_DIR=/path/to/site node scripts/pages-resume.mjs
 *   CHROME_BIN=... node scripts/pages-resume.mjs
 *
 * 找不到站点源码或 Chrome 时**跳过**（只警告，不算失败）：这个检查依赖外部仓库。
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import esbuild from 'esbuild';
import puppeteer from 'puppeteer-core';
import { ROOT, loadConfig, findChrome, log } from './lib.mjs';

/* ------------------------------ 站点源码 ------------------------------ */

/**
 * 只认**本地已有**的站点源码，不克隆、不 fetch、不 reset：
 * 这个检查是只读的，不能因为你跑一次检查就把外部仓库的工作区改掉。
 * 优先级：CK_SITE_DIR → app.config.json 的 site.localPath → .cache/site（构建时缓存的检出）
 */
function localSiteDir() {
  const explicit = process.env.CK_SITE_DIR || process.env.SITE_DIR;
  if (explicit) return path.resolve(explicit);
  const candidates = [];
  try {
    const cfg = loadConfig();
    if (cfg.site?.localPath) {
      candidates.push(path.isAbsolute(cfg.site.localPath)
        ? cfg.site.localPath
        : path.resolve(ROOT, cfg.site.localPath));
    }
  } catch (e) { /* 配置读不出来就只看默认位置 */ }
  candidates.push(path.resolve(ROOT, '../site-src'), path.join(ROOT, '.cache', 'site'));
  const probe = 'Cube/assets/bluetooth/ble-resume.js';
  return candidates.find((d) => fs.existsSync(path.join(d, probe))) || candidates[0];
}

const siteDir = path.resolve(localSiteDir());
const probe = path.join(siteDir, 'Cube/assets/bluetooth/ble-resume.js');
if (!fs.existsSync(probe)) {
  log.warn(`跳过：本地没有带跨页续连模块的站点源码（${probe}）`);
  log.warn('       用 CK_SITE_DIR 指向站点仓库，或先 clone 到 ../site-src');
  process.exit(0);
}
log.info(`站点源码：${siteDir}（只读使用，不 pull / 不 reset）`);

const chromeBin = findChrome();
if (!chromeBin) {
  log.warn('跳过：找不到 headless Chrome（npx puppeteer browsers install chrome 或设 CHROME_BIN）');
  process.exit(0);
}

/* ------------------------------ 真的「无痕预热」代码 ------------------------------ */

/**
 * 把 src/ble/preset.js 打成一段 IIFE 注入页面 —— 这样检查的是**壳里真跑的那段
 * 逻辑**，而不是在这里另写一份桩（那样测不出预设文案/选择器写错）。
 * session 依赖换成一个「本页会被续连」的桩：preset 只用到 willResume()。
 */
const PRESET_BUNDLE = await (async () => {
  const out = await esbuild.build({
    stdin: {
      contents: `import { installSessionPreset } from ${JSON.stringify(path.join(ROOT, 'src/ble/preset.js'))};\n`
        + `installSessionPreset();`,
      resolveDir: ROOT,
      loader: 'js',
    },
    bundle: true,
    format: 'iife',
    write: false,
    platform: 'browser',
    target: ['chrome90'],
    logLevel: 'silent',
    plugins: [{
      name: 'session-stub',
      setup(b) {
        b.onResolve({ filter: /session\.js$/ }, () => ({ path: 'session', namespace: 'stub' }));
        b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
          contents: 'export const BleSession = { willResume: () => true };',
          loader: 'js',
        }));
      },
    }],
  });
  return out.outputFiles[0].text;
})();

/* ------------------------------ 静态服务 ------------------------------ */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.md': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
  '.mp3': 'audio/mpeg',
};

const server = http.createServer((req, res) => {
  const p = decodeURIComponent(String(req.url || '/').split('?')[0]);
  let file = path.join(siteDir, p);
  if (!file.startsWith(siteDir)) { res.writeHead(403); res.end('forbidden'); return; }
  if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
  if (!fs.existsSync(file)) { res.writeHead(404); res.end('not found'); return; }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});
const PORT = Number(process.env.CK_SITE_PORT) || 8097;
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));

/* ------------------------------ 壳会话桩 ------------------------------ */

/**
 * 注意顺序：必须在页面脚本之前（evaluateOnNewDocument）。
 * `navigator.bluetooth` 也一起打桩，否则页面会走「当前环境不支持 Web Bluetooth」
 * 那条分支把连接按钮禁用掉，测的就不是接续逻辑了。
 */
const SHELL_STUB = `
  window.__attached = [];
  window.__attachErr = '';
  /* 全程按「渲染帧」记录状态位文案，用来验证「无痕」——用户不该看到「未连接」。
     ⚠️ 不能用 MutationObserver 采样：它在改文案之前就记下原文，会把用户根本
     看不到的那一帧当成「闪了一下」。用户看到的是帧，就按帧采。 */
  window.__seen = [];
  window.__watch = (sel) => {
    const tick = () => {
      const n = document.querySelector(sel);
      if (n) {
        const t = String(n.textContent || '').trim();
        if (t && window.__seen[window.__seen.length - 1] !== t) window.__seen.push(t);
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  };
  if (!window.navigator.bluetooth) {
    Object.defineProperty(window.navigator, 'bluetooth', {
      configurable: true,
      value: { __ckPolyfill: true, requestDevice: () => Promise.reject(new Error('__ck_no_picker__')) },
    });
  }
  window.CkApp = Object.assign(window.CkApp || {}, {
    bluetooth: {
      session: {
        attach: (fn) => { window.__attached.push(fn); },
        willResume: () => true,
        snapshot: () => ({ device: { id: 'AA:BB:CC:DD:EE:FF', name: 'Giiker' }, deadline: 0, zone: 'cube' }),
      },
    },
  });
`;

/* ------------------------------ 用例 ------------------------------ */
// prep：把设备协议层换成「连上就成功」的桩，避免真去扫设备（Chrome 里也没有蓝牙）。
// text：接续前后各读一次的页面自有状态。断言点是「接续后 UI 自己变了」。
const CASES = [
  {
    name: 'Analyzer', path: '/Cube/Analyzer/',
    prep: 'window.GiikerCube.init = () => Promise.resolve();',
    watch: '#cubeStatus',
    text: () => [document.querySelector('#cubeStatus')?.textContent, document.querySelector('#connectCubeLabel')?.textContent],
    ok: (t) => t[0] === '已连接' || String(t[0] || '').startsWith('已连接'),
  },
  {
    name: 'Cross', path: '/Cube/Cross/',
    prep: 'window.GiikerCube.init = () => Promise.resolve();',
    watch: '#btStatus',
    text: () => [document.querySelector('#btStatus')?.textContent, document.querySelector('#connectBtn')?.textContent],
    ok: (t) => String(t[0] || '').startsWith('已连接') && t[1] === '断开',
  },
  {
    name: 'Formula', path: '/Cube/Formula/',
    prep: 'window.GiikerCube.init = () => Promise.resolve();',
    watch: '#statusPill',
    text: () => [document.querySelector('#statusPill')?.textContent],
    ok: (t) => String(t[0] || '').startsWith('已连接'),
  },
  {
    name: 'Formula/Classic', path: '/Cube/Formula/Classic/',
    prep: 'window.GiikerCube.init = () => Promise.resolve();',
    watch: '#statusPill',
    text: () => [document.querySelector('#statusPill')?.textContent, document.querySelector('#connectBtn')?.textContent],
    ok: (t) => String(t[0] || '').startsWith('已连接') && t[1] === '断开连接',
  },
  {
    name: 'Music', path: '/Cube/Music/',
    prep: 'window.GiikerCube.init = () => Promise.resolve();',
    watch: '#statusText',
    text: () => [document.querySelector('#statusText')?.textContent, document.querySelector('#connectBtn')?.textContent],
    ok: (t) => String(t[0] || '').startsWith('已连接') && t[1] === '断开连接',
  },
  {
    name: 'Trainer', path: '/Cube/Trainer/',
    prep: 'window.GiikerCube.init = () => Promise.resolve();',
    watch: '#trLiveDevice',
    text: () => [document.querySelector('#trConnectLabel')?.textContent, document.querySelector('#trLiveDevice')?.textContent],
    ok: (t) => t[0] === '智能魔方' && !/未连接/.test(String(t[1] || '')),
  },
];

/* ------------------------------ 跑 ------------------------------ */

const browser = await puppeteer.launch({
  executablePath: chromeBin,
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
  headless: true,
});

let pass = 0;
let fail = 0;
try {
  for (const c of CASES) {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e && e.message || e)));
    await page.evaluateOnNewDocument(SHELL_STUB);
    // ⚠️ 顺序同真实 App：壳运行时（含无痕预热）先执行，站点页面后解析
    await page.evaluateOnNewDocument(PRESET_BUNDLE);
    try {
      // 文档一出现就按帧盯状态位（早于任何页面脚本）
      await page.evaluateOnNewDocument(`window.__WATCH_SEL__ = ${JSON.stringify(c.watch)};`);
      await page.evaluateOnNewDocument('if (window.__watch) window.__watch(window.__WATCH_SEL__);');
      await page.goto(`http://127.0.0.1:${PORT}${c.path}`, { waitUntil: 'networkidle2', timeout: 45000 });
      const attached = await page.evaluate(() => (window.__attached || []).length);
      const before = await page.evaluate(c.text);
      const seenAtLoad = await page.evaluate(() => (window.__seen || []).slice());
      // 装载完成时就应该已经是「已连接」——这是「无痕」的核心断言
      const seamless = seenAtLoad.length > 0 && !seenAtLoad.some((t) => /未连接|连接魔方|选择设备|等待训练/.test(t));
      await page.evaluate(c.prep);
      await page.evaluate(async () => {
        for (const fn of window.__attached) {
          try { await fn(); } catch (e) { window.__attachErr = String(e && e.message || e); }
        }
      });
      await new Promise((r) => setTimeout(r, 400));
      const after = await page.evaluate(c.text);
      const attachErr = await page.evaluate(() => window.__attachErr || '');
      // 与本次改动无关的离线噪声（镜像源 / 账号服务 / 分析器 Worker 的远端脚本）
      const relevant = errors.filter((e) => !/importScripts|Failed to load resource|net::ERR|supabase|jsdelivr|unpkg|cdnjs|ts-fsrs/i.test(e));

      const registered = attached === 1;
      const resumed = c.ok(after);
      if (registered && resumed && seamless && !attachErr && !relevant.length) {
        pass++;
        log.ok(`${c.name}：无痕（全程只出现 ${JSON.stringify(seenAtLoad)}）→ 自己的流程接上 ${JSON.stringify(after)}`);
      } else {
        fail++;
        log.warn(`✗ ${c.name}：注册=${attached} 装载时=${JSON.stringify(seenAtLoad)} 连接前=${JSON.stringify(before)} 触发后=${JSON.stringify(after)}`
          + `${attachErr ? ` attachErr=${attachErr}` : ''}${relevant.length ? ` errors=${relevant.join(' | ')}` : ''}`
          + (!seamless ? '（装载时出现过「未连接」之类 → 用户会看到断过）' : '')
          + (registered && !resumed ? '（页面状态没跟着变 → 接续没走到它自己的连接流程）' : ''));
      }
    } catch (err) {
      fail++;
      log.warn(`✗ ${c.name}：${err.message}`);
    } finally {
      await page.close();
    }
  }
/* ------------------------------ 反例：续连失败必须退回真实状态 ------------------------------ */
// 预热会把状态位按住成「已连接」。如果这轮其实连不上，页面/壳必须把它撤回去 ——
// 显示一个假的「已连接」比闪一下「未连接」糟糕得多。
{
  const page = await browser.newPage();
  await page.evaluateOnNewDocument(SHELL_STUB);
  await page.evaluateOnNewDocument(PRESET_BUNDLE);
  await page.goto(`http://127.0.0.1:${PORT}/Cube/Cross/`, { waitUntil: 'networkidle2', timeout: 45000 });
  const before = await page.evaluate(() => document.querySelector('#btStatus')?.textContent);
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('ckapp:ble-attach-failed')));
  await new Promise((r) => setTimeout(r, 120));
  const after = await page.evaluate(() => document.querySelector('#btStatus')?.textContent);
  const ok = before === '已连接' && after === '未连接';
  if (ok) {
    pass++;
    log.ok(`反例：续连失败 → 预热撤回（${JSON.stringify(before)} → ${JSON.stringify(after)}）`);
  } else {
    fail++;
    log.warn(`✗ 反例：续连失败没有撤回预热（${JSON.stringify(before)} → ${JSON.stringify(after)}）—— 会骗用户说已连接`);
  }
  await page.close();
}
} finally {
  await browser.close();
  server.close();
}

log.info(`站点跨页续连：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
