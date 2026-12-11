import { useMemo, useState } from 'react'
import { Card, Icon, MiniStat, Segmented } from '../components/ui'
import type { Notify } from './shared'
import { csvDownload } from './shared'
import {
  MAX_SPLIT_ROWS, MAX_SPLIT_SHOWN,
  calcNetwork, convertNumber, ipToBinary, maskDetails, maskString, parseCidr, parseIpv4,
  parseMask, prefixForHosts, prefixForSubnets, splitSubnets, wildcardString,
  type CalcResult,
} from './calculator'

const EXAMPLES = ['192.168.10.37/26', '10.0.0.0/8', '172.16.5.20/12', '203.0.113.7/24']
const PREFIXES = Array.from({ length: 33 }, (_, i) => i)

/**
 * 网络计算器：与「地址空间树 / 子网划分 / IP 分配回收 / VRF 地址平面」平级的离线工具页。
 * 全部计算在前端纯函数里完成，不请求后端写接口、不读取地址库、不依赖当前 VRF 地址平面。
 * 等分子网清单只用于查看 / 复制 / 导出，不能划入地址空间，因此不与「子网划分」功能重叠。
 */
export default function NetworkCalculatorView({ notify }: { notify: Notify }) {
  const [input, setInput] = useState(EXAMPLES[0])
  const [prefixSel, setPrefixSel] = useState(26)
  const [result, setResult] = useState<CalcResult | null>(() => {
    const p = parseCidr(EXAMPLES[0])
    return p ? calcNetwork(p.ip, p.prefix) : null
  })
  const [err, setErr] = useState('')

  const [maskInput, setMaskInput] = useState('255.255.255.192')
  const [byMode, setByMode] = useState<'hosts' | 'subnets'>('hosts')
  const [need, setNeed] = useState('500')
  const [basePrefix, setBasePrefix] = useState(24)
  const [convInput, setConvInput] = useState('192.168.10.37')
  const [targetPrefix, setTargetPrefix] = useState(28)

  async function copy(text: string, label: string) {
    try {
      await navigator.clipboard.writeText(text)
      notify(`已复制${label}`)
    } catch {
      notify('复制失败，请手动选择文本', 'error')
    }
  }

  function calculate(value?: string) {
    const raw = (value ?? input).trim()
    const parsed = parseCidr(raw)
    if (!parsed) {
      setErr('请输入合法的 IPv4 地址与掩码，例如 192.168.10.37/26 或 192.168.10.37/255.255.255.192')
      return
    }
    const p = raw.includes('/') ? parsed.prefix : prefixSel
    const calc = calcNetwork(parsed.ip, p)
    if (!calc) { setErr('掩码位需在 /0 – /32 之间'); return }
    setErr('')
    setInput(raw)
    setPrefixSel(p)
    setTargetPrefix(Math.min(32, p + (p < 24 ? 8 : 4)))
    setResult(calc)
  }

  const mask = useMemo(() => {
    const p = parseMask(maskInput)
    return p === null ? null : maskDetails(p)
  }, [maskInput])
  const byCount = useMemo(() => {
    const n = Number(need)
    if (!Number.isInteger(n) || n < 1) return null
    return byMode === 'hosts' ? prefixForHosts(n) : prefixForSubnets(basePrefix, n)
  }, [byMode, need, basePrefix])
  const forms = useMemo(() => convertNumber(convInput), [convInput])
  const splits = useMemo(() => {
    if (!result) return []
    const net = parseIpv4(result.network)
    return net === null ? [] : splitSubnets(net, result.prefix, targetPrefix)
  }, [result, targetPrefix])
  const splitTargets = useMemo(
    () => result ? PREFIXES.filter(p => p >= result.prefix) : PREFIXES, [result])

  function resultText() {
    if (!result) return ''
    return [
      `CIDR ${result.cidr}`, `网络地址 ${result.network}`, `广播地址 ${result.broadcast}`,
      `子网掩码 ${result.mask}`, `通配符掩码 ${result.wildcard}`,
      `第一个可用 ${result.first}`, `最后一个可用 ${result.last}`,
      `总地址数 ${result.total}`, `可用主机数 ${result.usable}`,
      `地址类别 ${result.ipClass}`, `地址类型 ${result.addressType}`,
      `十六进制 ${result.hex}`, `十进制 ${result.dec}`,
      `IP 二进制 ${result.binaryIp}`, `掩码二进制 ${result.binaryMask}`,
      result.note,
    ].join('\n')
  }

  function exportSplits() {
    if (!splits.length) return
    const rows = splits.map(c => {
      const p = parseCidr(c)
      const r = p ? calcNetwork(p.ip, p.prefix) : null
      return [c, r?.mask ?? '', r?.first ?? '', r?.last ?? '', r?.broadcast ?? '', r?.usable ?? '']
    })
    csvDownload(`netcalc-${result?.cidr.replace('/', '_') ?? 'subnets'}-${targetPrefix}.csv`,
      ['CIDR', '子网掩码', '第一个可用', '最后一个可用', '广播地址', '可用主机数'], rows)
    notify(`已导出 ${splits.length} 个等分子网`)
  }

  return (
    <>
      <Card title="IP / CIDR 计算" hint="离线纯计算 · 不读写地址库">
        <div className="calc-input-row">
          <div className="field calc-input-main">
            <label>IP 地址 / CIDR</label>
            <input className="mono" value={input} onChange={e => setInput(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') calculate() }}
              placeholder="例如 192.168.10.37/26" />
          </div>
          <div className="field calc-input-mask">
            <label>掩码位（输入不带 / 时生效）</label>
            <select value={prefixSel} onChange={e => setPrefixSel(Number(e.target.value))}>
              {PREFIXES.map(p => <option key={p} value={p}>/{p} · {maskString(p)}</option>)}
            </select>
          </div>
          <button className="btn primary" onClick={() => calculate()}><Icon name="refresh" />计算</button>
          <button className="btn" onClick={() => void copy(resultText(), '计算结果')}>复制结果</button>
        </div>
        <div className="help">可直接写 CIDR、IP/点分掩码，或只写 IP 后在右侧选掩码位；回车即计算。</div>
        <div className="inline" style={{ marginTop: 10 }}>
          <span className="muted" style={{ fontSize: 11 }}>快捷示例</span>
          {EXAMPLES.map(x => (
            <button key={x} className="btn sm ghost" onClick={() => calculate(x)}>{x}</button>
          ))}
        </div>
        {err && <div className="pf-line bad" style={{ marginTop: 8, color: 'var(--red)' }}>
          <Icon name="alert" size={12} />{err}</div>}
      </Card>

      {result && (
        <>
          <div className="stat-row">
            <MiniStat label="网络地址" value={result.network} foot={result.cidr} />
            <MiniStat label="广播地址" value={result.broadcast} foot={`主机位 ${result.hostBits} 位`} tone="blue" />
            <MiniStat label="可用主机数" value={result.usable.toLocaleString()}
              foot={`总地址 ${result.total.toLocaleString()} 个`} tone="teal" />
            <MiniStat label="子网掩码" value={result.mask} foot={`通配符 ${result.wildcard}`} tone="amber" />
          </div>

          <Card title="计算结果明细" hint={`${result.ipClass} · ${result.addressType}`}>
            <div className="kv">
              <div><span>第一个可用</span><b className="mono">{result.first}</b></div>
              <div><span>最后一个可用</span><b className="mono">{result.last}</b></div>
              <div><span>通配符掩码（反掩码）</span><b className="mono">{result.wildcard}</b></div>
              <div><span>网络位 / 主机位</span><b className="mono">{result.networkBits} / {result.hostBits}</b></div>
              <div><span>十六进制</span><b className="mono">{result.hex}</b></div>
              <div><span>十进制整数</span><b className="mono">{result.dec}</b></div>
            </div>
            <div className="calc-binary">
              <div><span>IP 二进制</span><b className="mono">{result.binaryIp}</b></div>
              <div><span>掩码二进制</span><b className="mono">{result.binaryMask}</b></div>
              <div><span>网络地址二进制</span><b className="mono">{ipToBinary(parseIpv4(result.network) ?? 0)}</b></div>
            </div>
            <div className="help" style={{ marginTop: 10 }}>{result.note}</div>
          </Card>
        </>
      )}

      <div className="calc-tools">
        <Card title="掩码互转" hint="掩码位 ⇄ 点分十进制">
          <div className="field">
            <label>掩码位或点分掩码</label>
            <input className="mono" value={maskInput} onChange={e => setMaskInput(e.target.value)}
              placeholder="例如 /24 或 255.255.255.0" />
            <div className="help">支持 0–32 的掩码位、点分十进制掩码；非法或非连续掩码不显示结果。</div>
          </div>
          {mask ? (
            <div className="kv calc-kv-2">
              <div><span>掩码位</span><b className="mono">/{mask.prefix}</b></div>
              <div><span>点分十进制</span><b className="mono">{mask.mask}</b></div>
              <div><span>通配符掩码</span><b className="mono">{mask.wildcard}</b></div>
              <div><span>十六进制</span><b className="mono">{mask.hex}</b></div>
              <div><span>总地址数</span><b className="mono">{mask.total.toLocaleString()}</b></div>
              <div><span>可用地址数</span><b className="mono">{mask.usable.toLocaleString()}</b></div>
            </div>
          ) : <div className="empty">请输入合法掩码</div>}
          <div className="help mono" style={{ marginTop: 8 }}>{mask?.binary ?? ''}</div>
        </Card>

        <Card title="按数量反算" hint="主机数 / 子网数 → 掩码位">
          <Segmented<'hosts' | 'subnets'> value={byMode} onChange={setByMode}
            options={[{ key: 'hosts', label: '按可用主机数' }, { key: 'subnets', label: '按子网数' }]} />
          <div className="field" style={{ marginTop: 12 }}>
            <label>{byMode === 'hosts' ? '需要的可用主机数' : '需要切出的子网数'}</label>
            <input className="mono" value={need} onChange={e => setNeed(e.target.value)} />
          </div>
          {byMode === 'subnets' && (
            <div className="field">
              <label>父网段掩码位</label>
              <select value={basePrefix} onChange={e => setBasePrefix(Number(e.target.value))}>
                {PREFIXES.filter(p => p < 32).map(p => <option key={p} value={p}>/{p}</option>)}
              </select>
            </div>
          )}
          {byCount === null ? (
            <div className="empty">请输入 1 以上的整数，或所需子网数超出 /32 上限</div>
          ) : (
            <div className="kv calc-kv-2">
              <div><span>推荐掩码</span><b className="mono">/{byCount}</b></div>
              <div><span>点分掩码</span><b className="mono">{maskString(byCount)}</b></div>
              <div><span>总地址数 / 可用</span><b className="mono">{(2 ** (32 - byCount)).toLocaleString()} / {maskDetails(byCount)?.usable.toLocaleString()}</b></div>
              {byMode === 'subnets' && <div><span>可切出的子网数</span><b className="mono">{(2 ** (byCount - basePrefix)).toLocaleString()}</b></div>}
            </div>
          )}
          <div className="help" style={{ marginTop: 8 }}>
            {byMode === 'hosts' ? '取能满足主机数的最小地址块（数值最大的掩码位）' : '从父网段借主机位，取能满足子网数的最小借位数'}
          </div>
        </Card>

        <Card title="进制转换" hint="点分十进制 ⇄ 二进制 ⇄ 十六进制 ⇄ 整数">
          <div className="field">
            <label>输入任意一种表示</label>
            <input className="mono" value={convInput} onChange={e => setConvInput(e.target.value)}
              placeholder="例如 192.168.1.1 / C0A80101 / 3232235777" />
            <div className="help">自动识别点分十进制、32 位二进制、8 位十六进制与十进制整数。</div>
          </div>
          {forms ? (
            <div className="kv calc-kv-2">
              <div><span>识别为</span><b>{forms.from}</b></div>
              <div><span>点分十进制</span><b className="mono">{forms.dotted}</b></div>
              <div><span>十六进制</span><b className="mono">{forms.hex}</b></div>
              <div><span>十进制整数</span><b className="mono">{forms.dec}</b></div>
            </div>
          ) : <div className="empty">无法识别该输入</div>}
          <div className="help mono" style={{ marginTop: 8 }}>{forms?.binary ?? ''}</div>
        </Card>
      </div>

      <Card title="等分子网清单" hint="只读查看 / 复制 / 导出，不划入地址平面">
        <div className="table-tools">
          <span className="hint">基于上方计算结果 {result?.cidr ?? '—'} 等分</span>
          <select value={targetPrefix} onChange={e => setTargetPrefix(Number(e.target.value))}
            style={{ width: 150 }} aria-label="目标掩码位">
            {splitTargets.map(p => <option key={p} value={p}>/{p} · {maskString(p)}</option>)}
          </select>
          <button className="btn sm" onClick={() => void copy(splits.join('\n'), '子网清单')}
            disabled={!splits.length}>复制清单</button>
          <button className="btn sm" onClick={exportSplits} disabled={!splits.length}>
            <Icon name="download" size={12} />导出 CSV</button>
          <span className="hint">共 {splits.length.toLocaleString()} 个 · 最多 {MAX_SPLIT_ROWS} 个</span>
        </div>
        {splits.length ? (
          <>
            <table>
              <thead><tr><th>序号</th><th>子网 CIDR</th><th>子网掩码</th><th>第一个可用</th><th>最后一个可用</th><th>广播地址</th><th>可用主机数</th></tr></thead>
              <tbody>
                {splits.slice(0, MAX_SPLIT_SHOWN).map((c, i) => {
                  const p = parseCidr(c)
                  const r = p ? calcNetwork(p.ip, p.prefix) : null
                  return (
                    <tr key={c}>
                      <td>{i + 1}</td><td className="mono">{c}</td><td className="mono">{r?.mask}</td>
                      <td className="mono">{r?.first}</td><td className="mono">{r?.last}</td>
                      <td className="mono">{r?.broadcast}</td><td className="mono">{r?.usable.toLocaleString()}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
            <div className="table-foot">
              <span>显示前 {Math.min(splits.length, MAX_SPLIT_SHOWN)} 个；导出 CSV 含全部 {splits.length} 个</span>
              <span>通配符掩码 {result ? wildcardString(targetPrefix) : '—'}</span>
            </div>
          </>
        ) : <div className="empty">先在上方计算一个网段，并选取不短于它的目标掩码</div>}
      </Card>
    </>
  )
}
