import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import puppeteer from 'puppeteer-core';

const ROOT = '/workspaces/app.ckarefulon.main/.cache/site';
const MIME = { '.html':'text/html; charset=utf-8', '.js':'application/javascript; charset=utf-8', '.css':'text/css; charset=utf-8', '.json':'application/json', '.svg':'image/svg+xml', '.png':'image/png' };
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(req.url.split('?')[0]);
  let f = path.join(ROOT, p);
  if (fs.existsSync(f) && fs.statSync(f).isDirectory()) f = path.join(f, 'index.html');
  if (!fs.existsSync(f)) { res.writeHead(404); res.end('nf'); return; }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream' });
  fs.createReadStream(f).pipe(res);
});
await new Promise((r) => server.listen(8096, '127.0.0.1', r));

const browser = await puppeteer.launch({
  executablePath: '/home/vscode/.cache/puppeteer/chrome/linux-157.0.8103.78/chrome-linux64/chrome',
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--enable-precise-memory-info'],
});

async function measure(p) {
  const page = await browser.newPage();
  await page.goto('http://127.0.0.1:8096' + p, { waitUntil: 'networkidle2', timeout: 45000 }).catch(() => {});
  await new Promise((r) => setTimeout(r, 800));
  const m = await page.evaluate(() => ({
    heap: performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : -1,
    nodes: document.getElementsByTagName('*').length,
    scripts: document.scripts.length,
    canvases: document.querySelectorAll('canvas').length,
  }));
  await page.close();
  return m;
}

const pages = ['/Cube/Cross/', '/Cube/Analyzer/', '/Cube/Formula/', '/Cube/Music/', '/Cube/Trainer/'];
let total = 0;
for (const p of pages) {
  const m = await measure(p);
  total += Math.max(0, m.heap);
  console.log(`${p.padEnd(18)} JS堆 ${String(m.heap).padStart(4)} MB | DOM ${String(m.nodes).padStart(5)} 节点 | <script> ${String(m.scripts).padStart(2)} | canvas ${m.canvases}`);
}
console.log('-'.repeat(70));
console.log(`五个页面同时常驻 ≈ ${total} MB JS 堆（还没算 5 个 3D 渲染上下文）`);
await browser.close();
server.close();
