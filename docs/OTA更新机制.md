# OTA / 内容更新机制

> **v2 说明（当前默认）**：内容更新已改为 **Service Worker 直连仓库**——
> App 直接读取你 repo 里的网页文件并缓存，push 即生效，**不需要 zip、清单或任何发布步骤**。
> 本文下面的 zip / `app-ota/` / 清单流程为**可选 legacy 通道**（脚本仍保留：`npm run ota:bundle` / `ota:publish`），
> 仅当你想改用"整包替换"模式时才需要。


## 1. 版本规则

| 版本 | 形态 | 例子 | 说明 |
| --- | --- | --- | --- |
| 原生版本 `versionName` / `versionCode` | APK | `1.0.0` / `100` | 只有重新构建 APK 才变 |
| 资源包版本 | OTA zip | `1.0.202609171614` | `主.次.时间戳(UTC yyyymmddHHmm)`，单调递增、合法 semver |
| 内容版本 `contentVersion` | 展示用 | `13.2.1823` | 从站点 `Cube/Formula/Changelog.md` 自动解析 |

比较规则：按数字段逐段比较。资源包版本 > 当前运行版本 ⇒ 有更新。

## 1.5 更新源 URL 到底是个啥

`https://gitee.com/Ckarefulon/Ckarefulon.github.io/raw/main/app-ota/latest.json`
不是网页，而是**仓库里一个文件的原始内容地址**（raw = 取文件本身，main = 分支）：

- `latest.json`：更新清单（版本号、zip 地址、sha256、最低原生版本）；
- 同目录的 `www-<版本>.zip`：站点资源包本体。

App 只用 HTTP GET 读这两个文件，不打开任何网页；**不需要开通 Gitee Pages**，公开仓库的 raw 接口默认可用。仓库里还没有 `app-ota/` 时访问是 404，推送后即生效。

**本仓库的 Gitee 是 GitHub 的镜像**，所以日常只需要 push GitHub：
Actions 打资源包 → 提交 `app-ota/` 回 GitHub → Gitee 镜像同步 → 手机从 Gitee raw 高速下载。
不需要 Gitee 令牌、不需要单独推送。注意镜像同步可能有几分钟延迟（个别镜像方式需在 Gitee 仓库页手动点“同步”），同步前手机读到的仍是旧清单，不会出错。

## 2. 更新源（镜像）

`app.config.json → ota.mirrors`，按顺序尝试，**第一个成功的会被记住**（localStorage `ck.ota.preferredMirror`），下次优先：

```json
"mirrors": [
  { "name": "Gitee",        "base": "https://gitee.com/Ckarefulon/Ckarefulon.github.io/raw/main", "enabled": true },
  { "name": "GitHub Pages", "base": "https://ckarefulon.github.io", "enabled": false },
  { "name": "jsDelivr",     "base": "https://fastly.jsdelivr.net/gh/Ckarefulon/Ckarefulon.github.io@main", "enabled": false }
]
```

- 清单地址 = `<base>/app-ota/latest.json`；zip 地址优先用清单里的 `relativeUrl` 拼当前镜像，下载失败自动换下一个镜像。
- 清单与 zip 都走**原生 HTTP**（CapacitorHttp / Capgo 下载器），不受 WebView 跨域限制，能正常跟随 Gitee 的 302 跳转。
- Gitee raw 的缓存只有 60 秒，发布后 1 分钟内全网可见；jsDelivr 有最长 12 小时缓存，所以只建议做兜底。

## 3. 清单字段（latest.json）

```jsonc
{
  "channel": "production",
  "version": "1.0.202609171614",        // 资源包版本
  "url": "https://gitee.../www-1.0.202609171614.zip",
  "relativeUrl": "app-ota/www-1.0.202609171614.zip",
  "mirrors": [ { "name": "Gitee", "manifest": "...", "url": "..." } ],
  "bytes": 1415832,
  "sha256": "04ef217a...",              // zip 校验和
  "contentVersion": "13.2.1823",
  "commit": "94bba75",
  "files": 162,
  "minNativeVersion": "1.0.0",          // 低于此原生版本 → 提示下载新 APK
  "minNativeCode": 100,
  "notes": "",
  "apkUrl": "https://gitee.com/.../releases",
  "publishedAt": "2026-09-17T16:14:59Z"
}
```

## 4. 客户端流程

```
App 启动（壳 或 资源包页面）
  ├─ notifyAppReady()                    告知插件“当前包加载成功”（失败才会回滚）
  ├─ 1.5s 后静默 check()
  │    ├─ 读清单（多镜像）
  │    ├─ 版本比较
  │    │    ├─ 原生过旧      → 浮标“需要更新安装包”→ 打开 apkUrl
  │    │    ├─ 已是最新      → 无提示
  │    │    └─ 有新版        → 下载（进度浮标/启动页进度条）
  │    │         └─ CapacitorUpdater.next(id)  → 下次后台/重启时激活
  │    │              └─ toast“新版本已下载… [立即重启]”
  ├─ 回前台 / 每 60 分钟 / 网络恢复 → 再次 check()
  └─ 新包激活后加载失败 → 插件自动回滚到上一个可用包 / 内置壳
```

激活策略 `ota.applyMode`：
- `next`（默认）：下载后不中断当前使用，下次启动或后台切换时生效；
- `set`：下载完立即重载（会打断当前页面）。

`keepUrlPathAfterReload: true` 已开启：重载后保留用户当前所在页面路径。

## 4.5 更新提示（悬浮球）与更新管理

内容更新在站点页面（bundle 角色）后台进行，界面上只有一颗**右下角悬浮球**：
**球的边框就是进度环**，中间是百分比；点它打开「更新管理」。
球**只在有更新/下载/暂停/完成时出现**（单纯「检查中」不显示），并且**可以拖动**，
位置按屏幕比例记住，下次进 App 还在原处；拖动不会误触成点击。

| 球的状态 | 含义 |
| --- | --- |
| 转圈 / `42%` | 正在检查或下载（下载时带百分比） |
| `✓`（绿色） | 新版已下载，刷新后生效 |
| `Ⅱ`（黄色） | 已暂停，进度已保存 |
| `!`（红色） | 检查/下载失败，会自动重试或可在面板里重试 |

更新管理面板（`src/ui/update-panel.js`）：

- **看**：检查中 / 下载中（x/y 个文件、百分比）/ 已暂停 / 已下载完成 / 失败；
- **控**：暂停更新、继续更新、重试下载、立即刷新、检查更新；
- **配置**：自动检查更新开关（关掉后只有面板里的「检查更新」会触发）；
- **信息**：客户端版本、内容指纹、上次检查时间；
- **维护**：重置本地内容（清缓存并回启动壳）。

暂停语义：
- 点「暂停更新」→ 写 `localStorage.ck.update.paused = 1`，并 abort 当前一轮
  precache（`AbortController` → `precacheCore` 的并发池不再领新文件）；
- 已下载的文件记在 `ck.update.progress`，继续时只补缺；
- 暂停期间**不自动检查、不自动续传**（切页/回前台/网络恢复都不会偷偷开跑），
  跨页面与重启都保持暂停，直到在面板里点「继续更新」；
- 下载完成时仍会弹「立即刷新 / 稍后再说」确认框（悬浮球保持在 ✓，点球也能刷新）。

> 悬浮球只在站点页面出现；壳启动页（零点几秒）刻意不显示，避免一闪而过。
> 客户端（APK）更新（原生层变化时才需要）见 `docs/客户端APK更新.md`；
> 它也用这颗悬浮球显示下载进度，有客户端新版时球会变成「↑」。
> 状态事件可通过 `CkApp.update.on((event, data) => …)` 订阅：
> `checking` / `updated` / `progress` / `paused` / `resumed` / `downloaded` /
> `downloadFailed` / `upToDate` / `error`。

## 5. 发布流程

```bash
npm run ota:bundle                     # → dist/ota/{latest.json, www-*.zip}
npm run ota:publish -- --push          # 复制到站点仓库 app-ota/，提交并推送 gitee
```

或直接 push 网页改动，由 `Publish OTA Bundle` 工作流自动完成（提交信息带 `[skip ci]`，且 `paths-ignore: app-ota/**`，不会自我触发循环）。

仓库里只保留最近 3 个 zip（`ota.keepReleases`），避免 git 历史膨胀。

## 6. 故障排查

| 现象 | 处理 |
| --- | --- |
| 一直停在启动页“下载资源” | 检查网络；点“重试”；或“临时在线模式”先用网页版 |
| 更新后页面异常 | `CkApp.update.reset()`（关于面板→重置资源）重新下载 |
| 提示“需要更新安装包” | 清单里 `minNativeVersion/minNativeCode` 高于本机 APK → 装新 APK |
| 想强制立刻检查 | 控制台 `CkApp.update.check()`；或 `CkApp.showAbout()` 面板 |
| 看当前生效版本 | `CkApp.update.info()`（bundleId / version / 内容版本 / 构建时间 / 提交） |
| 提示条一直停在「正在下载更新 N/M」，N 再也不增长 | 见下面「已知坑：清单里的路径被站点删掉」 |

### 6.1 已知坑：清单里的路径被站点删掉（2026-11 实际踩过）

`allPaths` 是**构建 APK 时**从站点仓库 tree 接口拉下来、烘进 `ck-app.js` 的，装机后**不再变**。
站点把某个文件**改名或删除**后，老 APK 的清单里仍留着旧路径，那个地址在四个源上全是 404。

旧逻辑要求 `ok === total`（**100%** 下完）才写内容指纹，于是：

- 其余 263 个文件早就下完了，只有那一个永远 404；
- 进度条永远停在 `263/264`，60s 后自动重试、再卡同一格 —— **永远不会继续**；
- 指纹永远不写 → 用户永远收不到之后任何一次内容更新，只能重装 APK。

2026-11-21 站点把 `Cube/Analyzer/smartcube-bridge.js` 移到 `Cube/assets/bluetooth/` 下，
把当时所有在网的 APK 一次性卡死，就是这条。

**现在的处理**（`src/net/precache.js` + `src/update/updater.js`）：

- 三条传输通道都拿到 HTTP 状态码、且全是 **404/410** → 认定为「源上已不存在」（`missing`），
  和「这次网络不好」严格区分（超时/断网/403/5xx 仍算临时失败，继续重试）；
- 完成判定改为 `ok + missing === total`，并把 missing 的路径记进已下载清单，不再反复去打；
- 另加两道看门狗：`serviceWorker.ready` 8s 超时、单次检查 10 分钟硬上限，
  避免 `state.checking` 被永久锁死（锁死 = 更新功能从此没有任何反应）；
- 兜底：`ok === 0 && total > 0`（整站 404 / 源配错）仍判失败，绝不把空内容写成"已是最新"。

### 6.2 清单不再烘死：运行时读仓库 tree

`allPaths` 只在**构建 APK 时**生成一次，装机后不再变，于是站点新增/改名/删文件都会让老 APK 失误：
删了 → 老路径永远 404（上一节）；**新增 → 更新根本不会下**；旧版还有 `slice(0,500)` 的静默截断。

现在更新时的"要下哪些文件"以**运行时**清单为准（`src/update/filelist.js`）：

| 环节 | 做法 |
| --- | --- |
| 有没有更新 | `index.html` 的 ETag/Last-Modified/正文哈希，**一个请求** |
| 有更新 → 要下哪些 | 拉仓库 tree 接口（Gitee API → jsDelivr data → GitHub，逐个兜底） |
| 慢不慢 | 结果缓存进 `localStorage.ck.remote.filelist`，TTL 10 分钟；**没更新时一个额外请求都不发** |
| 接口全挂 | 退回构建时烘死的那份 `allPaths`，行为与从前一致 |
| 路径被删 | 跟基线 diff 出"消失的路径" → SW `ck-cache-drop` 把死数据从 CacheStorage 删掉 |

实测（2026-11-23）：三个源均可用，Gitee 880ms / jsDelivr 373ms / GitHub 324ms，都是 352 个文件里
筛出 263 个运行时文件。构建时的 `slice(0,500)` 已删除。

**给已经卡住的老版本止血**：把被删的那个文件按原路径补回站点仓库（留一个转发 stub 即可），
老 APK 下一次检查就是 264/264，能正常更新；根治要出下一个 APK。
