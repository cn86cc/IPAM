/**
 * 离线子网计算器的纯计算核心：无 DOM、无网络请求、无 React 状态、无地址库读写。
 *
 * 约束（用户 2026-12-14 明确）：本页面为离线计算页面，所有子网信息与其它页面
 * 不冲突、不共用。因此这里只做 IPv4 位运算，输入完全来自页面方框，结果也只回填
 * 页面方框，不读取地址空间树 / 子网划分 / VRF 地址平面的任何数据。
 *
 * 口径：IPv4 用 0–2^32-1 无符号整数，位运算统一 `>>> 0`；
 * /0–/30 常规扣除网络号与广播，/31 按 RFC 3021 两端可用，/32 为单主机。
 */
export type Octets = [number, number, number, number]

export interface SubnetCalcResult {
  usable: number
  mask: Octets
  network: Octets
  first: Octets
  last: Octets
  broadcast: Octets
}

export function toOctets(n: number): Octets {
  const v = n >>> 0
  return [v >>> 24, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]
}

export function fromOctets(octets: number[]): number | null {
  if (octets.length !== 4 || !octets.every(o => Number.isInteger(o) && o >= 0 && o <= 255)) return null
  return ((((octets[0] * 256 + octets[1]) * 256 + octets[2]) * 256 + octets[3]) >>> 0)
}

/** 依据 4 段 IP 与掩码位计算网络参数；输入非法返回 null。 */
export function calcSubnet(octets: number[], prefix: number): SubnetCalcResult | null {
  const ip = fromOctets(octets)
  if (ip === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) return null
  const maskNum = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0
  const network = (ip & maskNum) >>> 0
  const broadcast = (network | ((~maskNum) >>> 0)) >>> 0
  const total = 2 ** (32 - prefix)
  let first: number, last: number, usable: number
  if (prefix === 31) {
    first = network; last = broadcast; usable = 2
  } else if (prefix === 32) {
    first = network; last = network; usable = 1
  } else {
    first = network + 1; last = broadcast - 1; usable = total - 2
  }
  return {
    usable, mask: toOctets(maskNum), network: toOctets(network),
    first: toOctets(first), last: toOctets(last), broadcast: toOctets(broadcast),
  }
}

/** 严格解析方框文本：只接受 0–255 的十进制整数，空串 / 小数 / 越界都返回 null。 */
export function parseBox(text: string): number | null {
  const s = String(text ?? '').trim()
  if (!/^\d{1,3}$/.test(s)) return null
  const n = Number(s)
  return n >= 0 && n <= 255 ? n : null
}

/** 严格解析掩码位方框：只接受 0–32 的十进制整数。 */
export function parsePrefix(text: string): number | null {
  const s = String(text ?? '').trim()
  if (!/^\d{1,2}$/.test(s)) return null
  const n = Number(s)
  return n >= 0 && n <= 32 ? n : null
}
