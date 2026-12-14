import { useState } from 'react'
import { Card, Icon } from '../components/ui'
import { calcSubnet, parseBox, parsePrefix, parseCount, maskOctets, prefixCounts, prefixForHosts } from './subnetCalc'

/**
 * 网络计算器：离线计算页面。
 *
 * 约束（用户 2026-12-14）：本页面为离线计算页面，所有子网信息与其它页面不冲突、
 * 不共用。因此计算全部走 ./subnetCalc.ts 的本地纯函数，输入与结果只在本页方框之间
 * 流转；不请求后端、不读写地址库、不依赖 VRF 地址平面，也不与其它页面共享状态。
 *
 * 第一个模块「私有地址类别」保留；红框内的功能模块区等分为两列：
 * 左列是「网络和IP地址计算器」，右列上下两个模块是
 * 「通过主机数量计算掩码地址转换器」与「掩码转换到网络可用地址的数量」。
 * 所有方框（含结果方框）都是可自由输入的 input，三个模块状态各自独立。
 */
type Box4 = [string, string, string, string]

interface Results {
  usable: string
  mask: Box4
  network: Box4
  first: Box4
  last: Box4
  broadcast: Box4
}

const EMPTY: Results = {
  usable: '', mask: ['', '', '', ''], network: ['', '', '', ''],
  first: ['', '', '', ''], last: ['', '', '', ''], broadcast: ['', '', '', ''],
}
const INITIAL: Results = {
  usable: '254', mask: ['255', '255', '255', '0'], network: ['10', '0', '0', '0'],
  first: ['10', '0', '0', '1'], last: ['10', '0', '0', '254'], broadcast: ['10', '0', '0', '255'],
}
type ResultKey = keyof Omit<Results, 'usable'>

const RESULT_ROWS: { key: keyof Results; label: string; count: 1 | 4 }[] = [
  { key: 'usable', label: '可用IP', count: 1 },
  { key: 'mask', label: '掩码', count: 4 },
  { key: 'network', label: '网络', count: 4 },
  { key: 'first', label: '第一可用', count: 4 },
  { key: 'last', label: '最后可用', count: 4 },
  { key: 'broadcast', label: '广播', count: 4 },
]

interface PrivateClass { key: string; label: string; ip: Box4; prefix: string }

/** A/B/C 类私有网段：页面内置的独立静态数据，与其它页面不冲突、不共用。 */
const PRIVATE_CLASSES: PrivateClass[] = [
  { key: 'A', label: 'A 类', ip: ['10', '0', '0', '0'], prefix: '8' },
  { key: 'B', label: 'B 类', ip: ['172', '16', '0', '0'], prefix: '12' },
  { key: 'C', label: 'C 类', ip: ['192', '168', '0', '0'], prefix: '16' },
]

/** 左列模块：网络和IP地址计算器（参考页复刻）。 */
function IpCalcModule() {
  const [ip, setIp] = useState<Box4>(['10', '0', '0', '5'])
  const [prefix, setPrefix] = useState('24')
  const [results, setResults] = useState<Results>(INITIAL)
  const [selected, setSelected] = useState('')
  const [err, setErr] = useState('')

  function setIpBox(i: number, value: string) {
    setIp(prev => { const next = [...prev] as Box4; next[i] = value; return next })
  }
  function setResultBox(field: ResultKey, i: number, value: string) {
    setResults(prev => {
      const next = [...prev[field]] as Box4
      next[i] = value
      return { ...prev, [field]: next }
    })
  }

  /** 按给定的 IP 与掩码位在浏览器本地计算并回填全部结果方框。 */
  function applyValues(nextIp: Box4, nextPrefix: string) {
    const octets = nextIp.map(parseBox)
    const p = parsePrefix(nextPrefix)
    if (octets.some(x => x === null) || p === null) {
      setErr('请输入合法的 IPv4 地址（4 段 0–255）与掩码位（0–32）')
      return
    }
    const r = calcSubnet(octets as number[], p)
    if (!r) { setErr('输入不合法，无法计算'); return }
    setErr('')
    const s = (o: number[]) => o.map(String) as Box4
    setResults({
      usable: String(r.usable), mask: s(r.mask), network: s(r.network),
      first: s(r.first), last: s(r.last), broadcast: s(r.broadcast),
    })
  }

  function calculate() { applyValues(ip, prefix) }

  /** 点击类别按钮：填入该类别内置的 IP 与掩码位，并立即回填对应的结果信息。 */
  function chooseClass(c: PrivateClass) {
    setIp(c.ip)
    setPrefix(c.prefix)
    setSelected(c.key)
    applyValues(c.ip, c.prefix)
  }

  function clearAll() {
    setIp(['', '', '', ''])
    setPrefix('')
    setResults(EMPTY)
    setSelected('')
    setErr('')
  }

  return (
    <div className="calc2-card">
      <div className="calc2-title">
        <span className="calc2-title-text">网络和IP地址计算器</span>
        <div className="calc2-opts">
          {PRIVATE_CLASSES.map(c => (
            <button key={c.key} className={`calc2-opt${selected === c.key ? ' active' : ''}`}
              aria-label={`${c.label}私有子网`} onClick={() => chooseClass(c)}>{c.label}</button>
          ))}
        </div>
      </div>

      <div className="calc2-inputs">
        <div className="calc2-line">
          <span className="calc2-label">输入IP</span>
          {ip.map((v, i) => (
            <input key={`ip${i}`} className="calc2-box" value={v} aria-label={`输入IP 第 ${i + 1} 段`}
              onChange={e => { setIpBox(i, e.target.value); setSelected('') }} />
          ))}
          <span className="calc2-label calc2-label-auto">掩码位</span>
          <input className="calc2-box" value={prefix} aria-label="掩码位"
            onChange={e => { setPrefix(e.target.value); setSelected('') }} />
          <button className="calc2-btn primary" onClick={calculate}>计算</button>
          <button className="calc2-btn" onClick={clearAll}>清空</button>
        </div>
        {err && <div className="pf-line bad calc2-err"><Icon name="alert" size={12} />{err}</div>}
      </div>

      <div className="calc2-results">
        {RESULT_ROWS.map(row => (
          <div className="calc2-line" key={row.key}>
            <span className="calc2-label">{row.label}</span>
            {Array.from({ length: row.count }, (_, i) => (
              <input key={i} className="calc2-box"
                aria-label={`${row.label}${row.count === 4 ? ` 第 ${i + 1} 段` : ''}`}
                value={row.count === 1 ? results.usable : results[row.key as ResultKey][i]}
                onChange={e => row.count === 1
                  ? setResults(prev => ({ ...prev, usable: e.target.value }))
                  : setResultBox(row.key as ResultKey, i, e.target.value)} />
            ))}
          </div>
        ))}
      </div>

      <div className="calc2-notes">
        <p>显示网络，广播，第一次和最后一个给定的网络地址</p>
        <p>在网络掩码“位格式”也被称为CIDR格式（CIDR=无类别域间路由选择）。</p>
      </div>
    </div>
  )
}

interface HostCountResults { prefix: string; mask: Box4; usable: string }

const HOST_EMPTY: HostCountResults = { prefix: '', mask: ['', '', '', ''], usable: '' }
const HOST_INITIAL: HostCountResults = {
  prefix: '29', mask: ['255', '255', '255', '248'], usable: '6',
}

/** 右列上模块：通过主机数量计算掩码地址转换器。 */
function HostCountModule() {
  const [need, setNeed] = useState('5')
  const [results, setResults] = useState<HostCountResults>(HOST_INITIAL)
  const [err, setErr] = useState('')

  function calculate() {
    const n = parseCount(need)
    if (n === null) { setErr('需要数量须为 1–4294967294 的整数'); return }
    const p = prefixForHosts(n)
    const m = p === null ? null : maskOctets(p)
    const c = p === null ? null : prefixCounts(p)
    if (p === null || !m || !c) { setErr('输入不合法，无法计算'); return }
    setErr('')
    setResults({ prefix: String(p), mask: m.map(String) as Box4, usable: String(c.usable) })
  }
  function clearAll() { setNeed(''); setResults(HOST_EMPTY); setErr('') }
  function setMaskBox(i: number, value: string) {
    setResults(prev => { const next = [...prev.mask] as Box4; next[i] = value; return { ...prev, mask: next } })
  }

  return (
    <div className="calcm-card">
      <div className="calcm-title">通过主机数量计算掩码地址转换器</div>
      <div className="calcm-inputs">
        <div className="calcm-line">
          <span className="calcm-label">需要数量</span>
          <input className="calcm-box" aria-label="需要数量" value={need}
            onChange={e => setNeed(e.target.value)} />
          <button className="calcm-btn primary" onClick={calculate}>计算</button>
          <button className="calcm-btn" onClick={clearAll}>清空</button>
        </div>
        {err && <div className="pf-line bad calcm-err"><Icon name="alert" size={12} />{err}</div>}
      </div>
      <div className="calcm-results">
        <div className="calcm-line">
          <span className="calcm-label">掩码</span>
          <input className="calcm-box" aria-label="掩码位结果" value={results.prefix}
            onChange={e => setResults(prev => ({ ...prev, prefix: e.target.value }))} />
          <span className="calcm-note">dotted dec. 掩码</span>
          {results.mask.map((v, i) => (
            <input key={i} className="calcm-box" aria-label={`dotted dec 掩码 第 ${i + 1} 段`}
              value={v} onChange={e => setMaskBox(i, e.target.value)} />
          ))}
        </div>
        <div className="calcm-line">
          <span className="calcm-label">可用数量</span>
          <input className="calcm-box calcm-wide" aria-label="可用数量" value={results.usable}
            onChange={e => setResults(prev => ({ ...prev, usable: e.target.value }))} />
        </div>
      </div>
    </div>
  )
}

interface MaskCountResults { usable: string; total: string; mask: Box4 }

const MASK_EMPTY: MaskCountResults = { usable: '', total: '', mask: ['', '', '', ''] }
const MASK_INITIAL: MaskCountResults = {
  usable: '30', total: '32', mask: ['255', '255', '255', '224'],
}

/** 右列下模块：掩码转换到网络可用地址的数量。 */
function MaskCountModule() {
  const [prefix, setPrefix] = useState('27')
  const [results, setResults] = useState<MaskCountResults>(MASK_INITIAL)
  const [err, setErr] = useState('')

  function calculate() {
    const p = parsePrefix(prefix)
    if (p === null) { setErr('掩码位须为 0–32 的整数'); return }
    const m = maskOctets(p)
    const c = prefixCounts(p)
    if (!m || !c) { setErr('输入不合法，无法计算'); return }
    setErr('')
    setResults({ usable: String(c.usable), total: String(c.total), mask: m.map(String) as Box4 })
  }
  function clearAll() { setPrefix(''); setResults(MASK_EMPTY); setErr('') }
  function setMaskBox(i: number, value: string) {
    setResults(prev => { const next = [...prev.mask] as Box4; next[i] = value; return { ...prev, mask: next } })
  }

  return (
    <div className="calcm-card">
      <div className="calcm-title">掩码转换到网络可用地址的数量</div>
      <div className="calcm-inputs">
        <div className="calcm-line">
          <span className="calcm-label">掩码</span>
          <input className="calcm-box" aria-label="掩码输入" value={prefix}
            onChange={e => setPrefix(e.target.value)} />
          <button className="calcm-btn primary" onClick={calculate}>计算</button>
          <button className="calcm-btn" onClick={clearAll}>清空</button>
        </div>
        {err && <div className="pf-line bad calcm-err"><Icon name="alert" size={12} />{err}</div>}
      </div>
      <div className="calcm-results">
        <div className="calcm-line">
          <span className="calcm-label">可用地址量</span>
          <input className="calcm-box calcm-wide" aria-label="可用地址量" value={results.usable}
            onChange={e => setResults(prev => ({ ...prev, usable: e.target.value }))} />
          <span className="calcm-label calcm-label-spaced">可用总量</span>
          <input className="calcm-box calcm-wide" aria-label="可用总量" value={results.total}
            onChange={e => setResults(prev => ({ ...prev, total: e.target.value }))} />
        </div>
        <div className="calcm-line">
          <span className="calcm-label">点分十进制</span>
          {results.mask.map((v, i) => (
            <input key={i} className="calcm-box" aria-label={`点分十进制 第 ${i + 1} 段`}
              value={v} onChange={e => setMaskBox(i, e.target.value)} />
          ))}
        </div>
      </div>
    </div>
  )
}

export default function NetworkCalculatorView() {
  return (
    <div className="stack-col">
      <Card title="私有地址类别">
        <div className="kv">
          <div className="inline"><b>A 类私有子网</b><small className="calc-range">10.0.0.0/8，掩码 255.0.0.0</small></div>
          <div className="inline"><b>B 类私有子网</b><small className="calc-range">172.16.0.0/12，掩码 255.240.0.0</small></div>
          <div className="inline"><b>C 类私有子网</b><small className="calc-range">192.168.0.0/16，掩码 255.255.0.0</small></div>
        </div>
      </Card>

      {/* 功能模块区：等分两列，左列一个模块，右列上下两个模块 */}
      <div className="calc2-modules">
        <div className="calc2-col"><IpCalcModule /></div>
        <div className="calc2-col"><HostCountModule /><MaskCountModule /></div>
      </div>
    </div>
  )
}
