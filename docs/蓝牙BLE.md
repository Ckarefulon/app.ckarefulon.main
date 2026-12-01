# 蓝牙 BLE：Web Bluetooth 原生桥

## 1. 为什么需要桥

Android 的 WebView **不支持 Web Bluetooth**，而站点里所有魔方硬件代码都基于它：

- `Cube/*/assets/hardware/bluetooth.js`（设备选择 / 广播等待）
- `gancube.js / giikercube.js / moyucube.js / gocube.js / qiyicube.js`（协议实现）
- `Cube/Analyzer/Beta/smartcube-bridge.js`

壳运行时在页面脚本执行**之前**同步安装 polyfill（注入点是 `<head>` 里的第一个 `<script>`），
把 `navigator.bluetooth` 替换为基于 `@capacitor-community/bluetooth-le`（原生 BLE）的实现。
**站点代码零修改**；在桌面 Chrome/Edge 里 polyfill 不生效，继续用浏览器原生 Web Bluetooth。

## 2. 已实现的 API 对照

| Web Bluetooth | 原生实现 |
| --- | --- |
| `navigator.bluetooth.requestDevice({filters, optionalServices, optionalManufacturerData})` | 原生扫描（低延迟 + 重复广播）+ 自绘设备选择器；并合并“已配对设备”兜底 |
| `navigator.bluetooth.getAvailability()` / `getDevices()` | 适配器存在即 true（**开关暂时关闭也报 true**，未开启由 ensureReady 的「打开蓝牙」弹框引导——否则站点 chkAvail 会误报「浏览器不可用 Web Bluetooth」） / 本次会话已授权设备 |
| `device.gatt.connect()/disconnect()/connected` | `BleClient.connect(id, onDisconnect)` |
| `gatt.getPrimaryService(s)()` | `BleClient.getServices(id)` |
| `service.getCharacteristic(s)()` | 服务内特征值列表（UUID 统一展开为 128 位） |
| `characteristic.readValue()/writeValue()/writeValueWithResponse()/writeValueWithoutResponse()` | `BleClient.read/write/writeWithoutResponse`（ArrayBuffer/TypedArray/DataView 全部兼容） |
| `startNotifications()/stopNotifications()` + `characteristicvaluechanged` | `BleClient.startNotifications` 回调 → 事件（`event.target.value` 为 DataView） |
| `device.watchAdvertisements({signal})` + `advertisementreceived` | 持续扫描并按 deviceId 过滤；`event.manufacturerData` 为 `Map<公司ID, DataView>`（GAN 取 MAC 的关键） |
| `device.addEventListener('gattserverdisconnected')` | 原生断连回调 |
| `descriptor.readValue()/writeValue()` | `BleClient.readDescriptor/writeDescriptor` |

UUID 兼容：4 位/8 位短 UUID 自动展开（`ffd5` → `0000ffd5-0000-1000-8000-00805f9b34fb`）。

### ⚠️ `isEnabled()` 的返回形态（127 踩坑，勿踩）

`@capacitor-community/bluetooth-le` 有两层，返回形态**不一样**：

| 层 | 调用 | 返回 |
| --- | --- | --- |
| 原生插件层 | `BluetoothLe.isEnabled()` / `isLocationEnabled()` | `{ value: boolean }` |
| 公开包装层（8.x） | `BleClient.isEnabled()` / `isLocationEnabled()` | **裸 `boolean`**（JS 侧已把 `.value` 拆掉） |

polyfill 用的是 `BleClient.*`，所以**只能读返回值本身，不能再读 `.value`**。
126 就是读了 `.value` → 恒 `undefined` → 恒 falsy → `waitEnabled()` 必然超时：
蓝牙一直开着，用户也先看到「蓝牙未开启」、点「打开蓝牙」后再等 8 秒被抛
「蓝牙未就绪」。取值统一走 `readFlag()`（两种形态都认），别再退回去直接读 `.value`。

同一个陷阱还咬过第二次（129 修）：`getBondedDevices()` 同样是「原生层给
`{ devices }`、包装层给**裸数组**」。选择器里写的 `const { devices } = await …`
恒 `undefined`，导致「已配对设备兜底」从上线起就没生效过，而它外面套着
`catch {}`，所以不报错、只表现为**搜不到设备**。现在按
`Array.isArray(r) ? r : r?.devices || []` 取。

> **通用规则：这里的两层 API 形状不一样。**
> `definitions.d.ts` 是**原生层**（`BluetoothLe`，返回 `{ value }` / `{ devices }` 这类包壳），
> `bleClient.d.ts` 是 polyfill 实际用的**包装层**（已把壳拆掉）。
> 接新方法时先去 `dist/esm/bleClient.d.ts` 核对签名与返回类型，别照抄 definitions。

## 3. 权限（AndroidManifest，已在 patch-android.mjs 中维护）

- Android 12+：`BLUETOOTH_SCAN`（带 `neverForLocation` 标记）、`BLUETOOTH_CONNECT`
- Android ≤11：`BLUETOOTH`、`BLUETOOTH_ADMIN`、`ACCESS_FINE_LOCATION`、`ACCESS_COARSE_LOCATION`（maxSdk 30）
- `uses-feature bluetooth_le required=false`（无蓝牙硬件也能安装）

⚠️ `neverForLocation` 必须三处一致：manifest 的 `usesPermissionFlags`、`app.config.json` 的
`android.bluetooth.neverForLocation`、polyfill 里 `BleClient.initialize({ androidNeverForLocation: true })`。
任何一处是 false，Android 12+ 都会额外索要定位权限——而 manifest 把定位限制在 maxSdk 30，
12+ 上这项授权必然失败，表现为「用户已给『附近的设备』权限，App 仍提示没有权限」（123 版实测踩坑，124 修复）。

运行时体验：
1. 首次连接弹出系统“附近的设备”授权（≤11 还有位置权限）；
2. 蓝牙未开 → 弹“打开蓝牙”；
3. ≤11 且定位服务关闭 → 提示去开启（系统限制，App 不收集位置）；
4. 拒绝授权 → 引导去系统设置。

## 4. 设备选择器

因为原生没有 Web Bluetooth 的 chooser，壳自绘了一个与站点设计语言一致的选择面板：
按 `namePrefix / name / services / manufacturerData` 过滤（与站点 filters 完全一致），
实时显示信号强度条 + dBm，含“已配对”设备兜底与“重新搜索”。

## 5. 调试

```js
CkApp.bluetooth            // { BleClient, ScanHub, ensureReady, expandUuid, toDataView, dataViewToHex }
CkApp.bluetooth.BleClient.isEnabled()
CkApp.bluetooth.ScanHub    // 单例扫描调度（同一时刻只有一个原生扫描）
navigator.bluetooth.__ckPolyfill   // true 表示当前走的是原生桥
```

日志前缀：`[ck-ble]`、`[ck-update]`（Chrome 远程调试：`chrome://inspect`）。

## 6. 已知限制

- `watchAdvertisements` 依赖持续扫描；Android 对扫描频率有限流（30 秒内最多 5 次启停），壳用单例 ScanHub 复用同一次扫描来规避。
- 未实现：`BluetoothUUID` 常量表、`device.forget()` 的系统级解绑（仅本地清理）、周期性广播（Periodic Advertising）。
- 经典蓝牙（SPP 串口）未启用；如以后需要，加装 `@capacitor-community/bluetooth-classic` 之类的插件并在权限块里补充。

## 7. 跨页会话：站内换页不断蓝牙（136）

**产品口径**（2026-11 与用户确认）：

| 场景 | 行为 |
| --- | --- |
| 5 个魔方工具页之间互跳（Analyzer / Cross / Formula / Music / Trainer，含 `Formula/Classic`） | **不断开**，新页面自动接回来 |
| 退到 `/Cube/` 目录页、站点其他区域 | 开始 1 分钟宽限，到点断开；1 分钟内回魔方区则撤销宽限 |
| App 切后台 | 同上：满 1 分钟断开（回到前台仍在魔方区则撤销） |
| 用户点「断开」/ 魔方掉线 | 立刻断开，并作废会话（下个页面不会再接回来） |

**为什么原来会「一跳页就断」**：站点是一个页面一个文档，魔方页之间互跳 = 换文档，
旧页面的 JS 上下文整体销毁。但**原生那条 GATT 链路并没有断** ——
`@capacitor-community/bluetooth-le` 的连接挂在 Bridge 的插件实例上，
换文档只走 `Bridge.reset()` → `removeAllListeners()`（插件对象、`deviceMap`、
GATT 都还在）。所以断掉的只是「页面对这条连接的认知」。

**实现**（`src/ble/session.js` + polyfill，站点侧只需一行接入）：
1. **记住设备**：polyfill 在 `gatt.connect()` 成功后把 `{id, name}` 写进
   `localStorage['ck-ble-session-v1']`；`gatt.disconnect()` 与 `gattserverdisconnected`
   都会清掉它。
2. **接回来**：新页面里站点的 `requestDevice()` 先问会话 —— 命中就直接把同一台
   `CkBluetoothDevice` 交回去，**不弹选择器、不扫描**；`gatt.connect()` 走原生
   `connect()`，设备已连接时插件返回 `Already connected.`（resolve），
   服务列表用的是 `bluetoothGatt.services` 缓存。站点拿到设备后照常跑自己的
   `init`（重新 `startNotifications`、重新握手），所以各家协议实现零改动。
   filters 里带名字/名字前缀时必须真的匹配，只按服务/厂商 ID 过滤时信任会话。
3. **自动触发**：站点共用模块 `/Cube/assets/bluetooth/ble-resume.js` 暴露
   `CkBleResume.attach(connect)`，各魔方页在自己的蓝牙初始化末尾调一行；
   壳判定「本页在魔方区 + 会话还活着」就回调**页面自己的连接函数** ——
   UI（按钮/状态点/设备名）走原本那条路，不会出现「连着却显示未连接」。
   浏览器里没有壳时本模块全程静默。
4. **宽限**：存的是**绝对截止时间**（不是只靠 `setTimeout`），因为换页会把页面
   定时器一起带走；任何一页加载先对账，到期当场断。App 切后台靠
   `App.addListener('appStateChange')` 起 1 分钟宽限 —— Capacitor 的
   `KeepRunning` 默认为 true（`MockCordovaWebViewImpl.handlePause` 不会
   `setPaused`），后台 JS 定时器照跑，不需要额外的原生计时器。
5. **多份运行时要当心**：壳启动页（role=shell）和站点页（role=bundle）可能在
   **同一个 window** 里各跑一份运行时（`document.write` 落地不换 window）。
   宽限到点时必须**重新读 localStorage** 再决定断不断，否则启动页那份的定时器
   会把站点页刚撤销的宽限又断一次（`utest.mjs` 有专门一条回归：多份运行时）。
6. **自动续连不许打扰用户**：恢复前只调 `BleClient.isEnabled()` 问一句
   （polyfill 通过 `setAvailableHook` 注入），**不**走 `ensureReady()` ——
   后者会 `initialize`、会弹系统权限框、会弹「蓝牙未开启」。蓝牙关着时安静放弃
   本次恢复但**保留会话**（用户可能只是临时关了蓝牙），绝不清掉让他重新选设备。
7. **会话有兜底上限**：`savedAt` 超过 24 小时的老记录直接当没有会话
   （否则新页面会先显示一阵「正在连接」再去弹选择器）。宽限本身只有 1 分钟，
   这个时长只是防「存储里躺着一台早就不在的设备」。

**调试**：

```js
CkApp.bluetooth.session.snapshot()   // { device, deadline, graceMsLeft, zone, attachState }
CkApp.bluetooth.session.release()    // 立刻断开
CkBleResume.snapshot()               // 站点侧读到的同一份快照
```

日志前缀 `[ck-ble]`。

### 7.1 「无痕」：换页全程不该出现「未连接」

用户要的不是「快速恢复」，而是**根本没有断开过程**。所以除了保持连接，还要让状态位
**全程只有一个值**：

- 6 个魔方页的 HTML 把状态写死在标签里（`<span id="btStatus">未连接</span>`），
  页面必然先画出来再翻成「已连接」——那一帧就是「断过」的证据。
- `src/ble/preset.js` 在**运行时模块顶层**（`<head>` 里同步执行，早于 body 解析）
  装一个 MutationObserver，在状态节点进文档的那一刻改成「已连接」，并**持续按住**：
  页面自己的 init 会在连上之前写回「未连接」，被写回就再按住。
- 三个必须记住的实现约束（都踩过）：
  1. **不能只盯新增节点**，要一起盯 `characterData` / `attributes`，否则页面写回时漏掉；
  2. **自己的改写要防自激**（`mutating` 守卫），否则「改→回调→再改」死循环、页面卡死；
  3. **observe `document`，不要 observe `document.documentElement`** —— 脚本在
     document-start 执行时后者可能还是 `null`，`observe(null)` 抛异常会让整层静默失效。
- 续连失败必须**撤回来**（`ckapp:ble-attach-failed` → `undoSessionPreset`）：
  显示一个假的「已连接」比闪一下「未连接」糟糕得多。
- **不要用 toast 说「已恢复上次的连接」**：那等于当面告诉用户「刚断过」。整个删掉了。

**自动化覆盖**：
- `npm run utest`：会话纯逻辑 20 条（区域判定 / 宽限起止与到期 / 后台切换 /
  接续触发条件 / 多份运行时不误断 / 蓝牙关着不清会话 / 24 小时上限）。
- `npm run check:resume`：真浏览器（Chrome）打开 6 个魔方页，注入「壳里已有活会话」的桩
  **以及真实的 preset 代码**（esbuild 现场打包 src/ble/preset.js，不是另写一份桩），
  按**渲染帧**采样状态位文案，断言：
  ① 全程只出现过「已连接」（一次「未连接」都不许有，这就是「无痕」）；
  ② 触发接续后页面**自己的**按钮/状态变成「已连接」；
  ③ 反例：发 `ckapp:ble-attach-failed` 后必须撤回成「未连接」。
  需要本地站点源码（`CK_SITE_DIR` / `site.localPath` / `.cache/site`，只读使用），缺则跳过。

**真机必验**（只有真机能确认）：
① 连上魔方 → 在 5 个工具页之间来回跳 → 每页**从头到尾只显示「已连接」**：不闪「未连接」、
   没有任何「已恢复」提示、不出设备选择器，转动照常上报；
①b **App 完全退出再进** → 进魔方页应自动接回上次那台（这条以前必挂）；
② 跳到 `/Cube/` 目录页 → 1 分钟后魔方断开（灯/另一台手机可验证）；
   1 分钟内回到工具页 → 连接还在，且自动接回；
③ App 切后台满 1 分钟 → 断开；不满 1 分钟回来 → 仍连着；
④ 点「断开」后再进另一个工具页 → **不应**自动接回（会话已作废）。

## 8. 真机调试入口（142+）

release 包默认**关** WebView 远程调试（Capacitor 只在 debug 构建开），所以 `chrome://inspect`
看不到本 App。142 起用配置开关打开：

- `app.config.json → android.webContentsDebugging = true`
  → 生成到 `capacitor.config.json → android.webContentsDebuggingEnabled`
  （⚠️ Capacitor 读的是 **android 下面**那个键，顶层同名不生效，见 `CapConfig.java:286`）
- 装包 → USB 连电脑 → Chrome 打开 `chrome://inspect` → 选中 App 的 WebView → Console

常用命令：

```js
CkApp.bluetooth.recorder.start()     // ⚠️ 必须在连接魔方之前（MAC 只在广播里）
CkApp.bluetooth.recorder.status()    // 看录了多少帧
const cap = CkApp.bluetooth.recorder.stop()
CkApp.download.save(new Blob([JSON.stringify(cap, null, 2)], { type: 'application/json' }),
  { name: 'cube-capture.json' })      // 落到手机「下载/Ckarefulon/」
```

不想长期开着就把 `webContentsDebugging` 改回 false 重出包。
