#!/usr/bin/env node
/**
 * 差分验证：同一段录制的蓝牙数据，两个引擎各解一遍，逐步比对
 * ---------------------------------------------------------------------------
 * 用户定的顺序：**先验证，再动架构**。没验证就把退路拆了，解错了连回头路都没有。
 *
 * 这个脚本做的事：
 *   ① 用 Node（V8，等价线上浏览器那条路）跑站点原版协议代码 → traceA
 *   ② 用 QuickJS（计划中的原生宿主引擎）跑**同一份**协议代码   → traceB
 *   ③ 逐步比对 facelet / moves / 写出的字节，有任何一处不同就报红
 *
 * 用法：
 *   node scripts/ble-diff/run.mjs captures/gan.json
 *   node scripts/ble-diff/run.mjs captures/*.json        # 全部跑
 *   QJS_BIN=/path/to/qjs node scripts/ble-diff/run.mjs   # 指定 QuickJS
 *
 * 录制格式见 scripts/ble-diff/captures/README.md
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ROOT, log, loadConfig } from '../lib.mjs';

/* ------------------------------ 参数 ------------------------------ */

const argv = process.argv.slice(2);
const files = argv.filter((a) => !a.startsWith('-'));
if (!files.length) {
  log.err('用法：node scripts/ble-diff/run.mjs <capture.json> [...]');
  process.exit(1);
}

const qjsBin = process.env.QJS_BIN || 'qjs';
try {
  execFileSync(qjsBin, ['-q'], { stdio: 'pipe' });
} catch (e) {
  log.err(`找不到 QuickJS 可执行文件（QJS_BIN=${qjsBin}）。`);
  log.err('装一个：git clone https://github.com/bellard/quickjs && cd quickjs && make qjs');
  log.err('或：apt install quickjs / brew install quickjs');
  process.exit(1);
}

/* ------------------------------ 站点协议代码 ------------------------------ */

function resolveSiteDir() {
  if (process.env.CK_SITE_DIR) return process.env.CK_SITE_DIR;
  try {
    const cfg = loadConfig();
    const local = path.isAbsolute(cfg.site.localPath)
      ? cfg.site.localPath
      : path.resolve(ROOT, cfg.site.localPath);
    if (fs.existsSync(path.join(local, '.git'))) return local;
  } catch (e) { /* 忽略 */ }
  return path.join(ROOT, '.cache', 'site');
}

const siteDir = resolveSiteDir();
const A = path.join(siteDir, 'Cube/assets');
const PROTOCOL_FILES = [
  'codec/lzstring.js', 'codec/sha256.js', 'codec/isaac.js',
  'cube-solve/mathlib.js', 'base/compat.js', 'bluetooth/bluetooth.js',
  'bluetooth/giikercube.js', 'bluetooth/gancube.js', 'bluetooth/moyucube.js',
  'bluetooth/moyu32cube.js', 'bluetooth/qiyicube.js', 'bluetooth/gocube.js',
].map((f) => path.join(A, f));

for (const f of PROTOCOL_FILES) {
  if (!fs.existsSync(f)) {
    log.err(`缺少协议文件：${f}（先设 CK_SITE_DIR 指向站点仓库）`);
    process.exit(1);
  }
}

const KIT = path.join(ROOT, 'scripts/ble-diff/kit.js');

/** 公共前导：给协议层最小的宿主环境（无 DOM） */
const PRELUDE = `
globalThis.window = globalThis;
globalThis.self = globalThis;
globalThis.DEBUG = false;
globalThis.DEBUGBL = false;
globalThis.console = { log: function(){}, error: function(){}, warn: function(){}, info: function(){} };
globalThis.$ = function(){};
globalThis.localStorage = { _m:{}, getItem:function(k){ return this._m[k]||null; }, setItem:function(k,v){ this._m[k]=String(v); } };
globalThis.setTimeout = globalThis.setTimeout || function(fn){ return fn(); };
/* 差分环境里没有 prompt/confirm：加密魔方拿不到 MAC 时站点会去 prompt，
   这里明确报错，避免「静默用错 MAC 解出垃圾」被当成通过。 */
globalThis.prompt = function (msg) { throw new Error('协议请求输入 MAC，但录制里既没有 adv 也没有 mac 字段：' + msg); };
globalThis.confirm = function () { return false; };
globalThis.clearTimeout = globalThis.clearTimeout || function(){};
`;

/* ------------------------------ Node 侧 ------------------------------ */

async function runNode(capText) {
  const vm = await import('node:vm');
  const sandbox = {
    console: { log() {}, error() {}, warn() {}, info() {} },
    setTimeout, clearTimeout, setInterval, clearInterval,
    Uint8Array, DataView, ArrayBuffer, Math, JSON, Date, Promise, Map, Set, String, Number, Object, Array, Error, parseInt, parseFloat, isNaN,
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.DEBUG = false;
  sandbox.DEBUGBL = false;
  sandbox.$ = function () {};
  sandbox.localStorage = {
    _m: {},
    getItem(k) { return this._m[k] || null; },
    setItem(k, v) { this._m[k] = String(v); },
  };
  vm.createContext(sandbox);

  for (const f of PROTOCOL_FILES) {
    vm.runInContext(fs.readFileSync(f, 'utf8'), sandbox, { filename: f });
  }
  vm.runInContext(fs.readFileSync(KIT, 'utf8'), sandbox, { filename: KIT });
  const capObj = JSON.parse(capText);
  if (capObj.mac) {
    // 站点的 MAC 存在 localStorage['smartCubeMacMap'] = { last: 'AA:BB:...' }
    sandbox.localStorage.setItem('smartCubeMacMap', JSON.stringify({ last: String(capObj.mac) }));
  }
  vm.runInContext(`globalThis.__cap = ${capText};`, sandbox, { filename: 'capture' });

  const result = await vm.runInContext(
    'BleDiffKit.runTrace(GiikerCube, __cap)', sandbox, { filename: 'run' },
  );
  return result;
}

/* ------------------------------ QuickJS 侧 ------------------------------ */

function runQuickJs(capText) {
  const tmp = path.join(os.tmpdir(), `ble-diff-${process.pid}.js`);
  const parts = [PRELUDE];
  for (const f of PROTOCOL_FILES) parts.push(fs.readFileSync(f, 'utf8'));
  parts.push(fs.readFileSync(KIT, 'utf8'));
  parts.push(`globalThis.__cap = ${capText};`);
  try {
    const capObj = JSON.parse(capText);
    if (capObj.mac) parts.push(`localStorage.setItem('smartCubeMacMap', JSON.stringify({ last: ${JSON.stringify(String(capObj.mac))} }));`);
  } catch (e) { /* 交给后面的 JSON.parse 报错 */ }
  // QuickJS 的 std/os 用来 print；结果用 JSON 打到 stdout
  parts.push(`
BleDiffKit.runTrace(GiikerCube, __cap).then(function (r) {
  print('__RESULT__' + JSON.stringify(r));
}).catch(function (e) {
  print('__ERROR__' + (e && (e.stack || e.message) || String(e)));
});
`);
  fs.writeFileSync(tmp, parts.join('\n'), 'utf8');
  try {
    const out = execFileSync(qjsBin, [tmp], { encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] });
    const line = out.split('\n').find((l) => l.startsWith('__RESULT__'));
    const errLine = out.split('\n').find((l) => l.startsWith('__ERROR__'));
    if (errLine) throw new Error(errLine.slice('__ERROR__'.length));
    if (!line) throw new Error('QuickJS 没有返回结果：' + out.slice(0, 400));
    return JSON.parse(line.slice('__RESULT__'.length));
  } finally {
    try { fs.unlinkSync(tmp); } catch (e) { /* 忽略 */ }
  }
}

/* ------------------------------ 比对 ------------------------------ */

function compare(a, b) {
  const diffs = [];
  const ta = a.trace || [];
  const tb = b.trace || [];
  const n = Math.max(ta.length, tb.length);
  for (let i = 0; i < n; i++) {
    const x = ta[i];
    const y = tb[i];
    if (!x || !y) {
      diffs.push(`#${i} 一侧缺失：浏览器=${x ? '有' : '无'} QuickJS=${y ? '有' : '无'}`);
      continue;
    }
    if (x.facelet !== y.facelet) {
      diffs.push(`#${i} 面位不同\n      浏览器: ${x.facelet}\n      QuickJS: ${y.facelet}`);
    }
    if (JSON.stringify(x.moves) !== JSON.stringify(y.moves)) {
      diffs.push(`#${i} 转动序列不同\n      浏览器: ${JSON.stringify(x.moves)}\n      QuickJS: ${JSON.stringify(y.moves)}`);
    }
  }
  const wa = JSON.stringify((a.written || []).map((w) => w.hex));
  const wb = JSON.stringify((b.written || []).map((w) => w.hex));
  if (wa !== wb) diffs.push(`协议发出的写不同\n      浏览器: ${wa}\n      QuickJS: ${wb}`);
  return diffs;
}

/* ------------------------------ 主流程 ------------------------------ */

let pass = 0;
let fail = 0;
for (const file of files) {
  const cap = fs.readFileSync(file, 'utf8');
  const name = path.basename(file);
  try {
    JSON.parse(cap);   // 先确认是合法 JSON
    const a = await runNode(cap);
    const b = runQuickJs(cap);
    const diffs = compare(a, b);
    if (!diffs.length) {
      pass++;
      log.ok(`${name}：${a.trace.length} 步全部一致（面位 / 转动 / 写出的字节）`);
    } else {
      fail++;
      log.warn(`✗ ${name}：${diffs.length} 处不一致`);
      diffs.slice(0, 6).forEach((d) => log.warn('    ' + d));
    }
  } catch (err) {
    fail++;
    log.warn(`✗ ${name}：${err.message}`);
  }
}

log.info(`差分验证：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);