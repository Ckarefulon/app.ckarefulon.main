/**
 * 差分验证的公共运行时（Node 与 QuickJS 共用同一份代码）
 * ---------------------------------------------------------------------------
 * 用户定的第一步：**同一段真实蓝牙数据，两个引擎各解一遍，结果必须一模一样。**
 *   ① 浏览器引擎（Node/V8）—— 现在线上跑的那条路
 *   ② QuickJS —— 计划中的原生宿主
 *
 * 做法：不碰真蓝牙。把录制的字节按顺序喂给协议层，收集它每一步产出的
 * 「面位 + 最近转动」，逐步比对。两端输入完全相同，差异只可能来自引擎或宿主胶水。
 *
 * 只依赖最基础的 JS（无 import、无 Node API），QuickJS 也能直接跑。
 */

/* ============================ 字节工具 ============================ */

function hexToBytes(hex) {
  var clean = String(hex || '').replace(/[^0-9a-fA-F]/g, '');
  var out = new Uint8Array(clean.length >> 1);
  for (var i = 0; i < out.length; i++) out[i] = parseInt(clean.substr(i * 2, 2), 16);
  return out;
}

function bytesToHex(bytes) {
  var s = '';
  for (var i = 0; i < bytes.length; i++) s += (bytes[i] & 0xff).toString(16).padStart(2, '0');
  return s;
}

function dvToBytes(v) {
  if (!v) return new Uint8Array(0);
  if (v instanceof DataView) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  if (Array.isArray(v)) return new Uint8Array(v);
  return new Uint8Array(0);
}

function normUuid(u) {
  return String(u || '').toLowerCase()
    .replace(/^0000/, '')
    .replace(/-0000-1000-8000-00805f9b34fb$/, '');
}

function sameUuid(a, b) { return normUuid(a) === normUuid(b); }

/* ============================ 假设备 ============================ */

/**
 * @param {object} cap 录制内容
 *   {
 *     deviceName: 'GAN-1234',
 *     services: [{ uuid, characteristics: [{ uuid }] }],
 *     adv: { cic: '0b01', hex: '...' },      // 广播里的厂商数据（MAC 就在里面）
 *     frames: [{ char: '...', hex: '...' }]  // 按到达顺序
 *   }
 */
function createMockDevice(cap) {
  var listeners = {};      // charUuid(norm) -> [fn]
  var advListeners = [];   // advertisementreceived
  var disconnListeners = [];
  var written = [];
  var connected = false;
  var allChars = [];

  function mkChar(spec) {
    var uuid = spec.uuid;
    var ch = {
      uuid: uuid,
      value: new DataView(new ArrayBuffer(0)),
      properties: { read: true, write: true, writeWithoutResponse: true, notify: true, indicate: false },
      readValue: function () {
        var f = null;
        for (var i = 0; i < (cap.frames || []).length; i++) {
          if (sameUuid(cap.frames[i].char, uuid)) { f = cap.frames[i]; break; }
        }
        var bytes = f ? hexToBytes(f.hex) : new Uint8Array(20);
        ch.value = new DataView(bytes.buffer);
        return Promise.resolve(ch.value);
      },
      writeValue: function (buf) {
        var bytes = dvToBytes(buf);
        written.push({ char: normUuid(uuid), hex: bytesToHex(bytes) });
        return Promise.resolve();
      },
      writeValueWithResponse: function (buf) { return ch.writeValue(buf); },
      writeValueWithoutResponse: function (buf) { return ch.writeValue(buf); },
      startNotifications: function () { return Promise.resolve(ch); },
      stopNotifications: function () { return Promise.resolve(ch); },
      addEventListener: function (type, fn) {
        if (type !== 'characteristicvaluechanged') return;
        var k = normUuid(uuid);
        (listeners[k] = listeners[k] || []).push(fn);
      },
      removeEventListener: function (type, fn) {
        if (type !== 'characteristicvaluechanged') return;
        var arr = listeners[normUuid(uuid)];
        if (!arr) return;
        var i = arr.indexOf(fn);
        if (i >= 0) arr.splice(i, 1);
      },
    };
    allChars.push(ch);
    return ch;
  }

  var services = (cap.services || []).map(function (s) {
    var chars = (s.characteristics || []).map(mkChar);
    return {
      uuid: s.uuid,
      isPrimary: true,
      getCharacteristics: function () { return Promise.resolve(chars); },
      getCharacteristic: function (uuid) {
        for (var i = 0; i < chars.length; i++) if (sameUuid(chars[i].uuid, uuid)) return Promise.resolve(chars[i]);
        return Promise.reject(Object.assign(new Error('No characteristic ' + uuid), { name: 'NotFoundError' }));
      },
    };
  });

  var gatt = {
    device: null,
    connect: function () { connected = true; return Promise.resolve(gatt); },
    disconnect: function () {
      connected = false;
      disconnListeners.forEach(function (fn) { try { fn({ type: 'gattserverdisconnected' }); } catch (e) {} });
    },
    getPrimaryServices: function () { return Promise.resolve(services); },
    getPrimaryService: function (uuid) {
      for (var i = 0; i < services.length; i++) if (sameUuid(services[i].uuid, uuid)) return Promise.resolve(services[i]);
      return Promise.reject(Object.assign(new Error('No service ' + uuid), { name: 'NotFoundError' }));
    },
  };
  Object.defineProperty(gatt, 'connected', { get: function () { return connected; } });

  var device = {
    id: 'MOCK:AA:BB:CC:DD:EE:FF',
    deviceId: 'MOCK:AA:BB:CC:DD:EE:FF',
    name: cap.deviceName || 'MOCK-CUBE',
    localName: cap.deviceName || 'MOCK-CUBE',
    uuids: (cap.services || []).map(function (s) { return s.uuid; }),
    gatt: gatt,
    addEventListener: function (type, fn) {
      if (type === 'gattserverdisconnected') disconnListeners.push(fn);
      else if (type === 'advertisementreceived') advListeners.push(fn);
    },
    removeEventListener: function (type, fn) {
      var arr = type === 'gattserverdisconnected' ? disconnListeners : advListeners;
      var i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    },
    /** 模拟 watchAdvertisements：立刻回放录制里的广播（真实设备连上后就不再广播） */
    watchAdvertisements: function () {
      var adv = cap.adv;
      if (!adv) return Promise.resolve();
      var mfr = new Map();
      mfr.set(Number(adv.cic), new DataView(hexToBytes(adv.hex).buffer));
      var ev = {
        type: 'advertisementreceived',
        device: device,
        name: device.name,
        manufacturerData: mfr,
        serviceData: new Map(),
        uuids: device.uuids,
      };
      var self = this;
      Promise.resolve().then(function () {
        advListeners.slice().forEach(function (fn) { try { fn(ev); } catch (e) {} });
      });
      return Promise.resolve();
    },
    /** 把录制的帧按顺序吐出 */
    pump: function () {
      var frames = cap.frames || [];
      var p = Promise.resolve();
      frames.forEach(function (f) {
        p = p.then(function () {
          var k = normUuid(f.char);
          var arr = listeners[k] || [];
          if (!arr.length) return null;
          var dv = new DataView(hexToBytes(f.hex).buffer);
          for (var i = 0; i < allChars.length; i++) {
            if (sameUuid(allChars[i].uuid, f.char)) allChars[i].value = dv;
          }
          var ev = { type: 'characteristicvaluechanged', target: { value: dv } };
          arr.slice().forEach(function (fn) { try { fn(ev); } catch (e) {} });
          return Promise.resolve();
        });
      });
      return p;
    },
  };
  gatt.device = device;

  return { device: device, pump: device.pump, written: written };
}

/* ============================ 跑一遍 ============================ */

/**
 * 把录制喂给协议层，返回逐步 trace。
 * @param {object} GiikerCube 协议入口（站点 bluetooth.js 暴露的那个）
 * @param {object} cap 录制内容
 * @returns {Promise<{trace: Array, written: Array}>}
 */
function runTrace(GiikerCube, cap) {
  var trace = [];
  var mock = createMockDevice(cap);

  // 协议层 init() 会走 window.navigator.bluetooth.requestDevice；直接给它 mock
  var root = typeof globalThis !== 'undefined' ? globalThis : this;
  root.navigator = root.navigator || {};
  root.navigator.bluetooth = root.navigator.bluetooth || {};
  root.navigator.bluetooth.requestDevice = function () { return Promise.resolve(mock.device); };

  // 协议每次回调都把「面位 + 最近转动」记下来 —— 这是要比对的东西
  GiikerCube.setCallback(function (facelet, moves) {
    trace.push({
      seq: trace.length,
      facelet: String(facelet || ''),
      moves: (moves || []).map(String),
    });
  });
  GiikerCube.setEventCallback(function () {});
  GiikerCube.setGyroCallback(function () {});

  return Promise.resolve()
    .then(function () { return GiikerCube.init(); })
    .then(function () { return mock.pump(); })
    .then(function () {
      return { trace: trace, written: mock.written };
    });
}

var BleDiffKit = { hexToBytes: hexToBytes, bytesToHex: bytesToHex, createMockDevice: createMockDevice, runTrace: runTrace, sameUuid: sameUuid };

if (typeof module !== 'undefined' && module.exports) module.exports = BleDiffKit;
if (typeof globalThis !== 'undefined') globalThis.BleDiffKit = BleDiffKit;