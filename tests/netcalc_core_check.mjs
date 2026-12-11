/**
 * 网络计算器纯函数核心的真实执行回归夹具（不依赖浏览器 / 后端 / 数据库）。
 *
 * 用法：node --experimental-strip-types tests/netcalc_core_check.mjs
 * 输出：单行 JSON {"passed":N,"failed":[...]}，由 tests/test_network_calculator.py 断言。
 * Node 22 的 --experimental-strip-types 可直接 import .ts，因此无需构建产物。
 */
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const mod = await import(pathToFileURL(resolve(root, 'frontend/src/views/calculator.ts')).href)
const {
  MAX_SPLIT_ROWS, MAX_SPLIT_SHOWN,
  parseIpv4, intToIp, prefixToMask, maskToPrefix, parseMask, maskString, wildcardString,
  ipToBinary, ipClass, addressType, parseCidr, calcNetwork, maskDetails,
  prefixForHosts, prefixForSubnets, splitSubnets, convertNumber,
} = mod

let passed = 0
const failed = []
function eq(actual, expected, label) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected)
  if (a === e) passed++
  else failed.push(`${label}: 期望 ${e}, 实际 ${a}`)
}
function ok(cond, label) { eq(!!cond, true, label) }

// ---------------- 基础解析与互转 ----------------
eq(parseIpv4('0.0.0.0'), 0, 'parseIpv4 0.0.0.0')
eq(parseIpv4('255.255.255.255'), 4294967295, 'parseIpv4 255.255.255.255')
eq(parseIpv4('192.168.10.37'), 3232238117, 'parseIpv4 192.168.10.37')
eq(parseIpv4('256.1.1.1'), null, 'parseIpv4 越界段')
eq(parseIpv4('1.2.3'), null, 'parseIpv4 段数不足')
eq(parseIpv4('1.2.3.4.5'), null, 'parseIpv4 段数过多')
eq(parseIpv4('1.2.a.4'), null, 'parseIpv4 非数字')
eq(parseIpv4(''), null, 'parseIpv4 空串')
eq(intToIp(3232238117), '192.168.10.37', 'intToIp 逆运算')
eq(intToIp(-1), '255.255.255.255', 'intToIp 负数回到无符号域')

eq(prefixToMask(0), 0, 'prefixToMask /0')
eq(prefixToMask(24), 4294967040, 'prefixToMask /24')
eq(prefixToMask(32), 4294967295, 'prefixToMask /32')
eq(prefixToMask(33), null, 'prefixToMask 越界')
eq(prefixToMask(-1), null, 'prefixToMask 负前缀')
eq(prefixToMask(24.5), null, 'prefixToMask 非整数')
eq(maskToPrefix(prefixToMask(26)), 26, 'maskToPrefix /26')
eq(maskToPrefix(0), 0, 'maskToPrefix /0')
eq(maskToPrefix(0xff00ff00), null, 'maskToPrefix 非连续掩码')
eq(parseMask('/26'), 26, 'parseMask /26')
eq(parseMask('24'), 24, 'parseMask 24')
eq(parseMask('255.255.255.192'), 26, 'parseMask 点分掩码')
eq(parseMask('0.0.0.0'), 0, 'parseMask 0.0.0.0')
eq(parseMask('33'), null, 'parseMask 越界位')
eq(parseMask('255.0.255.0'), null, 'parseMask 非连续点分掩码')
eq(parseMask('abc'), null, 'parseMask 垃圾输入')
eq(maskString(26), '255.255.255.192', 'maskString /26')
eq(maskString(0), '0.0.0.0', 'maskString /0')
eq(wildcardString(26), '0.0.0.63', 'wildcardString /26')
eq(wildcardString(0), '255.255.255.255', 'wildcardString /0')
eq(ipToBinary(3232238117), '11000000.10101000.00001010.00100101', 'ipToBinary')
eq(ipToBinary(0), '00000000.00000000.00000000.00000000', 'ipToBinary 0')

// ---------------- 地址类别与类型 ----------------
eq(ipClass(parseIpv4('10.0.0.1')), 'A 类', 'ipClass A')
eq(ipClass(parseIpv4('172.16.0.1')), 'B 类', 'ipClass B')
eq(ipClass(parseIpv4('192.168.1.1')), 'C 类', 'ipClass C')
eq(ipClass(parseIpv4('224.0.0.1')), 'D 类（组播）', 'ipClass D')
eq(ipClass(parseIpv4('250.1.1.1')), 'E 类（保留）', 'ipClass E')
eq(addressType(parseIpv4('10.1.2.3')), '私有地址（RFC1918）', 'addressType 10/8')
eq(addressType(parseIpv4('172.16.5.6')), '私有地址（RFC1918）', 'addressType 172.16/12')
eq(addressType(parseIpv4('172.32.5.6')), '公网地址', 'addressType 172.32 非私有')
eq(addressType(parseIpv4('192.168.1.1')), '私有地址（RFC1918）', 'addressType 192.168/16')
eq(addressType(parseIpv4('127.0.0.1')), '回环地址', 'addressType 回环')
eq(addressType(parseIpv4('169.254.1.1')), '链路本地地址', 'addressType 链路本地')
eq(addressType(parseIpv4('224.0.0.1')), '组播地址', 'addressType 组播')
eq(addressType(parseIpv4('8.8.8.8')), '公网地址', 'addressType 公网')
eq(addressType(0), '未指定地址', 'addressType 0.0.0.0')

// ---------------- CIDR 解析 ----------------
eq(parseCidr('192.168.10.37/26'), { ip: 3232238117, prefix: 26 }, 'parseCidr CIDR')
eq(parseCidr('192.168.10.37/255.255.255.192'), { ip: 3232238117, prefix: 26 }, 'parseCidr 点分掩码')
eq(parseCidr('10.0.0.1'), { ip: 167772161, prefix: 24 }, 'parseCidr 默认 /24')
eq(parseCidr('10.0.0.1/33'), null, 'parseCidr 越界掩码位')
eq(parseCidr('abc/24'), null, 'parseCidr 非法 IP')
eq(parseCidr(''), null, 'parseCidr 空串')

// ---------------- 核心计算 ----------------
const r26 = calcNetwork(...Object.values(parseCidr('192.168.10.37/26')))
eq(r26.cidr, '192.168.10.0/26', 'calcNetwork /26 cidr')
eq(r26.network, '192.168.10.0', 'calcNetwork /26 network')
eq(r26.broadcast, '192.168.10.63', 'calcNetwork /26 broadcast')
eq(r26.first, '192.168.10.1', 'calcNetwork /26 first')
eq(r26.last, '192.168.10.62', 'calcNetwork /26 last')
eq(r26.total, 64, 'calcNetwork /26 total')
eq(r26.usable, 62, 'calcNetwork /26 usable')
eq(r26.mask, '255.255.255.192', 'calcNetwork /26 mask')
eq(r26.wildcard, '0.0.0.63', 'calcNetwork /26 wildcard')
eq(r26.binaryIp, '11000000.10101000.00001010.00100101', 'calcNetwork /26 binaryIp')
eq(r26.binaryMask, '11111111.11111111.11111111.11000000', 'calcNetwork /26 binaryMask')
eq(r26.hex, 'C0A80A25', 'calcNetwork /26 hex')
eq(r26.dec, '3232238117', 'calcNetwork /26 dec')
eq(r26.networkBits, 26, 'calcNetwork /26 networkBits')
eq(r26.hostBits, 6, 'calcNetwork /26 hostBits')
eq(r26.ipClass, 'C 类', 'calcNetwork /26 ipClass')
eq(r26.addressType, '私有地址（RFC1918）', 'calcNetwork /26 addressType')
ok(r26.note.includes('扣除网络号与广播'), 'calcNetwork /26 note')

const r8 = calcNetwork(parseIpv4('10.1.2.3'), 8)
eq(r8.cidr, '10.0.0.0/8', 'calcNetwork /8 cidr')
eq(r8.broadcast, '10.255.255.255', 'calcNetwork /8 broadcast')
eq(r8.total, 16777216, 'calcNetwork /8 total')
eq(r8.usable, 16777214, 'calcNetwork /8 usable')

const r31 = calcNetwork(parseIpv4('192.0.2.0'), 31)
eq(r31.first, '192.0.2.0', 'calcNetwork /31 first 不扣网络号')
eq(r31.last, '192.0.2.1', 'calcNetwork /31 last 不扣广播')
eq(r31.usable, 2, 'calcNetwork /31 usable')
ok(r31.note.includes('RFC 3021'), 'calcNetwork /31 note RFC3021')

const r32 = calcNetwork(parseIpv4('192.0.2.7'), 32)
eq(r32.cidr, '192.0.2.7/32', 'calcNetwork /32 cidr')
eq(r32.first, '192.0.2.7', 'calcNetwork /32 first')
eq(r32.last, '192.0.2.7', 'calcNetwork /32 last')
eq(r32.usable, 1, 'calcNetwork /32 usable')
ok(r32.note.includes('单主机'), 'calcNetwork /32 note')

const r0 = calcNetwork(0, 0)
eq(r0.cidr, '0.0.0.0/0', 'calcNetwork /0 cidr')
eq(r0.broadcast, '255.255.255.255', 'calcNetwork /0 broadcast')
eq(r0.total, 4294967296, 'calcNetwork /0 total')
eq(r0.usable, 4294967294, 'calcNetwork /0 usable')
eq(calcNetwork(0, 33), null, 'calcNetwork 越界前缀')

// ---------------- 掩码明细 / 反算 ----------------
const m26 = maskDetails(26)
eq(m26.prefix, 26, 'maskDetails prefix')
eq(m26.mask, '255.255.255.192', 'maskDetails mask')
eq(m26.wildcard, '0.0.0.63', 'maskDetails wildcard')
eq(m26.binary, '11111111.11111111.11111111.11000000', 'maskDetails binary')
eq(m26.hex, 'FFFFFFC0', 'maskDetails hex')
eq(m26.total, 64, 'maskDetails total')
eq(m26.usable, 62, 'maskDetails usable')
eq(maskDetails(31).usable, 2, 'maskDetails /31')
eq(maskDetails(32).usable, 1, 'maskDetails /32')
eq(maskDetails(33), null, 'maskDetails 越界')

eq(prefixForHosts(1), 32, 'prefixForHosts 1')
eq(prefixForHosts(2), 31, 'prefixForHosts 2')
eq(prefixForHosts(254), 24, 'prefixForHosts 254')
eq(prefixForHosts(255), 23, 'prefixForHosts 255')
eq(prefixForHosts(500), 23, 'prefixForHosts 500')
eq(prefixForHosts(510), 23, 'prefixForHosts 510')
eq(prefixForHosts(511), 22, 'prefixForHosts 511')
eq(prefixForHosts(0), null, 'prefixForHosts 0')
eq(prefixForHosts(1.5), null, 'prefixForHosts 非整数')
eq(prefixForHosts(2 ** 32 + 1), null, 'prefixForHosts 超上限')

eq(prefixForSubnets(24, 1), 24, 'prefixForSubnets /24 需 1')
eq(prefixForSubnets(24, 4), 26, 'prefixForSubnets /24 需 4')
eq(prefixForSubnets(24, 5), 27, 'prefixForSubnets /24 需 5')
eq(prefixForSubnets(30, 4), 32, 'prefixForSubnets /30 需 4')
eq(prefixForSubnets(31, 4), null, 'prefixForSubnets 超出 /32')
eq(prefixForSubnets(24, 0), null, 'prefixForSubnets 0')
eq(prefixForSubnets(33, 4), null, 'prefixForSubnets 非法父掩码')

// ---------------- 等分子网 ----------------
const s28 = splitSubnets(parseIpv4('192.168.10.0'), 26, 28)
eq(s28, ['192.168.10.0/28', '192.168.10.16/28', '192.168.10.32/28', '192.168.10.48/28'], 'splitSubnets /26 -> /28')
eq(splitSubnets(parseIpv4('192.168.10.0'), 26, 26), ['192.168.10.0/26'], 'splitSubnets 同掩码')
eq(splitSubnets(parseIpv4('192.168.10.0'), 26, 25), [], 'splitSubnets 目标更宽')
eq(splitSubnets(0, 0, 24).length, MAX_SPLIT_ROWS, 'splitSubnets 上限截断')
eq(splitSubnets(0, 0, 24)[0], '0.0.0.0/24', 'splitSubnets 上限首行')
eq(splitSubnets(0, 0, 24)[MAX_SPLIT_ROWS - 1], '0.15.255.0/24', 'splitSubnets 上限末行')
ok(MAX_SPLIT_SHOWN < MAX_SPLIT_ROWS, '表格显示上限小于计算上限')

// ---------------- 进制转换 ----------------
const c1 = convertNumber('192.168.10.37')
eq(c1.from, '点分十进制', 'convertNumber 识别点分十进制')
eq(c1.dotted, '192.168.10.37', 'convertNumber dotted')
eq(c1.hex, 'C0A80A25', 'convertNumber hex')
eq(c1.dec, '3232238117', 'convertNumber dec')
eq(c1.binary, '11000000.10101000.00001010.00100101', 'convertNumber binary')
eq(convertNumber('C0A80A25').dotted, '192.168.10.37', 'convertNumber 十六进制')
eq(convertNumber('0xC0A80A25').from, '十六进制', 'convertNumber 0x 前缀')
eq(convertNumber('3232238117').dotted, '192.168.10.37', 'convertNumber 十进制整数')
eq(convertNumber('3232238117').from, '十进制整数', 'convertNumber 识别十进制整数')
eq(convertNumber('11000000.10101000.00001010.00100101').dotted, '192.168.10.37', 'convertNumber 二进制')
eq(convertNumber('11000000.10101000.00001010.00100101').from, '二进制', 'convertNumber 识别二进制')
eq(convertNumber('4294967296'), null, 'convertNumber 超 32 位')
eq(convertNumber('xyz'), null, 'convertNumber 垃圾输入')
eq(convertNumber(''), null, 'convertNumber 空串')

console.log(JSON.stringify({ passed, failed }))
if (failed.length) process.exit(1)
