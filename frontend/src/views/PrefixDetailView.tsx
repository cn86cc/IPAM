import { useEffect, useMemo, useState } from 'react'
import { api } from '../api'
import { useAuth } from '../auth'
import { AddressTable, Card, Icon, Metric } from '../components/ui'
import {
  STATUS_LABEL, type AddressCell, type AddressMap, type Prefix, type Vrf,
} from '../types'
import PrefixEditor, { type EditorState } from './PrefixEditor'
import SubnetAddressMap from './SubnetAddressMap'
import { csvDownload, useLoad, type Notify } from './shared'

/** 子网工作台：#spaces/<cidr> 应用内二级页，与 #racks/<机柜编号> 同构。 */
interface Props {
  cidr: string
  refreshKey: number
  notify: Notify
  onBack: () => void
  /** 继续划分：跳到子网划分页并预填父前缀 */
  onContinueSplit: (parent: string) => void
  /** 前缀改号后同步 hash，避免停留在旧 CIDR */
  onRenamed: (previous: string, next: string) => void
  onChanged: () => void
  onOpenIp?: (addr: string) => void
  onAllocateIp?: (addr: string) => void
}

type Tab = 'ips' | 'impact' | 'audit'

const LEGEND: { state: string; label: string }[] = [
  { state: 'available', label: '可用' },
  { state: 'assigned', label: '已分配' },
  { state: 'reserved', label: '预留' },
  { state: 'deprecated', label: '待回收' },
  { state: 'conflict', label: '冲突' },
  { state: 'retained', label: '保留地址' },
  { state: 'child', label: '更细子网' },
]

const STATE_COLOR: Record<string, string> = {
  available: 'var(--surface)', retained: 'var(--gray-50)', assigned: 'var(--blue)',
  reserved: 'var(--amber-50)', deprecated: '#EFE8F8', conflict: 'var(--red)',
  child: 'var(--blue-50)',
}

function detailOf(cell: AddressCell, map: AddressMap): string {
  if (cell.state === 'available') {
    return `该地址在可用池中，可直接指定分配。可分配范围 ${map.info.first_host} – ${map.info.last_host}；当前块可用 ${map.block_counts.available ?? 0} 个。`
  }
  if (cell.state === 'retained') {
    return `${cell.addr} 是 ${map.cidr} 的${cell.retained_label ?? '保留地址'}，属保留地址，不参与分配。`
  }
  if (cell.state === 'child') {
    return `该地址已划入更细子网 ${cell.child_prefix ?? '—'}，请切换到该子网后再分配。`
  }
  return [
    `登记归属 ${cell.prefix_cidr ?? map.cidr}`,
    `主机名 ${cell.hostname ?? '—'}`,
    `业务系统 ${cell.business ?? '—'}`,
    `负责人 ${cell.owner ?? '—'}`,
    `更新于 ${cell.updated_at ?? '—'}`,
  ].join(' · ')
}

function ancestorsOf(prefix: Prefix | undefined, list: Prefix[]): Prefix[] {
  const chain: Prefix[] = []
  let cur = prefix
  const guard = new Set<string>()
  while (cur?.parent_cidr && !guard.has(cur.cidr)) {
    guard.add(cur.cidr)
    const parent = list.find(p => p.cidr === cur!.parent_cidr && p.vrf === cur!.vrf)
    if (!parent) break
    chain.unshift(parent)
    cur = parent
  }
  return chain
}

export default function PrefixDetailView({
  cidr, refreshKey, notify, onBack, onContinueSplit, onRenamed,
  onChanged, onOpenIp, onAllocateIp,
}: Props) {
  const { isAdmin, vrf: plane } = useAuth()
  const writable = isAdmin && plane !== 'all'
  const [tab, setTab] = useState<Tab>('ips')
  const [selected, setSelected] = useState<AddressCell | null>(null)
  const [editor, setEditor] = useState<EditorState | null>(null)

  useEffect(() => { setSelected(null); setTab('ips') }, [cidr])

  // ESC / 浏览器后退返回树：抽屉或弹窗打开时不抢占关闭键
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (document.querySelector('.drawer-mask, .pw-modal')) return
      onBack()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onBack])

  // 各数据源互不拖累：位图 404（前缀不存在）/ impact 400（全部 VRF 汇总视图）
  // 都不应让整页进入「无法加载」，也绝不编造影响数据。
  // /api/vrfs 只供前缀编辑器使用，只读用户没挂载编辑器也无权访问，不请求以免 403 噪音。
  const { data, loading } = useLoad(
    () => Promise.allSettled([
      api.addressMap(cidr, 0),
      plane === 'all' ? Promise.resolve(null) : api.prefixImpact(cidr),
      api.spaces(), writable ? api.vrfs() : Promise.resolve(null),
    ]),
    [cidr, refreshKey, plane, writable], notify,
  )
  const [r0, r1, r2, r3] = data ?? [null, null, null, null]
  const map = r0?.status === 'fulfilled' ? r0.value : null
  const impact = r1?.status === 'fulfilled' ? r1.value : null
  const spacesData = r2?.status === 'fulfilled' ? r2.value : null
  const vrfData = r3?.status === 'fulfilled' ? r3.value : null
  const prefixes: Prefix[] = spacesData?.prefixes ?? []
  const vrfs: Vrf[] = vrfData?.items ?? []
  const prefix = prefixes.find(p => p.cidr === cidr)
  const chain = useMemo(() => ancestorsOf(prefix, prefixes), [prefix, prefixes])

  const audit = useLoad(
    () => api.auditLog('all', cidr, 100),
    [cidr, refreshKey, tab === 'audit'], notify,
  )

  const backBtn = (
    <button className="btn sm" style={{ marginTop: 12 }} onClick={onBack}>返回地址空间树</button>
  )
  if (loading && !data) {
    return <div className="card"><div className="empty">正在加载子网工作台…</div></div>
  }
  if (!spacesData) {
    return (
      <div className="card"><div className="empty">
        <p>无法加载 {cidr} 的子网工作台：地址空间数据暂不可用。</p>
        {backBtn}
      </div></div>
    )
  }
  // 深链指向已被删除 / 不属于当前地址平面的前缀时给出明确 404 态
  if (!prefix) {
    return (
      <div className="card"><div className="empty">
        <p>前缀 {cidr} 不存在或已被删除，也可能不属于当前地址平面。</p>
        {backBtn}
      </div></div>
    )
  }
  if (!map) {
    return (
      <div className="card"><div className="empty">
        <p>无法加载 {cidr} 的子网工作台：地址可视化仅支持可分配子网层级。</p>
        {backBtn}
      </div></div>
    )
  }

  const counts = map.counts
  const info = map.info
  const status = counts.util >= 90 ? 'crit' : counts.util >= 80 ? 'warn' : 'ok'

  function exportCsv() {
    if (!map) return
    csvDownload(
      `prefix-${map.cidr.replace('/', '_')}.csv`,
      ['IP 地址', '状态', '主机名', '业务系统', '负责人', '更新于'],
      map.cells.map(c => [c.addr, c.label, c.hostname ?? '', c.business ?? '',
        c.owner ?? '', c.updated_at ?? '']),
    )
    notify(`已导出 ${map.cells.length} 个地址的位图清单`)
  }

  const crumb = (
    <div className="pd-crumb">
      <button className="pd-back" id="prefix-detail-back" onClick={onBack}>
        ← 返回地址空间树
      </button>
      {chain.map(p => <span key={p.cidr}>/ <span>{p.name}</span></span>)}
      <span>/</span><b>{map.cidr}</b>
      <span className="right">#spaces/{encodeURIComponent(map.cidr)} · esc / 浏览器后退返回</span>
    </div>
  )

  const capacity = (
    <div className="card" style={{ marginBottom: 14 }}>
      <div className="card-body">
        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11,
          color: 'var(--text-3)', marginBottom: 2, flexWrap: 'wrap', gap: 8 }}>
          <span style={{ fontSize: 12, color: 'var(--text)', fontWeight: 600 }}>容量分布</span>
          <span>网络 .0 · 网关 .1 · 广播 .255 为保留地址</span>
        </div>
        <div className="pd-bar">
          {LEGEND.map(x => {
            const n = Number(counts[x.state as keyof typeof counts] ?? 0)
            return n ? <i key={x.state}
              style={{ width: `${n / Math.max(1, counts.total) * 100}%`,
                background: STATE_COLOR[x.state],
                border: '1px solid var(--border)' }} title={`${x.label} ${n}`} /> : null
          })}
        </div>
        <div className="pd-legend">
          {LEGEND.map(x => (
            <span key={x.state}><i style={{ background: STATE_COLOR[x.state] }} />
              {x.label} {Number(counts[x.state as keyof typeof counts] ?? 0)}</span>
          ))}
        </div>
      </div>
    </div>
  )

  const selectedCard = (
    <Card title="选中地址" hint="位图点选联动">
      {selected ? (
        <>
          <div className="pd-sel mono">{selected.addr}</div>
          <span className={`pill ${selected.state in STATUS_LABEL ? selected.state : 'available'}`}>
            {selected.label}
          </span>
          <div className="pd-rows">
            {[
              ['状态', selected.label],
              ['主机名', selected.hostname ?? '—'],
              ['业务 / 负责人', `${selected.business ?? '—'} · ${selected.owner ?? '—'}`],
              ['更新于', selected.updated_at ?? '—'],
            ].map(([k, v]) => (
              <div className="pd-row" key={k}><span className="k">{k}</span><span className="v">{v}</span></div>
            ))}
          </div>
          <div className="pd-note">{detailOf(selected, map)}</div>
          {writable && selected.state === 'available' && onAllocateIp && (
            <div className="pd-actions">
              <button className="btn primary sm" id="prefix-detail-allocate"
                onClick={() => onAllocateIp(selected.addr)}>分配此地址</button>
            </div>
          )}
          {writable && selected.state !== 'available' && selected.state !== 'retained' && onOpenIp && (
            <div className="pd-actions">
              <button className="btn primary sm" id="prefix-detail-reclaim"
                onClick={() => onOpenIp(selected.addr)}>编辑登记 / 回收</button>
            </div>
          )}
        </>
      ) : (
        <div className="pd-hint">点击左侧位图中任意格子<br />查看该地址的登记信息与可执行操作</div>
      )}
    </Card>
  )

  const impactRows: [string, string | number][] = [
    ['父前缀', prefix.parent_cidr ?? '—'],
    ['站点 / VLAN', `${map.site ?? '—'} / ${map.vlan ?? '—'}`],
    ...(impact ? [
      ['下级子网 / 更细子网', impact.children],
      ['已登记 IP', impact.ips],
      ['待处理差异 / 工单', `${impact.open_diffs} / ${impact.pending_tickets}`],
    ] as [string, string | number][] : []),
  ]

  const impactCard = (
    <Card title="关联与影响" hint="删除前预检">
      <div className="pd-rows">
        {impactRows.map(([k, v]) => (
          <div className="pd-row" key={k}><span className="k">{k}</span><span className="v">{v}</span></div>
        ))}
        {impact && <div className="pd-row"><span className="k">删除影响</span>
          <span className={`v ${impact.can_delete ? 'pd-ok' : 'pd-bad'}`}>
            {impact.can_delete ? '可删除' : '不可删除'}</span></div>}
      </div>
      {!impact && (
        <div className="pd-note">「全部 VRF」汇总视图为只读，请从顶栏选择具体地址平面后查看删除影响预检。</div>
      )}
      {impact && impact.reasons.length > 0 && (
        <div className="pd-note" style={{ background: 'var(--red-50)', borderColor: '#F0C9C6' }}>
          {impact.reasons.join('；')}
        </div>
      )}
    </Card>
  )

  const auditItems = audit.data?.items ?? []

  return (
    <>
      {crumb}
      <div className="page-head" style={{ marginBottom: 14 }}>
        <div>
          <div className="pd-head">
            <h1 className="mono" id="prefix-detail-cidr">{map.cidr}</h1>
            <span className="nm">{map.name}</span>
            <span className={`pd-tag ${status}`}>
              {status === 'crit' ? '告警' : status === 'warn' ? '预警' : '正常'} · {counts.util}%
            </span>
            <span className="pd-meta">VRF {map.vrf} · 父前缀 {prefix.parent_cidr ?? '—'} · 站点 {map.site ?? '—'}</span>
          </div>
          <p>子网工作台 · 看容量 → 查地址 → 直接动手；复用 /api/address-map、/api/ips、/api/spaces/impact、/api/audit</p>
        </div>
        <div className="inline" style={{ gap: 8 }}>
          {writable && (
            <button className="btn" id="prefix-detail-edit"
              onClick={() => setEditor({ mode: 'edit', cidr: map.cidr })}>
              <Icon name="edit" size={13} />编辑前缀
            </button>
          )}
          {writable && (
            <button className="btn" id="prefix-detail-split" onClick={() => onContinueSplit(map.cidr)}>
              <Icon name="split" size={13} />继续划分
            </button>
          )}
          <button className="btn" id="prefix-detail-export" onClick={exportCsv}>
            <Icon name="download" size={13} />导出
          </button>
        </div>
      </div>

      <div className="metrics">
        <Metric label="总地址 / 可用主机" value={counts.total} unit={`/ ${info.usable}`}
          foot={`掩码 ${info.mask} · /${info.prefixlen}`} icon="layers" />
        <Metric label="已登记占用" value={counts.occupied} foot="已分配 + 预留 + 冲突" icon="cpu" />
        <Metric label="可用地址" value={counts.available}
          foot={`可分配 ${info.first_host} – ${info.last_host}`} icon="grid" />
        <Metric label="利用率" value={counts.util} unit="%" foot="正常 <80% · 预警 ≥80% · 告警 ≥90%" icon="chart" />
      </div>

      {capacity}

      <div className="grid-2 pd-columns">
        <div className="stack-col">
          <SubnetAddressMap cidr={map.cidr} standalone refreshKey={refreshKey} notify={notify}
            onSelect={setSelected} selected={selected} />
          <Card title="网段速览" hint="/api/address-map · info / counts">
            <div className="kv">
              {[
                ['网络号', info.network], ['广播地址', info.broadcast], ['子网掩码', info.mask],
                ['前缀长度', `/${info.prefixlen}`], ['首可用主机', info.first_host],
                ['末可用主机', info.last_host], ['总地址', counts.total],
                ['保留地址', counts.retained], ['利用率', `${counts.util}%`],
              ].map(([k, v]) => (
                <div key={k}><span>{k}</span><b className="mono">{v}</b></div>
              ))}
            </div>
          </Card>
        </div>
        <div className="stack-col">{selectedCard}{impactCard}</div>
      </div>

      <div className="pd-bottom">
        <div className="pd-tabbar">
          <div className="tabs" id="prefix-detail-tabs">
            <button className={`tab${tab === 'ips' ? ' active' : ''}`} onClick={() => setTab('ips')}>IP 清单</button>
            <button className={`tab${tab === 'impact' ? ' active' : ''}`} onClick={() => setTab('impact')}>关联与影响</button>
            <button className={`tab${tab === 'audit' ? ' active' : ''}`} onClick={() => setTab('audit')}>审计记录</button>
          </div>
          <span className="hint">状态筛选 · 搜索 · 分页</span>
        </div>
        {tab === 'ips' && (
          <AddressTable prefix={map.cidr} menu={writable} actions={writable}
            refreshKey={refreshKey} onChanged={onChanged} notify={notify}
            onOpenIp={onOpenIp} />
        )}
        {tab === 'impact' && (
          <div className="card"><div className="card-body">
            <div className="kv">
              {[
                ['CIDR', map.cidr], ['名称', map.name], ['层级', '可分配子网'],
                ['站点', map.site ?? '—'], ['VLAN', map.vlan ?? '—'], ['地址平面', map.vrf],
                ...(impact ? [
                  ['下级子网', impact.children], ['已登记 IP', impact.ips],
                  ['待处理差异', impact.open_diffs], ['待处理工单', impact.pending_tickets],
                  ['删除影响', impact.can_delete ? '可删除' : '不可删除'],
                ] as [string, string | number][] : []),
                ['最后更新', prefix.updated_at ?? '—'],
              ].map(([k, v]) => <div key={k}><span>{k}</span><b className="mono">{v}</b></div>)}
            </div>
            {impact ? (impact.reasons.length > 0 && <div className="pd-note">{impact.reasons.join('；')}</div>)
              : <div className="pd-note">「全部 VRF」汇总视图为只读，删除影响预检需选择具体地址平面。</div>}
          </div></div>
        )}
        {tab === 'audit' && (
          <div className="card">
            {auditItems.length === 0 ? (
              <div className="empty">没有与该子网相关的审计记录</div>
            ) : (
              <table>
                <thead><tr><th>时间</th><th>动作</th><th>地址</th><th>详情</th></tr></thead>
                <tbody>{auditItems.map((a, i) => (
                  <tr key={`${a.ts}-${i}`}>
                    <td className="mono">{a.ts}</td><td>{a.action}</td>
                    <td className="mono">{a.addr ?? '—'}</td><td>{a.detail}</td>
                  </tr>
                ))}</tbody>
              </table>
            )}
            <div className="table-foot"><span>按 CIDR 过滤 · 共 {auditItems.length} 条</span></div>
          </div>
        )}
      </div>

      {editor && writable && (
        <PrefixEditor state={editor} prefixes={prefixes} vrfs={vrfs}
          onClose={() => setEditor(null)}
          onSaved={({ cidr: next, previous }) => {
            setEditor(null)
            if (previous && previous !== next) onRenamed(previous, next)
            onChanged()
          }}
          onDeleted={() => { setEditor(null); onBack(); onChanged() }}
          notify={notify} />
      )}
    </>
  )
}
