/**
 * Web Bluetooth → Capacitor BLE 原生桥（Polyfill）
 * ---------------------------------------------------------------------------
 * Android WebView 不支持 Web Bluetooth API，而站点里的智能魔方代码
 * （Cube/*​/assets/hardware/bluetooth.js、gancube.js、moyucube.js、giikercube.js、
 *   gocube.js、qiyicube.js、Cube/Analyzer/Beta/smartcube-bridge.js）
 * 全部基于 navigator.bluetooth 实现。
 *
 * 本模块用 @capacitor-community/bluetooth-le（原生 BLE）在运行时补齐同一套 API：
 *   navigator.bluetooth.requestDevice({filters, optionalServices, optionalManufacturerData})
 *   navigator.bluetooth.getAvailability() / getDevices()
 *   device.gatt.connect()/disconnect()/getPrimaryService(s)()
 *   service.getCharacteristic(s)()  ·  characteristic.readValue()/writeValue()/
 *   startNotifications()/stopNotifications() + 'characteristicvaluechanged'
 *   device.watchAdvertisements({signal}) + 'advertisementreceived'（含 manufacturerData Map）
 *   device.addEventListener('gattserverdisconnected')
 *
 * 因此站点代码一行都不用改。浏览器里（非原生环境）本模块不生效，继续用原生 Web Bluetooth。
 */

import { BleClient, ScanMode } from '@capacitor-community/bluetooth-le';
import { CkUI } from '../ui/ck-ui.js';
import { BleSession } from './session.js';
import { BleAdvCache } from './adv-cache.js';
import { BleRecorder } from './recorder.js';

/* ============================ 工具函数 ============================ */

const BT_BASE = '-0000-1000-8000-00805f9b34fb';

/** 把 4/8 位短 UUID、数字统一展开成 128 位小写字符串 */
export function expandUuid(uuid) {
  if (typeof uuid === 'number') uuid = uuid.toString(16);
  let u = String(uuid ?? '').trim().toLowerCase();
  if (/^[0-9a-f]{4}$/.test(u)) u = `0000${u}${BT_BASE}`;
  else if (/^[0-9a-f]{8}$/.test(u)) u = `${u}${BT_BASE}`;
  return u;
}

/** 任意输入 → DataView（ArrayBuffer / TypedArray / DataView / hex string / number[]） */
export function toDataView(value) {
  if (value == null) return new DataView(new ArrayBuffer(0));
  if (value instanceof DataView) return value;
  if (value instanceof ArrayBuffer) return new DataView(value);
  if (ArrayBuffer.isView(value)) return new DataView(value.buffer, value.byteOffset, value.byteLength);
  if (typeof value === 'string') {
    const hex = value.replace(/[^0-9a-fA-F]/g, '');
    const buf = new Uint8Array(hex.length >> 1);
    for (let i = 0; i < buf.length; i++) buf[i] = parseInt(hex.substr(i * 2, 2), 16);
    return new DataView(buf.buffer);
  }
  if (Array.isArray(value)) {
    const buf = new Uint8Array(value.length);
    for (let i = 0; i < value.length; i++) buf[i] = value[i] & 0xff;
    return new DataView(buf.buffer);
  }
  throw bleError('Invalid data.', 'TypeError');
}

export function dataViewToHex(dv) {
  const view = toDataView(dv);
  let out = '';
  for (let i = 0; i < view.byteLength; i++) out += view.getUint8(i).toString(16).padStart(2, '0');
  return out;
}

/** 造一个带 name 的错误（模拟 DOMException 行为） */
export function bleError(message, name = 'UnknownError') {
  const err = new Error(message);
  err.name = name;
  return err;
}

/* ============================ 事件基类 ============================ */

class Emitter {
  constructor() {
    this._listeners = new Map();
  }
  addEventListener(type, fn) {
    if (typeof fn !== 'function') return;
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) {
    this._listeners.get(type)?.delete(fn);
  }
  /** 兼容旧代码里的 onclick / onxxx 赋值 */
  _dispatch(type, props = {}) {
    const event = Object.assign({ type, target: this, currentTarget: this, timeStamp: Date.now() }, props);
    const inline = this[`on${type}`];
    if (typeof inline === 'function') {
      try { inline.call(this, event); } catch (e) { console.error('[ck-ble] inline handler error', e); }
    }
    const set = this._listeners.get(type);
    if (set) {
      for (const fn of [...set]) {
        try { fn.call(this, event); } catch (e) { console.error(`[ck-ble] "${type}" listener error`, e); }
      }
    }
    return event;
  }
  get _hasListeners() { return this._listeners.size > 0; }
}

/* ============================ 蓝牙就绪 / 权限 ============================ */

const RUNTIME = { initialized: false, initializing: null, lastError: null };

/**
 * 读 `BleClient.isEnabled()` / `isLocationEnabled()` 的结果。
 * ⚠️ 历史事故点（127）：这两者的返回形态在各版本间不一致 —— 原生插件层
 * （`BluetoothLe.isEnabled()`）返回 `{ value: boolean }`，但**公开的 `BleClient`
 * 包装层在 8.x 里已经把 `.value` 拆掉了、直接返回裸布尔**。旧代码一律读 `r.value`，
 * 拿到的是 `undefined`（永远 falsy）→ `waitEnabled()` 轮询到超时 → 蓝牙明明开着，
 * 用户却先看到「蓝牙未开启」、点了「打开蓝牙」再等 8 秒后抛「蓝牙未就绪」
 * （126 真机回执）。两种形态都认，别再退回去直接读 `.value`。
 */
function readFlag(result) {
  if (result && typeof result === 'object') return result.value === true;
  return result === true;
}

async function ensureReady() {
  if (RUNTIME.initialized) return;
  if (RUNTIME.initializing) return RUNTIME.initializing;

  RUNTIME.initializing = (async () => {
    try {
      // initialize() 会在 Android 上触发系统权限弹窗（附近设备；≤11 还有位置）。
      // androidNeverForLocation 必须为 true：Android 12+ 我们只声明「附近的设备」权限
      // （定位权限 maxSdk 30，12+ 根本没声明），若传 false 原生层还会去要定位权限，
      // 在 12+ 上必然被拒 → 用户明明授权了「附近的设备」仍报「没有权限」。
      await BleClient.initialize({ androidNeverForLocation: true });
    } catch (err) {
      RUNTIME.lastError = err;
      // 清掉缓存的失败 Promise：用户去系统设置授权回来后，下一次调用要能真正重试，
      // 否则本次页面生命周期里永远返回同一个「没有权限」错误。
      RUNTIME.initializing = null;
      const msg = String(err?.message || err);
      if (/permission|denied|PERMISSION/i.test(msg)) {
        const go = await CkUI.confirm({
          title: '需要蓝牙权限',
          message: '连接智能魔方需要「附近的设备」权限（Android 11 及以下还需要「位置信息」权限，这是系统对 BLE 扫描的限制，App 不会记录你的位置）。',
          okLabel: '去授权',
          cancelLabel: '取消',
        });
        if (go) await BleClient.openAppSettings().catch(() => {});
        throw bleError('蓝牙权限被拒绝，请在系统设置中开启后重试。', 'SecurityError');
      }
      if (/not supported|not available/i.test(msg)) {
        // runInitialization：BLE 特性缺失 / 适配器读到 null。蓝牙开关翻转前后
        // 系统服务短暂读不到适配器也会走到这里 —— 缓一下重试一次再判死。
        console.warn('[ck-ble] initialize 被拒：', msg, '，800ms 后重试一次');
        await new Promise((r) => setTimeout(r, 800));
        try {
          await BleClient.initialize({ androidNeverForLocation: true });
        } catch (err2) {
          const msg2 = String(err2?.message || err2);
          CkUI.toast(`蓝牙初始化失败：${msg2}`);
          throw bleError(`蓝牙初始化失败（${msg2}）。请确认手机蓝牙已打开后重试；若仍失败，把括号里的英文反馈给开发者。`, 'NotSupportedError');
        }
        // 重试成功 → 继续往下走正常流程
      } else {
        throw err;
      }
    }

    // 蓝牙开关：读到 false 不一定是"没开"——开关刚拨开时有 1~3 秒"正在打开"
    // 过渡期（requestEnable 的 resolve 也不代表已就绪）。单次读取会把已开
    // 误判成不可用（124/125 真机回执："Bluetooth is not available."），
    // 所以一律轮询等待就绪。
    const waitEnabled = async (timeoutMs) => {
      const t0 = Date.now();
      for (;;) {
        const st = await BleClient.isEnabled().catch((e) => {
          console.warn('[ck-ble] isEnabled 读取失败，按可用处理：', e?.message || e);
          return { value: true };
        });
        if (readFlag(st)) return true;
        if (Date.now() - t0 >= timeoutMs) return false;
        await new Promise((r) => setTimeout(r, 400));
      }
    };

    if (!(await waitEnabled(1500))) {
      const go = await CkUI.confirm({
        title: '蓝牙未开启',
        message: '请先打开手机蓝牙，然后再连接魔方。',
        okLabel: '打开蓝牙',
        cancelLabel: '取消',
      });
      if (!go) throw bleError('蓝牙未开启：打开手机蓝牙后重新点连接即可。', 'NotAllowedError');
      await BleClient.requestEnable().catch(() => {});
      if (!(await waitEnabled(8000))) {
        throw bleError('蓝牙未就绪：请确认手机蓝牙已打开（开关拨开后等 1~2 秒），再重新点连接。', 'NotSupportedError');
      }
    }

    /**
     * Android 11 及以下：BLE **扫描**要求系统定位服务开启。
     *
     * ⚠️ 这里绝不能再 `await CkUI.confirm(...)`（历史事故：换页续连卡在「等待选择设备」）。
     * 续连/重连**根本不扫描**，跟定位服务一点关系都没有；而把这个确认框放在
     * ensureReady 里，等于每次连接都先弹一次，用户没点或点晚了，后面的 connect
     * 就一直挂着 —— 表现就是按钮停在「等待选择设备」再也不动。
     * 现在只**提示**一次（不阻塞），真正需要扫描的路径（requestDevice 打开选择器）
     * 自己会再检查。
     */
    RUNTIME.locationWarned = false;
    const wantLocationHint = async () => {
      if (RUNTIME.locationWarned) return;
      RUNTIME.locationWarned = true;
      const loc = await BleClient.isLocationEnabled().catch(() => ({ value: true }));
      if (readFlag(loc)) return;
      try {
        CkUI.toast('Android 11 及以下扫描蓝牙需要「位置信息」开关（系统限制，App 不收集位置）', {
          type: 'warn', timeout: 5200,
        });
      } catch (e) { /* noop */ }
    };
    RUNTIME.wantLocationHint = wantLocationHint;

    RUNTIME.initialized = true;
  })();

  try {
    await RUNTIME.initializing;
  } catch (err) {
    RUNTIME.initializing = null;
    throw err;
  }
  RUNTIME.initializing = null;
}

/* ============================ 扫描调度（单实例复用） ============================ */

const ScanHub = {
  consumers: new Set(),
  scanning: false,
  starting: null,

  subscribe(fn) {
    this.consumers.add(fn);
    return () => {
      this.consumers.delete(fn);
      if (this.consumers.size === 0) this.stop();
    };
  },

  async start() {
    if (this.scanning) return;
    if (this.starting) return this.starting;
    this.starting = (async () => {
      await BleClient.requestLEScan(
        {
          allowDuplicates: true,          // 需要重复广播包（watchAdvertisements 依赖）
          scanMode: ScanMode.SCAN_MODE_LOW_LATENCY,
          allowExtendedAdvertising: true,  // Android 8+ 蓝牙 5 扩展广播
        },
        (result) => {
          for (const fn of [...this.consumers]) {
            try { fn(result); } catch (e) { console.error('[ck-ble] scan consumer error', e); }
          }
        },
      );
      this.scanning = true;
    })();
    try {
      await this.starting;
    } catch (err) {
      this.starting = null;
      this.scanning = false;
      throw err;
    }
    this.starting = null;
  },

  async stop() {
    if (!this.scanning) return;
    this.scanning = false;
    try { await BleClient.stopLEScan(); } catch (e) { /* 忽略 */ }
  },
};

/** 把插件的 ScanResult.manufacturerData（{cic:string→DataView}）转成 Web Bluetooth 的 Map<number, DataView> */
function toManufacturerDataMap(raw) {
  const map = new Map();
  for (const [key, value] of Object.entries(raw || {})) {
    const cic = Number(key);
    if (Number.isNaN(cic)) continue;
    map.set(cic, toDataView(value));
  }
  return map;
}

function toServiceDataMap(raw) {
  const map = new Map();
  for (const [key, value] of Object.entries(raw || {})) map.set(expandUuid(key), toDataView(value));
  return map;
}

/* ============================ 过滤器 ============================ */

function buildMatcher(options = {}) {
  const filters = Array.isArray(options.filters) ? options.filters : [];
  const acceptAll = options.acceptAllDevices === true || filters.length === 0;

  const names = [];
  const prefixes = [];
  const serviceSets = [];
  const mfrIds = [];

  for (const f of filters) {
    if (!f) continue;
    if (f.name) names.push(String(f.name));
    if (f.namePrefix != null) prefixes.push(String(f.namePrefix));
    if (Array.isArray(f.services) && f.services.length) serviceSets.push(f.services.map(expandUuid));
    if (Array.isArray(f.manufacturerData)) {
      for (const m of f.manufacturerData) mfrIds.push(typeof m === 'number' ? m : Number(m?.companyIdentifier));
    }
  }
  for (const m of options.optionalManufacturerData || []) {
    mfrIds.push(typeof m === 'number' ? m : Number(m?.companyIdentifier));
  }

  const matches = (res) => {
    if (acceptAll) return true;
    const name = res?.localName || res?.device?.name || '';
    const uuids = (res?.uuids || []).map(expandUuid);
    const mfr = res?.manufacturerData ? toManufacturerDataMap(res.manufacturerData) : null;

    for (const f of filters) {
      if (!f) continue;
      let ok = true;
      if (f.name && name !== f.name) ok = false;
      if (ok && f.namePrefix != null && !name.startsWith(String(f.namePrefix))) ok = false;
      if (ok && Array.isArray(f.services) && f.services.length) {
        const want = f.services.map(expandUuid);
        ok = want.every((u) => uuids.includes(u));
      }
      if (ok && Array.isArray(f.manufacturerData)) {
        ok = f.manufacturerData.every((m) => {
          const cic = typeof m === 'number' ? m : Number(m?.companyIdentifier);
          return mfr ? mfr.has(cic) : false;
        });
      }
      if (ok) return true;
    }
    // 广播里没带名字时，用「可选厂商 ID」兜底匹配（部分魔方只在广播里带 CIC）
    if (!name && mfr && mfrIds.length) {
      for (const cic of mfrIds) if (mfr.has(cic)) return true;
    }
    return false;
  };

  return { acceptAll, names, prefixes, serviceSets, mfrIds, matches };
}

/* ============================ GATT 对象 ============================ */

class CkBluetoothRemoteGATTCharacteristic extends Emitter {
  constructor(service, raw) {
    super();
    this.service = service;
    this.device = service.device;
    this.uuid = expandUuid(raw.uuid);
    this._raw = raw;
    const p = raw.properties || {};
    this.properties = {
      broadcast: !!p.broadcast,
      read: !!p.read,
      writeWithoutResponse: !!p.writeWithoutResponse,
      write: !!p.write,
      notify: !!p.notify,
      indicate: !!p.indicate,
      authenticatedSignedWrites: !!p.authenticatedSignedWrites,
      reliableWrite: !!p.reliableWrite,
      writableAuxiliaries: !!p.writableAuxiliaries,
    };
    this.value = null;
    this._notifying = false;
  }

  get _id() { return this.device.deviceId; }

  async readValue() {
    this._assertConnected();
    try {
      const value = await BleClient.read(this._id, this.service.uuid, this.uuid);
      this.value = toDataView(value);
      return this.value;
    } catch (err) {
      throw wrapNativeError(err, `readValue ${this.uuid}`);
    }
  }

  async writeValue(buffer) {
    this._assertConnected();
    const value = toDataView(buffer);
    try { BleRecorder.recordWrite(this.uuid, value); } catch (e) { /* noop */ }
    try {
      await BleClient.write(this._id, this.service.uuid, this.uuid, value);
      this.value = value;
    } catch (err) {
      throw wrapNativeError(err, `writeValue ${this.uuid}`);
    }
  }

  writeValueWithResponse(buffer) { return this.writeValue(buffer); }

  async writeValueWithoutResponse(buffer) {
    this._assertConnected();
    const value = toDataView(buffer);
    try {
      await BleClient.writeWithoutResponse(this._id, this.service.uuid, this.uuid, value);
      this.value = value;
    } catch (err) {
      throw wrapNativeError(err, `writeValueWithoutResponse ${this.uuid}`);
    }
  }

  async startNotifications() {
    this._assertConnected();
    if (this._notifying) return this;
    try {
      await BleClient.startNotifications(this._id, this.service.uuid, this.uuid, (value) => {
        const dv = toDataView(value);
        this.value = dv;
        /**
         * 录制真实数据（仅在 CkApp.bluetooth.recorder.start() 之后生效）。
         * 差分验证需要**原样的字节**：必须记在最底层，不能记在解析之后。
         */
        try { BleRecorder.recordFrame(this.uuid, dv); } catch (e) { /* noop */ }
        this._dispatch('characteristicvaluechanged', { value: dv, target: this });
      });
      this._notifying = true;
    } catch (err) {
      throw wrapNativeError(err, `startNotifications ${this.uuid}`);
    }
    return this;
  }

  async stopNotifications() {
    if (!this._notifying) return this;
    try {
      await BleClient.stopNotifications(this._id, this.service.uuid, this.uuid);
    } catch (err) {
      console.warn('[ck-ble] stopNotifications failed', err);
    }
    this._notifying = false;
    return this;
  }

  async getDescriptors() {
    return (this._raw.descriptors || []).map((d) => new CkBluetoothRemoteGATTDescriptor(this, d));
  }

  async getDescriptor(uuid) {
    const u = expandUuid(uuid);
    const found = (this._raw.descriptors || []).find((d) => expandUuid(d.uuid) === u);
    if (!found) throw bleError(`No descriptor with UUID ${uuid}`, 'NotFoundError');
    return new CkBluetoothRemoteGATTDescriptor(this, found);
  }

  _assertConnected() {
    if (!this.device.gatt.connected) throw bleError('GATT server is not connected.', 'NetworkError');
  }
}

class CkBluetoothRemoteGATTDescriptor {
  constructor(characteristic, raw) {
    this.characteristic = characteristic;
    this.uuid = expandUuid(raw.uuid);
    this.value = null;
  }
  async readValue() {
    const v = await BleClient.readDescriptor(
      this.characteristic.device.deviceId,
      this.characteristic.service.uuid,
      this.characteristic.uuid,
      this.uuid,
    );
    this.value = toDataView(v);
    return this.value;
  }
  async writeValue(buffer) {
    const value = toDataView(buffer);
    await BleClient.writeDescriptor(
      this.characteristic.device.deviceId,
      this.characteristic.service.uuid,
      this.characteristic.uuid,
      this.uuid,
      value,
    );
    this.value = value;
  }
}

class CkBluetoothRemoteGATTService {
  constructor(gatt, raw) {
    this.device = gatt.device;
    this.server = gatt;
    this.uuid = expandUuid(raw.uuid);
    this.isPrimary = true;
    this._raw = raw;
  }
  async getCharacteristics() {
    return (this._raw.characteristics || []).map((c) => new CkBluetoothRemoteGATTCharacteristic(this, c));
  }
  async getCharacteristic(uuid) {
    const u = expandUuid(uuid);
    const found = (this._raw.characteristics || []).find((c) => expandUuid(c.uuid) === u);
    if (!found) throw bleError(`No characteristic with UUID ${uuid}`, 'NotFoundError');
    return new CkBluetoothRemoteGATTCharacteristic(this, found);
  }
  async getServices() { return []; }
  async getIncludedServices() { return []; }
}

class CkBluetoothRemoteGATTServer {
  constructor(device) {
    this.device = device;
    this.connected = false;
    this._services = null;
    this._connecting = null;
  }

  async connect() {
    if (this.connected) return this;
    if (this._connecting) return this._connecting;
    await ensureReady();
    this._connecting = (async () => {
      try {
        await BleClient.connect(
          this.device.deviceId,
          () => this._onDisconnected(),
          { timeout: 20000, skipDescriptorDiscovery: false },
        );
        this.connected = true;
        this._services = null;
        try { BleRecorder.recordDevice(this.device); } catch (e) { /* noop */ }
        // 跨页会话：把「连的是哪台」记下来，站内换页时下一个页面据此接回去
        // （见 ./session.js）。原生链路本身在换文档时不断，断的只是页面认知。
        BleSession.remember(this.device);
        return this;
      } catch (err) {
        this.connected = false;
        throw wrapNativeError(err, `connect ${this.device.name || this.device.deviceId}`);
      } finally {
        this._connecting = null;
      }
    })();
    return this._connecting;
  }

  disconnect() {
    if (!this.connected) return;
    this.connected = false;
    this._services = null;
    // 用户主动断开：会话作废，下一个页面不该再把它接回来
    BleSession.forget(this.device.deviceId);
    /**
     * 广播快照要一起清：它只在「同一台设备、紧接着的续连」这个窗口里有意义。
     * 用户主动断开说明这段关系结束了，留着可能在下次连到别的魔方时回放旧包
     * （回放错厂商数据比不自动填 MAC 更糟：会拿错密钥一路解密失败）。
     */
    BleAdvCache.forgetAdvertisement(this.device.deviceId);
    BleClient.disconnect(this.device.deviceId).catch(() => {});
  }

  _onDisconnected() {
    if (!this.connected) return;
    this.connected = false;
    this._services = null;
    // 掉线（魔方关机 / 走远）：会话同样作废
    BleSession.forget(this.device.deviceId);
    this.device._dispatch('gattserverdisconnected', { device: this.device });
  }

  async _fetchServices() {
    if (!this.connected) throw bleError('GATT server is not connected.', 'NetworkError');
    if (!this._services) {
      try {
        this._services = await BleClient.getServices(this.device.deviceId);
      } catch (err) {
        throw wrapNativeError(err, 'getServices');
      }
    }
    return this._services;
  }

  async getPrimaryServices() {
    const services = await this._fetchServices();
    try { BleRecorder.recordServices(this.device.deviceId, services); } catch (e) { /* noop */ }
    return services.map((s) => new CkBluetoothRemoteGATTService(this, s));
  }

  async getPrimaryService(uuid) {
    const u = expandUuid(uuid);
    const services = await this._fetchServices();
    // 奇艺/部分协议只调单数版本，服务结构要在这里也记一份（差分用的假设备要靠它）
    try { BleRecorder.recordServices(this.device.deviceId, services); } catch (e) { /* noop */ }
    const found = services.find((s) => expandUuid(s.uuid) === u);
    if (!found) throw bleError(`No service with UUID ${uuid}`, 'NotFoundError');
    return new CkBluetoothRemoteGATTService(this, found);
  }
}

function wrapNativeError(err, context) {
  const message = String(err?.message || err || 'unknown error');
  const e = bleError(`[BLE] ${context} 失败：${message}`, /not found/i.test(message) ? 'NotFoundError' : 'NetworkError');
  e.cause = err;
  return e;
}

/* ============================ 设备对象 ============================ */

const KNOWN_DEVICES = new Map(); // deviceId → CkBluetoothDevice（用于 navigator.bluetooth.getDevices）

class CkBluetoothDevice extends Emitter {
  constructor({ deviceId, name = '', localName, rssi, uuids, bonded }) {
    super();
    this.id = deviceId;
    this.deviceId = deviceId; // 原生扩展字段，方便调试
    this.name = name || localName || '';
    this.localName = localName || name || '';
    this.gatt = new CkBluetoothRemoteGATTServer(this);
    this.uuids = (uuids || []).map(expandUuid);
    this.bonded = !!bonded;
    this.rssi = rssi;
    this.watchingAdvertisements = false;
    this._unsubScan = null;
    this._lastAdv = null;
    KNOWN_DEVICES.set(deviceId, this);
  }

  /** Web Bluetooth: Bluetooth Advertisements API（GAN 魔方靠它拿 MAC 地址） */
  async watchAdvertisements(options = {}) {
    await ensureReady();
    if (this.watchingAdvertisements) return;

    /**
     * ★ 广播回放（见 ./adv-cache.js）
     *
     * BLE 设备**一建立 GATT 连接就停止广播**。跨页续连时我们已经先连上了，
     * 魔方不再广播 → 站点的 `waitForAdvs()` 永远等不到 → 10 秒超时 → 弹 MAC 框。
     *
     * 首次连接时（那时魔方还在广播）我们把 manufacturerData 原样存了下来，
     * 这里直接**当成一条刚收到的广播**回放给它：站点拿去做自己的 MAC 解析，
     * 不用扫、不用等、不弹框。而且这是「站点原有数据流的延续」，不是特例分支 ——
     * 站点代码一行都不用改，将来加新型号也照旧。
     *
     * 注意顺序：先回放、再（如果有必要）真扫。回放是异步派发的（下一个微任务），
     * 因为站点是「先 addEventListener 再 await」的写法，同步派发会漏掉监听。
     */
    const cachedAdv = BleAdvCache.replayAdvertisement(this.deviceId);
    if (cachedAdv) {
      try { BleRecorder.recordDevice(this); BleRecorder.recordAdvertisement(this, { manufacturerData: cachedAdv.manufacturerData, serviceData: cachedAdv.serviceData }); } catch (e) { /* noop */ }
      this.watchingAdvertisements = true;
      if (options.signal && options.signal.aborted) { this.watchingAdvertisements = false; return; }
      const adv = {
        type: 'advertisementreceived',
        device: this,
        name: this.name,
        rssi: typeof this.rssi === 'number' ? this.rssi : undefined,
        manufacturerData: cachedAdv.manufacturerData,
        serviceData: cachedAdv.serviceData,
        uuids: this.uuids.slice(),
        /** 原生扩展标记：这条是回放的（调试/排查用，站点不读它） */
        __ckReplayed: true,
      };
      this._lastAdv = adv;
      let stopped = false;
      const stop = () => { stopped = true; };
      if (options.signal) options.signal.addEventListener('abort', stop, { once: true });
      const deliver = () => {
        if (stopped) return;
        this._dispatch('advertisementreceived', adv);
      };
      Promise.resolve().then(deliver);
      return;
    }

    this.watchingAdvertisements = true;

    const signal = options.signal;
    const onAbort = () => { this.stopWatchingAdvertisements(); };
    if (signal) {
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    this._unsubScan = ScanHub.subscribe((res) => {
      const id = res?.device?.deviceId;
      if (!id || id !== this.deviceId) return;
      if (res.localName && !this.name) this.name = res.localName;
      if (typeof res.rssi === 'number') this.rssi = res.rssi;
      const manufacturerData = toManufacturerDataMap(res.manufacturerData);
      const adv = {
        type: 'advertisementreceived',
        device: this,
        name: res.localName || this.name,
        rssi: typeof res.rssi === 'number' ? res.rssi : undefined,
        txPower: typeof res.txPower === 'number' ? res.txPower : undefined,
        manufacturerData,
        serviceData: toServiceDataMap(res.serviceData),
        uuids: (res.uuids || []).map(expandUuid),
        rawAdvertisement: res.rawAdvertisement ? toDataView(res.rawAdvertisement) : undefined,
      };
      this._lastAdv = adv;
      /**
       * 顺手把这份广播存下来 —— 下次续连时用它回放（见 ./adv-cache.js）。
       * 只存有实际厂商/服务数据的那些包（魔方开机后先发几条空包很正常）。
       */
      try { BleAdvCache.rememberAdvertisement(this.deviceId, adv); } catch (e) { /* noop */ }
      // 录制：广播里的 manufacturerData 就是加密魔方的 MAC 来源，真实数据必须有它
      try { BleRecorder.recordAdvertisement(this.device, adv); } catch (e) { /* noop */ }
      this._dispatch('advertisementreceived', adv);
    });

    try {
      await ScanHub.start();
    } catch (err) {
      this.watchingAdvertisements = false;
      this._unsubScan?.();
      this._unsubScan = null;
      throw wrapNativeError(err, 'watchAdvertisements');
    }
  }

  async stopWatchingAdvertisements() {
    if (!this.watchingAdvertisements) return;
    this.watchingAdvertisements = false;
    this._unsubScan?.();
    this._unsubScan = null;
  }

  /** 原生扩展：直接读一次最近的广播包（不等事件） */
  getLastAdvertisement() { return this._lastAdv; }

  async forget() {
    this.stopWatchingAdvertisements();
    this.gatt.disconnect();
    KNOWN_DEVICES.delete(this.deviceId);
  }

  toJSON() { return { id: this.id, name: this.name, uuids: this.uuids }; }
}

/* ============================ navigator.bluetooth ============================ */

let activePicker = null;

/**
 * 会话恢复的「适配器可用性」钩子（见 ./session.js）。
 * 只读、不弹框：自动续连是后台动作，绝不能顺手把系统权限框/「打开蓝牙」弹出来。
 * initialize 过的前提下 isEnabled() 只是读适配器状态；没 initialize 会抛，
 * 这里按「可用」处理，真正的判定交给后面那次 connect。
 */
BleSession.setAvailableHook(async () => {
  try {
    return readFlag(await BleClient.isEnabled());
  } catch (e) {
    return true;
  }
});

/**
 * 续连前静默初始化（见 session.js 的 bootHook）。
 * 和 ensureReady() 的区别：这里**不弹任何框、不轮询引导、不问定位**，
 * 只把原生插件状态建起来。App 重启后进程是新的，`BleClient.connect` 在没有
 * initialize 时会直接拒绝 —— 那正是「退出重进接不回来」的根因。
 * initialize 本身幂等，已经初始化过再调一次没代价。
 */
BleSession.setBootHook(async () => {
  try {
    await BleClient.initialize({ androidNeverForLocation: true });
    RUNTIME.initialized = true;
  } catch (err) {
    // 权限没给 / 适配器起不来：交给 availableHook 与后续流程处理，这里不认为「设备没了」
    console.warn('[ck-ble] 续连前的静默初始化失败', err && (err.message || err));
    throw err;
  }
});

/**
 * 跨页会话接回（见 ./session.js）
 * 上一个魔方页连过的设备还活着、且与本次 filters 对得上 → 直接把设备交回去，
 * 不弹选择器、不扫描。站点拿到设备后照常走自己的 init（重新订通知、重新握手），
 * 所以各家的协议实现一行都不用改。
 * @returns {Promise<CkBluetoothDevice|null>}
 */
async function resumeFromSession(matcher) {
  const dev = BleSession.device();
  if (!dev) return null;
  const fake = { device: { deviceId: dev.id, name: dev.name }, localName: dev.name, uuids: [] };
  /**
   * 能不能认出「这就是上次那台」：
   *   · filters 只按服务 / 厂商 ID 过滤（没有名字条件）：认不出，但**信任会话**
   *     —— 能走到这里说明这台设备本来就是本 App 连上的（部分魔方广播里不带名字，
   *     站点才用 servFilters 兜底，靠名字去比必然对不上）；
   *   · filters 里写了名字 / 名字前缀：必须真的对得上，否则就是换了另一类魔方
   *     （比如上次连的是 GAN，这页只认 Giiker），老实弹选择器让用户选。
   */
  const hasNameFilters = !!(matcher.names.length || matcher.prefixes.length);
  if (!(matcher.acceptAll || !hasNameFilters || matcher.matches(fake))) return null;

  const live = await BleSession.ensureLive();
  if (!live) return null;

  const device = KNOWN_DEVICES.get(live.id) ||
    new CkBluetoothDevice({ deviceId: live.id, name: live.name, localName: live.name });
  if (live.name) device.name = live.name;
  device._restored = true;
  /**
   * ⚠️ 这里**不许有任何 toast / 提示**。
   * 用户的心智模型是「一直连着」——只要出现「已恢复上次的连接」这类字样，就等于
   * 当面告诉他「刚才断过」，把一个本来不该被感知的换页变成了一次断连（真机回执）。
   * 换页对用户应当完全无感：新页面直接就是已连接。
   */
  return device;
}

async function requestDevice(options = {}) {
  await ensureReady();
  if (activePicker) {
    activePicker.cancel();
    activePicker = null;
  }

  const matcher = buildMatcher(options);
  const wanted = describeWanted(options);

  // ① 跨页会话优先：站内换页过来时，连接还是热的，别让用户再选一次设备
  const resumed = await resumeFromSession(matcher);
  if (resumed) return resumed;

  // 真要扫描了才提示一次定位服务（续连不走这里，所以不会被它挡住）
  if (RUNTIME.wantLocationHint) { Promise.resolve(RUNTIME.wantLocationHint()).catch(() => {}); }

  const picker = CkUI.devicePicker({
    title: '选择蓝牙设备',
    subtitle: wanted,
    hint: '没看到设备？确认魔方已开机、电量充足，并靠近手机后点「重新搜索」。',
    onRescan: () => rescan(),
  });
  activePicker = picker;

  picker.setScanning(true, '正在搜索…');

  // 1) 已配对设备兜底（广播没出现时也能选）
  const seedBonded = async () => {
    try {
      // ⚠️ 与 isEnabled() 同一个坑：原生插件层 `BluetoothLe.getBondedDevices()` 返回
      // `{ devices }`，公开的 `BleClient` 包装层已经把 `.devices` 拆掉、直接给**裸数组**。
      // 旧代码解构 `const { devices } = ...` → 恒 `undefined` → 这段兜底从上线起就没
      // 生效过（又正好被下面的 catch 吞掉，静默失败，只表现为「搜不到设备」）。
      const res = await BleClient.getBondedDevices();
      const devices = Array.isArray(res) ? res : res?.devices || [];
      for (const d of devices) {
        if (matcher.matches({ device: d, localName: d.name, uuids: d.uuids })) {
          picker.push({ deviceId: d.deviceId, name: d.name || '', bonded: true });
        }
      }
    } catch (e) { /* 部分机型不支持，忽略 */ }
  };

  // 2) 实时扫描
  const unsub = ScanHub.subscribe((res) => {
    if (!res?.device?.deviceId) return;
    if (!matcher.matches(res)) return;
    picker.push({
      deviceId: res.device.deviceId,
      name: res.localName || res.device.name || '',
      rssi: res.rssi,
      uuids: res.uuids,
    });
  });

  let scanError = null;
  const rescan = async () => {
    picker.setScanning(true, '正在搜索…');
    try {
      await ScanHub.start();
    } catch (err) {
      scanError = err;
      picker.setScanning(false, '搜索失败');
      picker.setNotice('扫描失败：' + String(err?.message || err));
    }
  };

  await seedBonded();
  await rescan();

  try {
    const chosen = await picker.result;
    const device = KNOWN_DEVICES.get(chosen.deviceId) ||
      new CkBluetoothDevice({
        deviceId: chosen.deviceId,
        name: chosen.name || '',
        rssi: chosen.rssi,
        uuids: chosen.uuids,
        bonded: chosen.bonded,
      });
    if (chosen.name) device.name = chosen.name;
    device._requestedServices = (options.optionalServices || [])
      .concat(...(options.filters || []).map((f) => f?.services || []))
      .map(expandUuid);
    return device;
  } catch (err) {
    if (scanError && err?.name === 'NotFoundError') throw wrapNativeError(scanError, 'requestDevice');
    throw err;
  } finally {
    unsub();
    // 只有还是自己这轮的选择器才能清：并发调用 requestDevice 时，
    // 上一轮的 finally 会在新一轮已经建好选择器之后才跑到，直接置 null
    // 会把新一轮的选择器引用弄丢（第三个请求就取消不掉它了）
    if (activePicker === picker) activePicker = null;
    if (ScanHub.consumers.size === 0) ScanHub.stop();
  }
}

function describeWanted(options = {}) {
  const prefixes = (options.filters || []).map((f) => f?.namePrefix).filter(Boolean);
  if (prefixes.length) return `匹配前缀：${[...new Set(prefixes)].join(' / ')}`;
  const services = (options.filters || []).flatMap((f) => f?.services || []);
  if (services.length) return `匹配服务：${services.map((s) => expandUuid(s).slice(4, 8)).join(' / ')}`;
  if (options.acceptAllDevices) return '显示附近所有蓝牙低功耗设备';
  return '显示匹配的设备';
}

async function getAvailability() {
  // 按 Web Bluetooth 规范，getAvailability() 只是能力查询、不该要权限。
  // 以前这里先走 ensureReady() → BleClient.initialize()，在 Android 上等于
  // 应用一启动就弹"附近的设备"授权框 —— 体验是灾难。isEnabled() 在原生侧
  // 只读蓝牙适配器，不需要 initialize()，直接用它。
  //
  // ⚠️ 语义修正（125）：只要适配器存在就返回 true——「蓝牙开关暂时没开」不等于
  // 「这个环境用不了蓝牙」。站点的 giikerutil.chkAvail() 拿到 false 会直接报
  // 「当前浏览器不可用 Web Bluetooth」（124 真机回执），并把 ensureReady 里
  // 「蓝牙未开启 → 打开蓝牙」的友好引导整个挡掉。开关未开时统一由
  // requestDevice 流程负责引导开启。
  try {
    await BleClient.isEnabled();
    return true;
  } catch (e) {
    // 还没 initialize 等 → 不能就此判死（真正的可用性检查由 requestDevice 里的
    // ensureReady 做）；只有明确没有蓝牙适配器时才如实报"不支持"
    return !/adapter|unavailable/i.test(String(e?.message || ''));
  }
}

async function getDevices() {
  return [...KNOWN_DEVICES.values()];
}

/* ============================ 安装 ============================ */

/**
 * 安装 polyfill。
 * @param {object} opts
 * @param {boolean} opts.force 即使已有 navigator.bluetooth 也覆盖（默认 false）
 */
export function installWebBluetoothPolyfill(opts = {}) {
  if (typeof navigator === 'undefined') return false;
  const existing = navigator.bluetooth;
  if (existing && !opts.force && !existing.__ckPolyfill) return false;

  const api = {
    __ckPolyfill: true,
    requestDevice,
    getAvailability,
    getDevices,
    // 让站点里的能力检测顺利通过
    requestLEScan: undefined,
    _native: BleClient,
    _scanHub: ScanHub,
    _ensureReady: ensureReady,
  };

  try {
    Object.defineProperty(navigator, 'bluetooth', {
      configurable: true,
      enumerable: true,
      get: () => api,
    });
  } catch (e) {
    navigator.bluetooth = api;
  }

  // 站点里常见「不支持 Web Bluetooth」的降级提示，在原生环境下不应出现
  try {
    window.__CK_WEB_BLUETOOTH_POLYFILL__ = true;
  } catch (e) { /* noop */ }

  return true;
}

export const CkBle = {
  installWebBluetoothPolyfill,
  ensureReady,
  expandUuid,
  toDataView,
  dataViewToHex,
  ScanHub,
  BleClient,
  /** 跨页会话：换页续连 / 1 分钟宽限 / 探活（见 ./session.js） */
  session: BleSession,
  /** 广播快照：续连时回放给站点拿 MAC（见 ./adv-cache.js） */
  advCache: BleAdvCache,
  /** 真实数据录制器（见 ./recorder.js）——差分验证的第一步 */
  recorder: BleRecorder,
};

export default CkBle;
