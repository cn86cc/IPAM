import { useEffect, useMemo, useState, type DragEvent, type FormEvent } from 'react'
import { api } from '../api'
import { useAuth } from '../auth'
import { Card, Icon, MiniStat, Tag } from '../components/ui'
import {
  ASSET_ID_PATTERN, ASSET_ROLE_LABEL, ASSET_STATUS_LABEL,
  type AssetData, type AssetKind, type AssetPayload, type AssetRow, type View,
} from '../types'
import { RACK_DETAIL_SCALE, RACK_MM, rackHeightMm, useLoad } from './shared'
import {
  CONFIG, URangePreview, initialForm, linkUField, optionChoices, uDisplay,
  uHeightExtraOption, uSpanOf,
} from './AssetView'

type RackMode = 'full' | 'occupied'

/** 右侧面板状态：查看（单击）与编辑（双击）严格分离，新增设备由双击空闲 U 位触发。 */
type PanelState =
  | { kind: 'none' }
  | { kind: 'view'; id: string }
  | { kind: 'edit'; id: string }
  | { kind: 'create'; u: number }

interface Props {
  rackId: string
  notify: (msg: string, kind?: 'ok' | 'error') => void
  onChanged: () => void
  onBack: () => void
  onNavigate: (v: View) => void
  onRenamed?: (kind: AssetKind, previousId: string, nextId: string) => void
  refreshKey: number
}

const text = (v: unknown) => (v === null || v === undefined ? '' : String(v))

function toneOf(status?: string): 'red' | 'amber' | 'teal' | 'blue' | 'neutral' {
  if (status === 'online' || status === 'active' || status === 'up') return 'teal'
  if (status === 'offline' || status === 'down') return 'red'
  if (status === 'maintenance' || status === 'planned' || status === 'retired') return 'amber'
  return 'blue'
}

/**
 * 机柜二级页面：由机柜清单点击行进入，hash 为 #racks/<机柜编号>。
 * 默认「完整机柜」模式保持上一版字号与自然行高，全部 U 位一次渲染；机柜内部不滚动，
 * 页面高度随 U 数自然增长。设备块可拖拽改位，单击仅选中查看、双击才进入编辑，
 * 双击空闲 U 位在右侧新增设备。
 */
export default function RackDetailView({
  rackId, notify, onChanged, onBack, onNavigate, onRenamed, refreshKey,
}: Props) {
  const { isAdmin, can } = useAuth()
  const [mode, setMode] = useState<RackMode>('full')
  const [panel, setPanel] = useState<PanelState>({ kind: 'none' })
  const [form, setForm] = useState<AssetPayload>({})
  const [newId, setNewId] = useState('')
  const [formError, setFormError] = useState('')
  const [busy, setBusy] = useState(false)
  const [dragId, setDragId] = useState<string | null>(null)
  const [dropU, setDropU] = useState<number | null>(null)
  const [moveHint, setMoveHint] = useState('')
  /** 右侧「未上架设备」清单正在拖动的编号。与机柜内 dragId 严格分离：
   *  前者走 updateAsset 上架，后者走 moveRackDevice 改位，两条写路径不能混用。 */
  const [unplacedDragId, setUnplacedDragId] = useState<string | null>(null)
  /** 机柜内设备正拖向右侧「未上架设备」面板：整张卡片高亮成放置区。 */
  const [unmountHover, setUnmountHover] = useState(false)
  /** 拖动下架的待确认设备：松开鼠标后先弹页面内确认条，确认后才写库。
   *  dragend 紧跟 drop 触发，必须独立于 endDrag 保留，否则确认条会一闪而过。 */
  const [unmountCandidate, setUnmountCandidate] = useState<{
    id: string; name: string; u: number; height: number
  } | null>(null)
  const [rackIdEditor, setRackIdEditor] = useState(false)
  const [rackIdDraft, setRackIdDraft] = useState('')
  const [rackIdError, setRackIdError] = useState('')
  const [rackIdBusy, setRackIdBusy] = useState(false)

  const { data, loading, reload } = useLoad(
    () => api.assetRackDetail(rackId), [rackId, refreshKey], notify,
  )
  const rack = data?.rack
  const devices = data?.devices ?? []
  const stats = data?.stats
  const units = stats?.units ?? rack?.units ?? 42
  // 右侧未上架清单：单平面只含当前平面；'all' 汇总视图含全部平面但只读。
  const unplaced = data?.unplaced_devices ?? []
  const writable = data?.writable ?? false
  const canPlace = isAdmin && writable
  /** 下架与上架共用同一门控：只读账号 / 'all' 跨平面对比视图都不允许写设备落位。 */
  const canUnmount = canPlace
  const showUnplacedTargets = !!unplacedDragId

  /** 多 U 设备按连续区间铺到每一个 U 位；top = 该设备在「U 降序」网格中的首行，
   *  用 grid-row: span h 让设备块跨格显示，被覆盖的其余行不再单独生成子节点。 */
  const occupancy = useMemo(() => {
    const map = new Map<number, { row: AssetRow; top: boolean; height: number }>()
    devices.forEach(d => {
      const s = Number(d.rack_u)
      if (!Number.isInteger(s) || s < 1) return
      const h = Math.max(1, Number(d.u_height) || 1)
      for (let u = s; u <= s + h - 1; u++) {
        map.set(u, { row: d, top: u === s + h - 1, height: h })
      }
    })
    return map
  }, [devices])

  /** 正在拖动的未上架设备高度：决定落点区间 [u, u + h - 1] 与左侧可落位高亮范围。 */
  const dragHeight = useMemo(() => {
    if (!unplacedDragId) return 1
    const d = unplaced.find(x => x.id === unplacedDragId)
    return Math.max(1, Number(d?.u_height) || 1)
  }, [unplacedDragId, unplaced])

  /** 上架落点预检：与后端 _validate 的越界 / 区间重叠校验同口径。
   *  不发起写请求就给出明确提示，避免拖到被占用 U 位后只收到笼统错误。 */
  function placementCheck(u: number, height: number): { ok: boolean; reason: string } {
    if (u < 1 || u + height - 1 > units) {
      return { ok: false,
        reason: `U${u} 起 ${height}U 超出机柜 1–${units} U，请选择更低的位置` }
    }
    for (let x = u; x <= u + height - 1; x++) {
      const cell = occupancy.get(x)
      if (cell) {
        return { ok: false,
          reason: `U${x} 已被 ${cell.row.name} 占用，不能上架到 U${u}，请另选空闲位置` }
      }
    }
    return { ok: true, reason: '' }
  }

  /** 未上架 → 上架：只提交落位三字段，其余字段由后端 _clean 用 existing 补齐。
   *  不复用 moveRackDevice（该接口要求设备已在机柜内且已有 U 位）。 */
  async function placeUnplaced(deviceId: string, u: number) {
    if (!canPlace || busy) return
    const dev = unplaced.find(x => x.id === deviceId)
    const h = Math.max(1, Number(dev?.u_height) || 1)
    const check = placementCheck(u, h)
    if (!check.ok) {
      setMoveHint(check.reason)
      notify(check.reason, 'error')
      return
    }
    setBusy(true)
    setMoveHint('')
    try {
      await api.updateAsset('devices', deviceId, {
        rack_id: rackId, rack_u: u, u_height: h,
      })
      notify(`设备 ${dev?.name ?? deviceId} 已上架至 U${u}${h > 1 ? `–U${u + h - 1}` : ''}`)
      reload()
      onChanged()
    } catch (err) {
      const msg = err instanceof Error ? err.message : '上架失败'
      setMoveHint(msg)
      notify(msg, 'error')
    } finally {
      setBusy(false)
    }
  }

  const focusedId = panel.kind === 'view' || panel.kind === 'edit' ? panel.id : null
  const selected = focusedId ? devices.find(d => d.id === focusedId) ?? null : null
  const editing = panel.kind === 'edit' && !!selected
  const creating = panel.kind === 'create' ? panel.u : null

  // 数据刷新（保存 / 拖拽）后，把编辑表单同步到最新的设备行
  useEffect(() => {
    if (!data || panel.kind !== 'edit') return
    const row = data.devices.find(d => d.id === panel.id)
    setForm(row ? initialForm('devices', row) : {})
    setNewId(row?.id ?? '')
  }, [data, panel])

  // 新建设备编号建议：取当前 DEV-xxxx 最大序号 +1
  const nextId = useMemo(() => {
    const nums = (data?.options.devices ?? [])
      .map(o => /^DEV-(\d+)$/.exec(o.id))
      .filter((m): m is RegExpExecArray => !!m)
      .map(m => Number(m[1]))
    const n = nums.length ? Math.max(...nums) + 1 : 1
    return `DEV-${String(n).padStart(4, '0')}`
  }, [data])

  const assetLike: AssetData | null = data ? {
    kind: 'racks', label: '机柜',
    // 角色下拉直接取 options.roles；编辑历史设备时由当前表单值兜底
    items: devices, stats: {}, options: data.options,
  } : null

  const slots = useMemo(() => {
    const all = Array.from({ length: units }, (_, i) => units - i)
    return mode === 'full' ? all : all.filter(u => occupancy.has(u))
  }, [units, mode, occupancy])

  function clearPanel() {
    setPanel({ kind: 'none' })
    setForm({})
    setNewId('')
    setFormError('')
    setMoveHint('')
  }

  /** 拖放结束：清掉拖动态与面板，但保留 moveHint 与 unmountCandidate。
   *  dragend 紧跟 drop 触发，若把提示 / 下架确认条一起清掉，用户根本看不到。 */
  function endDrag() {
    setDragId(null)
    setUnplacedDragId(null)
    setDropU(null)
    setUnmountHover(false)
    setPanel({ kind: 'none' })
    setForm({})
    setNewId('')
    setFormError('')
  }

  /** 单击：仅选中并展示只读详情，不进入可编辑状态。 */
  function focusDevice(row: AssetRow) {
    setPanel({ kind: 'view', id: row.id })
    setForm({})
    setFormError('')
    setMoveHint('')
  }

  /** 双击设备：进入可编辑状态。 */
  function editDevice(row: AssetRow) {
    setPanel({ kind: 'edit', id: row.id })
    setForm(initialForm('devices', row))
    setNewId(row.id)
    setFormError('')
    setMoveHint('')
  }

  /** 双击空闲 U 位：右侧切换到新增设备表单。 */
  function openCreate(u: number) {
    setPanel({ kind: 'create', u })
    setForm({
      ...initialForm('devices'),
      rack_id: rackId,
      rack_u: u,
      location_id: text(rack?.location_id),
    })
    setNewId(nextId)
    setFormError('')
    setMoveHint('')
  }

  async function moveTo(deviceId: string, target: number) {
    if (!isAdmin || busy) return
    setBusy(true)
    setMoveHint('')
    try {
      const res = await api.moveRackDevice(rackId, deviceId, target)
      if (res.action === 'swap') {
        const others = res.moved?.length ? `与 ${res.moved.join('、')} ` : ''
        notify(`已移至 U${target}，${others}按可用空间自动交换位置`)
      } else if (res.action === 'move') {
        notify(`已移至 U${target}`)
      } else {
        setMoveHint('位置未发生变化')
      }
      reload()
      onChanged()
    } catch (err) {
      const msg = err instanceof Error ? err.message : '调整 U 位失败'
      setMoveHint(msg)
      notify(msg, 'error')
    } finally {
      setDragId(null)
      setDropU(null)
      setBusy(false)
    }
  }

  function handleDrop(u: number, e: DragEvent<HTMLDivElement>) {
    e.preventDefault()
    // 自定义 MIME 标记来源：dragover 期间可读 types、drop 时可读 data，
    // 比只依赖 React state 更稳，且与机柜内设备拖动严格区分。
    const unplacedId = e.dataTransfer.getData('application/x-ipam-unplaced')
    const id = dragId || e.dataTransfer.getData('text/plain')
    setDropU(null)
    setDragId(null)
    setUnplacedDragId(null)
    // 松开鼠标后默认取消选定，不保留任何编辑 / 新增面板
    clearPanel()
    if (unplacedId) { void placeUnplaced(unplacedId, u); return }
    if (id && isAdmin) void moveTo(id, u)
  }

  /** 机柜内设备 → 右侧面板：只认 x-ipam-mounted 来源标记，
   *  未上架条目拖回自身、以及其它来源都不会触发下架。 */
  function handleUnmountDragOver(e: DragEvent<HTMLDivElement>) {
    if (!canUnmount) return
    if (!e.dataTransfer.types.includes('application/x-ipam-mounted')) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    if (!unmountHover) setUnmountHover(true)
  }

  function handleUnmountDragLeave(e: DragEvent<HTMLDivElement>) {
    // 子元素之间移动也会冒泡 dragleave；只有真正离开整张卡片才撤掉高亮，避免闪烁
    const next = e.relatedTarget as Node | null
    if (next && e.currentTarget.contains(next)) return
    setUnmountHover(false)
  }

  function handleUnmountDrop(e: DragEvent<HTMLDivElement>) {
    const id = e.dataTransfer.getData('application/x-ipam-mounted')
    setUnmountHover(false)
    if (!id || !canUnmount) return
    e.preventDefault()
    const dev = devices.find(d => d.id === id)
    if (!dev) return
    // 先只弹确认条，不写库；确认逻辑见 runUnmount
    setUnmountCandidate({
      id: dev.id,
      name: dev.name,
      u: Number(dev.rack_u) || 0,
      height: Math.max(1, Number(dev.u_height) || 1),
    })
  }

  /** 确认下架：与设备清单「下架」按钮完全同一写路径，只清 rack_id / rack_u。
   *  其余字段（u_height / vrf / 名称 / 管理 IP / 角色）由后端 _clean 用 existing 补齐，
   *  因此多 U 设备的高度不会丢，之后拖回机柜仍按原高度连续占用。 */
  async function runUnmount() {
    const cand = unmountCandidate
    if (!cand || !canUnmount || busy) return
    setBusy(true)
    setMoveHint('')
    try {
      await api.updateAsset('devices', cand.id, { rack_id: null, rack_u: null })
      setUnmountCandidate(null)
      const span = cand.height > 1
        ? `U${cand.u}–U${cand.u + cand.height - 1}` : `U${cand.u}`
      notify(`设备 ${cand.name} 已从 ${span} 下架，可在右侧清单拖回左侧重新上架`)
      reload()
      onChanged()
    } catch (err) {
      const msg = err instanceof Error ? err.message : '下架失败'
      setMoveHint(msg)
      notify(msg, 'error')
    } finally {
      setBusy(false)
    }
  }

  function openRackIdEditor() {
    setRackIdDraft(rackId)
    setRackIdError('')
    setRackIdEditor(true)
  }

  /** 二级页内再次编辑机柜编号：只提交 id，后端沿用其余字段并级联同步设备引用。 */
  async function saveRackId(e: FormEvent) {
    e.preventDefault()
    if (!isAdmin || rackIdBusy) return
    const next = rackIdDraft.trim()
    if (!ASSET_ID_PATTERN.test(next)) {
      setRackIdError('机柜编号必填，仅支持字母、数字、. _ -，长度 2–48')
      return
    }
    setRackIdBusy(true)
    setRackIdError('')
    try {
      const res = await api.updateAsset('racks', rackId, { id: next })
      if (res.id !== rackId) {
        onRenamed?.('racks', rackId, res.id)
        notify(`机柜编号已更新：${rackId} → ${res.id}`)
      } else {
        notify('机柜编号未变化')
      }
      setRackIdEditor(false)
      reload()
      onChanged()
    } catch (err) {
      setRackIdError(err instanceof Error ? err.message : '保存失败')
    } finally {
      setRackIdBusy(false)
    }
  }

  async function saveDevice(e: FormEvent) {
    e.preventDefault()
    if (!selected || !editing || !isAdmin) return
    const id = newId.trim()
    if (!ASSET_ID_PATTERN.test(id)) {
      setFormError('设备编号必填，仅支持字母、数字、. _ -，长度 2–48')
      return
    }
    const span = uSpanOf(form)
    if (span.error) { setFormError(span.error); return }
    if (span.start === null) { setFormError('设备放入机柜必须指定 U 位'); return }
    if (span.end && units && span.end > units) {
      setFormError(`U 位范围 ${span.label} 超出机柜 1–${units} U`)
      return
    }
    setBusy(true)
    setFormError('')
    try {
      // 先按旧编号完成 U 位移动 / 自动交换（含高度变化），再提交字段与可能变化的新编号，
      // 避免改名后仍拿旧编号去调用移动接口。
      const oldH = Math.max(1, Number(selected.u_height) || 1)
      if (span.start !== Number(selected.rack_u || 0) || span.height !== oldH) {
        await api.moveRackDevice(rackId, selected.id, span.start, span.height)
      }
      const rest: AssetPayload = { id, ...form, rack_id: rackId }
      // 落位（起始 U + 高度）已由移动接口写入；这里不再重复提交，避免区间重叠误判。
      delete rest.rack_u
      delete rest.u_height
      const res = await api.updateAsset('devices', selected.id, rest)
      const renamed = res.id !== selected.id
      if (renamed) {
        setPanel({ kind: 'edit', id: res.id })
        setNewId(res.id)
        onRenamed?.('devices', selected.id, res.id)
      }
      notify(`设备 ${String(form.name || selected.name)} 已更新${
        renamed ? `（编号 ${selected.id} → ${res.id}）` : ''}`)
      reload()
      onChanged()
    } catch (err) {
      setFormError(err instanceof Error ? err.message : '保存失败')
    } finally {
      setBusy(false)
    }
  }

  async function saveNewDevice(e: FormEvent) {
    e.preventDefault()
    if (!isAdmin || creating === null) return
    const id = newId.trim()
    if (!/^[A-Za-z0-9._-]{2,48}$/.test(id)) {
      setFormError('设备编号必填，仅支持字母、数字、. _ -，长度 2–48')
      return
    }
    const span = uSpanOf(form)
    if (span.error) { setFormError(span.error); return }
    if (span.start === null) { setFormError('请指定 U 位'); return }
    if (span.end && units && span.end > units) {
      setFormError(`U 位范围 ${span.label} 超出机柜 1–${units} U`)
      return
    }
    setBusy(true)
    setFormError('')
    try {
      await api.createAsset('devices', {
        id,
        ...form,
        rack_id: rackId,
        rack_u: form.rack_u,
        location_id: form.location_id || text(rack?.location_id),
      })
      notify(`已在 ${span.label} 新增设备 ${id}`)
      clearPanel()
      reload()
      onChanged()
    } catch (err) {
      setFormError(err instanceof Error ? err.message : '新增设备失败')
    } finally {
      setBusy(false)
    }
  }

  const fields = CONFIG.devices.fields

  /** 编辑与新增共用一套字段渲染；rack_id 锁定当前机柜。 */
  function renderField(f: (typeof fields)[number], ctx: 'edit' | 'create') {
    const choices = optionChoices(assetLike, f,
      f.source === 'roles' ? text(form[f.key]) : '')
    const wide = f.full || f.type === 'textarea'
    const locked = !isAdmin || f.key === 'rack_id'
    const extraHeight = f.key === 'u_height' ? uHeightExtraOption(form.u_height) : null
    const help = f.key === 'rack_id'
      ? (ctx === 'create'
          ? '新设备将直接上架到当前机柜；跨机柜请到「设备」清单编辑。'
          : '跨机柜迁移请到「设备」清单编辑。')
      : f.key === 'rack_u'
        ? (ctx === 'create'
            ? `已按双击的 U 位自动填入，可改为 38-40 这样的连续范围；机柜共 1–${units} U。`
            : `修改后保存即调整位置；目标区间与已有设备重叠时按可用空间自动交换。机柜共 1–${units} U。`)
        : f.help
    return (
      <div className={`field${wide ? ' full' : ''}`} key={f.key}>
        <label>{f.label}</label>
        {f.key === 'rack_id' ? (
          <select id={`rack-dev-${f.key}`} value={rackId} disabled>
            <option value={rackId}>{rack?.name ?? rackId}（当前机柜）</option>
          </select>
        ) : f.type === 'select' ? (
          <select id={`rack-dev-${f.key}`} value={text(form[f.key])}
            disabled={locked}
            onChange={e => setForm(p => f.key === 'u_height'
              ? linkUField(p, 'u_height', e.target.value)
              : ({ ...p, [f.key]: e.target.value }))}>
            <option value="">— 请选择 —</option>
            {extraHeight && <option value={extraHeight.value}>{extraHeight.label}</option>}
            {choices.map(c => <option key={c.value} value={c.value}>{c.label}</option>)}
          </select>
        ) : f.type === 'textarea' ? (
          <textarea id={`rack-dev-${f.key}`} value={text(form[f.key])}
            disabled={locked}
            onChange={e => setForm(p => ({ ...p, [f.key]: e.target.value }))}
            placeholder={f.placeholder} />
        ) : f.type === 'urange' ? (
          <input id={`rack-dev-${f.key}`} type="text"
            value={text(form[f.key])}
            disabled={locked}
            onChange={e => setForm(p => linkUField(p, 'rack_u', e.target.value))}
            placeholder={f.placeholder} />
        ) : (
          <input id={`rack-dev-${f.key}`}
            type={f.type === 'number' ? 'number' : 'text'}
            value={text(form[f.key])}
            disabled={locked}
            onChange={e => setForm(p => ({ ...p, [f.key]: e.target.value }))}
            placeholder={f.placeholder} />
        )}
        {f.type === 'urange' && (
          <URangePreview form={form} units={units} rows={devices}
            excludeId={selected?.id} rackId={rackId} />
        )}
        {help && <div className="help">{help}</div>}
        {f.key === 'role' && can('device_roles') && (
          <button type="button" className="role-manage-link" id={`rack-role-manage-${ctx}`}
            onClick={() => { clearPanel(); onNavigate('device_roles') }}>
            <Icon name="tag" size={12} />去管理角色
          </button>
        )}
      </div>
    )
  }

  return (
    <div className="rack-detail" id="rack-detail">
      <div className="rack-detail-crumbs">
        <button className="btn sm ghost" id="rack-back" onClick={onBack}>
          <Icon name="undo" size={13} />返回机柜清单
        </button>
        <span className="rack-crumb-path">
          设备管理 <i>/</i> 机柜 <i>/</i> <b>{rack?.name ?? rackId}</b>
        </span>
        {data?.scope_limited && (
          <span className="asset-scope-note">
            按可见范围收敛：{data.visible_scopes?.join('、')}
          </span>
        )}
      </div>

      <div className="rack-detail-hero">
        <div className="rack-detail-title">
          <h2>{loading && !rack ? '正在加载机柜…' : (rack?.name ?? '机柜不存在')}</h2>
          <p className="muted">
            <span className="mono">{rackId}</span>
            {rack && <> · {rack.location_name} · {units} U · {rack.power_kw} kW</>}
            {rack?.status && (
              <> <Tag text={ASSET_STATUS_LABEL[rack.status] ?? rack.status} tone={toneOf(rack.status)} /></>
            )}
          </p>
        </div>
        <div className="rack-mode-switch" id="rack-mode-switch">
          <button className={mode === 'full' ? 'active' : ''} id="rack-mode-full"
            onClick={() => setMode('full')}>
            <Icon name="grid" size={13} />完整机柜
          </button>
          <button className={mode === 'occupied' ? 'active' : ''} id="rack-mode-occupied"
            onClick={() => setMode('occupied')}>
            <Icon name="layers" size={13} />仅已占用
          </button>
        </div>
      </div>

      <div className="stat-row">
        <MiniStat label="机柜容量" value={stats?.units ?? 0} foot="总 U 位数" tone="blue" />
        <MiniStat label="已占用 U 位" value={stats?.used ?? 0} foot="按实际占用 U 数" tone="teal" />
        <MiniStat label="空闲 U 位" value={stats?.free ?? 0} foot="可继续上架" tone="amber" />
        <MiniStat label="U 位利用率" value={stats?.util ?? 0} foot="已用 / 总容量（%）" />
      </div>

      <div className="rack-detail-grid">
        <Card className="rack-elev-card"
          title="机柜正视图"
          hint={`${mode === 'full' ? `完整机柜 · 共 ${units} U` : '仅已占用'} · U${units} → U1 · 固定物理比例`}>
          <div className="rack-detail-toolbar">
            <span className="muted">
              {!isAdmin
                ? '只读模式：单击可查看设备详情，不能拖动、编辑或新增。'
                : canUnmount
                  ? '拖动设备调整 U 位（目标占用时自动交换），或拖到右侧「未上架设备」面板下架；双击设备进入编辑，双击空闲 U 位新增设备。单击仅选中查看。'
                  : '拖动设备调整 U 位（目标占用时自动交换）；双击设备进入编辑，双击空闲 U 位新增设备。单击仅选中查看。当前为汇总视图，不能上架 / 下架。'}
            </span>
            <span className="rack-legend">
              <i className="dot online" />在线
              <i className="dot warn" />非在线
              <i className="dot free" />空闲
            </span>
          </div>
          {moveHint && <div className="check-note bad" id="rack-move-hint">{moveHint}</div>}
          {slots.length === 0
            ? <div className="empty">当前机柜还没有上架设备</div>
            : (
              <div className="rack-physical-scroll" id="rack-physical-scroll">
                <div className="rack-physical" id="rack-physical"
                  style={{ width: RACK_DETAIL_SCALE.outerPx }}>
                  {/* 尺寸标注：外壳 800mm，19 英寸安装有效宽度 482.6mm */}
                  <div className="rack-dim-row">
                    <div className="rack-dim rack-dim-outer"><span>外壳宽度 800 mm</span></div>
                  </div>
                  <div className="rack-dim-row">
                    <div className="rack-dim rack-dim-mount"
                      style={{ width: RACK_DETAIL_SCALE.mountPx }}>
                      <span>19″ / 482.6 mm 安装有效宽度</span>
                    </div>
                  </div>
                  <div className="rack-shell" id="rack-shell"
                    style={{ width: RACK_DETAIL_SCALE.outerPx,
                      height: slots.length * RACK_DETAIL_SCALE.uPx }}>
                    {/* 左侧立柱：U 位刻度（两侧立柱 + 中间 19″ 安装区 = 800mm 外壳） */}
                    <div className="rack-side rack-side-left">
                      <div className="rack-rail-scale"
                        style={{ gridTemplateRows: `repeat(${slots.length}, ${RACK_DETAIL_SCALE.uPx}px)` }}>
                        {slots.map(u => <span className="rack-u mono" key={u}>U{u}</span>)}
                      </div>
                    </div>
                    <div className={`rack-elev rack-elev-detail${mode === 'occupied' ? ' compact' : ''}`}
                      id="rack-detail-elev"
                      style={{ width: RACK_DETAIL_SCALE.mountPx,
                        gridTemplateRows: `repeat(${slots.length}, ${RACK_DETAIL_SCALE.uPx}px)` }}>
                      {slots.map(u => {
                        const cell = occupancy.get(u)
                        // 被多 U 设备覆盖的非首行由 grid-row: span 的整块占住，不再生成子节点
                        if (cell && !cell.top) return null
                        const occ = cell?.row ?? null
                        const spanH = cell?.height ?? 1
                        const isFocused = !!focusedId && occ?.id === focusedId
                        const isCreateTarget = creating === u
                        // 拖未上架设备时：可落位的空闲 U 位整体标绿，当前 hover 格再单独强调
                        const unplacedTarget = showUnplacedTargets && !occ
                          && placementCheck(u, dragHeight).ok
                        const hoverUnplaced = showUnplacedTargets && dropU === u
                        const hoverPlacement = hoverUnplaced
                          ? placementCheck(u, dragHeight) : null
                        return (
                          <div key={u}
                            className={`rack-slot rack-slot-detail${occ ? ' used' : ''}${
                              spanH > 1 ? ' multi-u' : ''}${
                              occ && occ.status !== 'online' ? ' warn' : ''}${
                              dropU === u && !showUnplacedTargets ? ' drop-target' : ''}${
                              unplacedTarget ? ' unplaced-target' : ''}${
                              hoverUnplaced && hoverPlacement?.ok ? ' unplaced-drop-ok' : ''}${
                              hoverUnplaced && hoverPlacement && !hoverPlacement.ok
                                ? ' unplaced-drop-bad' : ''}${
                              isFocused ? ' selected' : ''}${
                              isCreateTarget ? ' create-target' : ''}`}
                            id={`rack-u-${u}`}
                            style={spanH > 1 ? { gridRow: `span ${spanH}` } : undefined}
                            onDragOver={e => {
                              if (!isAdmin) return
                              // 用 dataTransfer.types 判定来源，避免 React state 更新时序问题
                              const fromUnplaced = e.dataTransfer.types
                                .includes('application/x-ipam-unplaced')
                              if (!dragId && !fromUnplaced) return
                              e.preventDefault()
                              e.dataTransfer.dropEffect = fromUnplaced
                                ? (placementCheck(u, dragHeight).ok ? 'move' : 'none')
                                : 'move'
                              if (dropU !== u) setDropU(u)
                            }}
                            onDragLeave={() => setDropU(v => v === u ? null : v)}
                            onDrop={e => handleDrop(u, e)}
                            onClick={() => { if (occ) focusDevice(occ); else clearPanel() }}
                            onDoubleClick={() => {
                              if (occ) {
                                if (isAdmin) editDevice(occ); else focusDevice(occ)
                              } else if (isAdmin) {
                                openCreate(u)
                              } else {
                                clearPanel()
                              }
                            }}>
                            {occ ? (
                              <div className={`rack-device${dragId === occ.id ? ' dragging' : ''}`}
                                draggable={isAdmin}
                                onDragStart={e => {
                                  if (!isAdmin) { e.preventDefault(); return }
                                  setDragId(occ.id)
                                  setUnmountCandidate(null)
                                  clearPanel()
                                  e.dataTransfer.effectAllowed = 'move'
                                  e.dataTransfer.setData('text/plain', occ.id)
                                  // 反向拖动下架的来源标记：右侧面板据此判定可否接收。
                                  // 汇总视图 / 只读账号不设置，拖到右侧也不会触发下架。
                                  if (canUnmount) {
                                    e.dataTransfer.setData('application/x-ipam-mounted', occ.id)
                                  }
                                }}
                                onDragEnd={endDrag}
                                title={`${occ.name} · ${uDisplay(occ)} · ${ASSET_ROLE_LABEL[occ.role || ''] ?? occ.role} · 拖动调整 U 位 / 拖到右侧面板下架 / 双击编辑`}>
                                <span className="rack-device-name">{occ.name}</span>
                                <span className="rack-device-meta mono">{occ.id}</span>
                                <span className="rack-device-u mono">{uDisplay(occ)}{spanH > 1 ? ` · ${spanH}U` : ''}</span>
                                <span className="rack-device-role">
                                  {ASSET_ROLE_LABEL[occ.role || ''] ?? occ.role ?? '—'}
                                </span>
                                <Tag text={ASSET_STATUS_LABEL[occ.status || ''] ?? occ.status ?? '—'}
                                  tone={toneOf(occ.status)} />
                                {isAdmin && <span className="rack-drag-handle" aria-hidden="true">⠿</span>}
                              </div>
                            ) : (
                              <span className="rack-empty"
                                title={isAdmin ? '双击可在此 U 位新增设备' : undefined}>
                                空闲
                              </span>
                            )}
                          </div>
                        )
                      })}
                    </div>
                    {/* 右侧立柱：每 U 一道刻度，标注 1U = 44.45mm */}
                    <div className="rack-side rack-side-right">
                      <div className="rack-rail-scale"
                        style={{ gridTemplateRows: `repeat(${slots.length}, ${RACK_DETAIL_SCALE.uPx}px)` }}>
                        {slots.map(u => <span className="rack-rail-tick" key={u} />)}
                      </div>
                      <span className="rack-side-note">1U = 44.45 mm</span>
                    </div>
                  </div>
                  <div className="rack-scale-caption" id="rack-scale-caption">
                    固定比例 · 1U {RACK_MM.uHeight} mm = {RACK_DETAIL_SCALE.uPx}px；
                    外壳 {RACK_MM.outerWidth} mm = {RACK_DETAIL_SCALE.outerPx.toFixed(0)}px；
                    安装区 {RACK_MM.mountWidth.toFixed(1)} mm = {RACK_DETAIL_SCALE.mountPx.toFixed(0)}px；
                    {mode === 'full'
                      ? `总高 ${units} U = ${rackHeightMm(units).toFixed(1)} mm`
                      : '仅已占用为紧凑列表，不代表机柜物理高度'}
                  </div>
                </div>
              </div>
            )}
          <div className="rack-elev-foot">
            <span className="muted">
              在线设备 {stats?.online ?? 0} 台 · 共 {stats?.device_count ?? 0} 台在架 · 占用 {stats?.used ?? 0} U
            </span>
            <button className="btn sm" onClick={reload}>
              <Icon name="refresh" size={13} />刷新
            </button>
          </div>
        </Card>

        <div className="rack-detail-side">
          {/* 未上架设备清单：既是「拖到左侧 U 位 = 上架」的来源，
              也是「机柜内设备拖进来 = 下架」的放置区。Card 不透传拖放事件，
              因此外层包一层 div 承载 dragover / dragleave / drop。 */}
          <div className="rack-unplaced-drop-wrap"
            onDragOver={handleUnmountDragOver}
            onDragLeave={handleUnmountDragLeave}
            onDrop={handleUnmountDrop}>
            <Card className={`rack-unplaced-card${unmountHover && canUnmount ? ' unmount-drop-active' : ''}`}
              title="未上架设备"
              hint={`${unplaced.length} 台待上架 · 拖到左侧上架 / 左侧拖入下架`}>
              {!canPlace && (
                <div className="rack-unplaced-note" id="rack-unplaced-note">
                  <Icon name="info" size={12} />
                  {!isAdmin
                    ? '只读账号不能上架 / 下架设备，清单仅供查看。'
                    : '当前为「全部 VRF」跨平面对比视图，上架 / 下架写操作已停用；请从顶栏选定具体地址平面后再拖动。'}
                </div>
              )}
              {/* 拖动中：整张卡片变成放置区，松开前不写库 */}
              {canUnmount && unmountHover && !unmountCandidate && (
                <div className="rack-unmount-hint" id="rack-unmount-hint">
                  <div className="rack-unmount-hint-title">↓ 松开即可下架</div>
                  <div className="rack-unmount-hint-meta">
                    {devices.find(d => d.id === dragId)?.name ?? dragId ?? '机柜内设备'}
                    {' · 只清机柜 / U 位，其余字段与高度保留'}
                  </div>
                </div>
              )}
              {/* 松开后：先弹页面内确认条，确认才执行下架 */}
              {canUnmount && unmountCandidate && (
                <div className="rack-unmount-confirm" id="rack-unmount-confirm">
                  <div className="rack-unmount-confirm-text">
                    <b>确认下架？</b>
                    <span>
                      将 <b>{unmountCandidate.name}</b> 从 {
                        unmountCandidate.height > 1
                          ? `U${unmountCandidate.u}–U${unmountCandidate.u + unmountCandidate.height - 1}`
                          : `U${unmountCandidate.u}`
                      } 移出机柜，设备会进入右侧「未上架设备」清单。只清机柜 / U 位，
                      其余字段与 {unmountCandidate.height}U 高度全部保留，之后可拖回左侧重新上架。
                    </span>
                  </div>
                  <div className="rack-unmount-confirm-actions">
                    <button type="button" className="btn sm primary"
                      id="rack-unmount-confirm-ok" disabled={busy}
                      onClick={() => { void runUnmount() }}>
                      {busy ? '处理中…' : '确认下架'}
                    </button>
                    <button type="button" className="btn sm ghost"
                      id="rack-unmount-confirm-cancel"
                      onClick={() => setUnmountCandidate(null)}>取消</button>
                  </div>
                </div>
              )}
              {unplaced.length === 0 ? (
                <div className="empty" id="rack-unplaced-empty">当前没有待上架设备</div>
              ) : (
                <div className="rack-unplaced-list" id="rack-unplaced-list">
                  {unplaced.map(d => {
                    const h = Math.max(1, Number(d.u_height) || 1)
                    return (
                      <div key={d.id}
                        className={`rack-unplaced-item${unplacedDragId === d.id ? ' dragging' : ''}`}
                        id={`rack-unplaced-${d.id}`}
                        draggable={canPlace}
                        onDragStart={e => {
                          if (!canPlace) { e.preventDefault(); return }
                          setUnplacedDragId(d.id)
                          setUnmountCandidate(null)
                          clearPanel()
                          e.dataTransfer.effectAllowed = 'move'
                          e.dataTransfer.setData('application/x-ipam-unplaced', d.id)
                          e.dataTransfer.setData('text/plain', d.id)
                        }}
                        onDragEnd={endDrag}
                        title={canPlace
                          ? `${d.name} · ${d.id} · ${h}U · 拖到左侧空闲 U 位上架`
                          : `${d.name} · ${d.id} · ${h}U`}>
                        <Icon name="cpu" size={13} />
                        <span className="rack-unplaced-name">{d.name}</span>
                        <span className="rack-unplaced-id mono">{d.id}</span>
                        <span className="rack-unplaced-h mono">{h}U</span>
                        {!writable && <span className="rack-unplaced-vrf mono">{d.vrf}</span>}
                        <Tag text={ASSET_STATUS_LABEL[d.status || ''] ?? d.status ?? '—'}
                          tone={toneOf(d.status)} />
                        {canPlace && <span className="rack-unplaced-grip" aria-hidden="true">⠿</span>}
                      </div>
                    )
                  })}
                </div>
              )}
              <div className="rack-unplaced-foot" id="rack-unplaced-foot">
                {canPlace
                  ? '按住条目拖到左侧机柜的空闲 U 位即可上架；多 U 设备按标注高度连续占用，目标被占用或越界会拒绝并提示。也可把左侧机柜内的设备拖到本面板下架，松开后需再确认一次。'
                  : '上架 / 下架需要在具体 VRF 地址平面下由管理员操作。'}
              </div>
            </Card>
          </div>

          <Card className="rack-detail-panel"
            title={creating !== null ? `在 U${creating} 新增设备`
              : editing ? `编辑设备 · ${selected?.name}`
                : selected ? `设备详情 · ${selected.name}` : '设备详情'}
            hint={creating !== null ? `目标机柜 ${rack?.name ?? rackId}`
              : selected ? `编号 ${selected.id} · 当前 ${uDisplay(selected)}`
                : '单击查看 · 双击编辑 / 新增'}
            extra={(editing || creating !== null) && isAdmin ? (
              <span className="rack-edit-head">
                {editing && <span className="hint">编号 {selected?.id}</span>}
                <button type="submit"
                  form={editing ? 'rack-device-form' : 'rack-create-form'}
                  className="btn sm primary"
                  id={editing ? 'rack-device-save-top' : 'rack-create-save-top'}
                  disabled={busy}>
                  {busy ? '处理中…' : (editing ? '保存' : '新增')}
                </button>
              </span>
            ) : undefined}>

            {creating !== null ? (
              <form id="rack-create-form" onSubmit={saveNewDevice}>
                <div className="field rack-new-id-field">
                  <label>设备编号 <span className="req">*</span></label>
                  <input id="rack-new-id" value={newId}
                    onChange={e => setNewId(e.target.value)}
                    placeholder="例如 DEV-0013" />
                  <div className="help">已自动建议下一个可用编号；仅支持字母、数字、. _ -，长度 2–48。</div>
                </div>
                <div className="rack-form-divider">设备信息</div>
                <div className="form-grid rack-device-form-grid">
                  {fields.map(f => renderField(f, 'create'))}
                </div>
                {formError && <div className="check-note bad" id="rack-device-error">{formError}</div>}
                <div className="drawer-actions">
                  <button type="button" className="btn ghost"
                    id="rack-create-cancel" onClick={clearPanel}>取消</button>
                  <button type="submit" className="btn primary" id="rack-create-save" disabled={busy}>
                    {busy ? '创建中…' : '新增设备'}
                  </button>
                </div>
              </form>
            ) : !selected ? (
              <div className="empty">
                单击设备查看只读详情；{isAdmin
                  ? '双击设备进入编辑，双击空闲 U 位可在此新增设备。'
                  : '当前为只读账号，仅可查看。'}
              </div>
            ) : editing ? (
              <form id="rack-device-form" onSubmit={saveDevice}>
                <div className="field rack-new-id-field">
                  <label>设备编号 <b className="req">*</b></label>
                  <input id="rack-device-id" value={newId} maxLength={48}
                    onChange={e => setNewId(e.target.value)}
                    placeholder="例如 DEV-0013" />
                  <div className="help">可再次编辑；保存后自动同步链路端点等引用。</div>
                </div>
                <div className="rack-device-facts">
                  <span>原编号 <b className="mono">{selected.id}</b></span>
                  <span>{ASSET_ROLE_LABEL[selected.role || ''] ?? selected.role ?? '—'}</span>
                  {selected.mgmt_ip && <span className="mono">{selected.mgmt_ip}</span>}
                  {selected.prefix_cidr && (
                    <span className="mono">{selected.prefix_cidr}
                      {selected.ipam_registered && <Tag text="已登记" tone="teal" />}
                    </span>
                  )}
                </div>
                <div className="form-grid rack-device-form-grid">
                  {fields.map(f => renderField(f, 'edit'))}
                </div>
                {formError && <div className="check-note bad" id="rack-device-error">{formError}</div>}
                <div className="drawer-actions">
                  <button type="button" className="btn ghost"
                    id="rack-device-cancel" onClick={clearPanel}>取消选中</button>
                  <button type="submit" className="btn primary" id="rack-device-save" disabled={busy}>
                    {busy ? '保存中…' : '保存修改'}
                  </button>
                </div>
              </form>
            ) : (
              <div className="rack-readonly-view" id="rack-device-readonly">
                <div className="rack-device-facts">
                  <span><b className="mono">{selected.id}</b></span>
                  <Tag text={ASSET_STATUS_LABEL[selected.status || ''] ?? selected.status ?? '—'}
                    tone={toneOf(selected.status)} />
                  <span>{uDisplay(selected)}</span>
                </div>
                <div className="rack-info-list">
                  <div><span>设备名称</span><b>{selected.name}</b></div>
                  <div><span>角色</span><b>{ASSET_ROLE_LABEL[selected.role || ''] ?? selected.role ?? '—'}</b></div>
                  <div><span>厂商 / 型号</span><b>{[selected.vendor, selected.model].filter(Boolean).join(' ') || '—'}</b></div>
                  <div><span>管理 IP</span><b className="mono">{selected.mgmt_ip || '—'}</b></div>
                  <div><span>所属地址段</span><b className="mono">{selected.prefix_cidr || '—'}
                    {selected.ipam_registered && <Tag text="已登记" tone="teal" />}</b></div>
                  <div><span>所属平面</span><b className="mono">{selected.vrf || '—'}</b></div>
                  <div><span>负责人</span><b>{selected.owner || '—'}</b></div>
                  <div><span>备注</span><b>{selected.note || '—'}</b></div>
                </div>
                <div className="rack-readonly-hint">
                  <Icon name="info" size={13} />
                  {!isAdmin
                    ? '只读账号：不能编辑设备或调整 U 位。'
                    : canUnmount
                      ? '双击左侧该设备可编辑；拖动设备可调整 U 位，或拖到右侧「未上架设备」面板下架（松开后需再确认一次），松开鼠标后自动取消选中。'
                      : '双击左侧该设备可编辑；拖动设备可调整 U 位，松开鼠标后自动取消选中。当前为汇总视图，不能下架。'}
                </div>
                <div className="drawer-actions">
                  <button type="button" className="btn ghost" onClick={clearPanel}>取消选中</button>
                </div>
              </div>
            )}
          </Card>

          <Card title="机柜信息" hint="位置与容量">
            <div className="rack-info-list">
              <div><span>机柜编号</span><b className="mono">{rackId}</b></div>
              <div><span>所属位置</span><b>{rack?.location_name ?? '—'}</b></div>
              <div><span>容量 / 供电</span><b className="mono">{units} U / {rack?.power_kw ?? '—'} kW</b></div>
              <div><span>在架设备</span><b className="mono">{stats?.device_count ?? 0} 台 / {stats?.used ?? 0} U</b></div>
              <div><span>运行状态</span><b>{ASSET_STATUS_LABEL[rack?.status || ''] ?? rack?.status ?? '—'}</b></div>
              {rack?.note && <div><span>备注</span><b>{rack.note}</b></div>}
            </div>
            {isAdmin && (
              <div className="asset-id-editor" id="rack-id-editor">
                {rackIdEditor ? (
                  <form onSubmit={saveRackId}>
                    <div className="field rack-new-id-field">
                      <label>机柜编号 <b className="req">*</b></label>
                      <input id="rack-id-input" value={rackIdDraft} maxLength={48}
                        onChange={e => setRackIdDraft(e.target.value)} />
                      <div className="help">可再次编辑；保存后自动同步设备所属机柜引用，并更新当前页面链接。</div>
                    </div>
                    {rackIdError && <div className="check-note bad" id="rack-id-error">{rackIdError}</div>}
                    <div className="inline">
                      <button type="submit" className="btn sm primary" id="rack-id-save"
                        disabled={rackIdBusy}>{rackIdBusy ? '保存中…' : '保存编号'}</button>
                      <button type="button" className="btn sm ghost" id="rack-id-cancel"
                        onClick={() => setRackIdEditor(false)}>取消</button>
                    </div>
                  </form>
                ) : (
                  <button className="btn sm ghost" id="rack-id-edit" onClick={openRackIdEditor}>
                    <Icon name="edit" size={12} />编辑机柜编号
                  </button>
                )}
              </div>
            )}
            <div className="asset-rel-actions">
              <button className="btn sm" onClick={() => onNavigate('devices')}>设备清单</button>
              <button className="btn sm" onClick={() => onNavigate('locations')}>位置层级</button>
            </div>
          </Card>
        </div>
      </div>
    </div>
  )
}
