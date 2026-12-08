import { useCallback, useEffect, useMemo, useRef, useState,
  type FormEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { api } from '../api'
import { useAuth } from '../auth'
import { Drawer, Icon, MiniStat, Tag } from '../components/ui'
import type {
  AssetOption, TopologyCatalog, TopologyDetail, TopologyListData, TopologyNode,
  TopologyPayload, TopologySummary, TopologyManualEdge, TopologyGroup,
  TopologyGroupPayload, TopologyLayoutDirection, View,
} from '../types'
import type { ViewProps } from './shared'

const NODE_W = 150
const NODE_H = 46
/** 网格吸附步长与缩放边界：滚轮 / 捏合 / 按钮缩放共用。 */
const GRID = 20
const MIN_VIEW_W = 120
const MAX_VIEW_W = 20000
const MANUAL_EDGE_COLOR = '#6D5BD0'
const GROUP_COLORS = ['#7C9CC4', '#0F6E56', '#BA7517', '#6D5BD0', '#B4475B']

function clampW(w: number) {
  return Math.min(MAX_VIEW_W, Math.max(MIN_VIEW_W, w))
}
const ROLE_LABEL: Record<string, string> = {
  core: '核心交换机', aggregation: '汇聚交换机', access: '接入交换机',
  router: '路由器', firewall: '防火墙', server: '服务器',
  load_balancer: '负载均衡', other: '其它',
}

type Selection = { type: 'node' | 'edge' | 'manual' | 'group'; id: string } | null
type EditorMode = { mode: 'create' | 'rename'; id?: string } | null
/** 撤销快照：一次写操作前的关键状态，撤销时按「结构 → 坐标 → 覆盖层」顺序回放。 */
type UndoSnapshot = {
  label: string
  nodes: { device_id: string; x: number; y: number; pinned: number }[]
  device_ids: string[]
  root_mode: 'auto' | 'manual'
  root_device_id: string | null
  layout_direction: TopologyLayoutDirection
  manual_edges: TopologyManualEdge[]
  groups: TopologyGroup[]
}
type InfoCard = { type: 'node' | 'edge' | 'manual' | 'group'; id: string; x: number; y: number } | null
type FormState = {
  name: string
  description: string
  vrf: string
  root_mode: 'auto' | 'manual'
  root_device_id: string
  device_ids: string[]
  /** 新建拓扑的树方向；用户已选「横向树 + 自适应连线」，新建默认横向 */
  layout_direction: TopologyLayoutDirection
}

const EMPTY_FORM: FormState = {
  name: '', description: '', vrf: 'default',
  root_mode: 'auto', root_device_id: '', device_ids: [],
  layout_direction: 'horizontal',
}

function shortTime(value?: string | null) {
  return value ? value.slice(5, 16) : '—'
}

function escapeXml(value: string) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/** 所有节点的实际包围盒（含被手动拖到自动画布之外的固定节点，坐标可能为负）。 */
function contentBounds(nodes: TopologyNode[], canvas: { width: number; height: number }) {
  if (!nodes.length) return { minX: 0, minY: 0, maxX: canvas.width, maxY: canvas.height }
  return {
    minX: Math.min(...nodes.map(n => n.x - NODE_W / 2)),
    minY: Math.min(...nodes.map(n => n.y)),
    maxX: Math.max(...nodes.map(n => n.x + NODE_W / 2)),
    maxY: Math.max(...nodes.map(n => n.y + NODE_H)),
  }
}

/** 按容器宽高比生成等比 viewBox，使包围盒内容居中且完整可见（不裁切、不留半边空白）。 */
function fitViewport(nodes: TopologyNode[], canvas: { width: number; height: number },
  cw: number, ch: number) {
  const b = contentBounds(nodes, canvas)
  const pad = 64
  const bw = Math.max(1, b.maxX - b.minX) + pad * 2
  const bh = Math.max(1, b.maxY - b.minY) + pad * 2
  const w0 = Math.max(1, cw), h0 = Math.max(1, ch)
  const scale = Math.max(bw / w0, bh / h0)
  const w = w0 * scale, h = h0 * scale
  const cx = (b.minX + b.maxX) / 2, cy = (b.minY + b.maxY) / 2
  return { x: cx - w / 2, y: cy - h / 2, w, h }
}

/** 拖动节点时，与另一节点对齐位置相差不到 7 屏幕像素就自动吸附。 */
const SNAP_PX = 7
type Guides = { vx: number | null; hy: number | null }

/**
 * 所有节点尺寸一致（NODE_W × NODE_H），因此比较中心 x / 顶部 y 就等价于
 * 左 / 右 / 水平居中与垂直居中对齐。返回需要吸附到的坐标，
 * 同时用来画贯穿画布的参考线；没有任何接近的邻居时两个值都为 null。
 */
function computeGuides(nodes: TopologyNode[], dragId: string, x: number, y: number,
  threshold: number): Guides {
  let vx: number | null = null, hy: number | null = null
  let bestX = threshold, bestY = threshold
  for (const n of nodes) {
    if (n.id === dragId) continue
    const dx = Math.abs(n.x - x)
    if (dx <= bestX) { bestX = dx; vx = n.x }
    const dy = Math.abs(n.y - y)
    if (dy <= bestY) { bestY = dy; hy = n.y }
  }
  return { vx, hy }
}

/**
 * 自适应正交连线：按两端节点的实际相对方位自动选择最近的一条边出线。
 *
 * 旧实现固定「父节点底部出线 → 垂直 → 水平 → 垂直到子节点」，节点一旦被手动拖到
 * 父节点左侧 / 上方，就会折回、水平段互相重叠甚至穿过节点——这正是连线变形的根因，
 * 与树是纵向还是横向无关。这里改按两端包围盒的净间隙决定主出线方向：
 *   - 水平净间隙更大 → 左 / 右出线，中点走竖向干线（3 段 S 形折线）；
 *   - 垂直净间隙更大 → 上 / 下出线，中点走横向干线；
 *   - 两轴都重叠（节点被拖到相交 / 紧贴）→ 走包围盒外侧通道 4 段绕行，不穿节点。
 * 无论纵向树、横向树还是任意手动坐标，都走同一套规则；画布渲染与导出 SVG 共用。
 */
function adaptiveEdgePath(a: TopologyNode, b: TopologyNode) {
  const halfW = NODE_W / 2, halfH = NODE_H / 2
  const acx = a.x, acy = a.y + halfH
  const bcx = b.x, bcy = b.y + halfH
  const dx = bcx - acx, dy = bcy - acy
  // 包围盒在各轴上的净间隙：> 0 表示该轴完全错开，中间有可用的正交通道
  const gapX = Math.abs(dx) - NODE_W
  const gapY = Math.abs(dy) - NODE_H
  const LANE = 28 // 绕行通道相对包围盒的外扩距离

  if (gapX > 0 || gapY > 0) {
    if (gapX >= gapY) {
      // 水平主干：a 左 / 右边出，b 右 / 左边入，中点竖线落在两节点之间的空隙
      const sign = dx >= 0 ? 1 : -1
      const sx = acx + sign * halfW
      const ex = bcx - sign * halfW
      const midX = (sx + ex) / 2
      return { d: `M ${sx} ${acy} H ${midX} V ${bcy} H ${ex}`,
        labelX: midX, labelY: (acy + bcy) / 2 }
    }
    // 垂直主干：a 上 / 下边出，b 下 / 上边入，中点横线落在两节点之间的空隙
    const sign = dy >= 0 ? 1 : -1
    const sy = acy + sign * halfH
    const ey = bcy - sign * halfH
    const midY = (sy + ey) / 2
    return { d: `M ${acx} ${sy} V ${midY} H ${bcx} V ${ey}`,
      labelX: (acx + bcx) / 2, labelY: midY }
  }

  // 两轴都重叠：节点相交 / 紧贴。从远离 b 的一侧出 a，绕到包围盒外侧通道，
  // 再从 b 的外侧边进入；每一段都走在两个节点之外，不会穿过任何一个节点。
  const outwardY = dy >= 0 ? a.y - LANE : a.y + NODE_H + LANE
  const outwardX = dx >= 0
    ? Math.max(a.x, b.x) + halfW + LANE
    : Math.min(a.x, b.x) - halfW - LANE
  const enterX = bcx + (dx >= 0 ? halfW : -halfW)
  const startY = dy >= 0 ? a.y : a.y + NODE_H
  return {
    d: `M ${acx} ${startY} V ${outwardY} H ${outwardX} V ${bcy} H ${enterX}`,
    labelX: (acx + outwardX) / 2, labelY: outwardY,
  }
}

/** 导出用的纯静态 SVG：不依赖页面样式，下载后可直接打开或贴进文档。
 *  除原有树形连线外，还包含手工连线 / 自由分组、全部链路带宽标注与图例。 */
function buildExportSvg(detail: TopologyDetail, nodes: TopologyNode[]) {
  // 固定节点可被拖到自动画布左侧 / 上方，用包围盒整体平移避免导出时被裁掉。
  const b = contentBounds(nodes, detail.canvas)
  const ox = Math.round(-b.minX + 40)
  const oy = Math.round(-b.minY + 70)
  const width = Math.ceil(b.maxX - b.minX + 80)
  const height = Math.ceil(b.maxY - b.minY + 150)
  const byId = new Map(nodes.map(n => [n.id, n]))
  const bandwidth = detail.edges.reduce((s, e) => s + (Number(e.bandwidth_gbps) || 0), 0)
  const out: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<rect width="100%" height="100%" fill="#FFFFFF"/>`,
    `<text x="24" y="30" font-size="16" fill="#1B2430">${escapeXml(detail.name)}</text>`,
    `<text x="24" y="50" font-size="11" fill="#5B6879">VRF ${escapeXml(detail.vrf)} · ${nodes.length} 台设备 · ${detail.edges.length} 条链路 · 合计 ${bandwidth}G · ${detail.layout_direction === 'horizontal' ? '横向树' : '纵向树'} · 连线自适应路由 · 根设备 ${escapeXml(byId.get(detail.resolved_root ?? '')?.name ?? '自动')}</text>`,
    `<g transform="translate(${ox},${oy})">`,
  ]
  // 自由分组框放在最底层，颜色与画布一致
  for (const g of detail.groups ?? []) {
    out.push(`<rect x="${g.x}" y="${g.y}" width="${g.w}" height="${g.h}" rx="12" fill="${g.color}" fill-opacity="0.08" stroke="${g.color}" stroke-dasharray="6 4"/>`)
    out.push(`<text x="${g.x + 8}" y="${g.y + 16}" font-size="11" fill="${g.color}">${escapeXml(g.name)} · ${g.device_ids.length} 台</text>`)
  }
  for (const e of detail.edges) {
    const a = byId.get(e.local_device_id)
    const b = byId.get(e.remote_device_id)
    if (!a || !b) continue
    const stroke = e.edge_role === 'tree' ? '#185FA5' : '#BA7517'
    const dash = e.edge_role === 'tree' ? '' : ' stroke-dasharray="5 4"'
    // 树边与附加链路统一按实际坐标自适应路由，不再固定从父节点底部出线
    const { d: path, labelX, labelY } = adaptiveEdgePath(a, b)
    out.push(`<path d="${path}" fill="none" stroke="${stroke}" stroke-width="1.3"${dash}/>`)
    out.push(`<text x="${labelX}" y="${labelY - 5}" font-size="10" text-anchor="middle" fill="#5B6879">${escapeXml(String(e.bandwidth_gbps))}G · ${escapeXml(e.local_port || '')}/${escapeXml(e.remote_port || '')}</text>`)
  }
  // 手工连线：紫色点划线，与自动链路视觉区分
  for (const e of detail.manual_edges ?? []) {
    const a = byId.get(e.local_device_id)
    const b = byId.get(e.remote_device_id)
    if (!a || !b) continue
    const path = `M ${a.x} ${a.y + NODE_H / 2} L ${b.x} ${b.y + NODE_H / 2}`
    out.push(`<path d="${path}" fill="none" stroke="${MANUAL_EDGE_COLOR}" stroke-width="1.8" stroke-dasharray="2 4"/>`)
    if (e.label) {
      out.push(`<text x="${(a.x + b.x) / 2}" y="${(a.y + b.y) / 2 + NODE_H / 2 - 6}" font-size="10" text-anchor="middle" fill="${MANUAL_EDGE_COLOR}">${escapeXml(e.label)}</text>`)
    }
  }
  for (const n of nodes) {
    const x = n.x - NODE_W / 2
    const fill = n.is_root ? '#B5D4F4' : '#E6F1FB'
    const border = n.is_root ? '#185FA5' : '#85B7EB'
    out.push(`<rect x="${x}" y="${n.y}" width="${NODE_W}" height="${NODE_H}" rx="8" fill="${fill}" stroke="${border}"/>`)
    out.push(`<text x="${x + 10}" y="${n.y + 19}" font-size="12" fill="#1B2430">${escapeXml(n.name)}</text>`)
    out.push(`<text x="${x + 10}" y="${n.y + 35}" font-size="10" fill="#5B6879">${escapeXml(ROLE_LABEL[n.role] ?? n.role)} · ${escapeXml(n.mgmt_ip || '无 IP')}</text>`)
    if (n.pinned) out.push(`<circle cx="${x + NODE_W - 12}" cy="${n.y + 34}" r="3.5" fill="#BA7517"/>`)
  }
  out.push('</g>')
  // 图例：色块 + 说明，固定画在右下角
  const legend: [string, string][] = [
    ['#B5D4F4', '根设备'], ['#E6F1FB', '普通设备'], ['#185FA5', '生成树链路'],
    ['#BA7517', '附加链路 / 手动坐标'], [MANUAL_EDGE_COLOR, '手工连线'],
    ['#7C9CC4', '自由分组'],
  ]
  const lx = 24, ly = height - 18 - legend.length * 15
  legend.forEach(([color, text], i) => {
    const rowY = ly + i * 15
    out.push(`<rect x="${lx}" y="${rowY - 9}" width="11" height="11" rx="2" fill="${color}" stroke="#FFFFFF"/>`)
    out.push(`<text x="${lx + 17}" y="${rowY}" font-size="10" fill="#5B6879">${escapeXml(text)}</text>`)
  })
  out.push(`<text x="${Math.max(24, width - 220)}" y="${height - 12}" font-size="10" fill="#93A0B0">导出时间 ${escapeXml(new Date().toLocaleString('zh-CN'))}</text>`)
  out.push('</svg>')
  return out.join('')
}

/** SVG → PNG：同源 blob 加载进 Image 再画到 2 倍高清 canvas，无第三方依赖。 */
function downloadPng(name: string, svg: string) {
  const wm = /width="(\d+)"/.exec(svg), hm = /height="(\d+)"/.exec(svg)
  const w = Number(wm?.[1] ?? 1200), h = Number(hm?.[1] ?? 800)
  const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const img = new Image()
  img.onload = () => {
    try {
      const scale = 2
      const canvas = document.createElement('canvas')
      canvas.width = w * scale
      canvas.height = h * scale
      const ctx = canvas.getContext('2d')
      if (!ctx) return
      ctx.scale(scale, scale)
      ctx.fillStyle = '#FFFFFF'
      ctx.fillRect(0, 0, w, h)
      ctx.drawImage(img, 0, 0, w, h)
      canvas.toBlob(png => {
        if (!png) return
        const pngUrl = URL.createObjectURL(png)
        const link = document.createElement('a')
        link.href = pngUrl
        link.download = `${name.replace(/[\\/:*?"<>|]/g, '_')}.png`
        document.body.appendChild(link)
        link.click()
        link.remove()
        window.setTimeout(() => URL.revokeObjectURL(pngUrl), 1000)
      }, 'image/png')
    } finally { URL.revokeObjectURL(url) }
  }
  img.onerror = () => URL.revokeObjectURL(url)
  img.src = url
}

function downloadSvg(name: string, content: string) {
  const blob = new Blob([content], { type: 'image/svg+xml;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = `${name.replace(/[\\/:*?"<>|]/g, '_')}.svg`
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/**
 * 编辑页可能开在另一个 web 标签里。写操作完成后广播一次，
 * 让原标签的只读展示页 / 列表页同步刷新，避免关掉编辑标签后看到的还是旧坐标。
 * 每个标签复用同一个常驻 channel：既保证 postMessage 后消息能投递完
 * （不会被 close 掐断），又因「同一对象不回投给自己」而不会让编辑页重复刷新。
 */
let topoChangeChannel: BroadcastChannel | null = null
function topoChannel(): BroadcastChannel | null {
  if (typeof BroadcastChannel === 'undefined') return null
  try {
    if (!topoChangeChannel) topoChangeChannel = new BroadcastChannel('ipam-topology')
    return topoChangeChannel
  } catch { return null }
}
function broadcastTopologyChange(id: string) {
  topoChannel()?.postMessage({ type: 'topology-updated', id })
}

/** 拓扑功能：列表 → 只读展示页（自动适应缩放）→ 新标签全屏编辑页。数据与坐标均由后端持久化。 */
export default function TopologyView({ notify, onChanged, refreshKey, onNavigate,
  topologyId = null, editMode = false, fullscreen = false,
  onOpenTopology, onCloseTopology }: ViewProps & {
  onNavigate?: (view: View) => void
  /** 由 App 的 hash 路由驱动：null 为列表，非空为对应拓扑的二级页面 */
  topologyId?: string | null
  editMode?: boolean
  /** 编辑页是否处于新标签的全屏大画幅模式（由 App 依据 /edit 路由判定） */
  fullscreen?: boolean
  onOpenTopology?: (id: string) => void
  onCloseTopology?: () => void
}) {
  const { isAdmin, vrf: currentPlane, setVrf } = useAuth()
  const [list, setList] = useState<TopologyListData | null>(null)
  const [detail, setDetail] = useState<TopologyDetail | null>(null)
  const [nodes, setNodes] = useState<TopologyNode[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [keyword, setKeyword] = useState('')
  /** 设备池「按位置筛选」：'all' 全部 / '__none__' 未指定位置 / 其余为位置 id */
  const [locationFilter, setLocationFilter] = useState('all')
  /** 资产位置树（含完整路径），用于生成层级下拉与「选父级包含下级」 */
  const [locationOptions, setLocationOptions] = useState<AssetOption[]>([])
  const [selection, setSelection] = useState<Selection>(null)
  const [editor, setEditor] = useState<EditorMode>(null)
  const [form, setForm] = useState<FormState>(EMPTY_FORM)
  const [catalog, setCatalog] = useState<TopologyCatalog | null>(null)
  const [viewport, setViewport] = useState({ x: 0, y: 0, w: 1000, h: 560 })
  const [confirmRelayout, setConfirmRelayout] = useState(false)
  /** 属性面板根节点下拉的本地草稿值：只在详情变化时才同步，
   *  这样「选了新根 → 弹确认」期间下拉不会被受控组件强制跳回，取消也能精确回退。 */
  const [rootSelect, setRootSelect] = useState('')
  /** 改根节点会清掉全部手动固定坐标，先弹确认条（与「重新布局」同一套交互） */
  const [confirmRoot, setConfirmRoot] = useState(false)
  // 加载完成 / 编辑完成后触发一次自动适应；不监听 nodes，避免拖动时反复重置视图
  const [fitTick, setFitTick] = useState(0)
  // 拖空白处平移画布；拖节点靠近其它节点时显示对齐参考线并吸附
  const [panning, setPanning] = useState(false)
  const [guides, setGuides] = useState<Guides | null>(null)
  const svgRef = useRef<SVGSVGElement | null>(null)
  const canvasRef = useRef<HTMLDivElement | null>(null)
  const dragRef = useRef<{
    ids: string[]; anchorId: string; start: Map<string, { x: number; y: number }>
    dx: number; dy: number; moved: boolean; snapshot: UndoSnapshot
  } | null>(null)
  // 固定的「按下瞬间」坐标变换：pan 过程中 viewBox 会变，不能用实时 CTM 换算，否则抖动
  const panRef = useRef<{
    inverse: DOMMatrix; ox: number; oy: number
    vx: number; vy: number; moved: boolean
  } | null>(null)

  // ---- A1：缩放指示 / 重置视图 / 滚轮缩放 ----
  /** 适应画布时的 viewBox 宽度作为 100% 基准，用于显示缩放百分比。 */
  const [zoomBase, setZoomBase] = useState(1000)
  // ---- A2：设备池批量勾选 + 新建拓扑弹窗筛选 ----
  const [createKeyword, setCreateKeyword] = useState('')
  const [createLocation, setCreateLocation] = useState('all')
  // ---- B1：撤销 ----
  const [undoStack, setUndoStack] = useState<UndoSnapshot[]>([])
  // ---- B2：多选 / 批量移动 / 对齐分布 / 网格吸附 ----
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [gridSnap, setGridSnap] = useState(false)
  const [marquee, setMarquee] = useState<{ x1: number; y1: number; x2: number; y2: number } | null>(null)
  const marqueeRef = useRef<{ x1: number; y1: number; x2: number; y2: number } | null>(null)
  // ---- C1：只读页悬浮信息 ----
  const [hoverInfo, setHoverInfo] = useState<{ x: number; y: number; title: string; lines: string[] } | null>(null)
  const [infoCard, setInfoCard] = useState<InfoCard>(null)
  // ---- C2：手工连线 / 自由分组 ----
  const [toolMode, setToolMode] = useState<'select' | 'link'>('select')
  const [linkFrom, setLinkFrom] = useState<string | null>(null)
  const [groups, setGroups] = useState<TopologyGroup[]>([])
  const groupDragRef = useRef<{
    id: string; sx: number; sy: number
    nodeStarts: Map<string, { x: number; y: number }>
    frameStart: { x: number; y: number }; moved: boolean; snapshot: UndoSnapshot
  } | null>(null)
  // ---- C3：键盘与触屏（双指捏合缩放） ----
  const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map())
  const pinchRef = useRef<{ dist: number; viewport: { x: number; y: number; w: number; h: number };
    cx: number; cy: number } | null>(null)

  const loadList = useCallback(async () => {
    try {
      setList(await api.topologies())
    } catch (err) {
      notify(String(err), 'error')
    } finally {
      setLoading(false)
    }
  }, [notify])

  useEffect(() => { loadList() }, [loadList, refreshKey])

  // 设备池的位置下拉复用资产位置树：只有完整路径才能做「选父级一并包含所有下级位置」。
  // 位置是平面无关的物理资源，任何 VRF 平面下都返回同一棵树；请求失败时
  // locationChoices 会自动回退到「按设备池里出现过的位置精确筛选」，筛选依然可用。
  useEffect(() => {
    let alive = true
    void api.assets('locations')
      .then(data => { if (alive) setLocationOptions(data.options?.locations ?? []) })
      .catch(() => { if (alive) setLocationOptions([]) })
    return () => { alive = false }
  }, [])

  // 换一张拓扑时回到「全部位置」，避免上一张图的选择残留导致设备列表看似为空
  useEffect(() => { setLocationFilter('all') }, [topologyId])

  /**
   * autoFit=false 用于编辑过程中的保存：数据照常刷新，但视图不跳，避免拖动后画面重排。
   * resetSelection=true 只在「换一张拓扑 / 首次打开」时传；其余保存类刷新必须保留
   * 当前选中的节点 / 连线，否则拖完节点属性面板会立刻跳回「拓扑概况」。
   */
  const loadDetail = useCallback(async (id: string, autoFit = true, resetSelection = false) => {
    setBusy(true)
    try {
      const next = await api.topology(id)
      setDetail(next)
      setNodes(next.nodes.map(n => ({ ...n })))
      setGroups(next.groups.map(g => ({ ...g, device_ids: [...g.device_ids] })))
      if (resetSelection) {
        setSelection(null)
        setSelectedIds([])
        setInfoCard(null)
        setUndoStack([])
      } else {
        // 保留仍然存在的选中对象；设备 / 链路 / 手工连线 / 分组被移出这张图时清掉失效的选中态
        setSelection(prev => {
          if (!prev) return null
          if (prev.type === 'node') return next.nodes.some(n => n.id === prev.id) ? prev : null
          if (prev.type === 'edge') return next.edges.some(e => e.id === prev.id) ? prev : null
          if (prev.type === 'manual') return next.manual_edges.some(e => e.id === prev.id) ? prev : null
          return next.groups.some(g => g.id === prev.id) ? prev : null
        })
        setSelectedIds(prev => prev.filter(id => next.nodes.some(n => n.id === id)))
      }
      setConfirmRelayout(false)
      setConfirmRoot(false)
      // 数据到位后触发一次自动适应（effect 里等 DOM 渲染完再量容器尺寸）
      if (autoFit) setFitTick(t => t + 1)
      return next
    } catch (err) {
      notify(String(err), 'error')
      return null
    } finally {
      setBusy(false)
    }
  }, [notify])

  // hash 路由是详情数据来源：#topology/<id> 与 #topology/<id>/edit 共用同一份详情。
  // 只有「首次打开 / 换一张拓扑 / 页面刷新恢复」才自动适应；顶栏刷新与编辑保存保持当前缩放。
  const loadedIdRef = useRef<string | null>(null)
  useEffect(() => {
    if (topologyId) {
      const fresh = loadedIdRef.current !== topologyId
      loadedIdRef.current = topologyId
      // 只有换拓扑 / 首次打开才重置选中；顶栏刷新与编辑保存保留当前选中
      void loadDetail(topologyId, fresh, fresh)
    } else {
      loadedIdRef.current = null
      setDetail(null)
      setNodes([])
      setGroups([])
      setSelection(null)
      setSelectedIds([])
      setInfoCard(null)
      setUndoStack([])
      setConfirmRelayout(false)
      setConfirmRoot(false)
    }
  }, [topologyId, refreshKey, loadDetail])

  // 根节点下拉草稿：详情（拓扑）变化时才同步，确认期间不被覆盖；保存失败由 changeRoot 回滚
  useEffect(() => {
    setRootSelect(detail?.root_mode === 'manual' ? (detail.root_device_id ?? '') : '')
  }, [detail])

  /** 应用一次适应结果，同时把该宽度记为 100% 基准（缩放指示用）。 */
  const applyFit = useCallback((v: { x: number; y: number; w: number; h: number }) => {
    setZoomBase(v.w)
    setViewport(v)
  }, [])

  // 打开 / 刷新 / 编辑完成后按「所有节点实际坐标」自动适应画布，完整显示被拖出去的节点。
  // 双 rAF 等 SVG 挂载并拿到真实尺寸；只依赖 fitTick，拖动节点不会反复重置视图。
  useEffect(() => {
    if (!fitTick || !detail) return
    let second = 0
    const first = window.requestAnimationFrame(() => {
      second = window.requestAnimationFrame(() => {
        const rect = svgRef.current?.getBoundingClientRect()
        const cw = rect && rect.width > 1 ? rect.width : 900
        const ch = rect && rect.height > 1 ? rect.height : 560
        applyFit(fitViewport(nodes, detail.canvas, cw, ch))
      })
    })
    return () => {
      window.cancelAnimationFrame(first)
      if (second) window.cancelAnimationFrame(second)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fitTick])

  const canEdit = Boolean(isAdmin && detail?.writable)
  // 编辑页形态由 hash 路由决定；只读账号 / 跨平面汇总视图即使拿到 /edit 链接也保持只读
  const isEdit = Boolean(editMode && canEdit)
  /** 当前生效的根节点下拉值（自动 = 空串），用于判断用户是否真的改了根节点 */
  const rootCurrent = detail?.root_mode === 'manual' ? (detail.root_device_id ?? '') : ''

  // 编辑标签里的写操作完成后，同步刷新其它标签的只读展示页 / 列表页。
  // 只读详情页重新取数并自动 fit，才能按编辑后的新坐标完整显示；编辑态保持当前视图不跳。
  // 复用单例 channel：postMessage 不会回投给同一对象，故编辑页自己不会重复取数。
  useEffect(() => {
    const ch = topoChannel()
    if (!ch) return
    const onMessage = (e: MessageEvent) => {
      const data = e.data as { type?: string; id?: string } | null
      if (data?.type !== 'topology-updated') return
      if (topologyId && topologyId === data.id) void loadDetail(topologyId, !editMode)
      else if (!topologyId) void loadList()
    }
    ch.addEventListener('message', onMessage)
    return () => ch.removeEventListener('message', onMessage)
  }, [editMode, topologyId, loadDetail, loadList])

  const backToList = () => {
    setDetail(null)
    setNodes([])
    setGroups([])
    setSelection(null)
    setSelectedIds([])
    setInfoCard(null)
    setUndoStack([])
    setConfirmRelayout(false)
    setConfirmRoot(false)
    onCloseTopology?.()
  }
  const openTopology = (id: string) => {
    if (onOpenTopology) onOpenTopology(id)
    else void loadDetail(id)
  }
  /**
   * 「编辑」在新 web 标签打开 /#topology/<id>/edit，该路由下 App 会切到全屏大画幅。
   * 浏览器拦截弹窗时退化为改写当前标签 hash，功能不丢，同样进入全屏编辑。
   */
  const enterEdit = (id: string) => {
    const url = new URL(window.location.href)
    url.hash = `#topology/${encodeURIComponent(id)}/edit`
    const win = window.open(url.toString(), '_blank')
    if (win) { win.focus(); return }
    window.location.hash = `#topology/${encodeURIComponent(id)}/edit`
  }
  /**
   * 完成编辑：广播让原标签的只读视图按新坐标刷新并自动适应，再关闭这个编辑标签。
   * 直接访问 /edit（非脚本打开）时浏览器可能不允许 close，降级为在本标签回只读页。
   */
  const finishEdit = () => {
    if (!detail) return
    const id = detail.id
    setConfirmRelayout(false)
    setConfirmRoot(false)
    broadcastTopologyChange(id)
    if (fullscreen) {
      try { window.close() } catch { /* 忽略 */ }
      window.setTimeout(() => {
        if (window.closed) return
        void loadDetail(id)
        if (onOpenTopology) onOpenTopology(id)
        notify('已完成编辑，返回只读视图')
      }, 160)
      return
    }
    void loadDetail(id)
    if (onOpenTopology) onOpenTopology(id)
    notify('已完成编辑，返回只读视图')
  }

  const loadCatalog = useCallback(async (vrf: string, selectAll: boolean) => {
    try {
      const next = await api.topologyCatalog(vrf)
      setCatalog(next)
      if (selectAll) {
        setForm(f => ({ ...f, vrf, device_ids: next.items.map(d => d.id), root_device_id: '' }))
      }
      return next
    } catch (err) {
      notify(String(err), 'error')
      return null
    }
  }, [notify])

  const openCreate = () => {
    const vrf = currentPlane === 'all' ? (list?.vrfs[0]?.id ?? 'default') : currentPlane
    setForm({ ...EMPTY_FORM, vrf })
    setCreateKeyword('')
    setCreateLocation('all')
    setEditor({ mode: 'create' })
    loadCatalog(vrf, true)
  }

  const openRename = (item: TopologySummary) => {
    setForm({ ...EMPTY_FORM, name: item.name, description: item.description, vrf: item.vrf })
    setEditor({ mode: 'rename', id: item.id })
  }

  const saveForm = async (e: FormEvent) => {
    e.preventDefault()
    if (!form.name.trim()) { notify('请填写拓扑名称', 'error'); return }
    setBusy(true)
    try {
      if (editor?.mode === 'create') {
        const payload: TopologyPayload = {
          name: form.name.trim(), description: form.description.trim(), vrf: form.vrf,
          device_ids: form.device_ids, root_mode: form.root_mode,
          root_device_id: form.root_mode === 'manual' ? form.root_device_id : null,
          layout_direction: form.layout_direction,
        }
        const created = await api.createTopology(payload)
        setEditor(null)
        broadcastTopologyChange(created.id)
        await loadList()
        // 创建后进入只读展示页，需要调整再点「编辑」
        openTopology(created.id)
        notify('拓扑图已创建并自动生成树形布局')
      } else if (editor?.id) {
        await api.updateTopology(editor.id, {
          name: form.name.trim(), description: form.description.trim(),
        })
        setEditor(null)
        broadcastTopologyChange(editor.id)
        await loadList()
        if (detail?.id === editor.id) await loadDetail(editor.id, false)
        notify('拓扑图信息已更新')
      }
      onChanged()
    } catch (err) {
      notify(String(err), 'error')
    } finally {
      setBusy(false)
    }
  }

  const removeTopology = async (item: TopologySummary) => {
    if (!window.confirm(`确认删除拓扑图「${item.name}」？设备与链路台账不会受影响。`)) return
    setBusy(true)
    try {
      await api.deleteTopology(item.id)
      if (detail?.id === item.id) backToList()
      await loadList()
      onChanged()
      notify('拓扑图已删除')
    } catch (err) { notify(String(err), 'error') }
    finally { setBusy(false) }
  }

  const duplicateTopology = async (item: TopologySummary) => {
    setBusy(true)
    try {
      await api.duplicateTopology(item.id)
      await loadList()
      onChanged()
      notify('已复制拓扑图')
    } catch (err) { notify(String(err), 'error') }
    finally { setBusy(false) }
  }

  /** 生成撤销快照：调用点必须在写操作之前，闭包里的 nodes / detail 仍是变更前状态。 */
  const makeSnapshot = (label: string): UndoSnapshot => ({
    label,
    nodes: nodes.map(n => ({ device_id: n.id, x: n.x, y: n.y, pinned: n.pinned })),
    device_ids: nodes.map(n => n.id),
    root_mode: detail?.root_mode ?? 'auto',
    root_device_id: detail?.root_device_id ?? null,
    layout_direction: detail?.layout_direction ?? 'vertical',
    manual_edges: (detail?.manual_edges ?? []).map(e => ({ ...e })),
    groups: (detail?.groups ?? []).map(g => ({ ...g, device_ids: [...g.device_ids] })),
  })
  const pushUndo = (snap: UndoSnapshot) => setUndoStack(s => [...s.slice(-19), snap])

  /**
   * onError 用于保存失败时回滚 UI 草稿（例如根节点下拉），不改变任何既有成功路径。
   * undoLabel 非空时，在写操作成功后把「变更前快照」压入撤销栈（最多 20 步）。
   */
  const exec = async (fn: () => Promise<unknown>, message: string,
    onError?: () => void, undoLabel?: string) => {
    if (!detail) return
    const snap = undoLabel ? makeSnapshot(undoLabel) : null
    setBusy(true)
    try {
      await fn()
      if (snap) pushUndo(snap)
      broadcastTopologyChange(detail.id)
      await loadDetail(detail.id, false)
      await loadList()
      onChanged()
      notify(message)
    } catch (err) { onError?.(); notify(String(err), 'error') }
    finally { setBusy(false) }
  }

  /** Ctrl/⌘+Z 或「撤销」按钮：按「结构 → 坐标 → 手工连线 → 分组」顺序回放快照。 */
  const runUndo = async () => {
    if (!detail || !isEdit || !undoStack.length || busy) return
    const snap = undoStack[undoStack.length - 1]
    setBusy(true)
    try {
      const ids = nodes.map(n => n.id)
      if (JSON.stringify(ids) !== JSON.stringify(snap.device_ids)
        || detail.root_mode !== snap.root_mode
        || detail.root_device_id !== snap.root_device_id
        || detail.layout_direction !== snap.layout_direction) {
        await api.updateTopology(detail.id, {
          device_ids: snap.device_ids, root_mode: snap.root_mode,
          root_device_id: snap.root_device_id,
          layout_direction: snap.layout_direction,
        })
      }
      // pinned:false 让后端清标记并重排该节点；pinned:true 精确恢复手动坐标
      if (snap.nodes.length) {
        await api.saveTopologyLayout(detail.id, snap.nodes.map(n => ({
          device_id: n.device_id, x: n.x, y: n.y, pinned: n.pinned ? true : false,
        })))
      }
      // 手工连线没有全量替换接口：按「两端设备对」求差，删多补少
      const current = await api.topology(detail.id)
      const wanted = new Set(snap.manual_edges.map(e => `${e.local_device_id}|${e.remote_device_id}`))
      for (const e of current.manual_edges) {
        const key = `${e.local_device_id}|${e.remote_device_id}`
        if (wanted.has(key)) wanted.delete(key)
        else await api.removeTopologyManualEdge(detail.id, e.id)
      }
      for (const e of snap.manual_edges) {
        if (wanted.has(`${e.local_device_id}|${e.remote_device_id}`)) {
          await api.addTopologyManualEdge(detail.id, {
            local_device_id: e.local_device_id, remote_device_id: e.remote_device_id, label: e.label,
          })
        }
      }
      await api.saveTopologyGroups(detail.id, snap.groups.map(g => ({
        id: g.id, name: g.name, x: g.x, y: g.y, w: g.w, h: g.h,
        color: g.color, device_ids: g.device_ids,
      })))
      setUndoStack(s => s.slice(0, -1))
      broadcastTopologyChange(detail.id)
      await loadDetail(detail.id, false)
      await loadList()
      onChanged()
      notify(`已撤销：${snap.label}`)
    } catch (err) { notify(String(err), 'error') }
    finally { setBusy(false) }
  }

  /** 重新布局前先确认，避免误触立即清掉手动固定的坐标。 */
  const runRelayout = () => {
    if (!detail || !isEdit) return
    const id = detail.id
    setConfirmRelayout(false)
    void exec(() => api.relayoutTopology(id), '已恢复自动树形布局', undefined, '重新布局')
  }

  /**
   * 切换纵向 / 横向树。与「改根节点」不同，后端刻意不 reset_pinned：
   * 只重排未固定节点，手动拖好的固定坐标原样保留；切换结果进撤销栈可一键回退。
   */
  const changeDirection = (direction: TopologyLayoutDirection) => {
    if (!detail || !isEdit || busy || detail.layout_direction === direction) return
    const pinned = detail.stats.pinned
    const label = direction === 'horizontal' ? '横向树' : '纵向树'
    void exec(() => api.setTopologyDirection(detail.id, direction),
      pinned
        ? `已切换为${label}，${pinned} 个手动固定坐标已保留`
        : `已切换为${label}，自动节点已按新方向重排`,
      undefined, '切换布局方向')
  }

  const toggleDevice = (id: string) => {
    if (!detail || !isEdit) return
    const current = nodes.map(n => n.id)
    const next = current.includes(id) ? current.filter(x => x !== id) : [...current, id]
    void exec(() => api.updateTopology(detail.id, { device_ids: next }),
      '设备范围已更新', undefined, '设备范围变更')
  }

  /** A2 设备池批量勾选：对当前「文本 + 位置」筛选结果一次提交，不逐台写库。 */
  const batchToggle = (checked: boolean) => {
    if (!detail || !isEdit || !poolRows.length) return
    const visible = new Set(poolRows.map(d => d.id))
    const current = nodes.map(n => n.id)
    const next = checked
      ? [...current, ...[...visible].filter(id => !current.includes(id))]
      : current.filter(id => !visible.has(id))
    void exec(() => api.updateTopology(detail.id, { device_ids: next }),
      checked ? `已加入 ${visible.size} 台设备` : `已移除 ${visible.size} 台设备`,
      undefined, '批量勾选设备')
  }

  const changeRoot = (value: string) => {
    if (!detail || !isEdit) return
    const payload: TopologyPayload = value
      ? { root_mode: 'manual', root_device_id: value }
      : { root_mode: 'auto', root_device_id: null }
    // 失败时把下拉草稿回滚到当前生效值，避免显示一个后端并未采纳的根节点
    void exec(() => api.updateTopology(detail.id, payload), '根节点已更新，树形布局已重排',
      () => setRootSelect(rootCurrent), '修改根节点')
  }

  /**
   * 改根节点前先确认：后端 update_topology 在 root_changed 时会 reset_pinned，
   * 整张图手动拖好的固定坐标会被清掉且不可撤销。没有固定坐标时无数据可丢，直接改。
   */
  const onRootSelect = (value: string) => {
    setRootSelect(value)
    if (!detail || !isEdit || value === rootCurrent) return
    if ((detail.stats.pinned ?? 0) > 0) {
      setConfirmRoot(true)
      return
    }
    void changeRoot(value)
  }

  const runRootChange = () => {
    if (!confirmRoot) return
    setConfirmRoot(false)
    void changeRoot(rootSelect)
  }

  const cancelRootChange = () => {
    setConfirmRoot(false)
    setRootSelect(rootCurrent)
  }

  // ---------------- C2：手工连线（画布覆盖层，不写 asset_links） ----------------
  const createManualEdge = (a: string, b: string) => {
    if (!detail || !isEdit || a === b) return
    void exec(() => api.addTopologyManualEdge(detail.id, {
      local_device_id: a, remote_device_id: b, label: '',
    }), '已新增手工连线', undefined, '新增手工连线')
  }

  const removeManualEdge = (id: string) => {
    if (!detail || !isEdit) return
    void exec(() => api.removeTopologyManualEdge(detail.id, id),
      '手工连线已删除', undefined, '删除手工连线')
  }

  // ---------------- C2：自由分组（全量替换接口） ----------------
  const groupPayload = (g: TopologyGroup): TopologyGroupPayload => ({
    id: g.id, name: g.name, x: g.x, y: g.y, w: g.w, h: g.h,
    color: g.color, device_ids: g.device_ids,
  })

  const persistGroups = (next: TopologyGroupPayload[], message: string, undoLabel: string) => {
    if (!detail || !isEdit) return
    void exec(() => api.saveTopologyGroups(detail.id, next), message, undefined, undoLabel)
  }

  /** 以当前多选设备（或空白处默认矩形）创建一个分组框。 */
  const addGroup = () => {
    if (!detail || !isEdit) return
    const ids = selectedIds.filter(id => nodeMap.has(id))
    const members = nodes.filter(n => ids.includes(n.id))
    const pad = 30
    const x = members.length
      ? Math.min(...members.map(n => n.x - NODE_W / 2)) - pad
      : viewport.x + viewport.w / 2 - 160
    const y = members.length
      ? Math.min(...members.map(n => n.y)) - pad - 24
      : viewport.y + viewport.h / 2 - 90
    const w = members.length
      ? Math.max(...members.map(n => n.x + NODE_W / 2)) - x + pad : 320
    const h = members.length
      ? Math.max(...members.map(n => n.y + NODE_H)) - y + pad : 180
    const name = `分组 ${detail.groups.length + 1}`
    const color = GROUP_COLORS[detail.groups.length % GROUP_COLORS.length]
    const next: TopologyGroupPayload[] = [
      ...detail.groups.map(groupPayload),
      { name, x: Math.round(x), y: Math.round(y),
        w: Math.round(Math.max(180, w)), h: Math.round(Math.max(120, h)),
        color, device_ids: ids },
    ]
    setSelectedIds([])
    void exec(() => api.saveTopologyGroups(detail.id, next),
      `已创建「${name}」`, undefined, '新建分组')
  }

  const updateGroup = (id: string, patch: Partial<TopologyGroupPayload>, message: string) => {
    if (!detail || !isEdit) return
    persistGroups(detail.groups.map(g => g.id === id ? { ...groupPayload(g), ...patch } : groupPayload(g)),
      message, '修改分组')
  }

  const deleteGroup = (id: string) => {
    if (!detail || !isEdit) return
    persistGroups(detail.groups.filter(g => g.id !== id).map(groupPayload),
      '分组已解散（成员设备保留）', '解散分组')
  }

  /** 把当前多选设备并入 / 移出某个分组（一个节点最多一个分组）。 */
  const toggleGroupMembers = (id: string, add: boolean) => {
    if (!detail || !isEdit || !selectedIds.length) return
    const picked = selectedIds.filter(x => nodeMap.has(x))
    const next = detail.groups.map(g => {
      const base = groupPayload(g)
      if (g.id !== id) return { ...base, device_ids: base.device_ids.filter(x => !picked.includes(x)) }
      const set = new Set(base.device_ids)
      picked.forEach(x => add ? set.add(x) : set.delete(x))
      return { ...base, device_ids: [...set] }
    })
    persistGroups(next, add ? '设备已加入分组' : '设备已移出分组', '调整分组成员')
  }

  // ---------------- B1：单节点恢复自动位置 ----------------
  const unpinNode = (node: TopologyNode) => {
    if (!detail || !isEdit) return
    void exec(() => api.saveTopologyLayout(detail.id, [{
      device_id: node.id, x: node.auto_x, y: node.auto_y, pinned: false,
    }]), `${node.name} 已恢复自动位置`, undefined, '恢复节点自动位置')
  }

  // ---------------- B2：多选对齐 / 分布 / 网格吸附 ----------------
  type ArrangeMode = 'left' | 'hcenter' | 'right' | 'top' | 'vcenter' | 'bottom'
    | 'hdist' | 'vdist' | 'grid'
  const applyArrange = (mode: ArrangeMode) => {
    if (!detail || !isEdit || selectedIds.length < 2) return
    const picked = nodes.filter(n => selectedIds.includes(n.id))
    const xs = picked.map(n => n.x), ys = picked.map(n => n.y)
    const minX = Math.min(...xs), maxX = Math.max(...xs)
    const minY = Math.min(...ys), maxY = Math.max(...ys)
    const sortedX = [...picked].sort((a, b) => a.x - b.x)
    const sortedY = [...picked].sort((a, b) => a.y - b.y)
    const map = new Map<string, { x: number; y: number }>()
    for (const n of picked) {
      let x = n.x, y = n.y
      if (mode === 'left') x = minX
      else if (mode === 'hcenter') x = (minX + maxX) / 2
      else if (mode === 'right') x = maxX
      else if (mode === 'top') y = minY
      else if (mode === 'vcenter') y = (minY + maxY) / 2
      else if (mode === 'bottom') y = maxY
      else if (mode === 'grid') { x = Math.round(n.x / GRID) * GRID; y = Math.round(n.y / GRID) * GRID }
      else if (mode === 'hdist') x = minX + (maxX - minX) * sortedX.indexOf(n) / (picked.length - 1)
      else if (mode === 'vdist') y = minY + (maxY - minY) * sortedY.indexOf(n) / (picked.length - 1)
      map.set(n.id, { x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10 })
    }
    const positions = picked.map(n => ({ device_id: n.id, ...map.get(n.id)! }))
    setNodes(prev => prev.map(n => map.has(n.id) ? { ...n, ...map.get(n.id)! } : n))
    void exec(() => api.saveTopologyLayout(detail.id, positions),
      '批量排列已保存', undefined, '批量排列')
  }

  // ---------------- C1：只读页悬浮信息 ----------------
  const showHover = (e: { clientX: number; clientY: number },
    title: string, lines: string[]) => {
    const rect = canvasRef.current?.getBoundingClientRect()
    if (!rect) return
    setHoverInfo({ x: e.clientX - rect.left, y: e.clientY - rect.top, title, lines })
  }
  const hideHover = () => setHoverInfo(null)
  const openInfoCard = (e: { clientX: number; clientY: number },
    type: 'node' | 'edge' | 'manual' | 'group', id: string) => {
    const rect = canvasRef.current?.getBoundingClientRect()
    if (!rect) return
    setInfoCard({ type, id, x: e.clientX - rect.left, y: e.clientY - rect.top })
  }

  /** client 坐标 → SVG 用户坐标。pan 时传按下瞬间固定的逆矩阵，避免 viewBox 变化引起抖动。 */
  const toSvgPoint = useCallback((e: { clientX: number; clientY: number }, inverse?: DOMMatrix) => {
    const svg = svgRef.current
    if (!svg) return { x: 0, y: 0 }
    let m = inverse
    if (!m) {
      const ctm = svg.getScreenCTM()
      if (!ctm) return { x: 0, y: 0 }
      m = ctm.inverse()
    }
    const pt = svg.createSVGPoint()
    pt.x = e.clientX
    pt.y = e.clientY
    const p = pt.matrixTransform(m)
    return { x: p.x, y: p.y }
  }, [])

  /** 在画布空白处按下：平移 viewBox（只读页同样可用，不改动任何节点坐标、不写库）。
   *  Shift+拖动 = 框选；双指触摸 = 捏合缩放；空白单击 = 取消选中。 */
  const onCanvasDown = (e: ReactPointerEvent<SVGSVGElement>) => {
    const target = e.target as Element
    // 点在节点 / 连线 / 分组框上时交给它们各自的交互，不启动画布平移
    if (target.closest('.topo-node') || target.closest('.topo-edge')
      || target.closest('.topo-group')) return
    const svg = svgRef.current
    const ctm = svg?.getScreenCTM()
    if (!svg || !ctm) return
    const inverse = ctm.inverse()
    const p = toSvgPoint(e, inverse)
    // C3：跟踪所有活动触点；第二根手指落下时切换为捏合缩放
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
    if (pointersRef.current.size === 2) {
      const [a, b] = [...pointersRef.current.values()]
      const dist = Math.hypot(a.x - b.x, a.y - b.y)
      const center = toSvgPoint({ clientX: (a.x + b.x) / 2, clientY: (a.y + b.y) / 2 }, inverse)
      pinchRef.current = { dist, viewport: { ...viewport }, cx: center.x, cy: center.y }
      panRef.current = null
      marqueeRef.current = null
      dragRef.current = null
      groupDragRef.current = null
      setMarquee(null)
      setGuides(null)
      setPanning(false)
      try { svg.setPointerCapture(e.pointerId) } catch { /* 忽略 */ }
      return
    }
    // B2：Shift + 空白处拖动 = 框选多个节点
    if (e.shiftKey && isEdit && toolMode === 'select') {
      marqueeRef.current = { x1: p.x, y1: p.y, x2: p.x, y2: p.y }
      setMarquee(marqueeRef.current)
      svg.setPointerCapture(e.pointerId)
      return
    }
    panRef.current = {
      inverse, ox: p.x, oy: p.y,
      vx: viewport.x, vy: viewport.y, moved: false,
    }
    setPanning(true)
    setGuides(null)
    svg.setPointerCapture(e.pointerId)
  }

  const onGroupDown = (e: ReactPointerEvent<SVGGElement>, g: TopologyGroup) => {
    e.stopPropagation()
    setSelection({ type: 'group', id: g.id })
    if (!isEdit) { openInfoCard(e, 'group', g.id); return }
    e.preventDefault()
    const p = toSvgPoint(e)
    groupDragRef.current = {
      id: g.id, sx: p.x, sy: p.y,
      nodeStarts: new Map(nodes.filter(n => g.device_ids.includes(n.id))
        .map(n => [n.id, { x: n.x, y: n.y }])),
      frameStart: { x: g.x, y: g.y }, moved: false,
      snapshot: makeSnapshot('移动分组'),
    }
    svgRef.current?.setPointerCapture(e.pointerId)
  }

  const onNodeDown = (e: ReactPointerEvent<SVGGElement>, node: TopologyNode) => {
    // 阻止冒泡到画布，避免点节点时同时启动平移
    e.stopPropagation()
    // C2 手工连线模式：点两个节点作为端点，不进入拖动
    if (isEdit && toolMode === 'link') {
      e.preventDefault()
      if (!linkFrom) {
        setLinkFrom(node.id)
        notify(`已选起点 ${node.name}，请点击终点设备`)
      } else if (linkFrom === node.id) {
        setLinkFrom(null)
      } else {
        const a = linkFrom
        setLinkFrom(null)
        createManualEdge(a, node.id)
      }
      return
    }
    // B2：Ctrl/⌘/Shift 点选切换多选，普通点选单选并作为拖动锚点
    const additive = e.ctrlKey || e.metaKey || e.shiftKey
    if (isEdit && additive) {
      e.preventDefault()
      setSelectedIds(prev => prev.includes(node.id)
        ? prev.filter(i => i !== node.id) : [...prev, node.id])
      setSelection({ type: 'node', id: node.id })
      return
    }
    setSelectedIds([node.id])
    setSelection({ type: 'node', id: node.id })
    // 只读展示页只允许点选并打开信息浮层，永远不启动拖动
    if (!isEdit) { openInfoCard(e, 'node', node.id); return }
    e.preventDefault()
    const p = toSvgPoint(e)
    // 拖动已多选中的任一节点时，整组一起平移
    const ids = selectedIds.includes(node.id) && selectedIds.length > 1
      ? selectedIds : [node.id]
    const start = new Map<string, { x: number; y: number }>()
    for (const id of ids) {
      const n = nodeMap.get(id)
      start.set(id, n ? { x: n.x, y: n.y } : { x: 0, y: 0 })
    }
    dragRef.current = {
      ids, anchorId: node.id, start, dx: p.x - node.x, dy: p.y - node.y,
      moved: false, snapshot: makeSnapshot('移动节点'),
    }
    svgRef.current?.setPointerCapture(e.pointerId)
  }

  const onSvgMove = (e: ReactPointerEvent<SVGSVGElement>) => {
    // C3 双指捏合：优先于任何单指交互
    if (pinchRef.current) {
      pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
      if (pointersRef.current.size >= 2) {
        const [a, b] = [...pointersRef.current.values()]
        const dist = Math.hypot(a.x - b.x, a.y - b.y)
        const pin = pinchRef.current
        const w = clampW(pin.viewport.w * Math.max(0.2, Math.min(5, pin.dist / Math.max(1, dist))))
        const r = w / pin.viewport.w
        setViewport({ x: pin.cx - (pin.cx - pin.viewport.x) * r,
          y: pin.cy - (pin.cy - pin.viewport.y) * r,
          w, h: pin.viewport.h * r })
        return
      }
    }
    const gd = groupDragRef.current
    if (gd && isEdit) {
      const p = toSvgPoint(e)
      const dx = Math.round((p.x - gd.sx) * 10) / 10
      const dy = Math.round((p.y - gd.sy) * 10) / 10
      gd.moved = true
      setNodes(prev => prev.map(n => gd.nodeStarts.has(n.id)
        ? { ...n, x: gd.nodeStarts.get(n.id)!.x + dx, y: gd.nodeStarts.get(n.id)!.y + dy } : n))
      setGroups(prev => prev.map(g => g.id === gd.id
        ? { ...g, x: gd.frameStart.x + dx, y: gd.frameStart.y + dy } : g))
      return
    }
    const drag = dragRef.current
    if (drag) {
      if (!isEdit) return
      const p = toSvgPoint(e)
      let x = Math.round((p.x - drag.dx) * 10) / 10
      let y = Math.round((p.y - drag.dy) * 10) / 10
      const rect = svgRef.current?.getBoundingClientRect()
      const unit = viewport.w / (rect && rect.width > 1 ? rect.width : 900)
      // 网格吸附开启时优先对齐网格，否则沿用 7 屏幕像素的邻居对齐辅助线
      const g = gridSnap ? { vx: null, hy: null }
        : computeGuides(nodes, drag.anchorId, x, y, SNAP_PX * unit)
      if (g.vx !== null) x = g.vx
      if (g.hy !== null) y = g.hy
      if (gridSnap) { x = Math.round(x / GRID) * GRID; y = Math.round(y / GRID) * GRID }
      drag.moved = true
      setGuides(g.vx !== null || g.hy !== null ? g : null)
      const origin = drag.start.get(drag.anchorId) ?? { x, y }
      const ddx = x - origin.x, ddy = y - origin.y
      setNodes(prev => prev.map(n => drag.start.has(n.id)
        ? { ...n, x: Math.round((drag.start.get(n.id)!.x + ddx) * 10) / 10,
                 y: Math.round((drag.start.get(n.id)!.y + ddy) * 10) / 10 } : n))
      return
    }
    const marq = marqueeRef.current
    if (marq) {
      const p = toSvgPoint(e)
      marq.x2 = p.x; marq.y2 = p.y
      setMarquee({ ...marq })
      return
    }
    const pan = panRef.current
    if (!pan) return
    // 用按下瞬间的固定矩阵换算位移：viewBox 变化不会反过来影响计算结果
    const p = toSvgPoint(e, pan.inverse)
    const dx = p.x - pan.ox, dy = p.y - pan.oy
    if (!pan.moved && Math.abs(dx) + Math.abs(dy) < 0.5) return
    pan.moved = true
    setViewport(v => ({ ...v, x: pan.vx - dx, y: pan.vy - dy }))
  }

  const onSvgUp = async (e: ReactPointerEvent<SVGSVGElement>) => {
    pointersRef.current.delete(e.pointerId)
    if (pinchRef.current && pointersRef.current.size < 2) pinchRef.current = null
    const drag = dragRef.current
    const pan = panRef.current
    const marq = marqueeRef.current
    const gd = groupDragRef.current
    dragRef.current = null
    panRef.current = null
    marqueeRef.current = null
    groupDragRef.current = null
    setMarquee(null)
    setPanning(false)
    setGuides(null)
    try { svgRef.current?.releasePointerCapture(e.pointerId) } catch { /* 忽略 */ }

    // B2 框选完成：把矩形内的节点一次性加入多选
    if (marq && isEdit) {
      const x1 = Math.min(marq.x1, marq.x2), x2 = Math.max(marq.x1, marq.x2)
      const y1 = Math.min(marq.y1, marq.y2), y2 = Math.max(marq.y1, marq.y2)
      const hits = nodes.filter(n => n.x - NODE_W / 2 <= x2 && n.x + NODE_W / 2 >= x1
        && n.y <= y2 && n.y + NODE_H >= y1).map(n => n.id)
      if (hits.length) { setSelectedIds(hits); setSelection(null) }
      return
    }
    // A1 空白单击（未发生平移）：取消选中 / 关闭浮层 / 退出连线待选
    if (pan && !pan.moved) {
      setSelection(null)
      setSelectedIds([])
      setInfoCard(null)
      setLinkFrom(null)
    }
    // C2 拖动分组框：成员节点与框一起移动，两个接口一次提交
    if (gd && gd.moved && isEdit && detail) {
      pushUndo(gd.snapshot)
      try {
        const moved = nodes.filter(n => gd.nodeStarts.has(n.id))
        await api.saveTopologyLayout(detail.id,
          moved.map(n => ({ device_id: n.id, x: n.x, y: n.y })))
        await api.saveTopologyGroups(detail.id, groups.map(groupPayload))
        broadcastTopologyChange(detail.id)
        onChanged()
        await loadDetail(detail.id, false)
        notify('分组位置已保存')
      } catch (err) {
        notify(String(err), 'error')
        await loadDetail(detail.id, false)
      }
      return
    }
    if (!isEdit || !drag || !drag.moved || !detail) return
    const movedNodes = nodes.filter(n => drag.start.has(n.id))
    if (!movedNodes.length) return
    pushUndo(drag.snapshot)
    try {
      await api.saveTopologyLayout(detail.id,
        movedNodes.map(n => ({ device_id: n.id, x: n.x, y: n.y })))
      broadcastTopologyChange(detail.id)
      onChanged()
      await loadDetail(detail.id, false)
      notify(`已保存 ${movedNodes.length} 个节点位置`)
    } catch (err) {
      notify(String(err), 'error')
      await loadDetail(detail.id, false)
    }
  }

  /** 以某个 SVG 坐标为锚点缩放：锚点在屏幕上的位置保持不变（滚轮 / 捏合用）。 */
  const zoomAt = useCallback((factor: number, anchor?: { x: number; y: number }) => {
    setViewport(v => {
      const w = clampW(v.w * factor)
      const ratio = w / v.w
      const ax = anchor?.x ?? v.x + v.w / 2
      const ay = anchor?.y ?? v.y + v.h / 2
      return { x: ax - (ax - v.x) * ratio, y: ay - (ay - v.y) * ratio,
               w, h: v.h * ratio }
    })
  }, [])
  const zoom = (factor: number) => zoomAt(factor)

  /** 「适应画布」与自动适应共用同一算法：按全部节点实际坐标等比居中。 */
  const fitView = () => {
    if (!detail) return
    const rect = svgRef.current?.getBoundingClientRect()
    const cw = rect && rect.width > 1 ? rect.width : 900
    const ch = rect && rect.height > 1 ? rect.height : 560
    applyFit(fitViewport(nodes, detail.canvas, cw, ch))
  }

  /** 「重置视图」：回到 100% 缩放、以内容中心为视口中心，清除平移与缩放偏移。 */
  const resetView = () => {
    if (!detail) return
    const b = contentBounds(nodes, detail.canvas)
    const w = Math.max(MIN_VIEW_W, Math.min(MAX_VIEW_W, detail.canvas.width))
    const h = w * (viewport.h / viewport.w)
    applyFit({ x: (b.minX + b.maxX) / 2 - w / 2,
               y: (b.minY + b.maxY) / 2 - h / 2, w, h })
  }

  /** 相对适应画布的缩放百分比，展示在工具栏。 */
  const zoomPercent = Math.max(1, Math.round(100 * zoomBase / viewport.w))

  // 滚轮缩放：以鼠标所在位置为锚点，向上滚放大、向下滚缩小。
  // 用原生 passive:false 监听，确保 preventDefault 生效、不会连带滚动页面。
  useEffect(() => {
    const svg = svgRef.current
    if (!svg || !detail) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const p = toSvgPoint(e)
      zoomAt(e.deltaY < 0 ? 0.9 : 1.1, p)
    }
    svg.addEventListener('wheel', onWheel, { passive: false })
    return () => svg.removeEventListener('wheel', onWheel)
  }, [detail, zoomAt, toSvgPoint])

  const nodeMap = useMemo(() => new Map(nodes.map(n => [n.id, n])), [nodes])
  const selectedNode = selection?.type === 'node' ? nodeMap.get(selection.id) : undefined
  const selectedEdge = selection?.type === 'edge'
    ? detail?.edges.find(e => e.id === selection.id) : undefined
  const selectedManualEdge = selection?.type === 'manual'
    ? detail?.manual_edges.find(e => e.id === selection.id) : undefined
  const selectedGroup = selection?.type === 'group'
    ? groups.find(g => g.id === selection.id) : undefined

  const filtered = (list?.items ?? []).filter(item =>
    !keyword.trim() || (item.name + item.description + item.vrf).toLowerCase()
      .includes(keyword.trim().toLowerCase()))
  const catalogGroups = useMemo(() => {
    const groups = new Map<string, TopologyCatalog['items']>()
    for (const device of catalog?.items ?? []) {
      const key = device.location_name || '未分配位置'
      groups.set(key, [...(groups.get(key) ?? []), device])
    }
    return [...groups.entries()]
  }, [catalog])

  /** A2 新建拓扑弹窗筛选：文本 + 位置分组，只影响勾选列表显示，不改动已选集合。 */
  const createGroups = useMemo(() => catalogGroups
    .filter(([group]) => createLocation === 'all' || createLocation === group)
    .map(([group, devices]) => [group, devices.filter(d =>
      !createKeyword.trim() || (d.name + d.id + (d.mgmt_ip ?? '')).toLowerCase()
        .includes(createKeyword.trim().toLowerCase()))] as [string, TopologyCatalog['items']])
    .filter(([, devices]) => devices.length > 0),
  [catalogGroups, createKeyword, createLocation])
  const createVisibleIds = useMemo(
    () => createGroups.flatMap(([, devices]) => devices.map(d => d.id)),
    [createGroups])
  const createLocationChoices = useMemo(
    () => [...new Set((catalog?.items ?? []).map(d => d.location_name || '未分配位置'))]
      .sort((a, b) => a.localeCompare(b, 'zh-Hans-CN')),
    [catalog])

  /**
   * 设备池「按位置筛选」下拉选项。
   * 优先用资产位置树，只保留「自身或下级位置在当前拓扑平面里有设备」的节点，
   * 因此既保留「园区 → 楼宇 → 楼层 → 机房」层级（选父级包含所有下级），
   * 又不会列出选了之后空无一物的无关位置；缩进写法与设备清单保持一致。
   * 位置树未就绪时回退到设备池里出现过的位置，按 location_id 精确筛选。
   */
  const locationChoices = useMemo(() => {
    const items = detail?.catalog.items ?? []
    const usedIds = new Set(items.map(d => String(d.location_id ?? '')).filter(Boolean))
    if (locationOptions.length) {
      const tree = locationOptions.map(o => ({ id: o.id, name: o.name, path: o.path || o.name }))
      const usedPaths = tree.filter(o => usedIds.has(o.id)).map(o => o.path)
      return tree
        .filter(o => usedPaths.some(p => p === o.path || p.startsWith(o.path + ' / ')))
        .map(o => {
          const depth = o.path.split(' / ').length - 1
          return {
            value: o.id, path: o.path,
            label: `${'　'.repeat(depth)}${depth ? '└ ' : ''}${o.name}`,
          }
        })
        .sort((a, b) => a.path.localeCompare(b.path, 'zh-Hans-CN'))
    }
    const seen = new Map<string, string>()
    for (const d of items) {
      if (d.location_id) seen.set(String(d.location_id), d.location_name || String(d.location_id))
    }
    return [...seen].map(([value, label]) => ({ value, path: label, label }))
      .sort((a, b) => a.label.localeCompare(b.label, 'zh-Hans-CN'))
  }, [detail, locationOptions])

  const locationPathById = useMemo(
    () => new Map(locationChoices.map(c => [c.value, c.path])), [locationChoices])

  // 选中的位置被删除 / 不再有设备时自动回到「全部位置」，避免空结果卡住
  useEffect(() => {
    if (locationFilter === 'all' || locationFilter === '__none__') return
    if (detail && !locationPathById.has(locationFilter)) setLocationFilter('all')
  }, [detail, locationFilter, locationPathById])

  /** 设备池列表：文本搜索 + 位置筛选。只影响显示，不改变已勾选的设备范围。 */
  const poolRows = useMemo(() => {
    const items = detail?.catalog.items ?? []
    const needle = keyword.trim().toLowerCase()
    const locationPath = locationFilter !== 'all' && locationFilter !== '__none__'
      ? locationPathById.get(locationFilter) : null
    return items.filter(d => {
      if (needle && !(d.name + d.id + (d.mgmt_ip ?? '')).toLowerCase().includes(needle)) return false
      if (locationFilter !== 'all') {
        if (locationFilter === '__none__') {
          if (d.location_id) return false
        } else if (!locationPath) {
          return false
        } else {
          const current = locationPathById.get(String(d.location_id ?? '')) ?? ''
          // 路径相等 = 直挂该位置；以「父路径 / 」开头 = 该位置的下级位置
          if (current !== locationPath && !current.startsWith(locationPath + ' / ')) return false
        }
      }
      return true
    })
  }, [detail, keyword, locationFilter, locationPathById])

  const planeNote = detail && !detail.writable
    ? detail.plane === 'all'
      ? '当前是「全部 VRF · 跨平面对比」只读汇总视图，编辑前请先选定具体地址平面。'
      : `当前顶栏平面为 ${detail.plane}，该拓扑属于 ${detail.vrf}。`
    : ''

  // C3 键盘：Ctrl/⌘+Z 撤销、Ctrl/⌘+A 全选、Esc 取消、方向键移动所选节点、
  // Delete 删除手工连线 / 分组、G 切换网格吸附。输入框聚焦时不劫持按键。
  useEffect(() => {
    if (!detail) return
    const onKeyDown = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null
      const tag = el?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el?.isContentEditable) return
      const meta = e.ctrlKey || e.metaKey
      const key = e.key.toLowerCase()
      if (meta && key === 'z') { e.preventDefault(); void runUndo(); return }
      if (e.key === 'Escape') {
        setSelection(null); setSelectedIds([]); setInfoCard(null)
        setLinkFrom(null); setToolMode('select')
        setConfirmRoot(false); setConfirmRelayout(false)
        return
      }
      if (!isEdit) return
      if (meta && key === 'a') { e.preventDefault(); setSelectedIds(nodes.map(n => n.id)); return }
      if (key === 'g' && !meta) { setGridSnap(s => !s); return }
      if (e.key === 'Delete' || e.key === 'Backspace') {
        if (selection?.type === 'manual') { e.preventDefault(); removeManualEdge(selection.id); return }
        if (selection?.type === 'group') { e.preventDefault(); deleteGroup(selection.id); return }
        return
      }
      const step = e.shiftKey ? 50 : 10
      const delta: Record<string, [number, number]> = {
        ArrowLeft: [-step, 0], ArrowRight: [step, 0],
        ArrowUp: [0, -step], ArrowDown: [0, step],
      }
      const d = delta[e.key]
      if (d && selectedIds.length) {
        e.preventDefault()
        const next = nodes.map(n => selectedIds.includes(n.id)
          ? { ...n, x: n.x + d[0], y: n.y + d[1] } : n)
        setNodes(next)
        void exec(() => api.saveTopologyLayout(detail.id,
          next.filter(n => selectedIds.includes(n.id))
            .map(n => ({ device_id: n.id, x: n.x, y: n.y }))),
          '节点位置已保存', undefined, '键盘移动节点')
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detail, isEdit, nodes, selectedIds, selection, gridSnap, toolMode, undoStack, busy])

  /** 只读信息浮层用到的展示数据，按浮层类型整理成「标题 + 行」。 */
  const infoContent = useMemo(() => {
    if (!detail || !infoCard) return null
    if (infoCard.type === 'node') {
      const n = nodeMap.get(infoCard.id)
      if (!n) return null
      return { title: n.name, lines: [
        `角色：${ROLE_LABEL[n.role] ?? n.role}`,
        `厂商型号：${n.vendor || '—'} ${n.model || ''}`.trim(),
        `管理 IP：${n.mgmt_ip || '—'}`,
        `机柜 / 位置：${n.rack_name || '—'} / ${n.location_name || '—'}`,
        `坐标：${Math.round(n.x)} / ${Math.round(n.y)}（${n.pinned ? '手动固定' : '自动布局'}）`,
      ] }
    }
    if (infoCard.type === 'edge') {
      const e = detail.edges.find(x => x.id === infoCard.id)
      if (!e) return null
      return { title: e.name || e.id, lines: [
        `本端：${nodeMap.get(e.local_device_id)?.name ?? e.local_device_id} / ${e.local_port}`,
        `对端：${nodeMap.get(e.remote_device_id)?.name ?? e.remote_device_id} / ${e.remote_port}`,
        `带宽：${e.bandwidth_gbps} Gbps`, `VLAN / 类型：${e.vlan || '—'} / ${e.kind}`,
        `拓扑角色：${e.edge_role === 'tree' ? '生成树边' : '附加链路'}`,
      ] }
    }
    if (infoCard.type === 'manual') {
      const e = detail.manual_edges.find(x => x.id === infoCard.id)
      if (!e) return null
      return { title: '手工连线', lines: [
        `${nodeMap.get(e.local_device_id)?.name ?? e.local_device_id} ⇄ ${nodeMap.get(e.remote_device_id)?.name ?? e.remote_device_id}`,
        `备注：${e.label || '—'}`, '仅属于本拓扑画布，不写入链路清单',
      ] }
    }
    const g = detail.groups.find(x => x.id === infoCard.id)
    if (!g) return null
    return { title: g.name, lines: [
      `成员设备：${g.device_ids.length} 台`,
      ...g.device_ids.slice(0, 8).map(id => `· ${nodeMap.get(id)?.name ?? id}`),
      ...(g.device_ids.length > 8 ? [`… 另有 ${g.device_ids.length - 8} 台`] : []),
    ] }
  }, [detail, infoCard, nodeMap])

  return (
    <div className="topo-page">
      {!detail ? (
        <>
          <div className="stat-row">
            <MiniStat label="拓扑图" value={list?.items.length ?? 0} foot="当前平面可见" tone="blue" />
            <MiniStat label="纳入设备" value={(list?.items ?? []).reduce((s, i) => s + i.device_count, 0)}
              foot="按拓扑累加" tone="teal" />
            <MiniStat label="关联链路" value={(list?.items ?? []).reduce((s, i) => s + i.link_count, 0)}
              foot="实时由资产链路推导" />
            <MiniStat label="当前平面" value={currentPlane === 'all' ? '全部' : currentPlane}
              foot={currentPlane === 'all' ? '汇总只读视图' : '可编辑'} />
          </div>
          <div className="toolbar">
            <div className="search" style={{ marginLeft: 0 }}>
              <Icon name="search" size={14} />
              <input id="topology-search" value={keyword} placeholder="搜索拓扑名称 / 平面"
                onChange={e => setKeyword(e.target.value)} />
            </div>
            <span className="spacer" />
            <button className="btn" onClick={() => void loadList()}><Icon name="refresh" size={13} />刷新</button>
            <button className="btn primary" id="topology-create" disabled={!isAdmin}
              onClick={openCreate}><Icon name="plus" size={13} />新建拓扑</button>
          </div>
          {currentPlane === 'all' && (
            <div className="vrf-notice" style={{ marginBottom: 14 }}>
              <Icon name="info" size={14} />
              <span>汇总视图下可浏览全部平面，也可新建拓扑（需指定平面）；编辑已有拓扑请先从顶栏选定其所属平面。</span>
            </div>
          )}
          {loading ? <div className="card"><div className="card-body">加载中…</div></div>
            : filtered.length === 0 ? (
              <div className="card"><div className="card-body" style={{ padding: '38px 18px', textAlign: 'center', color: 'var(--text-3)' }}>
                <Icon name="network" size={28} />
                <p style={{ marginTop: 10 }}>还没有拓扑图。点击「新建拓扑」，勾选设备后会自动生成树形网络拓扑。</p>
              </div></div>
            ) : (
              <div className="topo-cards">
                {filtered.map(item => (
                  <div className="topo-card" key={item.id}>
                    <div className="topo-card-icon"><Icon name="network" size={18} /></div>
                    <div className="topo-card-main">
                      <div className="topo-card-title">{item.name}<Tag text={item.vrf} tone="blue" /></div>
                      <p className="topo-card-desc">{item.description || '未填写说明'}</p>
                      <p className="topo-card-meta">
                        {item.device_count} 台设备 · {item.link_count} 条链路 ·
                        {item.layout_direction === 'horizontal' ? '横向树' : '纵向树'} ·
                        根设备 {item.root_mode === 'manual' ? (item.root_device_id || '手动') : '自动'} ·
                        更新 {shortTime(item.updated_at || item.created_at)}
                      </p>
                    </div>
                    <div className="topo-card-actions">
                      <button className="btn sm" onClick={() => openTopology(item.id)}>打开 ›</button>
                      <button className="btn sm" disabled={!isAdmin || busy}
                        onClick={() => openRename(item)}>重命名</button>
                      <button className="btn sm" disabled={!isAdmin || busy}
                        onClick={() => void duplicateTopology(item)}>复制</button>
                      <button className="btn sm danger-btn" disabled={!isAdmin || busy}
                        onClick={() => void removeTopology(item)}>删除</button>
                    </div>
                  </div>
                ))}
              </div>
            )}
        </>
      ) : (
        <>
          {isEdit && (
            <div className="topo-crumbs">
              <button className="topo-crumb" onClick={backToList}>网络拓扑</button>
              <span>›</span>
              <button className="topo-crumb" onClick={() => openTopology(detail.id)}>{detail.name}</button>
              <span>›</span>
              <b>编辑画布</b>
              <span className="spacer" />
              <span className="topo-crumb-hash" title={`#topology/${detail.id}/edit`}>#topology/…/edit</span>
            </div>
          )}
          <div className="topo-toolbar">
            <button className="btn sm" onClick={backToList}>
              <Icon name="undo" size={13} />返回列表</button>
            <b id="topology-title">{detail.name}</b>
            <Tag text={`VRF ${detail.vrf}`} tone="blue" />
            <span className="topo-toolbar-meta">
              {detail.stats.devices} 台设备 / {detail.stats.links} 条链路
              {detail.manual_edges.length ? ` · ${detail.manual_edges.length} 条手工连线` : ''}
              {detail.groups.length ? ` · ${detail.groups.length} 个分组` : ''}
              {detail.stats.pinned ? ` · ${detail.stats.pinned} 个固定坐标` : ''}
              {` · ${detail.layout_direction === 'horizontal' ? '横向树' : '纵向树'} · 连线自适应`}
            </span>
            <span className="spacer" />
            <button className="btn sm" onClick={() => zoom(0.85)} title="放大">＋</button>
            <span className="topo-zoom" id="topo-zoom-level"
              title="相对适应画布的缩放比例；滚轮可在鼠标位置缩放">{zoomPercent}%</span>
            <button className="btn sm" onClick={() => zoom(1.18)} title="缩小">－</button>
            <button className="btn sm" onClick={fitView}>适应画布</button>
            <button className="btn sm" id="topo-reset-view" onClick={resetView}>重置视图</button>
            <button className="btn sm" onClick={() => downloadSvg(detail.name, buildExportSvg(detail, nodes))}>
              <Icon name="download" size={13} />导出 SVG</button>
            <button className="btn sm" id="topo-export-png"
              onClick={() => downloadPng(detail.name, buildExportSvg(detail, nodes))}>
              <Icon name="download" size={13} />导出 PNG</button>
            {isEdit ? (
              <>
                <div className="topo-direction" id="topo-direction-switch" role="group"
                  aria-label="树形布局方向">
                  <button className={`btn sm${detail.layout_direction === 'vertical' ? ' primary' : ''}`}
                    id="topo-direction-vertical" disabled={busy}
                    title="纵向树：根在上，同层水平展开，逐层向下"
                    onClick={() => changeDirection('vertical')}>纵向树</button>
                  <button className={`btn sm${detail.layout_direction === 'horizontal' ? ' primary' : ''}`}
                    id="topo-direction-horizontal" disabled={busy}
                    title="横向树：根在左，同层垂直展开，逐层向右；切换保留手动固定坐标"
                    onClick={() => changeDirection('horizontal')}>横向树</button>
                </div>
                <button className="btn sm" id="topo-undo" disabled={busy || !undoStack.length}
                  title="Ctrl/⌘+Z 撤销上一步画布操作" onClick={() => void runUndo()}>
                  <Icon name="undo" size={13} />撤销{undoStack.length ? ` (${undoStack.length})` : ''}</button>
                <button className={`btn sm${gridSnap ? ' primary' : ''}`} id="topo-grid-snap"
                  title="拖动节点时对齐 20 单位网格（快捷键 G）"
                  onClick={() => setGridSnap(s => !s)}>网格吸附</button>
                <button className={`btn sm${toolMode === 'link' ? ' primary' : ''}`} id="topo-link-mode"
                  title="依次点击两台设备，新增一条仅属于本画布的手工连线"
                  onClick={() => { setToolMode(m => m === 'link' ? 'select' : 'link'); setLinkFrom(null) }}>
                  手工连线</button>
                <button className="btn sm" id="topo-add-group"
                  title="把当前多选设备框成一个分组；未多选时创建空分组"
                  onClick={addGroup}>＋分组</button>
                <button className="btn sm" disabled={busy}
                  onClick={() => setConfirmRelayout(true)}>重新布局</button>
                <button className="btn sm primary" onClick={finishEdit}>
                  <Icon name="check" size={13} />完成编辑</button>
              </>
            ) : (
              <button className="btn sm primary" id="topology-edit" disabled={!canEdit || busy}
                title={canEdit ? '在新标签页打开全屏编辑画布，调整设备范围、根节点与节点位置'
                  : (planeNote || '当前账号或地址平面不可编辑')}
                onClick={() => enterEdit(detail.id)}>
                <Icon name="edit" size={13} />编辑</button>
            )}
          </div>

          {isEdit && confirmRelayout && (
            <div className="readonly-banner topo-relayout-confirm">
              <Icon name="info" size={14} />
              <span>
                <b>确认重新布局？</b>
                {detail.stats.pinned
                  ? ` 将清除 ${detail.stats.pinned} 个手动固定的坐标，所有节点恢复自动树形布局，且不可撤销。`
                  : ' 所有节点将按当前链路重新生成自动树形布局。'}
              </span>
              <button className="btn sm" onClick={() => setConfirmRelayout(false)}>取消</button>
              <button className="btn sm primary" disabled={!isEdit || busy}
                onClick={runRelayout}>确认重新布局</button>
            </div>
          )}

          {isEdit && confirmRoot && (
            <div className="readonly-banner topo-relayout-confirm">
              <Icon name="info" size={14} />
              <span>
                <b>确认修改根节点？</b>
                {` 将清除 ${detail.stats.pinned} 个手动固定的坐标，所有节点按新的根设备重新生成树形布局，且不可撤销。如需保留手动坐标请点「取消」。`}
              </span>
              <button className="btn sm" onClick={cancelRootChange}>取消</button>
              <button className="btn sm primary" disabled={!isEdit || busy}
                onClick={runRootChange}>确认修改</button>
            </div>
          )}

          {isEdit && toolMode === 'link' && (
            <div className="readonly-banner topo-link-hint">
              <Icon name="info" size={14} />
              <span>
                <b>手工连线模式</b> · {linkFrom
                  ? `已选起点 ${nodeMap.get(linkFrom)?.name ?? linkFrom}，请点击终点设备；再点起点或按 Esc 取消`
                  : '依次点击两台设备即可新增连线；连线只保存在本拓扑画布，不写入链路清单。'}
              </span>
              <button className="btn sm" onClick={() => { setToolMode('select'); setLinkFrom(null) }}>退出连线</button>
            </div>
          )}

          {planeNote && (
            <div className="readonly-banner" style={{ marginBottom: 12 }}>
              <Icon name="info" size={14} />
              <span><b>画布只读</b> · {planeNote}</span>
              {detail.plane !== detail.vrf && detail.vrf !== 'all' && (
                <button className="btn sm" onClick={() => setVrf(detail.vrf)}>切换到 {detail.vrf}</button>
              )}
            </div>
          )}
          {!isAdmin && (
            <div className="readonly-banner" style={{ marginBottom: 12 }}>
              <Icon name="shield" size={14} /><span><b>只读账号</b> · 可查看与导出拓扑，不能拖动或编辑。</span>
            </div>
          )}

          <div className={`topo-grid${fullscreen ? '' : ' topo-grid-canvas-only'}`}>
            <div className="topo-side">
              <div className="topo-side-head">
                <b>设备池</b>
                <span>已选 {nodes.length} / {detail.catalog.items.length}
                  {(keyword.trim() || locationFilter !== 'all') && ` · 显示 ${poolRows.length}`}</span>
              </div>
              <div className="topo-pool-filters">
                <input className="topo-filter" placeholder="筛选设备…" value={keyword}
                  onChange={e => setKeyword(e.target.value)} />
                <select className="topo-filter" id="topo-location-filter"
                  value={locationFilter} title="按位置筛选设备池"
                  onChange={e => setLocationFilter(e.target.value)}>
                  <option value="all">全部位置</option>
                  {locationChoices.map(c => (
                    <option key={c.value} value={c.value}>{c.label}</option>
                  ))}
                  {detail.catalog.items.some(d => !d.location_id) && (
                    <option value="__none__">未指定位置</option>
                  )}
                </select>
              </div>
              {isEdit && (
                <div className="topo-pool-batch">
                  <button className="btn sm" id="topo-batch-add" disabled={busy || !poolRows.length}
                    onClick={() => batchToggle(true)}>全选结果</button>
                  <button className="btn sm" id="topo-batch-remove" disabled={busy || !poolRows.length}
                    onClick={() => batchToggle(false)}>清空结果</button>
                  <span>按当前筛选批量增减，一次提交</span>
                </div>
              )}
              <div className="topo-device-list">
                {poolRows.length === 0 && (
                  <div className="topo-device-empty">该筛选条件下没有设备</div>
                )}
                {poolRows.map(device => {
                  const checked = nodeMap.has(device.id)
                  return (
                    <button key={device.id}
                      className={`topo-device-row${checked ? ' on' : ''}${isEdit ? '' : ' static'}`}
                      disabled={!isEdit || busy}
                      onClick={() => toggleDevice(device.id)}>
                      <span className={`topo-check${checked ? ' on' : ''}`}>
                        {checked && <Icon name="check" size={10} />}
                      </span>
                      <span>
                        <b>{device.name}</b>
                        <small>{device.rack_name || device.location_name || '未上架'} · {device.mgmt_ip || '无管理 IP'}</small>
                      </span>
                    </button>
                  )
                })}
              </div>
              <div className="topo-side-foot">
                {isEdit ? '连线来自链路清单，增删设备后自动重排'
                  : '连线来自链路清单，自动重排'}
              </div>
            </div>

            <div className="topo-canvas" ref={canvasRef}>
              <svg ref={svgRef} className="topo-svg" width="100%" height="100%"
                viewBox={`${viewport.x} ${viewport.y} ${viewport.w} ${viewport.h}`}
                style={{ cursor: panning ? 'grabbing' : toolMode === 'link' ? 'crosshair' : 'grab' }}
                onPointerDown={onCanvasDown}
                onPointerMove={onSvgMove}
                onPointerUp={e => void onSvgUp(e)}
                onPointerCancel={e => void onSvgUp(e)}>
                <defs>
                  <pattern id="topo-dots" width="18" height="18" patternUnits="userSpaceOnUse">
                    <circle cx="1.5" cy="1.5" r="0.8" fill="#E6EAF0" />
                  </pattern>
                </defs>
                <rect x={viewport.x} y={viewport.y} width={viewport.w} height={viewport.h}
                  fill="url(#topo-dots)" />
                {/* C2 自由分组框：最底层，拖动时成员节点随框一起移动 */}
                {groups.map(g => {
                  const active = selection?.type === 'group' && selection.id === g.id
                  return (
                    <g key={g.id} className="topo-group" onPointerDown={e => onGroupDown(e, g)}
                      onPointerMove={e => showHover(e, g.name, [`成员设备 ${g.device_ids.length} 台`])}
                      onPointerLeave={hideHover}>
                      <rect x={g.x} y={g.y} width={g.w} height={g.h} rx="12"
                        fill={g.color} fillOpacity={0.08} stroke={g.color}
                        strokeWidth={active ? 2.4 : 1.5} strokeDasharray="6 4" />
                      <rect x={g.x} y={g.y} width={Math.min(g.w, 150)} height={20} rx="6"
                        fill={g.color} fillOpacity={0.92} />
                      <text x={g.x + 8} y={g.y + 14} fontSize="11" fill="#FFFFFF">
                        {g.name} · {g.device_ids.length}</text>
                    </g>
                  )
                })}
                {detail.edges.map(edge => {
                  const a = nodeMap.get(edge.local_device_id)
                  const b = nodeMap.get(edge.remote_device_id)
                  if (!a || !b) return null
                  const tree = edge.edge_role === 'tree'
                  // 树边与附加链路共用自适应路由：按两端实际方位选最近边出线，
                  // 手动拖动的固定坐标也不会再触发「从底部出线却向上折回」的变形
                  const { d: path, labelX, labelY } = adaptiveEdgePath(a, b)
                  const active = selection?.type === 'edge' && selection.id === edge.id
                  return (
                    <g key={edge.id} className="topo-edge"
                      onClick={e => {
                        setSelection({ type: 'edge', id: edge.id })
                        if (!isEdit) openInfoCard(e, 'edge', edge.id)
                      }}
                      onPointerMove={e => showHover(e, edge.name || edge.id, [
                        `${a.name} / ${edge.local_port} ⇄ ${b.name} / ${edge.remote_port}`,
                        `带宽 ${edge.bandwidth_gbps} Gbps · ${edge.edge_role === 'tree' ? '生成树边' : '附加链路'}`,
                      ])}
                      onPointerLeave={hideHover}>
                      <path d={path} fill="none" stroke="transparent" strokeWidth={12} />
                      <path d={path} fill="none" stroke={tree ? '#185FA5' : '#BA7517'}
                        strokeWidth={active ? 2.6 : tree ? 1.4 : 1.2}
                        strokeDasharray={tree ? undefined : '5 4'} />
                      {tree && (
                        <text x={labelX} y={labelY - 5} textAnchor="middle"
                          fontSize="10" fill="#93A0B0">{edge.bandwidth_gbps}G</text>
                      )}
                    </g>
                  )
                })}
                {/* C2 手工连线：紫色点划线，只属于本拓扑画布 */}
                {detail.manual_edges.map(edge => {
                  const a = nodeMap.get(edge.local_device_id)
                  const b = nodeMap.get(edge.remote_device_id)
                  if (!a || !b) return null
                  const path = `M ${a.x} ${a.y + NODE_H / 2} L ${b.x} ${b.y + NODE_H / 2}`
                  const active = selection?.type === 'manual' && selection.id === edge.id
                  return (
                    <g key={edge.id} className="topo-edge topo-manual-edge"
                      onClick={e => {
                        setSelection({ type: 'manual', id: edge.id })
                        if (!isEdit) openInfoCard(e, 'manual', edge.id)
                      }}
                      onPointerMove={e => showHover(e, '手工连线', [
                        `${a.name} ⇄ ${b.name}`, edge.label || '无备注',
                        '仅本画布有效，不写入链路清单',
                      ])}
                      onPointerLeave={hideHover}>
                      <path d={path} fill="none" stroke="transparent" strokeWidth={12} />
                      <path d={path} fill="none" stroke={MANUAL_EDGE_COLOR}
                        strokeWidth={active ? 3 : 1.8} strokeDasharray="2 4" />
                      {edge.label && (
                        <text x={(a.x + b.x) / 2} y={(a.y + b.y) / 2 + NODE_H / 2 - 6}
                          textAnchor="middle" fontSize="10" fill={MANUAL_EDGE_COLOR}>{edge.label}</text>
                      )}
                    </g>
                  )
                })}
                {/* B2 框选矩形 */}
                {marquee && (
                  <rect x={Math.min(marquee.x1, marquee.x2)} y={Math.min(marquee.y1, marquee.y2)}
                    width={Math.abs(marquee.x2 - marquee.x1)} height={Math.abs(marquee.y2 - marquee.y1)}
                    fill="#185FA5" fillOpacity={0.08} stroke="#185FA5" strokeWidth={1}
                    strokeDasharray="4 3" pointerEvents="none" vectorEffect="non-scaling-stroke" />
                )}
                {/* 拖动节点时的对齐辅助线：用 non-scaling-stroke 保证任何缩放下都是 1px 虚线 */}
                {guides && (
                  <g pointerEvents="none">
                    {guides.vx !== null && (
                      <line x1={guides.vx} y1={viewport.y} x2={guides.vx}
                        y2={viewport.y + viewport.h}
                        stroke="#0F6E56" strokeWidth={1} strokeDasharray="5 4"
                        strokeOpacity={0.9} vectorEffect="non-scaling-stroke" />
                    )}
                    {guides.hy !== null && (
                      <line x1={viewport.x} y1={guides.hy + NODE_H / 2}
                        x2={viewport.x + viewport.w} y2={guides.hy + NODE_H / 2}
                        stroke="#0F6E56" strokeWidth={1} strokeDasharray="5 4"
                        strokeOpacity={0.9} vectorEffect="non-scaling-stroke" />
                    )}
                  </g>
                )}
                {nodes.map(node => {
                  const active = selection?.type === 'node' && selection.id === node.id
                  const multi = selectedIds.includes(node.id) && selectedIds.length > 1
                  const linkStart = linkFrom === node.id
                  const fill = node.is_root ? '#B5D4F4' : '#E6F1FB'
                  const border = linkStart ? MANUAL_EDGE_COLOR
                    : active || multi ? '#0C447C' : node.is_root ? '#185FA5' : '#85B7EB'
                  return (
                    <g key={node.id} transform={`translate(${node.x - NODE_W / 2},${node.y})`}
                      className={`topo-node${multi ? ' topo-node-multi' : ''}${linkStart ? ' topo-node-link-start' : ''}`}
                      onPointerDown={e => onNodeDown(e, node)}
                      onPointerMove={e => showHover(e, node.name, [
                        `${ROLE_LABEL[node.role] ?? node.role} · ${node.mgmt_ip || '无管理 IP'}`,
                        `${node.rack_name || '未上架'} / ${node.location_name || '未分配位置'}`,
                        `${node.pinned ? '手动固定坐标' : '自动布局'}${node.is_root ? ' · 根设备' : ''}`,
                      ])}
                      onPointerLeave={hideHover}
                      style={{ cursor: isEdit ? 'grab' : 'pointer' }}>
                      <rect width={NODE_W} height={NODE_H} rx="8" fill={fill} stroke={border}
                        strokeWidth={active || multi || linkStart ? 2 : 0.8} />
                      <text x="11" y="19" fontSize="12" fontWeight="500" fill="#1B2430">
                        {node.name.length > 17 ? node.name.slice(0, 16) + '…' : node.name}
                      </text>
                      <text x="11" y="35" fontSize="10" fill="#5B6879">
                        {ROLE_LABEL[node.role] ?? node.role} · {node.mgmt_ip || '无 IP'}
                      </text>
                      {node.is_root && <circle cx={NODE_W - 12} cy="12" r="4" fill="#185FA5" />}
                      {!!node.pinned && <circle cx={NODE_W - 12} cy="34" r="3.5" fill="#BA7517" />}
                      {multi && <circle cx={NODE_W - 12} cy={12} r="4" fill="#0C447C" />}
                    </g>
                  )
                })}
              </svg>
              {/* C1 只读页：悬停小提示与点击信息浮层（属性面板在只读页被隐藏） */}
              {hoverInfo && !infoCard && (
                <div className="topo-tooltip" style={{ left: hoverInfo.x + 14, top: hoverInfo.y + 14 }}>
                  <b>{hoverInfo.title}</b>
                  {hoverInfo.lines.map((line, i) => <div key={i}>{line}</div>)}
                </div>
              )}
              {infoCard && infoContent && (
                <div className="topo-info-card"
                  style={{ left: Math.min(infoCard.x + 16, Math.max(8, (canvasRef.current?.clientWidth ?? 800) - 240)),
                           top: Math.min(infoCard.y + 16, Math.max(8, (canvasRef.current?.clientHeight ?? 560) - 190)) }}>
                  <div className="topo-info-card-head">
                    <b>{infoContent.title}</b>
                    <button aria-label="关闭" onClick={() => setInfoCard(null)}>×</button>
                  </div>
                  {infoContent.lines.map((line, i) => <div key={i} className="topo-info-line">{line}</div>)}
                </div>
              )}
              <div className="topo-canvas-foot">
                {isEdit
                  ? '滚轮以鼠标为中心缩放 · 空白处单击取消选中 · Shift 拖框选 / Ctrl 点选多选 · 方向键微调 · Ctrl+Z 撤销 · 双指捏合缩放'
                  : '只读视图：悬停看摘要、点击看详情 · 滚轮缩放 / 拖空白处平移 · 点空白处关闭浮层'}
              </div>
            </div>

            <div className="topo-side topo-props">
              <div className="topo-side-head"><b>属性</b><span>{detail.vrf}</span></div>
              <div className="field">
                <label>根节点</label>
                {isEdit ? (
                  <select value={rootSelect} disabled={busy}
                    onChange={e => onRootSelect(e.target.value)}>
                    <option value="">自动 · 连接度最高</option>
                    {nodes.map(n => <option key={n.id} value={n.id}>{n.name}</option>)}
                  </select>
                ) : (
                  <div className="topo-readonly-value">
                    {detail.root_mode === 'manual'
                      ? (nodeMap.get(detail.root_device_id ?? '')?.name ?? detail.root_device_id ?? '手动指定')
                      : `自动 · ${nodeMap.get(detail.resolved_root ?? '')?.name ?? '连接度最高'}`}
                  </div>
                )}
                <div className="help">默认取链路连接度最高的设备；手动指定后会重新生成树形布局，并清除手动固定的坐标（会先确认）。</div>
              </div>
              {selectedNode && (
                <div className="topo-prop-block">
                  <h3>设备 · {selectedNode.name}</h3>
                  <Prop label="角色" value={ROLE_LABEL[selectedNode.role] ?? selectedNode.role} />
                  <Prop label="厂商型号" value={`${selectedNode.vendor || '—'} ${selectedNode.model || ''}`.trim()} />
                  <Prop label="管理 IP" value={selectedNode.mgmt_ip || '—'} />
                  <Prop label="机柜 / 位置" value={`${selectedNode.rack_name || '—'} / ${selectedNode.location_name || '—'}`} />
                  <Prop label="状态" value={selectedNode.status === 'online' ? '在线' : selectedNode.status} />
                  <Prop label="坐标 X / Y" value={`${Math.round(selectedNode.x)} / ${Math.round(selectedNode.y)}`} />
                  <Prop label="位置" value={selectedNode.pinned ? '手动固定' : '自动布局'} />
                  <Prop label="所属分组" value={groups.find(g => g.device_ids.includes(selectedNode.id))?.name ?? '未分组'} />
                  {isEdit && selectedNode.pinned && (
                    <button className="btn sm" id="topo-unpin-node" style={{ marginTop: 10 }}
                      disabled={busy} onClick={() => unpinNode(selectedNode)}>
                      恢复此节点自动位置</button>
                  )}
                  {onNavigate && (
                    <button className="btn sm" style={{ marginTop: 10 }}
                      onClick={() => onNavigate('devices')}>去设备清单编辑 ›</button>
                  )}
                </div>
              )}

              {/* B2 多选批量对齐 / 分布 / 网格吸附 */}
              {isEdit && selectedIds.length > 1 && (
                <div className="topo-prop-block" id="topo-batch-arrange">
                  <h3>批量操作 · 已选 {selectedIds.length} 台</h3>
                  <div className="topo-batch-btns">
                    <button className="btn sm" onClick={() => applyArrange('left')}>左对齐</button>
                    <button className="btn sm" onClick={() => applyArrange('hcenter')}>水平居中</button>
                    <button className="btn sm" onClick={() => applyArrange('right')}>右对齐</button>
                    <button className="btn sm" onClick={() => applyArrange('top')}>顶对齐</button>
                    <button className="btn sm" onClick={() => applyArrange('vcenter')}>垂直居中</button>
                    <button className="btn sm" onClick={() => applyArrange('bottom')}>底对齐</button>
                    <button className="btn sm" onClick={() => applyArrange('hdist')}>水平分布</button>
                    <button className="btn sm" onClick={() => applyArrange('vdist')}>垂直分布</button>
                    <button className="btn sm" onClick={() => applyArrange('grid')}>吸附到网格</button>
                  </div>
                  <div className="help" style={{ marginTop: 8 }}>
                    Ctrl/⌘/Shift 点选可增减多选；空白处 Shift 拖动框选；拖动任一已选节点整体移动；方向键微调（Shift 加速）。
                  </div>
                </div>
              )}
              {selectedEdge && (
                <div className="topo-prop-block">
                  <h3>链路 · {selectedEdge.name || selectedEdge.id}</h3>
                  <Prop label="本端" value={`${nodeMap.get(selectedEdge.local_device_id)?.name ?? selectedEdge.local_device_id} / ${selectedEdge.local_port}`} />
                  <Prop label="对端" value={`${nodeMap.get(selectedEdge.remote_device_id)?.name ?? selectedEdge.remote_device_id} / ${selectedEdge.remote_port}`} />
                  <Prop label="带宽" value={`${selectedEdge.bandwidth_gbps} Gbps`} />
                  <Prop label="VLAN / 类型" value={`${selectedEdge.vlan || '—'} / ${selectedEdge.kind}`} />
                  <Prop label="状态" value={selectedEdge.status === 'up' ? '连通' : selectedEdge.status} />
                  <Prop label="拓扑角色" value={selectedEdge.edge_role === 'tree' ? '生成树边' : '附加链路（环路等）'} />
                  {onNavigate && (
                    <button className="btn sm" style={{ marginTop: 10 }}
                      onClick={() => onNavigate('links')}>去链路清单编辑 ›</button>
                  )}
                </div>
              )}
              {selectedManualEdge && (
                <div className="topo-prop-block" id="topo-manual-edge-props">
                  <h3>手工连线</h3>
                  <Prop label="本端" value={nodeMap.get(selectedManualEdge.local_device_id)?.name ?? selectedManualEdge.local_device_id} />
                  <Prop label="对端" value={nodeMap.get(selectedManualEdge.remote_device_id)?.name ?? selectedManualEdge.remote_device_id} />
                  <Prop label="备注" value={selectedManualEdge.label || '—'} />
                  <div className="help" style={{ marginTop: 8 }}>
                    手工连线只属于本拓扑画布，不写入链路清单，也不参与自动树形布局。
                  </div>
                  {isEdit && (
                    <button className="btn sm danger-btn" style={{ marginTop: 10 }}
                      disabled={busy} onClick={() => removeManualEdge(selectedManualEdge.id)}>
                      删除这条手工连线</button>
                  )}
                </div>
              )}
              {selectedGroup && (
                <div className="topo-prop-block" id="topo-group-props">
                  <h3>分组 · {selectedGroup.device_ids.length} 台设备</h3>
                  <div className="field" style={{ marginTop: 0 }}>
                    <label>分组名称</label>
                    <input value={selectedGroup.name} disabled={!isEdit || busy} maxLength={60}
                      onChange={e => setGroups(prev => prev.map(g => g.id === selectedGroup.id
                        ? { ...g, name: e.target.value } : g))}
                      onBlur={e => {
                        if (!isEdit || !detail) return
                        const name = e.target.value.trim()
                        if (name && name !== detail.groups.find(g => g.id === selectedGroup.id)?.name) {
                          updateGroup(selectedGroup.id, { name }, '分组名称已更新')
                        }
                      }} />
                  </div>
                  {isEdit && (
                    <div className="field" style={{ marginTop: 0 }}>
                      <label>分组颜色</label>
                      <div className="topo-color-row">
                        {GROUP_COLORS.map(c => (
                          <button key={c} className={`topo-color-dot${selectedGroup.color === c ? ' on' : ''}`}
                            style={{ background: c }} title={c}
                            onClick={() => updateGroup(selectedGroup.id, { color: c }, '分组颜色已更新')} />
                        ))}
                      </div>
                    </div>
                  )}
                  {isEdit && selectedIds.length > 0 && (
                    <div className="topo-batch-btns">
                      <button className="btn sm" disabled={busy}
                        onClick={() => toggleGroupMembers(selectedGroup.id, true)}>把所选设备加入本组</button>
                      <button className="btn sm" disabled={busy}
                        onClick={() => toggleGroupMembers(selectedGroup.id, false)}>把所选设备移出本组</button>
                    </div>
                  )}
                  {isEdit && (
                    <button className="btn sm danger-btn" style={{ marginTop: 10 }}
                      disabled={busy} onClick={() => deleteGroup(selectedGroup.id)}>
                      解散分组（设备保留）</button>
                  )}
                </div>
              )}
              {!selectedNode && !selectedEdge && !selectedManualEdge && !selectedGroup && (
                <div className="topo-prop-block">
                  <h3>拓扑概况</h3>
                  <Prop label="布局方向" value={detail.layout_direction === 'horizontal'
                    ? '横向树（根在左）' : '纵向树（根在上）'} />
                  <Prop label="生成树链路" value={`${detail.stats.tree_links} 条`} />
                  <Prop label="附加链路" value={`${detail.stats.links - detail.stats.tree_links} 条`} />
                  <Prop label="孤立设备" value={`${detail.stats.isolated} 台`} />
                  <Prop label="固定坐标" value={`${detail.stats.pinned} 个`} />
                  <Prop label="手工连线" value={`${detail.manual_edges.length} 条`} />
                  <Prop label="自由分组" value={`${detail.groups.length} 个`} />
                  <div className="help" style={{ marginTop: 10 }}>
                    {isEdit
                      ? '未拖动的节点始终跟随链路变化自动重排；拖过的节点保持固定。工具栏可切换纵向 / 横向树（切换保留固定坐标），连线按两端实际位置自适应出线；点「重新布局」可全部复位。'
                      : '未拖动的节点始终跟随链路变化自动重排；拖过的节点保持固定。连线按两端实际位置自适应出线，手动拖动也不会折回变形。'}
                  </div>
                </div>
              )}
              {detail.missing_devices.length > 0 && (
                <div className="help" style={{ color: 'var(--amber-800)', marginTop: 12 }}>
                  有 {detail.missing_devices.length} 台设备已从台账删除，画布中不再显示
                  {isEdit ? '；重新勾选设备范围即可清理' : ''}。
                </div>
              )}
            </div>
          </div>
        </>
      )}

      <Drawer open={!!editor} title={editor?.mode === 'create' ? '新建拓扑图' : '编辑拓扑信息'}
        sub={editor?.mode === 'create'
          ? '选择地址平面与设备后，系统按链路自动生成树形拓扑'
          : '仅修改名称与说明，设备范围在画布左侧设备池中调整'}
        onClose={() => setEditor(null)}>
        <form onSubmit={e => void saveForm(e)}>
          <div className="field">
            <label>拓扑名称 <b className="req">*</b></label>
            <input value={form.name} maxLength={60} placeholder="例如 园区核心拓扑"
              onChange={e => setForm(f => ({ ...f, name: e.target.value }))} />
          </div>
          <div className="field">
            <label>说明</label>
            <textarea value={form.description} maxLength={500} placeholder="用途、范围备注（选填）"
              onChange={e => setForm(f => ({ ...f, description: e.target.value }))} />
          </div>
          {editor?.mode === 'create' && (
            <>
              <div className="form-grid">
                <div className="field">
                  <label>所属 VRF 地址平面</label>
                  <select value={form.vrf}
                    onChange={e => { const v = e.target.value; setCreateLocation('all'); void loadCatalog(v, true) }}>
                    {(list?.vrfs ?? []).map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </select>
                </div>
                <div className="field">
                  <label>根设备</label>
                  <select value={form.root_mode === 'manual' ? form.root_device_id : ''}
                    onChange={e => setForm(f => ({
                      ...f,
                      root_mode: e.target.value ? 'manual' : 'auto',
                      root_device_id: e.target.value,
                    }))}>
                    <option value="">自动 · 连接度最高</option>
                    {(catalog?.items ?? []).filter(d => form.device_ids.includes(d.id))
                      .map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
                  </select>
                </div>
              </div>
              <div className="field">
                <label>树形布局方向</label>
                <select id="topo-create-direction" value={form.layout_direction}
                  onChange={e => setForm(f => ({ ...f,
                    layout_direction: e.target.value as TopologyLayoutDirection }))}>
                  <option value="horizontal">横向树 · 根在左，同层垂直展开，逐层向右</option>
                  <option value="vertical">纵向树 · 根在上，同层水平展开，逐层向下</option>
                </select>
                <div className="help">连线按两端实际位置自适应出线；切换方向只重排自动节点，手动拖动的固定坐标始终保留。</div>
              </div>
              <div className="field">
                <label>纳入设备（{form.device_ids.length} / {catalog?.items.length ?? 0}）</label>
                <div className="topo-create-filters">
                  <input className="topo-filter" id="topo-create-search" placeholder="按名称 / 编号 / 管理 IP 筛选…"
                    value={createKeyword} onChange={e => setCreateKeyword(e.target.value)} />
                  <select className="topo-filter" id="topo-create-location" value={createLocation}
                    onChange={e => setCreateLocation(e.target.value)}>
                    <option value="all">全部位置</option>
                    {createLocationChoices.map(name => <option key={name} value={name}>{name}</option>)}
                  </select>
                </div>
                <div className="topo-create-batch">
                  <button type="button" className="btn sm" disabled={!createVisibleIds.length}
                    onClick={() => setForm(f => ({ ...f,
                      device_ids: [...new Set([...f.device_ids, ...createVisibleIds])] }))}>
                    全选筛选结果（{createVisibleIds.length}）</button>
                  <button type="button" className="btn sm" disabled={!createVisibleIds.length}
                    onClick={() => setForm(f => ({ ...f,
                      device_ids: f.device_ids.filter(id => !createVisibleIds.includes(id)) }))}>
                    清空筛选结果</button>
                </div>
                <div className="topo-picker">
                  {createGroups.map(([group, devices]) => (
                    <div key={group} className="topo-picker-group">
                      <div className="topo-picker-title">{group}</div>
                      {devices.map(device => {
                        const checked = form.device_ids.includes(device.id)
                        return (
                          <label key={device.id} className="topo-picker-row">
                            <input type="checkbox" checked={checked}
                              onChange={() => setForm(f => ({
                                ...f,
                                device_ids: checked
                                  ? f.device_ids.filter(id => id !== device.id)
                                  : [...f.device_ids, device.id],
                              }))} />
                            <span>{device.name}</span>
                            <small>{ROLE_LABEL[device.role] ?? device.role}</small>
                          </label>
                        )
                      })}
                    </div>
                  ))}
                  {!catalog?.items.length && <div className="help">该平面暂无设备，可稍后在画布设备池中补充。</div>}
                  {!!catalog?.items.length && !createGroups.length && (
                    <div className="help">当前筛选条件下没有设备。</div>
                  )}
                </div>
                <div className="help">
                  同一张拓扑只包含一个 VRF 平面的设备；连线取自链路清单，两端都在图中才会显示。
                </div>
              </div>
            </>
          )}
          <div className="drawer-actions">
            <button type="button" className="btn" onClick={() => setEditor(null)}>取消</button>
            <button type="submit" className="btn primary" disabled={busy}>
              {editor?.mode === 'create' ? '创建并生成拓扑' : '保存'}
            </button>
          </div>
        </form>
      </Drawer>
    </div>
  )
}

function Prop({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="topo-prop-row">
      <span>{label}</span>
      <b title={String(value)}>{value}</b>
    </div>
  )
}
