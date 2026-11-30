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
    text: () => [document.querySelector('#cubeStatus')?.textContent, document.querySelector('#connectCubeLabel')?.textContent],
    ok: (t) => t[0] === '已连接' || String(t[0] || '').startsWith('已连接'),
  },
  {
    name: 'Cross', path: '/Cube/Cross/',
    prep: 'window.GiikerCube.init = () => Promise.resolve();',
    text: () => [document.querySelector('#btStatus')?.textContent, document.querySelector('#connectBtn')?.textContent],
    ok: (t) => String(t[0] || '').startsWith('已连接') && t[1] === '断开',
  },
  {
    name: 'Formula', path: '/Cube/Formula/',
    prep: 'window.GiikerCube.init = () => Promise.resolve();',
    text: () => [document.querySelector('#statusPill')?.textContent],
    ok: (t) => String(t[0] || '').startsWith('已连接'),
  },
  {
    name: 'Formula/Classic', path: '/Cube/Formula/Classic/',
    prep: 'window.GiikerCube.init = () => Promise.resolve();',
    text: () => [document.querySelector('#statusPill')?.textContent, document.querySelector('#connectBtn')?.textContent],
    ok: (t) => String(t[0] || '').startsWith('已连接') && t[1] === '断开连接',
  },
  {
    name: 'Music', path: '/Cube/Music/',
    prep: 'window.GiikerCube.init = () => Promise.resolve();',
    text: () => [document.querySelector('#statusText')?.textContent, document.querySelector('#connectBtn')?.textContent],
    ok: (t) => String(t[0] || '').startsWith('已连接') && t[1] === '断开连接',
  },
  {
    name: 'Trainer', path: '/Cube/Trainer/',
    prep: 'window.GiikerCube.init = () => Promise.resolve();',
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
    try {
      await page.goto(`http://127.0.0.1:${PORT}${c.path}`, { waitUntil: 'networkidle2', timeout: 45000 });
      const attached = await page.evaluate(() => (window.__attached || []).length);
      const before = await page.evaluate(c.text);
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
      if (registered && resumed && !attachErr && !relevant.length) {
        pass++;
        log.ok(`${c.name}：注册接续 → 触发后页面自己变成 ${JSON.stringify(after)}`);
      } else {
        fail++;
        log.warn(`✗ ${c.name}：注册=${attached} 连接前=${JSON.stringify(before)} 触发后=${JSON.stringify(after)}`
          + `${attachErr ? ` attachErr=${attachErr}` : ''}${relevant.length ? ` errors=${relevant.join(' | ')}` : ''}`
          + (registered && !resumed ? '（页面状态没跟着变 → 接续没有走到它自己的连接流程）' : ''));
      }
    } catch (err) {
      fail++;
      log.warn(`✗ ${c.name}：${err.message}`);
    } finally {
      await page.close();
    }
  }
} finally {
  await browser.close();
  server.close();
}

log.info(`站点跨页续连：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
