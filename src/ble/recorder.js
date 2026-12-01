/**
 * 蓝牙录制器（App 内用）
 * ---------------------------------------------------------------------------
 * 用户定的第一步：**先录一段真实蓝牙数据**，让浏览器和宿主各解一遍，结果一致才动手改架构。
 * 这个模块负责「录」：把一次真实连接里发生的所有关键字节原样存下来，导出成 JSON。
 *
 * 记录什么（少一样都复现不了）：
 *   · 广播里的 manufacturerData —— 加密魔方的 MAC 就在这里，不录就没法解密
 *   · 选了哪台设备（name / deviceId）
 *   · 每个 characteristic 的 UUID
 *   · 订阅之后收到的每一条通知（原样 hex，按到达顺序）
 *   · 协议层写出去的每一条（有的魔方要握手）
 *
 * 刻意记「到达顺序」而不是时间戳：回放时要和真实链路一致，时间戳只在分析时有用。
 *
 * 用法（App 内调试）：
 *   CkApp.bluetooth.recorder.start()   // 开始录（下一次连接会被完整记录）
 *   CkApp.bluetooth.recorder.stop()    // 停止并导出 JSON
 *   CkApp.bluetooth.recorder.status()  // 看录了多少条
 */

const MAX_FRAMES = 6000;   // 一次录制上限（约几分钟的转动，够定位问题；防止撑爆内存）

const state = {
  on: false,
  device: null,
  adv: null,
  services: null,
  frames: [],
  written: [],
  truncated: false,
  startedAt: 0,
};

function hexOf(value) {
  try {
    const dv = value instanceof DataView ? value
      : value instanceof ArrayBuffer ? new DataView(value)
      : ArrayBuffer.isView(value) ? new DataView(value.buffer, value.byteOffset, value.byteLength)
      : null;
    if (!dv) return '';
    let s = '';
    for (let i = 0; i < dv.byteLength; i++) s += dv.getUint8(i).toString(16).padStart(2, '0');
    return s;
  } catch (e) {
    return '';
  }
}

/** 记录广播（MAC 在这里面） */
export function recordAdvertisement(device, adv) {
  if (!state.on) return;
  if (!state.device) state.device = { name: device.name || '', deviceId: device.deviceId || '' };
  if (state.adv) return;   // 只留第一份，和真实链路一致（连上后就不再广播）
  const cic = adv && adv.manufacturerData ? [...adv.manufacturerData.keys()][0] : undefined;
  const dv = adv && adv.manufacturerData ? adv.manufacturerData.get(cic) : null;
  if (!dv) return;
  state.adv = { cic: String(cic), hex: hexOf(dv) };
}

/** 记录设备形状（服务 / 特征） */
export function recordServices(deviceId, services) {
  if (!state.on) return;
  state.services = (services || []).map((s) => ({
    uuid: s.uuid,
    characteristics: (s.characteristics || []).map((c) => ({ uuid: c.uuid })),
  }));
}

/** 记录一条通知 */
export function recordFrame(charUuid, value) {
  if (!state.on) return;
  if (state.frames.length >= MAX_FRAMES) { state.truncated = true; return; }
  state.frames.push({ char: String(charUuid), hex: hexOf(value) });
}

/** 记录协议写出去的数据 */
export function recordWrite(charUuid, value) {
  if (!state.on) return;
  if (state.written.length >= MAX_FRAMES) return;
  state.written.push({ char: String(charUuid), hex: hexOf(value) });
}

export function isRecording() { return state.on; }

export function start() {
  state.on = true;
  state.device = null;
  state.adv = null;
  state.services = null;
  state.frames = [];
  state.written = [];
  state.truncated = false;
  state.startedAt = Date.now();
  return { ok: true, hint: '开始录制：现在去连接魔方并转动几步，然后 stop() 导出' };
}

export function status() {
  return {
    recording: state.on,
    device: state.device,
    hasAdvertisement: !!state.adv,
    services: state.services ? state.services.length : 0,
    frames: state.frames.length,
    written: state.written.length,
    truncated: state.truncated,
    seconds: state.startedAt ? Math.round((Date.now() - state.startedAt) / 1000) : 0,
  };
}

/**
 * 停止并导出。返回 JSON 对象（调用方可直接下载成文件）。
 */
export function stop() {
  state.on = false;
  const cap = {
    _comment: '真实蓝牙录制（App 内 recorder 导出）；差分验证用 scripts/ble-diff/run.mjs 跑',
    _recordedAt: new Date().toISOString(),
    _truncated: state.truncated,
    deviceName: state.device ? state.device.name : '',
    deviceId: state.device ? state.device.deviceId : '',
    adv: state.adv || null,
    services: state.services || [],
    frames: state.frames,
    written: state.written,
  };
  return cap;
}

export const BleRecorder = {
  start, stop, status, isRecording,
  recordAdvertisement, recordServices, recordFrame, recordWrite,
  /** 调试：取当前已录内容的快照（不停止录制） */
  peek() {
    return {
      deviceName: state.device ? state.device.name : '',
      adv: state.adv || null,
      services: state.services || [],
      frames: state.frames.slice(),
      written: state.written.slice(),
    };
  },
};

export default BleRecorder;
