/**
 * 广播包回放（advertisement replay）
 * ---------------------------------------------------------------------------
 * 要解决的问题：GAN / QiYi / Moyu 这类加密魔方要用**硬件 MAC** 派生 AES 密钥，
 * 站点拿 MAC 的唯一自动途径是 `GiikerCube.waitForAdvs()` —— 监听蓝牙**广播包**，
 * 从 manufacturerData 里取；取不到就 `prompt()` 让用户手填（真机回执：
 * 「等了半天，然后告诉我要填 MAC」）。
 *
 * 真正的根因（比「我没扫广播」更准确）：
 *   **BLE 设备一旦建立 GATT 连接就停止广播**（控制器层面就不发了）。
 *   站点的 `waitForAdvs()` 本来是在 `gatt.connect()` **之前**调的 —— 首次连接时
 *   魔方还没连上、正在广播，所以拿得到。而跨页续连时，会话层已经先把设备连上了
 *   （`ensureLive()` 里就 `connect` 了），魔方早就停了广播，`waitForAdvs()`
 *   于是硬等 10 秒超时 → 弹 MAC 框。
 *
 * 所以正确的修法**不是**去解析各家 MAC 格式（那是把站点的活儿重写一遍、易错），
 * 而是：**首次连接时把那份 manufacturerData 原样存下来，续连时原样回放给页面**。
 * 站点要的就是那个 `manufacturerData`（Map<CIC, DataView>），它拿去做自己的解析，
 * 我们一个字都不用懂。各家魔方自动全部受益，将来加新型号也不用改这里。
 */

const STORAGE_KEY = 'ck-ble-adv-v1';
/** 缓存上限：正常用户最多几台魔方 */
const MAX_ENTRIES = 16;
/** 广播包一般就几十字节，超过这个长度肯定不是我们要的（防被塞大对象撑爆存储） */
const MAX_BYTES = 512;

/* ============================ 存储 ============================ */

function ls() {
  try { return window.localStorage; } catch (e) { return null; }
}

function loadAll() {
  const store = ls();
  if (!store) return {};
  try {
    const obj = JSON.parse(store.getItem(STORAGE_KEY) || '{}');
    return obj && typeof obj === 'object' ? obj : {};
  } catch (e) {
    return {};
  }
}

function saveAll(map) {
  const store = ls();
  if (!store) return;
  try {
    const keys = Object.keys(map);
    if (keys.length > MAX_ENTRIES) {
      keys.sort((a, b) => (map[a].at || 0) - (map[b].at || 0));
      for (const k of keys.slice(0, keys.length - MAX_ENTRIES)) delete map[k];
    }
    store.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch (e) { /* 隐私模式 / 配额：退化成仅本次会话可用，不影响正确性 */ }
}

/* ============================ 序列化 ============================ */

/** DataView → 数组（只存字节，回放时重建） */
function dvToBytes(dv) {
  try {
    const out = [];
    for (let i = 0; i < dv.byteLength && i < MAX_BYTES; i++) out.push(dv.getUint8(i));
    return out;
  } catch (e) {
    return null;
  }
}

/**
 * 广播快照的可存储形态：
 *   { mfr: { "76": [1,2,3] }, svc: { "0000fff0-...": [4,5] }, ts }
 * 只留能重建成 DataView 的东西 —— 站点 `waitForAdvs` 只用 manufacturerData，
 * serviceData 顺手留着（将来有别家要）。
 */
function snapshotAdv(adv) {
  const pick = (src) => {
    const out = {};
    if (!src) return out;
    let entries;
    try { entries = src instanceof Map ? [...src.entries()] : Object.entries(src); } catch (e) { return out; }
    for (const [k, v] of entries) {
      const bytes = dvToBytes(v);
      if (bytes && bytes.length) out[String(k)] = bytes;
    }
    return out;
  };
  const mfr = pick(adv && adv.manufacturerData);
  const svc = pick(adv && adv.serviceData);
  if (!Object.keys(mfr).length && !Object.keys(svc).length) return null;
  return { mfr, svc, ts: Date.now() };
}

/* ============================ 对外 ============================ */

/**
 * 记下某台设备最近一次的广播快照。
 * 调用时机：**收到 advertisementreceived 时**（此时一定有真数据）。
 * @param {string} deviceId
 * @param {{manufacturerData?: Map|object, serviceData?: Map|object}} adv
 */
export function rememberAdvertisement(deviceId, adv) {
  if (!deviceId) return false;
  const snap = snapshotAdv(adv);
  if (!snap) return false;
  const map = loadAll();
  map[deviceId] = snap;
  saveAll(map);
  return true;
}

/**
 * 取回某台设备的广播快照，重建成 DataView 形态。
 * 没有记录就返回 null（调用方应退回「老实扫广播」）。
 * @returns {null | {manufacturerData: Map<number, DataView>, serviceData: Map<string, DataView>}}
 */
export function replayAdvertisement(deviceId) {
  if (!deviceId) return null;
  const rec = loadAll()[deviceId];
  if (!rec) return null;

  const toMap = (obj, keyFn) => {
    const out = new Map();
    for (const [k, bytes] of Object.entries(obj || {})) {
      if (!Array.isArray(bytes) || !bytes.length) continue;
      try {
        const buf = new Uint8Array(bytes.map((b) => b & 0xff));
        out.set(keyFn(k), new DataView(buf.buffer));
      } catch (e) { /* 跳过坏条目 */ }
    }
    return out;
  };

  const manufacturerData = toMap(rec.mfr, (k) => Number(k));
  const serviceData = toMap(rec.svc, (k) => String(k));
  if (!manufacturerData.size && !serviceData.size) return null;
  return { manufacturerData, serviceData };
}

export function forgetAdvertisement(deviceId) {
  if (!deviceId) return;
  const map = loadAll();
  if (!(deviceId in map)) return;
  delete map[deviceId];
  saveAll(map);
}

export const BleAdvCache = {
  STORAGE_KEY,
  rememberAdvertisement,
  replayAdvertisement,
  forgetAdvertisement,
  /** 有没有这台设备的广播快照（决定续连时能否免扫广播） */
  has(deviceId) { return !!(deviceId && loadAll()[deviceId]); },
  /** 调试用 */
  dump() { return loadAll(); },
};

export default BleAdvCache;
