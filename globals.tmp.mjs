import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import puppeteer from 'puppeteer-core';

const ROOT = '/workspaces/app.ckarefulon.main/.cache/site';
const MIME = { '.html':'text/html; charset=utf-8', '.js':'application/javascript; charset=utf-8', '.css':'text/css; charset=utf-8' };
const server = http.createServer((req, res) => {
  const p = decodeURIComponent(String(req.url).split('?')[0]);
  let f = path.join(ROOT, p);
  if (fs.existsSync(f) && fs.statSync(f).isDirectory()) f = path.join(f, 'index.html');
  if (!fs.existsSync(f)) { res.writeHead(404); res.end('nf'); return; }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream' });
  fs.createReadStream(f).pipe(res);
});
await new Promise((r) => server.listen(8095, '127.0.0.1', r));

const browser = await puppeteer.launch({
  executablePath: '/home/vscode/.cache/puppeteer/chrome/linux-157.0.8103.78/chrome-linux64/chrome',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
});
const page = await browser.newPage();
await page.goto('http://127.0.0.1:8095/Cube/Cross/', { waitUntil: 'domcontentloaded' });

// 实验 A：真实导航（location.href）之后，全局变量还在不在？
await page.evaluate(() => { window.__probe = 'ALIVE'; window.__timer = setInterval(() => { window.__ticks = (window.__ticks || 0) + 1; }, 50); });
const beforeNav = await page.evaluate(() => window.__probe);
await page.goto('http://127.0.0.1:8095/Cube/Music/', { waitUntil: 'domcontentloaded' });
const afterNav = await page.evaluate(() => (typeof window.__probe === 'undefined' ? 'GONE' : window.__probe));
console.log(`【实验A】真实跳页  跳页前=${beforeNav}  跳页后=${afterNav}`);

// 实验 B：document.open/write 之后，全局变量还在不在？
const page2 = await browser.newPage();
await page2.goto('http://127.0.0.1:8095/Cube/Cross/', { waitUntil: 'domcontentloaded' });
await page2.evaluate(() => { window.__probe2 = 'ALIVE'; });
await page2.evaluate(() => {
  document.open();
  document.write('<html><body><h1>新文档</h1></body></html>');
  document.close();
});
const afterWrite = await page2.evaluate(() => (typeof window.__probe2 === 'undefined' ? 'GONE' : window.__probe2));
console.log(`【实验B】document.write 换文档  写入后=${afterWrite}`);

await browser.close();
server.close();
