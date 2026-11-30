# App 客户端（APK）更新

内容更新（网页）走 Service Worker 热更新，**不需要重装 APK**；只有原生层变化
（加/换插件、改权限、壳 JS、图标/启动图、Capacitor/SDK 升级）才需要换 APK。
这篇讲 App 内怎么发现、下载、安装新 APK —— 重点是**国内不能只依赖 GitHub**。

## 1. 版本从哪来：`builds` 分支的 `apk.json`

CI 每次出包（`.github/workflows/android-apk.yml`）在发布 GitHub Release 之后，会
**force-push 一个孤儿 `builds` 分支**，里面只有两个东西：

```
builds
├── apk.json
└── apk/Ckarefulon-<versionName>-<versionCode>-release.apk
```

`apk.json` 形如：

```json
{
  "versionName": "1.0.1",
  "versionCode": 133,
  "size": 5208281,
  "sha256": "…",
  "file": "apk/Ckarefulon-1.0.1-133-release.apk",
  "apkUrls": [
    "https://fastly.jsdelivr.net/gh/Ckarefulon/app.ckarefulon.main@builds/apk/…",
    "https://raw.githubusercontent.com/Ckarefulon/app.ckarefulon.main/builds/apk/…",
    "https://github.com/Ckarefulon/app.ckarefulon.main/releases/download/apk-1.0.1-133/…"
  ],
  "commit": "…",
  "publishedAt": "…"
}
```

**国内网络策略（2026-11 加）**：直连 `raw.githubusercontent.com` / `api.github.com` 基本不通，
而 jsDelivr 对分支文件的缓存约 12h（清单可能落后一版）。所以客户端不赌单一线路：

- 清单：`jsDelivr` + `app.config.json → ota.apkUpdate.proxyPrefixes` 里的 **24 条 GitHub 加速线路**
  （前缀式，如 `https://gh-proxy.com/https://raw.githubusercontent.com/...`）**并行探测**，
  **取 versionCode 最大的那份**；一旦发现比当前安装版更新的，立刻返回，不等死线路超时。
- 安装包：优先 `jsDelivr`（文件名带 versionCode，不受分支清单缓存影响）；
  失败后给 GitHub 直链套加速前缀（`downloadProxyPrefixes`，精选可用线路），逐个源尝试。
- 面板会显示「源 x/y」，下载失败可换线路重试；「浏览器下载」是最后兜底。
- **签名兜底（重要）**：加速线路是第三方中转，清单与 sha256 也可能被替换。下载完成后
  原生插件会用 `ota.apkUpdate.certSha256`（发布证书 SHA-256）校验安装包签名与包名，
  不一致直接拒绝安装 —— 即使清单被判成恶意，也签不出我们的证书。

线路列表是可配置的：`ota.apkUpdate.proxyPrefixes`（清单探测用全部）、
`downloadProxyPrefixes`（安装包用，精选响应快的）。某些线路会 403/404/超时，属正常，
并行探测会自动跳过。

为什么是分支而不是 Release 资产：

- **jsDelivr 只加速仓库文件，不加速 Release 资产**；GitHub Release 在国内经常几十 KB/s
  甚至连不上。`fastly.jsdelivr.net/gh/<repo>@builds/...` 通常能跑满；
- 5 MB 左右 < jsDelivr 的 20 MB 单文件上限；
- 每次都 force-push 孤儿分支，仓库只保留最新一版，不会越滚越大；
- GitHub Release 照旧发布，作为第三后备源。

> ⚠️ jsDelivr 对**分支文件**有缓存（约 12h），所以：
> ① 安装包文件名带 `versionCode`，每次发布 URL 都是新的，不会被旧缓存拖住；
> ② 清单本身可能滞后，客户端因此还会试 `raw.githubusercontent.com` 与 GitHub API，
>    取到 `versionCode` 最大的那一份（见 `src/update/apk.js`）。

## 2. 客户端流程

`src/update/apk.js`（只在原生壳启用）：

```
进站 3s 后
  ├─ 查清单：jsDelivr apk.json → raw → GitHub Releases API（各带超时）
  ├─ versionCode > 当前安装的 versionCode ？
  │    ├─ 否 → 客户端已是最新（静默）
  │    └─ 是 → 更新管理里出现「发现新版本」+ 悬浮球变成 ↑ + 一次性 toast（每个版本只提示一次）
  ├─ 用户点「下载并安装」
  │    └─ CkApk.download(urls…)（原生线程逐个源尝试，失败自动换源）
  │         └─ JS 每 400ms 轮询 CkApk.status() → 进度环 / 百分比 / 速度 / 第几个源
  ├─ 下载完成（sha256 校验）→ 「安装」
  │    └─ Android 8+ 未授权「安装未知应用」→ 先跳系统设置；回来再点安装
  └─ 任何一步失败 → 面板显示原因，可重试 / 用浏览器打开 Release 页
```

要点：

- **不让用户等下载**：下载期间可以继续用 App，悬浮球（球边框=进度环）显示进度，
  点球进更新管理；跨页面重建也能接着显示（进度状态在原生插件里，JS 通过 `status()` 恢复）。
- **多源**：清单与安装包都按顺序尝试，单源失败不影响整体；面板会显示「源 1/3」。
- **校验**：下载完按清单里的 `sha256` 校验，不匹配视为失败并换源。
- **安装包位置**：`cache/apk/`，经 FileProvider 交给系统安装器；不占用「下载」目录。

## 3. 安装权限

Android 8（API 26）起安装未知来源 APK 需要用户授权：

- `REQUEST_INSTALL_PACKAGES` 已在 manifest 里声明（`patch-android.mjs`）；
- 未授权时 `CkApk.install()` 会打开系统的「安装未知应用」设置页并返回
  `needsPermission: true`，面板会提示「去设置授权」；回来再点「安装」即可；
- 安装器需要**同一签名**：换了证书的版本无法覆盖安装（见 `docs/签名与发布.md`）。

## 4. 手工生成清单 / 本地验证

```bash
# 用现成 APK 生成一份清单（不改仓库）
node scripts/make-apk-manifest.mjs \
  --apk dist/Ckarefulon-1.0.1-132-release.apk \
  --version-name 1.0.1 --version-code 132 \
  --out /tmp/apk.json

# build 的产物：dist/apk.json（CI 用这个推 builds 分支）
npm run apk:manifest -- --apk=dist/… --version-code=133
```

`app.config.json → ota.apkUpdate` 是唯一配置源：

```json
"repo": "Ckarefulon/app.ckarefulon.main",
"branch": "builds",
"manifestUrls": ["jsDelivr …", "raw …"],
"apiUrl": "…/releases/latest",
"releasesUrl": "…/releases/latest",
"checkTtlMinutes": 360
```

## 5. 故障排查

| 现象 | 可能原因 / 处理 |
| --- | --- |
| 一直显示「已是最新」，但明明发了新版 | 检查 `builds` 分支是否真的更新（`git ls-remote origin builds`）；jsDelivr 缓存最多 12h，raw/API 后备应能补上；确认新 APK 的 `versionCode` 确实变大 |
| 发现新版本但下载一直换源 | jsDelivr 不可达 → raw → Release；三个都不通就是网络问题，用「浏览器下载」兜底 |
| 下载完成但安装失败 | 签名不一致（换过证书，必须卸载重装）；未授权「安装未知应用」；安装包损坏（sha256 会拦住） |
| CI 报「发布 builds 分支」失败 | workflow 需要 `contents: write`（已在 yml 里声明）；确认 `GITHUB_TOKEN` 没被限制 |
| 面板里看不到 App 客户端区块 | 不在原生壳（浏览器打开）时 `apkUpdate.enabled` 为 false；或 APK 版本里没带这两个插件（需要重新构建） |