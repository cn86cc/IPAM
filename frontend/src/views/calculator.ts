/**
 * 网络计算器的纯计算核心：无 DOM、无网络请求、无 React 状态，可独立回归测试。
 *
 * 口径说明：
 * - IPv4 一律用 0 – 2^32-1 的无符号整数表示，位运算结果统一 `>>> 0` 回到无符号域；
 * - 掩码位 /0 – /32，点分掩码必须是「连续 1 + 连续 0」；
 * - /0 – /30 按常规扣除网络号与广播；/31 按 RFC 3021 两端地址均可作点对点链路，
 *   /32 为单主机地址，两者在结果里用 note 明确说明，不做隐式扣减。
 * - 所有计算都是离线纯函数，不读取地址库、不依赖当前 VRF 地址平面，也不写任何数据。
 */
export const MAX_SPLIT_ROWS = 4096
export const MAX_SPLIT_SHOWN = 256

export interface CalcResult {
  ip: string
  prefix: number
  cidr: string
  network: string
  broadcast: string
  first: string
  last: string
  total: number
  usable: number
  mask: string
  wildcard: string
  binaryIp: string
  binaryMask: string
  hex: string
  dec: string
  ipClass: string
  addressType: string
  networkBits: number
  hostBits: number
  note: string
}

export interface MaskDetails {
  prefix: number
  mask: string
  wildcard: string
  binary: string
  hex: string
  dec: string
  total: number
  usable: number
}

export interface NumberForms {
  dotted: string
  binary: string
  hex: string
  dec: string
  from: string
}

export function parseIpv4(text: string): number | null {
  const s = String(text ?? '').trim()
  if (!s) return null
  const parts = s.split('.')
  if (parts.length !== 4) return null
  let n = 0
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null
    const v = Number(p)
    if (v > 255) return null
    n = n * 256 + v
  }
  return n >>> 0
}

export function intToIp(n: number): string {
  const v = n >>> 0
  return [v >>> 24, (v >>> 16) & 255, (v >>> 8) & 255, v & 255].join('.')
}

/** 返回掩码的 32 位无符号整数；prefix 越界返回 null。 */
export function prefixToMask(prefix: number): number | null {
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return null
  if (prefix === 0) return 0
  return (0xffffffff << (32 - prefix)) >>> 0
}

/** 点分掩码或整数掩码 → 掩码位；非连续掩码返回 null。 */
export function maskToPrefix(mask: number): number | null {
  const v = mask >>> 0
  for (let p = 0; p <= 32; p++) {
    if (prefixToMask(p) === v) return p
  }
  return null
}

/** 接受 "24" / "/24" / "255.255.255.0" / "0.0.0.0"，返回掩码位。 */
export function parseMask(text: string): number | null {
  const s = String(text ?? '').trim().replace(/^\//, '')
  if (!s) return null
  if (/^\d{1,2}$/.test(s)) {
    const p = Number(s)
    return p >= 0 && p <= 32 ? p : null
  }
  const ip = parseIpv4(s)
  return ip === null ? null : maskToPrefix(ip)
}

export function maskString(prefix: number): string {
  const m = prefixToMask(prefix)
  return m === null ? '' : intToIp(m)
}

export function wildcardString(prefix: number): string {
  const m = prefixToMask(prefix)
  return m === null ? '' : intToIp((~m) >>> 0)
}

/** 32 位二进制按 8 位一组点分展示。 */
export function ipToBinary(n: number): string {
  const v = (n >>> 0).toString(2).padStart(32, '0')
  return [v.slice(0, 8), v.slice(8, 16), v.slice(16, 24), v.slice(24)].join('.')
}

export function ipClass(ip: number): string {
  const first = (ip >>> 24) & 255
  if (first < 128) return 'A 类'
  if (first < 192) return 'B 类'
  if (first < 224) return 'C 类'
  if (first < 240) return 'D 类（组播）'
  return 'E 类（保留）'
}

export function addressType(ip: number): string {
  const v = ip >>> 0
  const inNet = (net: number, p: number) => {
    const m = prefixToMask(p) ?? 0
    return ((v & m) >>> 0) === ((net & m) >>> 0)
  }
  if (inNet(parseIpv4('10.0.0.0') ?? 0, 8)) return '私有地址（RFC1918）'
  if (inNet(parseIpv4('172.16.0.0') ?? 0, 12)) return '私有地址（RFC1918）'
  if (inNet(parseIpv4('192.168.0.0') ?? 0, 16)) return '私有地址（RFC1918）'
  if (inNet(parseIpv4('127.0.0.0') ?? 0, 8)) return '回环地址'
  if (inNet(parseIpv4('169.254.0.0') ?? 0, 16)) return '链路本地地址'
  if (inNet(parseIpv4('224.0.0.0') ?? 0, 4)) return '组播地址'
  if (inNet(parseIpv4('240.0.0.0') ?? 0, 4)) return '保留地址'
  if (v === 0) return '未指定地址'
  return '公网地址'
}

/** 解析 "IP" / "IP/24" / "IP/255.255.255.0"；失败返回 null。 */
export function parseCidr(text: string): { ip: number; prefix: number } | null {
  const s = String(text ?? '').trim()
  if (!s) return null
  const idx = s.indexOf('/')
  const ipText = idx >= 0 ? s.slice(0, idx) : s
  const ip = parseIpv4(ipText)
  if (ip === null) return null
  let prefix = 24
  if (idx >= 0) {
    const p = parseMask(s.slice(idx + 1))
    if (p === null) return null
    prefix = p
  }
  return { ip, prefix }
}

export function calcNetwork(ip: number, prefix: number): CalcResult | null {
  const mask = prefixToMask(prefix)
  if (mask === null) return null
  const v = ip >>> 0
  const network = (v & mask) >>> 0
  const wildcard = (~mask) >>> 0
  const broadcast = (network | wildcard) >>> 0
  const total = 2 ** (32 - prefix)
  const hostBits = 32 - prefix
  let first = network, last = broadcast, usable = total - 2, note = ''
  if (prefix === 31) {
    usable = 2
    note = '/31 按 RFC 3021 作点对点链路，两端地址均可使用，不扣网络号与广播'
  } else if (prefix === 32) {
    usable = 1
    note = '/32 为单主机地址，不扣网络号与广播'
  } else {
    first = (network + 1) >>> 0
    last = (broadcast - 1) >>> 0
    note = '常规网段：扣除网络号与广播地址后的可用主机范围'
  }
  return {
    ip: intToIp(v), prefix, cidr: `${intToIp(network)}/${prefix}`,
    network: intToIp(network), broadcast: intToIp(broadcast),
    first: intToIp(first), last: intToIp(last),
    total, usable, mask: intToIp(mask), wildcard: intToIp(wildcard),
    binaryIp: ipToBinary(v), binaryMask: ipToBinary(mask),
    hex: (v >>> 0).toString(16).toUpperCase().padStart(8, '0'),
    dec: String(v >>> 0), ipClass: ipClass(v), addressType: addressType(v),
    networkBits: prefix, hostBits, note,
  }
}

export function maskDetails(prefix: number): MaskDetails | null {
  const mask = prefixToMask(prefix)
  if (mask === null) return null
  const total = 2 ** (32 - prefix)
  return {
    prefix, mask: intToIp(mask), wildcard: intToIp((~mask) >>> 0),
    binary: ipToBinary(mask),
    hex: (mask >>> 0).toString(16).toUpperCase().padStart(8, '0'),
    dec: String(mask >>> 0), total,
    usable: prefix === 31 ? 2 : prefix === 32 ? 1 : Math.max(0, total - 2),
  }
}

/** 至少容纳 need 个可用主机的最大掩码位（最省地址的那一档）。 */
export function prefixForHosts(need: number): number | null {
  if (!Number.isInteger(need) || need < 1 || need > 2 ** 32) return null
  for (let p = 32; p >= 0; p--) {
    const usable = p === 31 ? 2 : p === 32 ? 1 : Math.max(0, 2 ** (32 - p) - 2)
    if (usable >= need) return p
  }
  return 0
}

/** 在 basePrefix 的网段内至少切出 need 个子网，返回目标掩码位。 */
export function prefixForSubnets(basePrefix: number, need: number): number | null {
  if (!Number.isInteger(basePrefix) || basePrefix < 0 || basePrefix > 32) return null
  if (!Number.isInteger(need) || need < 1) return null
  const bits = Math.ceil(Math.log2(need))
  const target = basePrefix + bits
  return target <= 32 ? target : null
}

/** 把 network/prefix 等分为 /target 的子网 CIDR 列表；上限 MAX_SPLIT_ROWS 条。 */
export function splitSubnets(network: number, prefix: number, target: number): string[] {
  if (target < prefix || target > 32) return []
  const mask = prefixToMask(prefix)
  if (mask === null) return []
  const base = (network & mask) >>> 0
  const count = Math.min(2 ** (target - prefix), MAX_SPLIT_ROWS)
  const step = 2 ** (32 - target)
  const out: string[] = []
  for (let i = 0; i < count; i++) out.push(`${intToIp((base + i * step) >>> 0)}/${target}`)
  return out
}

/** 自动识别点分十进制 / 32 位二进制 / 8 位十六进制 / 十进制整数，并给出四种表示。 */
export function convertNumber(text: string): NumberForms | null {
  const s = String(text ?? '').trim()
  if (!s) return null
  let v: number | null = null
  let from = ''
  const dotted = parseIpv4(s)
  if (dotted !== null) { v = dotted; from = '点分十进制' }
  if (v === null) {
    const bin = s.replace(/^0b/i, '').replace(/[.\s]/g, '')
    if (/^[01]{32}$/.test(bin)) { v = parseInt(bin, 2) >>> 0; from = '二进制' }
  }
  if (v === null) {
    const hex = s.replace(/^0x/i, '')
    if (/^[0-9a-fA-F]{1,8}$/.test(hex)) { v = parseInt(hex, 16) >>> 0; from = '十六进制' }
  }
  if (v === null && /^\d{1,10}$/.test(s)) {
    const n = Number(s)
    if (n <= 0xffffffff) { v = n >>> 0; from = '十进制整数' }
  }
  if (v === null) return null
  return {
    dotted: intToIp(v), binary: ipToBinary(v),
    hex: (v >>> 0).toString(16).toUpperCase().padStart(8, '0'),
    dec: String(v >>> 0), from,
  }
}
