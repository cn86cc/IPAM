# IPAM · IPv4 地址管理平台

一套 IPv4 地址管理（IPAM）系统：前端 React + TypeScript，后端 FastAPI，数据存 SQLite，**不需要安装数据库服务**。

本文档面向**第一次接触这个项目、甚至第一次用 Linux 的人**。只要按第 3 节复制命令，在一台全新装好的 Ubuntu 服务器上就能从零装到浏览器能打开页面。第 4、5、6 节解释每一步到底装了什么、为什么装，出问题先看第 10 节。

> 首次登录：`admin` / `Admin@123`（公开仓库里写着，**登录后请立刻修改密码**）
>
> 只想快速看 Linux 拉取命令？看精简版 [linux-get-ipam.md](linux-get-ipam.md)。

---

## 目录

1. [简介](#1-简介)
2. [开始之前](#2-开始之前)
3. [一键安装](#3-一键安装)
4. [依赖环境完整说明](#4-依赖环境完整说明)
5. [手动分步安装](#5-手动分步安装)
6. [系统配置详解](#6-系统配置详解)
7. [启动命令速查](#7-启动命令速查)
8. [配置说明](#8-配置说明)
9. [验收清单](#9-验收清单)
10. [常见排错](#10-常见排错)
11. [目录结构](#11-目录结构)
12. [安全提醒](#12-安全提醒)

---

## 1. 简介

### 主要功能

| 模块 | 能做什么 |
| --- | --- |
| 工作台 | 地址利用率看板、容量阈值告警、全局模糊搜索 |
| 地址管理 | 地址空间树（可编辑）、双击子网进入「子网工作台」可深链二级页、RFC1918 三段私有根、VRF 地址平面真隔离、子网等分划分、IP 自动分配 / 手动指定 / 回收、子网 IP 使用位图 |
| 设备管理 | 位置 → 机柜 → 设备 → 链路 → 设备角色 → 网络拓扑，含机柜 U 位视图（支持多 U 设备）、机柜页「未上架设备」拖放上架与拖动下架双向闭环（下架需二次确认）、设备清单「下架」、设备 / 链路清单「复制」、只读展示 + 新标签页全屏编辑画布的自定义拓扑图（含滚轮缩放 / 撤销 / 多选排布 / 手工连线与分组覆盖层 / 单圈星型 / 直线连线） |
| 工单管理 | 分配申请、审批工单 |
| 治理与对账 | 发现记录、对账差异、审计日志、维护快照 |
| 分析与集成 | 报表、自定义页面、集成来源与 Webhook |
| 访问控制 | 本地账号 / LDAP / SSO(OIDC)、角色与模块授权、CIDR 可见范围（RBAC） |

> **地址空间树编辑与子网划分**：地址空间树按「根空间 → 汇聚前缀 → 可分配子网」三级组织，行内可编辑 / 删除前缀；CIDR 变更会在同一事务内同步 IP、发现记录、对账差异与工单中的前缀引用，编辑前统一走 `/api/spaces/preflight` 实时预检，与写操作共用同一套重叠、父子包含与引用校验规则。「子网划分」可对任意前缀（含可分配子网）等分划入子网，因此库里允许出现 subnet → subnet 的嵌套；这类由划分生成的子网**可以反复二次编辑**（名称 / 站点 / VLAN / 备注 / CIDR），编辑既有节点且父子关系不变时不再触发「父前缀不能是可分配子网」。但**新建**前缀、或编辑时主动把父前缀改成另一个可分配子网，仍按原规则拒绝，保持「可分配子网是地址分配叶子」的约束；编辑弹窗的父前缀下拉会保留当前父前缀（即使它是可分配子网），避免选中值与选项错位。卡片顶部有三个入口，语义互不重叠：**「新增顶级空间」→ `root`**、**「新增汇聚前缀」→ `aggregate`**（抽屉标题「新建汇聚前缀」，层级下拉预选汇聚前缀并给出「不登记 IP 的容器层、容量按下属子网汇总」说明，父前缀由 `addAggregateParent` 跟随当前选中范围：选中容器直接用它，选中子网沿 `parent_cidr` 上溯到最近的 root / aggregate；汇总视图按 `default` 平面回落，平面内没有容器时提示「先新增顶级空间」而不打开错位抽屉）、**「清除范围」**。**树行行尾的 ＋ 已移除**，行内只保留「编辑」「删除」两个图标（均阻止冒泡，不会误触行的单击选范围 / 双击进工作台）；新建前缀统一走顶部入口与「子网划分」；层级下拉在 create 模式**只保留 `aggregate` / `root` 两项**，不再提供「可分配子网」（`state.kind` 缺省兜底也同步改为 `aggregate`，保证受控 select 的 value 落在 options 内），单条可分配子网的登记统一交给「子网划分」；编辑模式除根空间外改为「可分配子网 / 汇聚前缀」两项下拉（根空间仍是只读展示）。原先那个顶部「新增前缀」与根行 ＋ 打开同一个抽屉、默认层级却是 subnet、父前缀只能写死第一个根空间，已移除且不再复活。

> **编辑抽屉改层级（可分配子网 ↔ 汇聚前缀）**：`PrefixUpdateIn` 支持 `kind`，`update_prefix()` 用目标层级调 `_validate`、把 `kind` 落库并在审计里按「层级：可分配子网 → 汇聚前缀」留痕；前端编辑态预检与提交都跟随 `form.kind`，create 态下拉仍只有 `aggregate` / `root`。`prefix_admin._kind_guard()` 是转换护栏，**只开放 subnet ↔ aggregate 互转，root 不参与**：subnet → aggregate 时若该前缀自身还有已登记地址、open 对账差异或 pending 工单则拒绝（转后本段不再登记 IP，容量按下属子网汇总，这些数据会脱离统计且 db 层分配 / 位图 / 工单入口只接受 subnet）；aggregate → subnet 时若有子前缀则拒绝，避免「自身容量 + 子网容量」重复计数。全部计数限定在同一 VRF 平面，与 `impact()` 口径一致。切换层级时抽屉给出容量口径突变提示，被护栏拒绝时后端 400 以 toast 呈现、抽屉保持打开不丢表单。派生统计（`total` / `child_count` / dashboard / 筛选）全部按 `kind` 实时计算，无需迁移 schema 或数据。

> **父前缀必须挂到最近的上层容器**：正式环境曾出现「`10.254.32.0/20` 地址上完全落在 `10.254.0.0/16` 内，`parent_cidr` 却挂在根空间 `10.0.0.0/8` 下」的错挂数据：树结构按 `parent_cidr` 链、`db.py` 的容量与子网数按 CIDR 包含统计，两套口径分家；原先只有有人去编辑那个上层容器时才会以含糊的「与平面内已有前缀重叠」报错，**误挂的新建与编辑自身都静默通过**。现在 `prefix_admin._nearest_container()` 在目标 VRF 平面内找严格包含 `cidr`、最具体的 `root` / `aggregate`，`_validate()` 里若表单父前缀不是它就直接给出 `父前缀应挂到最近的上层容器 X（当前为 Y），请改挂后再保存`。规则落在**三处写入口共用的规则引擎**上，所以 `/api/spaces/preflight` 实时预检、`POST /api/spaces` 新建、`PUT /api/spaces/{cidr}` 编辑口径完全一致：前端预检框变红并禁用保存按钮，后端由 `_run()` 把 `ValueError` 映射为 400 toast，抽屉保持打开不丢表单；**即使只改名称**这类不动父子关系的编辑也会被拦下，因为护栏校验的是结构而不是本次改了哪个字段。豁免 `root` 层级、父前缀为 `subnet` 的嵌套（「子网划分」写入的合法 subnet → subnet）、平面内没有更大容器（根下空白区新建平级容器）与其它 VRF 平面；`commit_subnets` 不走 `_validate`，「子网划分」入口不受影响。注意这与「把重叠豁免口径放宽成 CIDR 包含」方向相反：本次是**收紧**，强制树结构反映地址层级。

> **验证**：新增 `tests/test_parent_guard.py` 16 例（临时库写操作 + 源码契约），全量 356/356 单测通过；隔离副本 + Chrome CDP 真机 44/44 PASS，覆盖误挂新建/编辑被阻断、改挂正确父前缀后放行并成功创建、只改名称仍被禁用、合法结构编辑放行、VRF 隔离、根空间豁免、子网划分入口不受影响、无 JS 异常与 5xx。

> **网络计算器（地址管理第 5 项）**：在「地址管理」分组最后新增与现有四项平级的「网络计算器」，`/#calculator` 可直接访问、可刷新与分享，默认只读账号也可见（`DEFAULT_VIEWER_MODULES` 含 `calculator`）。这是**纯前端离线工具**，全部计算在 `frontend/src/views/calculator.ts` 的纯函数里完成（无 DOM、无网络请求、无 React 状态），**不新增后端接口、不读写 `ipam.db`、不依赖当前 VRF 地址平面**，因此 `PATH_MODULE_RULES` 无需加 `calculator`。完整版 5 个模块：**IP / CIDR 计算**（可写 `IP/掩码位`、`IP/点分掩码`，或只写 IP 后在右侧选掩码位；输出网络 / 广播 / 首末可用 / 总地址数 / 可用主机数 / 子网掩码 / 通配符 / 二进制 / 十六进制 / 十进制 / 地址类别 / 地址类型 / 网络位主机位）、**掩码互转**（0–32 掩码位 ⇄ 点分十进制 ⇄ 十六进制 ⇄ 二进制，非法或非连续掩码不显示结果）、**按数量反算**（按需要的可用主机数，或按父网段需切出的子网数，反推最小可用掩码位）、**进制转换**（点分十进制 ⇄ 32 位二进制 ⇄ 8 位十六进制 ⇄ 十进制整数，自动识别输入形式）、**等分子网清单**（选取不短于当前网段的目标掩码，列出 CIDR / 掩码 / 首末可用 / 广播 / 可用主机数，可复制或导出 CSV）。口径细节：`/0`–`/30` 常规扣除网络号与广播，`/31` 按 RFC 3021 两端地址均可用、`/32` 为单主机地址，都在结果里用说明文字点明而不做隐式扣减；等分上限 `MAX_SPLIT_ROWS=4096` 条、表格只显示前 `MAX_SPLIT_SHOWN=256` 行，导出 CSV 含全部。清单**只读查看 / 复制 / 导出**，不能「划入」地址平面，因此与「子网划分」职责不重叠。
>
> **验证**：`tests/netcalc_core_check.mjs` 由 Node 22 的 `--experimental-strip-types` 直接执行 TS 纯函数，136 条计算断言；`tests/test_network_calculator.py` 覆盖核心执行结果与导航 / 路由 / 权限 / 样式 / 只读边界的源码契约。

> **子网划分的父前缀 / 掩码联动**：「子网划分」页的默认父前缀不再写死为某个演示 CIDR，而是等 `/api/spaces` 返回当前地址平面的真实前缀清单后，取根前缀（无 `parent_cidr` 的一条，否则取第一条）填入，并按其前缀长度把目标掩码默认到 `min(32, 父前缀长度 + 8)`；掩码选项始终是 `父前缀长度+1 … /32`，因此 `/8` 的父前缀可以直接选 `/16`（256 个子网、每段 65,536 地址），`计算划分` 与首次自动试算提交的 `parent` 与界面显示值一致。另加一层状态钳制：当目标掩码不大于父前缀或超过 `/32` 时自动回落到合法值，保证受控 `<select>` 的 `value` 一定落在 `options` 内，不会再出现「界面显示 /8、状态仍是 /16、掩码只剩 /17 起」的脱节。从子网工作台「继续划分」带来的 `initialParent` 若不在当前平面，会落到「自定义 CIDR…」输入框而不是留下一个看不见的选中值。后端等分计算与约束零改动。

> **子网工作台（地址空间树双击进入）**：在「地址空间树」中**双击可分配子网行**（`kind=subnet`，如 `10.255.2.0/24`）会进入应用内二级页 `/#spaces/<cidr>`（CIDR 经 URL 编码，如 `/#spaces/10.255.2.0%2F24`），与机柜 / 位置详情页同构，可刷新、可分享、可用浏览器后退返回；单击仍只联动筛选地址记录，双击的第二下 click 会被屏蔽，不改变原有单选语义。双击根空间 / 汇聚前缀只提示「地址位图仅支持可分配子网，双击只对子网行生效」，不会进入页面。页面**不新增任何后端接口**，全部复用 `/api/address-map`、`/api/ips`、`/api/spaces/impact`、`/api/audit`、`/api/spaces` 与既有组件：顶部面包屑（父前缀链）+ 容量指标 / 容量分布条，中部是复用的「地址位图」standalone 模式（点格子在右侧「选中地址」联动展示登记信息与「分配此地址」「编辑登记 / 回收」，跳转时复用分配页「手动指定 IP」预填）与「关联与影响」删除前预检，底部三个 Tab 为 IP 清单（复用地址记录表）、关联与影响、审计记录；另有「编辑前缀」「继续划分」（跳到子网划分页并预填父前缀）与位图 CSV 导出。`Esc`、面包屑返回按钮、浏览器后退均可回到地址空间树；`Ctrl/⌘` 无关。**只读边界**：「全部 VRF」汇总视图与只读账号下页面仍可查看，但写按钮隐藏（汇总视图只请求位图等读接口，影响预检明确提示切换具体平面，不编造数据）；深链指向不存在 / 已删除 / 不属于当前平面的前缀时给出 404 态与返回入口，指向根 / 汇聚层时给出「地址可视化仅支持可分配子网层级」的准确提示。

> **网络拓扑**：每张拓扑图绑定一个 VRF 地址平面。勾选设备后，系统按 `asset_links` 的链路关系自动做 BFS 生成树，并以单圈星型放射排布：默认以连接度最高的设备为圆心，也可手动指定根设备，其余设备均匀分布在同一个圆周上；BFS 仍用于判定生成树 / 附加链路 / 层级 / 孤立设备。连线始终实时读取链路清单，不复制数据；支持导出 SVG。**详情页为只读展示**：按全部节点实际坐标自动等比缩放并居中，被拖到画布边界外的节点也完整可见，仅保留查看、缩放与「适应画布」；页面只保留中间画布，左侧「设备池」与右侧「属性」不显示，需要调整设备范围 / 根节点或查看属性时请点「编辑」进入下面的全屏编辑页。编辑入口会在**新 web 标签页**打开 `/#topology/<id>/edit`（可刷新 / 分享），该页面为**全屏大画幅**：隐藏侧栏、顶栏与页头，三栏与 SVG 画布占满整个视口；**在画布空白处按住拖动即可平移视图**（只读页同样可用，不改动任何数据），配合 ＋/－ 与「适应画布」查看更大的拓扑；左侧「设备池」除文本搜索外增加「按位置筛选」下拉（按「园区 → 楼宇 → 楼层 → 机房」层级缩进，选父级一并包含所有下级位置，只列出当前平面有设备的位置，另有「未指定位置」；筛选只影响列表显示，不改变已勾选设备，也不会写库），在其中勾选设备范围、指定根节点、拖动节点（松手即保存坐标，未拖动的节点随链路变化自动重排；**靠近其它节点 7 屏幕像素内会自动吸附对齐，并给出贯穿画布的绿色虚线辅助线**）与「重新布局」复位。**改根节点也会先确认**：后端在根节点变化时会清掉全部手动固定的坐标，因此图上已有手动坐标时，改动根节点会先弹出确认条（列出将被清除的坐标数），「取消」可精确回退下拉且不写库，「确认修改」才真正重排并清除坐标；没有手动坐标时直接生效、不打扰。**保存类操作不再清空属性面板选中态**：改根节点、拖动节点保存、增减设备范围后，右侧「属性」仍保持当前选中的节点 / 连线；只有当选中对象被移出这张拓扑，或换一张图 / 首次打开时，才回到「拓扑概况」。编辑标签里的写操作会通过同源 `BroadcastChannel` 通知其它标签，点「完成编辑」关闭编辑标签后，原只读页自动按新坐标刷新并重新适应画布。「全部 VRF」汇总视图与只读账号下不可编辑，即使直接打开编辑链接也保持只读。

> **单圈星型与直线连线**：拓扑结构固定为单圈星型（根设备居中，其余设备均匀分布在同一个圆周上），新建与存量拓扑一致，不再提供方向切换。连线不再走正交折线，而是把两端节点中心连成一条直线、端点裁到各自的矩形边界，因此从中心向四周放射时不会绕成直角、重叠或穿过节点；画布渲染与导出 SVG 共用同一套路由函数。手动拖动固定的坐标始终保留，点「重新布局」才全部复位；「改根节点」仍会先确认再清掉全部固定坐标。
>
> **拓扑画布手动增强**：除自动生成星型拓扑外，画布还提供以下手工能力（编辑页生效，只读页可查看结果）。
> - **视图操作**：滚轮以鼠标所在位置为中心缩放，工具栏实时显示缩放百分比并支持一键「重置视图」回到 100%；在画布空白处单击即取消选中。
> - **设备范围**：设备池支持按当前「文本 + 位置」筛选结果「全选 / 清空」批量勾选，一次提交、不逐台写库；「新建拓扑图」弹窗同样带文本与位置筛选和批量选择 / 清空。
> - **撤销与恢复**：写操作按「结构 → 坐标 → 手工连线 → 分组」快照入栈，最多 20 步，工具栏「撤销」或 `Ctrl/⌘+Z` 逐步回放；已固定的节点可在属性面板单独「恢复此节点自动位置」，只重排该节点、不影响其它手动坐标。
> - **多选与排布**：`Ctrl/⌘/Shift` 点选增减多选、`Shift` 在空白处拖框选；拖动任一已选节点整体移动；支持左 / 水平居中 / 右 / 顶 / 垂直居中 / 底对齐、水平 / 垂直等距分布与网格吸附（20 单位）。
> - **导出**：导出 SVG 除设备与星型连线外，还包含每条链路带宽与端口、手工连线、自由分组、根设备、合计带宽、图例与导出时间，另支持 2 倍高清 PNG 导出。
> - **只读页信息**：悬停节点 / 连线显示摘要 tooltip，点击弹出信息浮层；手工连线与分组在只读页同样渲染，左右侧栏仍保持隐藏。
> - **画布覆盖层**：可进入「手工连线」模式依次点两台设备新增紫色点划连线，可创建 / 重命名 / 改色 / 增删成员 / 拖动 / 解散自由分组。手工连线与分组**只作为该拓扑图的覆盖层持久化**（`topology_manual_edges` / `topology_groups`），不写回 `asset_links`，链路清单仍是唯一真实链路来源；删除 / 复制拓扑时会一并处理。
> - **键盘与触屏**：`Esc` 取消当前操作、`Ctrl/⌘+A` 全选、`Ctrl/⌘+Z` 撤销、方向键微调所选节点（`Shift` 加速）、`Delete` 删除所选手工连线 / 分组、`G` 切换网格吸附；触屏支持双指捏合缩放。

> **多 U 设备**：新建 / 编辑设备时，「机柜 U 位」既接受单个数字（`38`），也接受连续范围（`38-40`、`40~38`），并与「占用高度」下拉双向联动，下方实时显示 `占用 U38–U40 · 3U` 及冲突提示。后端以 `rack_u`（起始 U 位）+ `u_height`（连续占用高度）存储，旧库自动补列并把存量设备按 1U 处理，不改动原有数据。机柜正视图把多 U 设备画成跨连续 U 位的整块，位置平面图按实际 U 数着色；`已占用 U 位 / 空闲 U 位 / 利用率` 按实际占用 U 数累加，与「在架台数」分离。拖拽保留自动交换：目标区间与已有设备重叠时，只要机柜内还有足够的连续空间容纳所有被挤占设备就一次性交换（不要求高度相同），空间不足则整体回滚并提示另选位置。逐字符输入过程中不会改写文本（可放心输入 `38-40`），仅同步「占用高度」下拉；范围超过 12U 时下拉显示「n U（范围输入）」，高度上限 60U，超出或越界即时提示。

> **未上架设备与下架**：机柜详情页右侧最上方是「未上架设备」清单，列出 `rack_id` / `rack_u` 均为空、尚未落位的设备。单平面视图只列当前 VRF 平面，「全部 VRF」汇总视图列出全部平面用于跨平面对比（但只读，不能上架）。管理员按住条目拖到左侧机柜的空闲 U 位即可完成上架：拖动时可落位的 U 位以绿色虚线高亮，落点按设备标注高度连续占用；目标被占用或超出机柜容量会拒绝，并在页面上给出具体原因，不会自动交换。上架只更新 `rack_id / rack_u / u_height` 三个落位字段，其余字段原样保留；后端仍二次校验当前平面、机柜容量与 U 位区间重叠。只读账号与汇总视图下条目不可拖动。
>
> 反向下架：设备清单操作栏在「编辑」前提供「下架」，点击即清空 `rack_id` / `rack_u`（写 `NULL`），设备行的「机柜 / U 位」列变为「未上架」，并回到上面的「未上架设备」清单，可再拖回机柜。`u_height`、所属 VRF 平面、名称、管理 IP、角色等其余字段全部保留，因此多 U 设备重新上架仍按原高度连续占用。下架只改落位、不删除设备；按钮仅对管理员、具体 VRF 平面下已上架的设备显示，汇总视图或只读账号下点击会被拦截并提示先选定具体平面。
>
> **机柜页拖动下架（需二次确认）**：除了设备清单的「下架」按钮，机柜详情页还支持直接把左侧机柜正视图里的设备拖到右侧「未上架设备」面板完成下架。拖动时右侧整张卡片高亮成蓝色虚线放置区（显示设备名与「↓ 松开即可下架」），机柜内被拖的设备半透明；松开后**不会立即写库**，而是先弹出页面内确认条，列出设备名、原 U 位与「只清机柜 / U 位、其余字段与高度全部保留」，需再点「确认下架」才生效，点「取消」则完全不改数据。确认后设备从机柜正视图消失、出现在右侧清单，`已占用 / 空闲 U 位 / 利用率` 统计同步变化；之后仍可从右侧清单拖回左侧任意空闲 U 位重新上架，多 U 设备按保留的高度连续占用。下架复用设备清单同一条写路径（只提交 `rack_id: null, rack_u: null`），**不新增后端接口**；三类拖动态严格分离——机柜内设备拖到其它 U 位是改位、未上架条目拖到左侧是上架、机柜内设备拖到右侧是下架（各自用独立 MIME 标记来源）。仅管理员在具体 VRF 平面下可用，只读账号与「全部 VRF」汇总视图禁用，工具栏、卡片提示与底部说明都会说明原因。
>
> **复制设备**：设备清单操作栏在「下架」前提供「复制」，以当前设备为模板打开「新建设备」抽屉：厂商、型号、角色、位置、VRF 平面、占用高度、状态与备注全部照搬，只清空机柜 / U 位与管理 IP（避免机柜落位冲突和同平面管理 IP 唯一性校验失败），编号留空由你填写。复制不会直接写库，改好编号点「保存」才生成新设备；新设备默认「未上架」，可在机柜页拖到空闲 U 位上架。多 U 设备复制后高度保留，重新上架仍按原高度连续占用。汇总视图下点击会被拦截并提示先选定具体平面，只读账号不显示该按钮。
>
> **复制链路**：链路清单操作栏在「编辑」前提供「复制」，以当前链路为模板打开「新建链路」抽屉：两端设备、端口、链路类型、带宽、VLAN、状态与备注全部照搬，编号留空由你填写，抽屉副标题提示核对两端端口不要与现有链路重复。链路是平面无关的物理资源，没有管理 IP / U 位唯一性约束，也不受「全部 VRF」汇总视图的写保护限制，因此字段无需清空、在汇总视图下也能直接复制保存（与设备复制不同）；复制不会直接写库，改好编号点「保存」才生成新链路，原链路不变。只读账号不显示该按钮，机柜 / 位置清单也不提供复制。

### 技术架构

```text
浏览器
  │  http://服务器IP/          ← nginx :80（一键部署时自动配置）
  │  http://服务器IP:8000/     ← 也可直连后端
  ▼
FastAPI / Uvicorn  ──  backend/*.py（鉴权、VRF 上下文、RBAC、审计）
  │
  ▼
SQLite  ipam.db（WAL 模式，启动时自动建表 / 幂等迁移）
```

前端静态页由后端直接托管，所以**前后端只需一个端口 8000**；nginx 只是把它映射到 80，方便用 `http://服务器IP/` 访问。仓库自带 `frontend/dist/`，**不用装 Node.js 也能跑**。

### 两种数据模式

| 模式 | 环境变量 | 全新库内容 | 适用 |
| --- | --- | --- | --- |
| 纯净 / 生产 | `IPAM_DEMO_SEED=0` | 三段 RFC1918 根 + 内置配置 + 仅 admin，业务表全空 | 服务器部署、正式使用（**一键部署默认**） |
| 演示 | `IPAM_DEMO_SEED=1` | 17 个前缀、2104 个 IP、设备 / 工单 / 对账样例、admin + viewer | 本机体验功能（本机安装默认） |

`VRF 地址平面`是全局概念：顶栏切换器决定当前平面，地址类数据按 `(vrf, cidr)` / `(vrf, addr)` 隔离；「全部 VRF」是只读汇总视图，写操作会被后端拒绝。

> **安装后的默认视图**：登录进去顶栏显示「**全部 VRF · 跨平面对比**」（数据库设置 `default_vrf=all`），先看三个平面的汇总数据。
> 该视图是**只读**的，页面顶部会给出提示。要建前缀、划子网、分配 / 回收 IP、录入设备时，**先在顶栏下拉里选定 `default` / `vrf-prod` / `vrf-lab` 等具体平面**，写操作才会放行。
> 若希望登录即进入某个具体平面，到「系统设置 → 默认 VRF」把 `all` 改成该平面名即可；用户在顶栏手动切换过平面时，以手动选择为准（浏览器本地记住）。
> 注意 `all` 只是汇总视图标识，不是一张真实地址平面，系统不会把它写进 VRF 字典；旧版本若曾误建同名的空平面，服务重启时会自动清理（平面上已有业务数据则原样保留，不自动删数据）。

---

## 2. 开始之前

| 你需要 | 说明 |
| --- | --- |
| 一台 Linux 服务器 | Ubuntu 22.04 / 24.04 或 Debian / Rocky / CentOS 均可；**全新刚装好的系统完全没问题**，脚本会把缺的东西装齐 |
| 一个能 `sudo` 的普通用户 | 例如 `sysop`。脚本会提示你输入 sudo 密码，密码**不会写入任何文件** |
| 能访问互联网 | 需要访问 `github.com`（拉代码）和 PyPI（装 Python 包）。内网可配镜像，见 [8. 配置说明](#8-配置说明) |
| 一个终端 | 服务器本机终端，或从你的电脑 SSH 上去：`ssh 用户名@服务器IP` |
| 两个端口空闲 | `80`（nginx）和 `8000`（后端）。被占用了看 [10. 常见排错](#10-常见排错) |

> macOS 用户：一键部署脚本只用于 Linux 服务器；本机开发请直接看 [7. 启动命令速查](#7-启动命令速查) 里的「本机安装」。

---

## 3. 一键安装

### 3.1 这一条命令做了什么

```text
bootstrap.sh（引导）
  ├─ 1. 装最小引导工具 git / curl（纯净系统往往连 git 都没有）
  ├─ 2. git clone 到 /opt/ipam
  └─ 3. 调用 install.sh --deploy
          ├─ 3.1 scripts/system-deps.sh    装 python3-venv / pip / nginx 等系统依赖
          ├─ 3.2 应用安装                  建 .venv → 装 16 个 Python 包 → 复用前端 dist
          │                              → 初始化 SQLite → 纯净库硬验收 → 75 项回归测试
          └─ 3.3 scripts/system-config.sh 写 systemd unit + nginx 站点
                                        → 处理默认站点冲突 → 开机自启 → HTTP 验收
```

完成后服务就**已经在后台运行**，不需要你再敲启动命令。

### 3.2 复制这两行

在服务器上打开终端，依次执行：

```bash
curl -fsSL -o /tmp/ipam-bootstrap.sh https://raw.githubusercontent.com/cn86cc/IPAM/main/bootstrap.sh
bash /tmp/ipam-bootstrap.sh
```

- 第一行：把引导脚本下载到 `/tmp`。**不执行**，只是下载。
- 第二行：执行它。过程中会有一到两次 `sudo` 密码提示，输入你自己的 sudo 密码即可（输入时屏幕不显示字符，这是正常的）。

> 也可以一行搞定：`curl -fsSL https://raw.githubusercontent.com/cn86cc/IPAM/main/bootstrap.sh | bash`。但**推荐两行写法**，因为从管道执行时个别环境的 sudo 密码提示不好交互。

如果你不想从网上下载脚本、想先看清楚内容，用传统方式同样是一键：

```bash
sudo apt update && sudo apt install -y git curl
git clone https://github.com/cn86cc/IPAM.git /opt/ipam
cd /opt/ipam && ./install.sh --deploy
```

### 3.3 你会看到什么（关键片段）

```
==> IPAM 一键安装引导（ubuntu / 包管理器 apt）
==> 安装最小引导工具：git curl
    [OK] 引导工具就绪
==> 从 GitHub 拉取代码到 /opt/ipam
    [OK] 代码就绪：5dbf6fb Summary
==> 开始完整部署（系统依赖 → 应用安装 → 系统配置 → 启动验收）

==> [部署 1/3] 检查并安装系统依赖
    [OK] python3 3.12.3 / venv+pip 可真实创建
    [OK] git 2.43.0 / curl 8.5.0
    [OK] nginx nginx/1.24.0 (Ubuntu)

==> [1/6] 检查 Python 虚拟环境
    [OK] 已创建 .venv
==> [2/6] 检查 Python 依赖
    [OK] 依赖安装完成
==> [5/6] 初始化 / 迁移数据库并验收
    users=1  prefixes=3  ip_addresses=0  业务表合计=0  integrity=ok
    [OK] 纯净库验收通过（三段根 / 仅 admin / 业务表全空）
Ran 75 tests in 27.3s / OK

==> [部署 3/3] 配置 systemd + nginx 并启动
    [OK] ipam active=active enabled=enabled
    [OK] nginx active=active enabled=enabled
==============================================================
 系统配置完成，IPAM 已常驻运行
   访问地址  : http://服务器IP/
   首次登录  : admin / Admin@123（请立即修改密码）
==============================================================
```

只要最后出现「系统配置完成」和 `active=active`，就是装好了。

### 3.4 打开页面

浏览器访问 `http://服务器IP/`（把「服务器IP」换成你机器的实际地址，例如 `192.168.1.50`），用 `admin` / `Admin@123` 登录。也可访问 `http://服务器IP:8000/` 直连后端，API 文档在 `http://服务器IP/docs`。

### 3.5 可选参数

所有参数都是「环境变量 + 命令」，放在命令前面即可：

```bash
# 换代码目录（默认 /opt/ipam）
IPAM_DIR=/srv/ipam bash /tmp/ipam-bootstrap.sh

# 不装 nginx，只让后端跑在 8000
IPAM_WITH_NGINX=0 IPAM_NEED_NGINX=0 bash /tmp/ipam-bootstrap.sh

# 换端口
IPAM_PORT=8080 IPAM_HTTP_PORT=8081 bash /tmp/ipam-bootstrap.sh

# 带演示数据体验（生产别这么用）
IPAM_DEMO_SEED=1 bash /tmp/ipam-bootstrap.sh

# 只想先看会做什么，不装任何东西（在已 clone 的目录里）
cd /opt/ipam && ./install.sh --check
```

---

## 4. 依赖环境完整说明

这一节把**每一个依赖**讲清楚：它是干什么的、缺了会报什么错、怎么装、装完怎么验证。绝大多数情况你不需要手动执行这些命令 —— 第 3 节的一键脚本会自动做完，这里供理解和排障。

### 4.1 依赖总表

| 类别 | 依赖 | 是否必须 | 谁负责安装 |
| --- | --- | --- | --- |
| 引导工具 | `git`、`curl`、`ca-certificates` | 必须 | `bootstrap.sh` |
| Python 运行时 | `python3` ≥ 3.10 | 必须 | `scripts/system-deps.sh` |
| Python 工具链 | `python3-venv`、`python3-pip` / `ensurepip` | 必须 | `scripts/system-deps.sh` |
| Web 服务 | `nginx` | 服务器部署必须 | `scripts/system-deps.sh` |
| Python 包 | `fastapi`、`uvicorn`、`ldap3` 及 13 个传递依赖 | 必须 | `install.sh`（pip，装进 `.venv`） |
| 前端 | `frontend/dist/`（仓库自带） | 必须 | 仓库已提交，无需安装 |
| Node.js / npm | 仅当你要改前端源码时 | **不需要** | 改前端才需 Node 18+ |
| 数据库 | SQLite | 必须 | Python 内置 `sqlite3` 模块，**无需安装数据库服务** |
| 编译工具 | `gcc` / `make` / `build-essential` | 本项目不需要 | Ubuntu 装 `python3-pip` 时会作为依赖顺带装上 |

### 4.2 逐项说明

#### ① git —— 拉取代码

- **作用**：把 GitHub 上的项目复制到服务器。
- **缺失报错**：`bash: git: command not found`、`git clone: command not found`。
- **安装**：Ubuntu/Debian `sudo apt install -y git`；RHEL 系 `sudo dnf install -y git`；macOS `brew install git`。
- **验证**：`git --version` → `git version 2.43.0`。

#### ② curl —— 下载引导脚本、安装后做 HTTP 验收

- **作用**：下载 `bootstrap.sh`；部署结束时探测 `/api/health` 是否 200。
- **缺失报错**：`curl: command not found`，或一键命令第一行就失败。
- **安装**：`sudo apt install -y curl ca-certificates`（RHEL：`sudo dnf install -y curl ca-certificates`）。
- **验证**：`curl --version | head -1`。

#### ③ python3（≥ 3.10）—— 后端运行时

- **作用**：跑 FastAPI / Uvicorn / 数据库初始化 / 回归测试。
- **缺失报错**：`未找到 python3`；版本过低报 `Python 版本过低（3.9.x）`。
- **安装**：Ubuntu/Debian `sudo apt install -y python3`；RHEL `sudo dnf install -y python3`；macOS `brew install python@3.12`。
- **验证**：`python3 -V` → `Python 3.12.3`。

#### ④ python3-venv + pip —— **最容易踩的坑**

- **作用**：创建项目专属的 `.venv` 虚拟环境，把 16 个 Python 包装进去，不污染系统 Python；`.venv` 里必须自带 pip 才能装包。
- **缺失报错**（本次实录真实报错）：
  ```text
  The virtual environment was not created successfully because ensurepip is not
  available.  On Debian/Ubuntu systems, you need to install the python3-venv
  package using the following command.
      apt install python3.12-venv
  ```
- **坑点**：`python3 -m venv --help` **会返回成功**，即使 `ensurepip` 缺失。只看这个命令会误判「环境没问题」，等真正建 `.venv` 时才失败。本项目的 `system-deps.sh` 因此会**真的创建一次临时虚拟环境并探测内置 pip**，不看 `--help`。
- **安装**：
  ```bash
  # Ubuntu / Debian（关键就是 python3-venv）
  sudo apt update && sudo apt install -y python3-venv python3-pip

  # RHEL / Rocky / CentOS / Fedora（venv 已包含在 python3 里）
  sudo dnf install -y python3 python3-pip
  ```
- **验证**（真实创建，别用 --help）：
  ```bash
  tmp=$(mktemp -d) && python3 -m venv "$tmp/v" && "$tmp/v/bin/python" -m pip --version && rm -rf "$tmp"
  ```
  看到 `pip 24.0 ...` 才算好。
- **顺带效果**：Ubuntu 上装 `python3-pip` 会带出 `python3-dev` / `build-essential` / `gcc` / `make`，所以全新系统里缺的编译工具也一并补齐了。

#### ⑤ nginx —— 80 端口反向代理

- **作用**：让 `http://服务器IP/`（不带端口号）就能访问；传递 `X-Forwarded-Proto` 等请求头。
- **缺失报错**：`nginx: command not found`；`nginx -t` 失败；访问 80 端口连接被拒。
- **安装**：Ubuntu/Debian `sudo apt install -y nginx`；RHEL `sudo dnf install -y nginx`；macOS `brew install nginx`。
- **验证**：`nginx -v` → `nginx version: nginx/1.24.0 (Ubuntu)`。
- **注意**：apt 装完 nginx 会**自动启动并启用默认站点**，其中也声明了 `default_server`。一键脚本会自动移除 `sites-enabled/default` 软链，避免两个 `default_server` 冲突（源文件仍保留）。

#### ⑥ Python 依赖包（装进 `.venv`）

- **清单**：`backend/requirements.txt` 声明 `fastapi>=0.115,<1`、`uvicorn>=0.30,<1`、`ldap3>=2.9,<3`；实际会装 16 个包（含 starlette、pydantic、anyio、h11、click、pyasn1 等传递依赖）。
- **谁装**：`install.sh` 第 2 步用 `.venv/bin/python -m pip install -r backend/requirements.txt`。已装齐且版本达标时**跳过**，不会重复下载。
- **验证**：`.venv/bin/python -m pip list`（应看到 fastapi / uvicorn / ldap3）。
- **下载慢**：设镜像 `PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple ./install.sh`。

#### ⑦ 前端 `frontend/dist/` —— 不用装 Node.js

后端 `backend/app.py` 直接托管这个目录。**它已经随仓库提交**，所以 clone 下来就有，不需要 Node.js、不需要 `npm install`、不需要构建。只有当你修改了 `frontend/src/` 里的源码，才需要 Node.js 18+ 并执行 `./install.sh --rebuild`。

#### ⑧ SQLite —— 不用装数据库服务

Python 标准库自带 `sqlite3`。`ipam.db` 会在项目目录自动创建，WAL 模式会额外产生 `ipam.db-wal` / `ipam.db-shm`。`sqlite3` 命令行工具不是必须的，脚本用 Python 读写。

### 4.3 手动安装依赖的完整命令（Ubuntu 24.04 实录）

如果你想自己装全部系统依赖，等价于一键脚本的是：

```bash
sudo apt update
sudo apt install -y python3 python3-venv python3-pip git curl nginx
```

这次实录中，一台全新 Ubuntu 24.04.3 上该命令会装出：

| 包 | 版本 |
| --- | --- |
| python3 | 3.12.3-0ubuntu2.1 |
| python3-venv / python3.12-venv | 3.12.3-0ubuntu2.1 / 3.12.3-1ubuntu0.17 |
| python3-pip | 24.0+dfsg-1ubuntu1.3 |
| python3-dev / build-essential | 3.12.3-0ubuntu2.1 / 12.10ubuntu1 |
| nginx / nginx-common | 1.24.0-2ubuntu7.19 |
| git / curl | 2.43.0 / 8.5.0 |

共约 73 个包被配置、下载 87.5MB、占用约 274MB 磁盘。

RHEL / Rocky / CentOS / Fedora 等价命令：

```bash
sudo dnf install -y python3 python3-pip git curl nginx ca-certificates
```

macOS（Homebrew）等价命令：

```bash
brew install python@3.12 git curl
```

---

## 5. 手动分步安装

想理解每一步、或在某一步失败后单独重跑，可以手动调用三个脚本。**每一步都是幂等的**：已装好的会跳过，重复执行不会重复安装、不会覆盖数据。

### 第 1 步：取得代码

```bash
sudo apt update && sudo apt install -y git curl
git clone https://github.com/cn86cc/IPAM.git /opt/ipam
cd /opt/ipam
chmod +x install.sh bootstrap.sh scripts/*.sh
```

已有旧副本时更新：`cd /opt/ipam && git pull --ff-only`。

### 第 2 步：只检查（不装任何东西）

```bash
./install.sh --check                       # 应用层状态
./scripts/system-deps.sh --check           # 系统依赖缺哪些，会给安装命令
./scripts/system-config.sh --render        # 打印将要写入的 systemd / nginx 配置
```

### 第 3 步：装系统依赖

```bash
sudo ./scripts/system-deps.sh --apply
```

它只装真正缺的包。也可以先 `--render` 看会执行什么命令，再 `--apply`。

### 第 4 步：装应用（虚拟环境 / Python 包 / 前端 / 数据库 / 测试）

```bash
IPAM_DEMO_SEED=0 ./install.sh --test
```

预期看到 `users=1 prefixes=3 ip_addresses=0 业务表合计=0 integrity=ok` 和 `Ran 75 tests ... OK`。

### 第 5 步：配置系统服务并启动

```bash
sudo ./scripts/system-config.sh --apply
```

它会写 systemd unit 与 nginx 站点、处理默认站点冲突、`nginx -t`、`enable --now`、开机自启，最后做本机 HTTP 验收并打印访问地址。

> 卸载配置（不动代码和数据）：`sudo ./scripts/system-config.sh --remove`。

---

## 6. 系统配置详解

一键部署会写入下面两份配置。你不需要手写，但排障时可以对照。

### 6.1 `/etc/systemd/system/ipam.service`

```ini
[Unit]
Description=IPAM IPv4 Address Management
After=network.target

[Service]
Type=simple
User=sysop
Group=sysop
WorkingDirectory=/opt/ipam
Environment=PYTHONUNBUFFERED=1
Environment=IPAM_DEMO_SEED=0
ExecStart=/opt/ipam/.venv/bin/python -m uvicorn backend.app:app --host 0.0.0.0 --port 8000 --proxy-headers --forwarded-allow-ips=127.0.0.1
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```

| 字段 | 为什么这样设 |
| --- | --- |
| `User` / `Group` | 取 `SUDO_USER`（你执行脚本时的普通用户），**不硬编码**成某个人名，也不建议用 root。可用 `IPAM_SERVICE_USER` 覆盖 |
| `WorkingDirectory` | 让后端能找到 `ipam.db`、`frontend/dist/`、`backend/` |
| `IPAM_DEMO_SEED=0` | **必须写进 unit**，否则服务重启时 `init_db()` 会以演示模式灌入示例数据 |
| `--host 0.0.0.0 --port 8000` | 允许 nginx 与局域网访问；只想本机访问可设 `IPAM_BIND_HOST=127.0.0.1` |
| `--proxy-headers --forwarded-allow-ips=127.0.0.1` | 让 uvicorn 信任 nginx 传来的 `X-Forwarded-Proto` / `X-Real-IP` |
| `Restart=always` | 崩溃自动拉起；配合 `enable` 实现开机自启 |

### 6.2 `/etc/nginx/sites-available/ipam`

```nginx
server {
    listen 80 default_server;
    listen [::]:80 default_server;
    server_name _;
    client_max_body_size 16m;

    location / {
        proxy_pass http://127.0.0.1:8000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

- 软链到 `/etc/nginx/sites-enabled/ipam`；
- 若 `sites-enabled/default` 也声明了 `default_server`，脚本会**移除该软链**（不删源文件），否则 `nginx -t` 报 `duplicate default server`；
- `X-Forwarded-Proto` 是未来上 HTTPS 时后端识别协议的关键；
- `client_max_body_size 16m` 放过较大的导入请求。

### 6.3 目录、权限与端口

| 项 | 值 |
| --- | --- |
| 代码目录 | `/opt/ipam`（可用 `IPAM_DIR` 改），属主为执行用户 |
| 虚拟环境 | `/opt/ipam/.venv` |
| 数据库 | `/opt/ipam/ipam.db`（含密码哈希，**不要上传 / 外发**） |
| 监听 | nginx `0.0.0.0:80`、uvicorn `0.0.0.0:8000` |
| 开机自启 | `systemctl enable ipam`、`systemctl enable nginx` |
| 防火墙 | Ubuntu 默认 `ufw inactive`；若你的环境启用了防火墙，需放行 80 / 8000 |

### 6.4 运维命令

```bash
sudo systemctl status ipam                  # 看状态
sudo systemctl restart ipam                 # 改了配置 / 拉了新代码后重启
sudo systemctl stop ipam                    # 停服务
sudo journalctl -u ipam -f                  # 实时日志
sudo nginx -t && sudo systemctl reload nginx

# 备份 / 回滚（先停服务，避免 WAL 未落盘）
sudo systemctl stop ipam
cp /opt/ipam/ipam.db /opt/ipam/backups/ipam.db.$(date +%Y%m%d-%H%M%S)
# 回滚：cp 备份文件 /opt/ipam/ipam.db && sudo systemctl start ipam

# 升级代码
cd /opt/ipam && git pull --ff-only && sudo systemctl restart ipam
```

---

## 7. 启动命令速查

| 目的 | 命令 | 访问地址 |
| --- | --- | --- |
| 纯净 Linux 一键部署 | `bash /tmp/ipam-bootstrap.sh` | `http://服务器IP/` |
| 已 clone 后一键部署 | `./install.sh --deploy` | `http://服务器IP/` |
| 只看状态不改动 | `./install.sh --check` | — |
| 本机安装（不启动） | `./install.sh` | — |
| 本机单端口启动 | `./install.sh --start` | `http://127.0.0.1:8000` |
| 本机允许局域网访问 | `IPAM_HOST=0.0.0.0 ./install.sh --start` | `http://本机IP:8000` |
| 换端口 | `IPAM_PORT=8001 ./install.sh --start` | `http://127.0.0.1:8001` |
| 开发热更新（需 Node 18+） | `./start.sh` | `http://127.0.0.1:5173` |
| 前端改动后重建 | `./install.sh --rebuild` | — |
| 运行回归测试 | `./install.sh --test` | — |
| 纯净模式安装 | `IPAM_DEMO_SEED=0 ./install.sh` | — |
| 单独重装系统依赖 | `sudo ./scripts/system-deps.sh --apply` | — |
| 单独重配系统服务 | `sudo ./scripts/system-config.sh --apply` | — |
| 移除系统服务配置 | `sudo ./scripts/system-config.sh --remove` | — |
| 直接手写启动后端 | `.venv/bin/python -m uvicorn backend.app:app --host 0.0.0.0 --port 8000` | `http://127.0.0.1:8000` |

---

## 8. 配置说明

### 环境变量总表

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `IPAM_DEMO_SEED` | 本机 `1` / `--deploy` `0` | `0` 纯净生产库；`1` 带演示数据。**生产必须是 0** |
| `IPAM_DIR` | 当前项目目录 | 部署目录；`bootstrap.sh` 默认 `/opt/ipam` |
| `IPAM_REPO` / `IPAM_BRANCH` | GitHub 仓库 / `main` | 引导脚本从哪拉代码 |
| `IPAM_HOST` | `127.0.0.1` | `--start` 的监听地址 |
| `IPAM_PORT` | `8000` | 后端端口；`--deploy` 时也用于 systemd / nginx |
| `IPAM_HTTP_PORT` | `80` | nginx 对外端口 |
| `IPAM_BIND_HOST` | `0.0.0.0` | systemd unit 里 uvicorn 的绑定地址 |
| `IPAM_SERVICE_USER` | `SUDO_USER` 或当前用户 | systemd 服务运行用户 |
| `IPAM_SERVICE_NAME` | `ipam` | 服务名 / nginx 站点名 |
| `IPAM_WITH_NGINX` | `1` | 设 `0` 则 `--deploy` 不配 nginx，只配 systemd |
| `IPAM_NEED_NGINX` | Linux `1` / macOS `0` | 是否检查并安装 nginx |
| `IPAM_SKIP_TESTS` | `0` | 设 `1` 让 `--deploy` 跳过回归测试 |
| `PIP_INDEX_URL` | 系统默认 | pip 镜像，如 `https://pypi.tuna.tsinghua.edu.cn/simple` |
| `npm_config_registry` | 系统默认 | npm 镜像，如 `https://registry.npmmirror.com` |

### 系统内配置（登录后在界面里改，不用改代码）

- **系统设置**：利用率告警阈值、预留 TTL、默认 VRF、网关偏移；阈值可按 VRF 单独设置。默认 VRF 出厂为 `all`（全部 VRF · 跨平面对比，只读），改成具体平面名则登录后直接进入该平面。
- **VRF 地址平面**：新增 / 编辑 / 删除平面、跨平面地址复用报告、删除时迁移数据。
- **用户与权限**：本地用户、角色、模块可见性、CIDR 可见范围（`vrf:CIDR`）。
- **认证源**：本地、LDAP/AD、SSO(OIDC)。
- **集成来源 / Webhook / 自定义页面**：对账数据源、事件推送、页面文案。

### HTTPS（可选）

在 nginx 上做 443 的 TLS 终止并反代到 8000，同时把 8000 收敛到 `127.0.0.1` 或用防火墙挡掉外部访问，再让 nginx 传 `X-Forwarded-Proto`（现有配置已传）。前端 API 全是相对路径 `/api`，**应用代码基本不用改**。全站 HTTPS 后再给登录 Cookie 加 `secure=True`。纯内网 IP（如 RFC1918 私网段）无法申请公网 CA 证书，需内网域名 + 私有 CA，或自签证书（SAN 必须含该 IP）。

---

## 9. 验收清单

装完照这张表检查，全部满足即部署成功：

| # | 检查项 | 命令 / 期望 |
| --- | --- | --- |
| 1 | 服务状态 | `systemctl is-active ipam` → `active`；`is-enabled` → `enabled` |
| 2 | nginx 状态 | `systemctl is-active nginx` → `active` |
| 3 | 端口 | `ss -lntp \| grep -E ':(80\|8000) '` 两行 |
| 4 | 双入口 | `curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1/` 与 `:8000/` → `200` |
| 5 | 静态资源 | `/assets/index-*.js`、`/assets/index-*.css` → `200` |
| 6 | 健康检查 | `/api/health` → `200` |
| 7 | 登录 | POST `/api/auth/login` 用 admin/默认口令 → `200` |
| 8 | API 文档 | `/docs` → `200` |
| 9 | VRF 隔离 | 带 `X-IPAM-VRF: default/vrf-lab/vrf-prod` 请求 `/api/spaces` 各 1 条根；`all` 为 3 条 |
| 10 | 汇总写保护 | `X-IPAM-VRF: all` 下 POST `/api/subnets` → `400` |
| 11 | 纯净库 | `users=1`、`prefixes=3`、`ip_addresses=0`、业务表合计 `0`、`default_vrf=all`，且 VRF 字典里没有名为 `all` 的平面 |
| 12 | 重启不回灌 | `sudo systemctl restart ipam` 后再查第 11 项，仍为 0 |
| 13 | 回归测试 | `./install.sh --test` → `OK`（全部用例通过，数量随版本增加） |
| 14 | 日志 | `sudo journalctl -u ipam -n 400 \| grep -Ei 'error\|traceback'` → 无输出 |
| 15 | 完整性 | Python 查 `PRAGMA integrity_check` → `ok` |

---

## 10. 常见排错

### 依赖类

| 现象 | 原因 / 解决 |
| --- | --- |
| `git: command not found` | 纯净系统没装 git。`sudo apt install -y git curl`，或直接跑 `bootstrap.sh`（它会自动装） |
| `curl: command not found` | 同上，`sudo apt install -y curl ca-certificates` |
| **`python3 -m venv` 报 `ensurepip is not available`** | 缺 `python3-venv`。`sudo apt install -y python3-venv python3-pip`。**别用 `venv --help` 判断**，那会假阳性；用 4.2 ④ 的真实创建命令验证 |
| `No module named pip` / `pip3: command not found` | 缺 `python3-pip`。同上 |
| `Python 版本过低` | 需 3.10+。`python3 -V` 确认；Ubuntu 22.04+ / 24.04 默认满足 |
| `nginx: command not found` | `sudo apt install -y nginx`；或 `sudo ./scripts/system-deps.sh --apply` |
| apt / dnf 下载慢或失败 | 检查网络与软件源；`sudo apt update` 后重试。PyPI 慢设 `PIP_INDEX_URL` 镜像 |
| pip 安装失败 | 设镜像后重跑：`PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple ./install.sh` |
| `npm ci` 报 lock 不一致 | 只在 `--rebuild` 时发生；脚本会自动回退 `npm install`，仍失败可删 `frontend/node_modules` 后重跑 |
| 提示「缺少 Node.js」 | 说明 `frontend/dist` 没了或用了 `--rebuild`。装 Node 20 LTS，或重新 clone 恢复 dist |

### 系统配置类

| 现象 | 原因 / 解决 |
| --- | --- |
| `nginx: [emerg] a duplicate default server` | 默认站点与新站点都声明 `default_server`。一键脚本会自动处理；手动执行：`sudo rm /etc/nginx/sites-enabled/default && sudo nginx -t && sudo systemctl reload nginx` |
| 访问 80 端口出现 nginx 欢迎页 | 默认站点没被移除，或软链没生效。检查 `ls -l /etc/nginx/sites-enabled/` |
| `502 Bad Gateway` | 后端没起来。`sudo systemctl status ipam`、`sudo journalctl -u ipam -n 50`；确认 `ss -lntp \| grep 8000` |
| 页面 404 / 白屏 | `frontend/dist` 缺失或过期：`./install.sh --rebuild`；生产模式请访问 8000 或 80，不是 5173 |
| `端口 8000 已被占用` | 换端口 `IPAM_PORT=8080 ./install.sh --deploy`；或 `lsof -i :8000` 找出旧进程 |
| 局域网访问不到 | 需 `--host 0.0.0.0`（一键部署已是），并放行防火墙 / 安全组 80 与 8000 |
| `sudo: a terminal is required` | 从管道执行时 tty 不可用。改用第 3 节推荐的两行写法（先下载再 `bash` 执行） |
| `Permission denied: ./install.sh` | `chmod +x install.sh bootstrap.sh scripts/*.sh` |
| 服务用户变成 root | 直接以 root 运行导致。用普通用户执行（脚本内部自动 sudo），或显式 `IPAM_SERVICE_USER=sysop` |

### 数据与运行类

| 现象 | 原因 / 解决 |
| --- | --- |
| 重启后演示数据又冒出来 | `IPAM_DEMO_SEED` 没设 0。确认 unit 里有 `Environment=IPAM_DEMO_SEED=0`：`systemctl cat ipam` |
| 纯净模式全新库仍有 17 个前缀 / 2104 个 IP | 用了旧版代码。执行 `cd /opt/ipam && git pull --ff-only && sudo systemctl restart ipam`（新版已把种子纳入模式判断） |
| `custom_pages` 表为空 | 正常，页面文案由代码内置默认值兜底，`/api/pages/vrf` 仍返回 200 |
| `database is locked` | 同一目录启动了多个服务进程，停掉重复的 |
| 改了前端代码但页面没变化 | 生产模式读 dist，必须 `./install.sh --rebuild` |
| 登录失败 / 忘记密码 | 默认 `admin / Admin@123`；若改过且忘记，只能从备份恢复或删 `ipam.db` 重建（**会丢数据，先备份**） |
| `git status: M start.sh` | 手动 `chmod +x start.sh` 改了文件模式；`chmod 644 start.sh` 即可，systemd 不依赖它 |
| 一键脚本提示 `/opt/ipam 已存在且非空但不是 git 仓库` | 为防覆盖而拒绝。换 `IPAM_DIR=/opt/ipam2`，或自行确认后清理该目录 |
| 页面全部显示 0 / 空数据且没有任何报错 | 当前 VRF 地址平面已被管理员删除或改名。新版后端会明确拒绝这类请求（HTTP 400「地址平面不存在」），前端会在加载平面清单后自动回落到 `default` 并给出提示；若仍异常，请在顶栏手动切换到有效平面 |
| `sessions` 表行数只涨不降 | 旧版只在某个会话被再次访问时逐条删除过期记录，无人访问的过期 token 会永久堆积。新版在服务启动与每次登录时统一清理过期会话与 SSO state，并给 `expires_at` 建了索引；升级后重启一次服务即可清掉存量 |
| 接口传了负数 / 非数字分页参数返回 422 | 符合预期。新版对 `limit` / `offset` / `page` / `page_size` 统一做范围校验，非法值直接 422 + 明确 detail，不再静默 clamp 或忽略；不带参数或带合法参数的正常请求行为不变 |

### 网络探测类（非错误）

- `curl https://files.pythonhosted.org/` 返回 `404`：CDN 根路径本就没有页面，只要 pip 能下载包即可。
- `curl https://pypi.org/simple/` 超时：那是全量索引根页（几十 MB），探测请改用具体包 `https://pypi.org/simple/fastapi/`。
- 首次 SSH 出现 `Warning: Permanently added ... to the list of known hosts`：首次信任主机密钥，正常。

还有问题先跑 `./install.sh --check`、`./scripts/system-deps.sh --check`、`./scripts/system-config.sh --check`，再跑 `./install.sh --test` 看回归测试是否全部通过。

---

## 11. 目录结构

```text
IPAM/
├── bootstrap.sh                # 纯净 Linux 一键引导（装 git → clone → --deploy）
├── install.sh                  # 安装主入口（本机安装 / --deploy 服务器一键部署）
├── scripts/
│   ├── system-deps.sh          # 系统依赖检测与自动安装（venv 真实探测）
│   └── system-config.sh        # systemd + nginx 配置（render/check/apply/remove）
├── start.sh                    # 开发模式（API 8000 + Vite 5173）
├── README.md                   # 本指南
├── linux-get-ipam.md           # 精简版：Linux 拉取与启动命令
├── .gitignore                  # GitHub 提交过滤规则
├── docs/
│   └── prototype/
│       └── index.html          # 早期静态产品原型页（归档，仅供参考，不是系统入口）
├── backend/                    # FastAPI 后端
│   ├── requirements.txt        # Python 依赖（fastapi / uvicorn / ldap3）
│   ├── app.py                  # 路由、鉴权中间件、静态托管
│   ├── db.py                   # SQLite 建表 / 迁移 / VRF 上下文 / 纯净模式种子
│   ├── auth.py                 # 账号、RBAC、LDAP/SSO、会话
│   ├── extended.py / assets.py / domain.py / ...
├── frontend/
│   ├── src/                    # 页面源码（改这里才需要 Node.js）
│   ├── dist/                   # 构建产物（后端直接托管，随仓库提交）
│   └── package.json / package-lock.json
├── tests/
│   ├── test_vrf_isolation.py       # VRF 隔离回归（14 项）
│   ├── test_clean_install.py       # 纯净安装回归（5 项）
│   └── test_deploy_scripts.py      # 部署脚本自检
├── ipam.db                     # 运行后自动生成，已忽略，不提交
└── backups/                    # 本地备份，已忽略，不提交
```

> **原型页已归档**：仓库根目录不再放置 `index.html`。2026-11-09 的早期静态产品原型已移到
> `docs/prototype/index.html`，仅供参考、不参与构建与部署；系统入口始终是
> `frontend/dist/index.html`（由 `frontend/index.html` 构建，`backend/app.py` 直接托管）。

**接口分页参数口径**（非法值一律返回 HTTP 422 + 明确 detail，不再静默兜底）：

| 接口 | 参数 | 允许范围 | 说明 |
| --- | --- | --- | --- |
| `GET /api/ips` | `page` / `page_size` | `>=1` / `1..50` | 默认 `1` / `10` |
| `GET /api/audit` | `limit` | `1..500` | 默认 `100` |
| `GET /api/discovery` | `limit` | `1..500` | 默认 `50` |
| `POST /api/subnets/plan` | `offset` / `limit` | `>=0` / `0..2000` | `limit=0` 表示一次列出可承载的全部子网 |
| `GET /api/assets/{kind}` | `offset` / `limit` | `>=0` / `0..500` | `limit=0`（默认）返回全量；`>0` 时切片 `items`，`stats` / `options` 仍基于全量 |

---

## 12. 安全提醒

- 默认密码 `Admin@123` 写在公开仓库里，**首次登录后立刻修改**（访问控制 → 用户与权限）。
- `ipam.db` 内含密码哈希与会话 token，不要上传 GitHub、不要放进公开网盘；`.gitignore` 已排除它和 `backups/`。
- 默认部署是 HTTP 明文，且 8000 端口对外可直连。正式使用前建议：改密码 → 配 HTTPS → 把 8000 收敛到 `127.0.0.1` 或用防火墙拦截。
- 以 root 直接运行 `--deploy` 会让服务以 root 常驻，不推荐；用普通用户执行，脚本内部会自动 sudo。
