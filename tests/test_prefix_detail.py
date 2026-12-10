"""子网工作台（#spaces/<CIDR> 二级页）的回归测试。

覆盖：
  1. App.tsx 的 hash 路由解析、hash 写入 / hashchange 同步、侧栏退出二级页；
  2. 地址空间树双击门控（只对 kind==='subnet' 生效，单击语义不变）；
  3. SubnetAddressMap 的 standalone 展示模式与 PrefixDetailView 的复用接口；
  4. 后端零改动（OpenAPI 无新增路径）、前端构建产物与新增样式。

只用标准库 unittest，不触碰项目根目录的 ipam.db。
运行：.venv/bin/python -m unittest discover -s tests
"""
from __future__ import annotations

import unittest
from pathlib import Path

from backend import app as app_module

ROOT = Path(__file__).resolve().parents[1]
APP = ROOT / "frontend" / "src" / "App.tsx"
DETAIL = ROOT / "frontend" / "src" / "views" / "PrefixDetailView.tsx"
MAP = ROOT / "frontend" / "src" / "views" / "SubnetAddressMap.tsx"
PLANNER = ROOT / "frontend" / "src" / "views" / "SubnetPlannerView.tsx"
CSS = ROOT / "frontend" / "src" / "styles.css"
DIST = ROOT / "frontend" / "dist"


def text(path: Path) -> str:
    return path.read_text(encoding="utf-8")


class HashRouteContractTest(unittest.TestCase):
    """#spaces/<CIDR> 与 #racks/<id> 同构：可刷新、可分享、浏览器后退可回树。"""

    @classmethod
    def setUpClass(cls) -> None:
        cls.src = text(APP)

    def test_hash_state_declares_prefix_cidr(self) -> None:
        self.assertIn("prefixCidr: string | null", self.src)
        self.assertIn("prefixCidr: null as string | null", self.src)

    def test_view_from_hash_parses_spaces_prefix(self) -> None:
        self.assertIn("raw.startsWith('spaces/')", self.src)
        self.assertIn("decodeURIComponent(raw.slice(7))", self.src)
        self.assertIn("view: 'spaces', prefixCidr", self.src)

    def test_hash_write_uses_encoded_cidr(self) -> None:
        self.assertIn("'#spaces/' + encodeURIComponent(prefixCidr)", self.src)
        # 前缀里含 /，必须编码后再写入 hash
        self.assertIn("encodeURIComponent(prefixCidr)", self.src)

    def test_entry_pushes_history_for_back_button(self) -> None:
        self.assertIn("window.history.pushState(null, '', '#spaces/' + encodeURIComponent(cidr))", self.src)
        self.assertIn("setPrefixCidr(cidr)", self.src)

    def test_hashchange_syncs_prefix_cidr(self) -> None:
        self.assertIn("setPrefixCidr(next.prefixCidr)", self.src)

    def test_hash_effect_depends_on_prefix_cidr(self) -> None:
        self.assertIn("topologyEdit, prefixCidr]", self.src)

    def test_cleanup_clears_prefix_cidr_on_other_views(self) -> None:
        self.assertIn("if (view !== 'spaces' && prefixCidr) setPrefixCidr(null)", self.src)

    def test_sidebar_spaces_click_returns_to_tree(self) -> None:
        self.assertIn("if (n.key === 'spaces') setPrefixCidr(null)", self.src)

    def test_render_branch_uses_prefix_detail_view(self) -> None:
        self.assertIn("import PrefixDetailView from './views/PrefixDetailView'", self.src)
        self.assertIn("view === 'spaces' && prefixCidr ? (", self.src)
        self.assertIn("<PrefixDetailView cidr={prefixCidr}", self.src)

    def test_detail_view_callbacks_wired(self) -> None:
        for frag in ("onBack={() => setPrefixCidr(null)}",
                     "onContinueSplit={parent => { setSubnetParent(parent); setView('subnets') }}",
                     "onOpenIp={openIp}", "onAllocateIp={openPoolIp}",
                     "if (prefixCidr === previous) setPrefixCidr(next)"):
            with self.subTest(frag=frag):
                self.assertIn(frag, self.src)

    def test_continue_split_prefills_parent(self) -> None:
        self.assertIn("initialParent={subnetParent ?? undefined}", self.src)
        self.assertIn("if (view !== 'subnets') setSubnetParent(null)", self.src)

    def test_planner_accepts_initial_parent(self) -> None:
        src = text(PLANNER)
        self.assertIn("initialParent?: string", src)
        # 不再写死历史演示 CIDR；默认父前缀改为等 /api/spaces 真实清单就绪后推导
        self.assertIn("useState(initialParent ?? '')", src)
        self.assertNotIn("10.1.0.0/16", src)

    def test_no_extra_hash_branch_conflicts(self) -> None:
        # spaces/ 分支必须排在 VIEWS 兜底之前，否则会被当成无效 hash 落到 dashboard
        self.assertLess(self.src.index("raw.startsWith('spaces/')"),
                        self.src.index("VIEWS.includes(raw as View)"))


class DoubleClickGateTest(unittest.TestCase):
    """双击只对可分配子网生效；单击仍联动筛选地址记录。"""

    @classmethod
    def setUpClass(cls) -> None:
        cls.src = text(APP)

    def test_on_open_prefix_prop_declared(self) -> None:
        self.assertIn("onOpenPrefix: (cidr: string) => void", self.src)

    def test_tree_row_has_double_click(self) -> None:
        self.assertIn("onDoubleClick={() => {", self.src)

    def test_only_subnet_opens_detail(self) -> None:
        self.assertIn("if (p.kind !== 'subnet')", self.src)
        self.assertIn("notify('地址位图仅支持可分配子网，双击只对子网行生效')", self.src)
        self.assertIn("onOpenPrefix(p.cidr)", self.src)

    def test_single_click_semantics_preserved(self) -> None:
        self.assertIn("onClick={e => { if (e.detail !== 2) setScope(p.cidr) }}", self.src)

    def test_legend_mentions_double_click(self) -> None:
        self.assertIn("双击子网行打开子网工作台", self.src)


class StandaloneMapContractTest(unittest.TestCase):
    """位图组件解掉与「手动指定 IP」表单的耦合。"""

    @classmethod
    def setUpClass(cls) -> None:
        cls.src = text(MAP)

    def test_optional_form_props(self) -> None:
        self.assertIn("currentAddr?: string", self.src)
        self.assertIn("onPick?: (addr: string) => void", self.src)

    def test_standalone_props(self) -> None:
        for frag in ("standalone?: boolean", "onSelect?: (cell: AddressCell) => void",
                     "selected?: AddressCell | null"):
            with self.subTest(frag=frag):
                self.assertIn(frag, self.src)

    def test_standalone_active_is_controlled(self) -> None:
        self.assertIn("const active = standalone", self.src)

    def test_standalone_click_reports_selection(self) -> None:
        self.assertIn("if (standalone) { onSelect?.(cell); return }", self.src)

    def test_inline_detail_hidden_in_standalone(self) -> None:
        self.assertIn("{!standalone && active && (", self.src)

    def test_form_mode_still_fills_manual_input(self) -> None:
        self.assertIn("onPick?.(cell.addr)", self.src)
        self.assertIn("onPick?.(active.addr)", self.src)

    def test_component_still_uses_existing_endpoint(self) -> None:
        self.assertIn("api.addressMap(cidr, block)", self.src)
        self.assertIn("id=\"ipmap-grid\"", self.src)


class PrefixDetailViewContractTest(unittest.TestCase):
    """新页面只复用既有接口与组件，不新造后端接口 / 表单。"""

    @classmethod
    def setUpClass(cls) -> None:
        cls.src = text(DETAIL)

    def test_uses_existing_apis_only(self) -> None:
        for frag in ("api.addressMap(cidr, 0)", "api.prefixImpact(cidr)",
                     "api.spaces()", "api.vrfs()", "api.auditLog('all', cidr, 100)"):
            with self.subTest(frag=frag):
                self.assertIn(frag, self.src)
        self.assertNotIn("fetch('/api/", self.src)

    def test_reuses_existing_components(self) -> None:
        for frag in ("<AddressTable", "<SubnetAddressMap", "<PrefixEditor",
                     "<Metric", "csvDownload"):
            with self.subTest(frag=frag):
                self.assertIn(frag, self.src)

    def test_standalone_map_wired_to_selection(self) -> None:
        self.assertIn("standalone refreshKey={refreshKey}", self.src)
        self.assertIn("onSelect={setSelected} selected={selected}", self.src)

    def test_esc_returns_to_tree(self) -> None:
        self.assertIn("window.addEventListener('keydown', onKey)", self.src)
        self.assertIn("if (e.key !== 'Escape') return", self.src)
        self.assertIn("document.querySelector('.drawer-mask, .pw-modal')", self.src)

    def test_404_state_for_deleted_prefix(self) -> None:
        self.assertIn("if (!prefix)", self.src)
        self.assertIn("不存在或已被删除", self.src)

    def test_non_subnet_error_state(self) -> None:
        self.assertIn("地址可视化仅支持可分配子网层级", self.src)

    def test_write_buttons_gated_by_admin_and_plane(self) -> None:
        self.assertIn("const writable = isAdmin && plane !== 'all'", self.src)
        self.assertIn("{writable && (", self.src)
        self.assertIn("{editor && writable && (", self.src)

    def test_actions_reuse_existing_flows(self) -> None:
        self.assertIn("onAllocateIp(selected.addr)", self.src)
        self.assertIn("onOpenIp(selected.addr)", self.src)
        self.assertIn("onContinueSplit(map.cidr)", self.src)

    def test_tabs_and_export(self) -> None:
        for frag in ("id=\"prefix-detail-tabs\"", "id=\"prefix-detail-export\"",
                     "id=\"prefix-detail-back\"", "id=\"prefix-detail-allocate\"",
                     "id=\"prefix-detail-reclaim\"", "id=\"prefix-detail-split\""):
            with self.subTest(frag=frag):
                self.assertIn(frag, self.src)

    def test_rename_syncs_hash(self) -> None:
        self.assertIn("onRenamed(previous, next)", self.src)

    def test_all_plane_impact_is_optional(self) -> None:
        """全部 VRF 汇总视图下 /api/spaces/impact 返回 400，不能拖垮整页。"""
        self.assertIn("plane === 'all' ? Promise.resolve(null) : api.prefixImpact(cidr)", self.src)
        self.assertIn("[cidr, refreshKey, plane, writable]", self.src)
        self.assertIn("Promise.allSettled", self.src)
        self.assertIn("{!impact && (", self.src)
        self.assertIn("「全部 VRF」汇总视图为只读", self.src)
        self.assertIn("writable ? api.vrfs() : Promise.resolve(null)", self.src)

    def test_empty_states_split_by_real_cause(self) -> None:
        """位图 404 / impact 400 不互相拖累；404 态与非子网态分别给出准确提示。"""
        self.assertIn("if (!spacesData)", self.src)
        self.assertIn("if (!prefix)", self.src)
        self.assertIn("if (!map)", self.src)
        self.assertIn("不存在或已被删除", self.src)
        self.assertIn("地址空间数据暂不可用", self.src)
        self.assertIn("地址可视化仅支持可分配子网层级", self.src)


class NoBackendChangeTest(unittest.TestCase):
    """后端零改动：OpenAPI 路径集合不出现新的详情类接口。"""

    @classmethod
    def setUpClass(cls) -> None:
        cls.paths = set(app_module.app.openapi()["paths"])

    def test_no_new_detail_endpoints(self) -> None:
        # 机柜 / 位置详情接口本来就存在，只排除本特性可能新增的「前缀详情 / 工作台」类接口
        bad = [p for p in self.paths
               if "prefix-detail" in p.lower() or "workbench" in p.lower()
               or (p.startswith("/api/spaces") and "detail" in p.lower())]
        self.assertEqual(bad, [])

    def test_existing_required_paths_present(self) -> None:
        for p in ("/api/address-map", "/api/spaces/impact", "/api/ips", "/api/audit"):
            with self.subTest(path=p):
                self.assertIn(p, self.paths)

    def test_backend_sources_untouched_by_feature(self) -> None:
        for f in ("backend/app.py", "backend/db.py", "backend/assets.py"):
            with self.subTest(file=f):
                self.assertNotIn("PrefixDetail", text(ROOT / f))


class BuildArtifactTest(unittest.TestCase):
    """dist 与源码同步：新 JS / CSS 已构建、样式已落地。"""

    def test_dist_index_references_existing_assets(self) -> None:
        html = text(DIST / "index.html")
        for line in html.splitlines():
            if "assets/" in line and ("src=\"/assets/" in line or "href=\"/assets/" in line):
                name = line.split("assets/", 1)[1].split('"', 1)[0]
                self.assertTrue((DIST / "assets" / name).exists(), name)

    def test_new_js_bundle_contains_feature_marker(self) -> None:
        bundles = list((DIST / "assets").glob("index-*.js"))
        self.assertTrue(bundles)
        joined = "\n".join(text(p) for p in bundles)
        self.assertIn("prefix-detail-cidr", joined)

    def test_styles_define_workbench_blocks(self) -> None:
        css = text(CSS)
        for frag in (".pd-columns", ".pd-crumb", ".pd-bar", ".pd-tabbar", ".pd-sel"):
            with self.subTest(frag=frag):
                self.assertIn(frag, css)


if __name__ == "__main__":
    unittest.main()
