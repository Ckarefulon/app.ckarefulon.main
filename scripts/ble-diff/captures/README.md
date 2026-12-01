# 差分验证：录制格式与用法

用户定的顺序是**先验证再改架构**，这里是第一步的工具。

## 为什么要它

原生宿主（QuickJS）和浏览器两条路必须对同一段真实数据解出**完全一样**的魔方状态。
只证明"代码能加载"是不够的——解错了就得有回头路。

## 怎么录

App 内（`CkApp.bluetooth.recorder`）：

```js
CkApp.bluetooth.recorder.start()      // 开始录
// 然后去连接魔方、转动十几步、拧回一点（覆盖顺拧/逆拧/中层）
CkApp.bluetooth.recorder.status()     // 看录了多少帧
const cap = CkApp.bluetooth.recorder.stop()
// 把 cap 存成文件（或 CkApp.download.save(new Blob([JSON.stringify(cap)]), {name:'gan.json'}))
CkApp.download.save(new Blob([JSON.stringify(cap, null, 2)], { type: 'application/json' }), { name: 'cube-capture.json' })
```

⚠️ **必须在第一次连接前就 `start()`**：加密魔方的 MAC 来自广播，而设备连上后就不再广播。

## 录制里有什么

| 字段 | 用途 |
| --- | --- |
| `adv.cic` / `adv.hex` | 广播的 manufacturerData —— 加密魔方的 MAC 就在里面，**没有它无法解密** |
| `deviceName` | 协议靠名字前缀选适配器（`Gi` / `GAN` / `MHC` / `WCU_MY32_` …） |
| `services[].characteristics[]` | 回放要按同样形状造假设备 |
| `frames[]` | 每条通知的**原始 hex**，按到达顺序。这是要比对的输入 |
| `written[]` | 协议写出去的数据（有的魔方要握手） |

## 怎么验证

```bash
# 需要 qjs（QuickJS 命令行）
git clone https://github.com/bellard/quickjs && cd quickjs && make qjs
export QJS_BIN=$PWD/qjs

node scripts/ble-diff/run.mjs scripts/ble-diff/captures/你的录制.json
```

两条路各跑一遍，逐步比对「面位 / 转动 / 写出的字节」，全一致才通过。

`giiker-synthetic.json` 是**合成**数据，只用来验证管线本身没坏（不是真实魔方数据）。
