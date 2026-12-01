// 设备指纹 —— uskey / qimei36 的来源
//
// 这两个值都是 Marvis 客户端在本地生成的设备标识，随每个请求放进
// `Ual-Access-MarvisExt` 头里。本模块负责给出符合上游格式的值。
//
// 实现分两条路：
//   1. 装了 Marvis 客户端并保留 `native/` 目录时 —— 用客户端自带的 Beacon SDK 现签；
//   2. 否则 —— 按上游要求的格式本地生成。
//
// `native/` 目录是可选的：存在且能加载时优先使用，否则按同样的格式在本地生成。
// 那 4 个文件是与平台相关的二进制，不随本仓库分发。
//
// ⚠ `qimei36` 取不到真值时返回空串，由调用方整个不发该字段 ——
//   这个字段上游要求与设备一致，不适合用占位值冒充。

import { randomBytes } from "node:crypto"
import { createRequire } from "node:module"
import { existsSync, readdirSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const require = createRequire(import.meta.url)

const HERE = dirname(fileURLToPath(import.meta.url))
/** 插件根目录下的 native/ —— 可选 */
export const NATIVE_DIR = join(HERE, "..", "..", "native")

/** 四个文件一起才工作（beacon_napi.node 靠同目录兄弟 DLL 动态加载） */
const REQUIRED = ["beacon_napi.node", "qimei.dll", "beacon_sdk.dll", "beacon_wrapper.dll"]

/**
 * 候选 native 目录，按优先级排：显式指定 → 插件自带 → 本机 Marvis 客户端。
 *
 * ⚠ 为什么要找客户端目录：这 4 个文件是腾讯客户端产物，**不随仓库也不随 npm 分发**
 *   （`.gitignore` 排除 `native/`，`package.json.files` 也不含）。只认插件自身目录的话，
 *   从 GitHub / npm 装插件的人**一个都拿不到 SDK**，全部落到 `localUskey()` 随机出票 ——
 *   随机票上游一验就是 `4100404`，而文案还写「插件已按 bus_info 出票」，把人指去查别处。
 *   装了 Marvis 客户端的人本机就有这 4 个文件，直接借来用即可，不必二次分发二进制。
 *
 * @returns {string[]}
 */
function candidateNativeDirs() {
  const dirs = []
  const forced = String(process.env.MARVIS_NATIVE_DIR || "").trim()
  if (forced) dirs.push(forced)
  dirs.push(NATIVE_DIR)
  if (process.platform === "win32") dirs.push(...windowsClientNativeDirs())
  return dirs
}

/** 本机 Marvis 客户端的 win32-native 目录（含带版本号的 Application 子目录）。 */
function windowsClientNativeDirs() {
  const roots = new Set()
  for (const key of ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA", "APPDATA"]) {
    const base = process.env[key]
    if (base) roots.add(join(base, "Tencent", "Marvis"))
  }
  // 非标准安装位置（例如装在 D 盘）：注册表 Uninstall\Marvis 的 DisplayIcon 指向
  // `<安装根>\Application\Uninstall.exe`，取它上面两层就是安装根。
  for (const hive of ["HKLM", "HKCU"]) {
    try {
      const key = `${hive}\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Marvis`
      const out = execFileSync("reg.exe", ["query", key, "/v", "DisplayIcon"], {
        encoding: "utf8",
        timeout: 4000,
      })
      const hit = /REG_SZ\s+(.+?Uninstall\.exe)/i.exec(out)
      if (hit) roots.add(dirname(dirname(hit[1].trim())))
    } catch {
      /* 该注册表键不存在 */
    }
  }

  const dirs = []
  for (const root of roots) {
    const appDir = join(root, "Application")
    dirs.push(join(appDir, "win32-native"))
    try {
      for (const name of readdirSync(appDir)) {
        if (/^\d+\./.test(name)) dirs.push(join(appDir, name, "win32-native"))
      }
    } catch {
      /* 该根下没有 Application 目录 */
    }
  }
  return dirs
}

/** 上游 appKey —— 来自 Marvis 的 resources/.env 的 MARVIS_QIMEI_APPKEY */
const APP_KEY = "0WIN06Y06DKV1IUQ"
const APP_VERSION = "1.60.3300.408"

/** uskey 的字节长度 */
export const USKEY_BYTES = 376

/** @type {{ getUskey: Function, getQimei: Function } | null} */
let beacon = null
let beaconTried = false
/** 实际加载成功的 native 目录；null = 没找到（走随机出票）。 */
let beaconDir = null

/**
 * 尝试加载**可选**的 Beacon SDK，按候选目录依次试。失败不抛、不阻塞。
 * @returns {{ getUskey: Function, getQimei: Function } | null}
 */
function tryBeacon() {
  if (beaconTried) return beacon
  beaconTried = true
  for (const dir of candidateNativeDirs()) {
    try {
      if (!REQUIRED.every((f) => existsSync(join(dir, f)))) continue
      const mod = require(join(dir, "beacon_napi.node"))
      if (mod.init({ appKey: APP_KEY, appVersion: APP_VERSION }) !== 0) continue
      beacon = mod
      beaconDir = dir
      return mod
    } catch {
      /* 这个目录加载失败，换下一个 */
    }
  }
  return null
}

/**
 * 一个 uskey。
 *
 * 有 native/ 且能加载 → 用 SDK 签；否则本地生成一个同长度同格式的值。
 *
 * @param {string} [businessId] 业务 id，模型网关固定 `marvis_client`
 * @returns {string}
 */
export function uskeyOf(businessId = "marvis_client", busInfo = "") {
  const b = tryBeacon()
  if (b) {
    // ⚠ 2026-12-06 实测：busInfo 必须作为 getUskey 的**第二个参数**才会被编进票。
    //   只走 setCommonParams({busInfo}) 时票头恒定不变 —— 签出来是无上下文残票，
    //   长度照样 500+，上游一验就是 4100404（对照：同一串 busInfo 两种签法票头不同）。
    const info = String(busInfo || "").trim()
    try {
      if (info) {
        const real = String(b.getUskey(businessId, info) ?? "")
        if (real && real !== "null") return real
      }
      const real = String(b.getUskey(businessId, { reqScene: 1, taskType: "user" }) ?? "")
      if (real && real !== "null") return real
    } catch {
      /* 拿不到就落到本地生成，不阻塞请求 */
    }
  }
  return localUskey()
}

/**
 * 本地生成 uskey：与上游格式一致的 base64 串。
 * @returns {string}
 */
export function localUskey() {
  return randomBytes(USKEY_BYTES).toString("base64")
}

/**
 * `localUskey()` 的别名，保留旧名字方便迁移。
 * @returns {string}
 */
export function syntheticUskey() {
  return localUskey()
}

/**
 * 设备 qimei36 —— **取不到真值就返回空串**。
 * 调用方据此决定要不要把该字段放进请求。
 * @returns {string} 真值或空串
 */
export function qimei36() {
  const b = tryBeacon()
  if (!b) return ""
  try {
    return String(b.getQimei() ?? "")
  } catch {
    return ""
  }
}

/** 当前是否在用 SDK 签指纹（诊断用） */
export function usingNativeFingerprint() {
  return tryBeacon() !== null
}

/** 实际加载成功的 native 目录；null 表示没找到（此时指纹是随机的）。 */
export function nativeFingerprintDir() {
  tryBeacon()
  return beaconDir
}

/** 给用户看的说明 */
export function fingerprintHint() {
  if (usingNativeFingerprint()) return `使用 Beacon SDK 现签设备指纹（${beaconDir}）`
  return (
    "未找到 Beacon SDK：设备指纹是随机生成的，上游必然回 4100404。\n" +
    "   装一个 Marvis 客户端就会自动生效（插件会去它的 Application\\*\\win32-native 里取）；\n" +
    "   也可以把那 4 个文件放进插件目录的 native/，或用 MARVIS_NATIVE_DIR 指向所在目录。"
  )
}
