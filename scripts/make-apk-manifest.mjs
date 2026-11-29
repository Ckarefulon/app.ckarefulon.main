/**
 * 生成 builds 分支的 apk.json（App 内客户端 / APK 更新用）
 *
 * CI 每次出包后会把 APK 和这份清单 force-push 到一个孤儿 `builds` 分支：
 *   - jsDelivr 从分支读二进制很快（国内可用），且 5MB < jsDelivr 20MB 上限；
 *   - 文件名里带 versionCode，URL 每次发布都是新的，不会被 jsDelivr 的分支缓存拖住；
 *   - GitHub raw / Release 资产作为后备源写进 apkUrls，客户端按顺序尝试。
 *
 * 用法：
 *   node scripts/make-apk-manifest.mjs --apk dist/Ckarefulon-1.0.1-133-release.apk \
 *     --version-name 1.0.1 --version-code 133 --commit <sha> --tag apk-1.0.1-133 \
 *     --out dist/apk.json
 */
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, loadConfig, log, sha256File, fileSize, writeJson } from './lib.mjs';

// 支持 --key=value 与 --key value 两种写法（workflow 里用后者更好读）
const argv = {};
{
  const raw = process.argv.slice(2);
  for (let i = 0; i < raw.length; i++) {
    const a = raw[i];
    if (!a.startsWith('--')) continue;
    const eq = a.indexOf('=');
    if (eq >= 0) {
      argv[a.slice(2, eq)] = a.slice(eq + 1);
    } else if (raw[i + 1] && !raw[i + 1].startsWith('--')) {
      argv[a.slice(2)] = raw[++i];
    } else {
      argv[a.slice(2)] = true;
    }
  }
}

const cfg = loadConfig();
const apkUpdate = cfg.ota?.apkUpdate || {};

const apkPath = String(argv.apk || '');
if (!apkPath || !fs.existsSync(apkPath)) {
  log.die(`找不到 APK：${apkPath || '(未传 --apk)'}`);
}
const fileName = path.basename(apkPath);
const repo = apkUpdate.repo || 'Ckarefulon/app.ckarefulon.main';
const branch = apkUpdate.branch || 'builds';
const fileRel = `apk/${fileName}`;

const versionName = String(argv['version-name'] || cfg.versionName);
const versionCode = Number(argv['version-code'] || cfg.versionCode);
if (!versionCode) log.die('versionCode 不合法');

const jsdBase = `https://fastly.jsdelivr.net/gh/${repo}@${branch}`;
const rawBase = `https://raw.githubusercontent.com/${repo}/${branch}`;
const apkUrls = [`${jsdBase}/${fileRel}`, `${rawBase}/${fileRel}`];
if (argv.tag) apkUrls.push(`https://github.com/${repo}/releases/download/${argv.tag}/${fileName}`);

const manifest = {
  versionName,
  versionCode,
  size: fileSize(apkPath),
  sha256: sha256File(apkPath),
  file: fileRel,
  apkUrls,
  commit: argv.commit ? String(argv.commit) : null,
  tag: argv.tag ? String(argv.tag) : null,
  publishedAt: new Date().toISOString(),
};

const out = String(argv.out || path.join(ROOT, 'dist', 'apk.json'));
writeJson(out, manifest);
log.ok(`apk.json → ${path.relative(ROOT, out)}（${versionName} / ${versionCode}，${(manifest.size / 1024 / 1024).toFixed(2)} MB）`);
console.log(JSON.stringify(manifest, null, 2));