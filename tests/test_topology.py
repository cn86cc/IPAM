"""自定义网络拓扑回归测试。

覆盖：自动 / 手动根节点、BFS 生成树分层、单圈星型放射坐标、环路与孤立设备、
坐标持久化与自愈、CRUD、单 VRF 平面约束和「全部 VRF」只读保护。每个用例独立临时库，
不触碰项目根目录的 ipam.db。
运行：.venv/bin/python -m unittest discover -s tests -v
"""
from __future__ import annotations

import math
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from backend import db, topology

REAL_DB_PATH = db.DB_PATH


def link(a: str, b: str, lid: str = "") -> dict:
    return {"id": lid or f"{a}-{b}", "local_device_id": a, "remote_device_id": b}


class TopologyTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.addCleanup(setattr, db, "DB_PATH", REAL_DB_PATH)
        self.addCleanup(db.set_current_vrf, "default")
        db.DB_PATH = Path(self.tmp.name) / "ipam.db"
        db.set_current_vrf("default")
        with mock.patch.dict(os.environ, {"IPAM_DEMO_SEED": "1"}):
            db.init_db()

    def connect(self):
        return db.connect()

    def devices(self, vrf: str = "default") -> list[str]:
        c = self.connect()
        try:
            return [r[0] for r in c.execute(
                "SELECT id FROM asset_devices WHERE vrf=? ORDER BY id", (vrf,))]
        finally:
            c.close()

    def make(self, **kwargs) -> str:
        c = self.connect()
        try:
            payload = {"name": "测试拓扑", "vrf": "default",
                       "device_ids": self.devices(), "description": ""}
            payload.update(kwargs)
            return topology.create_topology(c, payload, "admin")["id"]
        finally:
            c.close()

    # ---------------------------------------------------------------- 布局算法

    def test_layout_picks_highest_degree_root(self) -> None:
        links = [link("edge", "core"), link("core", "agg"),
                 link("core", "fw"), link("agg", "acc")]
        lay = topology.layout(["edge", "core", "agg", "fw", "acc"], links)
        self.assertEqual(lay["root"], "core")
        self.assertEqual(lay["depth"]["core"], 0)
        self.assertEqual(lay["depth"]["acc"], 2)
        self.assertEqual(len(lay["levels"]), 3)
        self.assertEqual(lay["parent"]["agg"], "core")
        self.assertEqual(len(lay["coords"]), 5)

    def test_layout_manual_root(self) -> None:
        links = [link("edge", "core"), link("core", "agg"), link("agg", "acc")]
        lay = topology.layout(["edge", "core", "agg", "acc"], links, root="acc")
        self.assertEqual(lay["root"], "acc")
        self.assertEqual(lay["depth"]["core"], 2)
        self.assertIsNone(lay["parent"]["acc"])

    def test_layout_cycle_keeps_spanning_tree(self) -> None:
        links = [link("a", "b"), link("b", "c"), link("c", "a")]
        lay = topology.layout(["a", "b", "c"], links)
        self.assertEqual(len(lay["tree_edges"]), 2)
        self.assertEqual(len(lay["levels"]), 2)
        self.assertEqual(sum(len(x) for x in lay["levels"]), 3)

    def test_layout_isolated_devices_get_extra_row(self) -> None:
        lay = topology.layout(["a", "b", "solo"], [link("a", "b")])
        self.assertEqual(lay["isolated"], ["solo"])
        # 根层 / 子节点层 / 孤立设备单独一行
        self.assertEqual(len(lay["levels"]), 3)
        self.assertEqual(lay["depth"]["solo"], 2)
        self.assertIsNone(lay["parent"]["solo"])

    def test_layout_empty_is_safe(self) -> None:
        lay = topology.layout([], [])
        self.assertIsNone(lay["root"])
        self.assertEqual(lay["coords"], {})

    # ---------------------------------------------------------------- 表与列表

    def test_schema_tables_exist_and_start_empty(self) -> None:
        c = self.connect()
        try:
            names = {r[0] for r in c.execute(
                "SELECT name FROM sqlite_master WHERE type='table'")}
            self.assertIn("topologies", names)
            self.assertIn("topology_nodes", names)
            self.assertEqual(c.execute("SELECT COUNT(*) FROM topologies").fetchone()[0], 0)
            self.assertEqual(c.execute("SELECT COUNT(*) FROM topology_nodes").fetchone()[0], 0)
        finally:
            c.close()

    def test_list_filters_by_plane(self) -> None:
        self.make(name="默认平面拓扑")
        default_ids = self.devices()
        lab_ids = self.devices("vrf-lab")
        self.assertTrue(default_ids)
        self.assertTrue(lab_ids)
        db.set_current_vrf("vrf-lab")
        c = self.connect()
        try:
            topology.create_topology(c, {"name": "实验室拓扑", "vrf": "vrf-lab",
                                         "device_ids": lab_ids}, "admin")
        finally:
            c.close()
        db.set_current_vrf("default")
        c = self.connect()
        try:
            names = [i["name"] for i in topology.list_topologies(c)["items"]]
        finally:
            c.close()
        self.assertEqual(names, ["默认平面拓扑"])
        db.set_current_vrf(db.ALL_VRFS)
        c = self.connect()
        try:
            names = {i["name"] for i in topology.list_topologies(c)["items"]}
        finally:
            c.close()
        self.assertEqual(names, {"默认平面拓扑", "实验室拓扑"})

    # ---------------------------------------------------------------- CRUD

    def test_create_update_duplicate_delete(self) -> None:
        topo_id = self.make(name="园区核心", description="核心层拓扑")
        c = self.connect()
        try:
            detail = topology.get_topology(c, topo_id)
            self.assertEqual(detail["name"], "园区核心")
            self.assertEqual(detail["root_mode"], "auto")
            self.assertGreater(len(detail["nodes"]), 0)
            self.assertGreater(len(detail["edges"]), 0)
            self.assertEqual(detail["stats"]["devices"], len(detail["nodes"]))
            self.assertTrue(all("edge_role" in e for e in detail["edges"]))

            keep = [n["id"] for n in detail["nodes"][:3]]
            topology.update_topology(c, topo_id, {"name": "园区核心 v2",
                                                  "device_ids": keep}, "admin")
            detail = topology.get_topology(c, topo_id)
            self.assertEqual(detail["name"], "园区核心 v2")
            self.assertEqual({n["id"] for n in detail["nodes"]}, set(keep))

            copy = topology.duplicate_topology(c, topo_id, "admin")
            self.assertNotEqual(copy["id"], topo_id)
            self.assertEqual(
                c.execute("SELECT COUNT(*) FROM topology_nodes WHERE topology_id=?",
                          (copy["id"],)).fetchone()[0], len(keep))

            topology.delete_topology(c, topo_id, "admin")
            self.assertIsNone(c.execute("SELECT 1 FROM topologies WHERE id=?",
                                        (topo_id,)).fetchone())
            self.assertEqual(
                c.execute("SELECT COUNT(*) FROM topology_nodes WHERE topology_id=?",
                          (topo_id,)).fetchone()[0], 0)
        finally:
            c.close()

    def test_manual_root_is_persisted_and_can_be_reset(self) -> None:
        ids = self.devices()
        topo_id = self.make(root_mode="manual", root_device_id=ids[-1])
        c = self.connect()
        try:
            detail = topology.get_topology(c, topo_id)
            self.assertEqual(detail["resolved_root"], ids[-1])
            self.assertTrue(next(n for n in detail["nodes"]
                                 if n["id"] == ids[-1])["is_root"])
            topology.update_topology(c, topo_id, {"root_mode": "auto",
                                                  "root_device_id": None}, "admin")
            detail = topology.get_topology(c, topo_id)
            self.assertEqual(detail["root_mode"], "auto")
            self.assertIsNone(detail["root_device_id"])
        finally:
            c.close()

    # ---------------------------------------------------------------- 坐标

    def test_saved_coordinates_survive_link_changes(self) -> None:
        topo_id = self.make()
        c = self.connect()
        try:
            detail = topology.get_topology(c, topo_id)
            target = detail["nodes"][0]["id"]
            topology.save_layout(c, topo_id,
                                 [{"device_id": target, "x": 321.5, "y": 456.5}], "admin")
            # 链路台账变更后重新打开：固定坐标不动，其余节点跟随自动布局
            c.execute("INSERT INTO asset_links(id,name,local_device_id,local_port,"
                      "remote_device_id,remote_port,kind,bandwidth_gbps,vlan,status,note,"
                      "created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
                      ("L-EXTRA", "新增链路", detail["nodes"][0]["id"], "Gi0/9",
                       detail["nodes"][-1]["id"], "Gi0/9", "trunk", 10, "", "up", "",
                       db.now(), None))
            c.commit()
            detail = topology.get_topology(c, topo_id)
            node = next(n for n in detail["nodes"] if n["id"] == target)
            self.assertEqual((node["x"], node["y"]), (321.5, 456.5))
            self.assertEqual(node["pinned"], 1)
            self.assertEqual(detail["stats"]["pinned"], 1)
            self.assertNotEqual((node["auto_x"], node["auto_y"]), (321.5, 456.5))

            topology.relayout_topology(c, topo_id, "admin")
            detail = topology.get_topology(c, topo_id)
            node = next(n for n in detail["nodes"] if n["id"] == target)
            self.assertEqual(node["pinned"], 0)
            self.assertEqual(detail["stats"]["pinned"], 0)
        finally:
            c.close()

    def test_layout_rejects_invalid_coordinates(self) -> None:
        topo_id = self.make()
        c = self.connect()
        try:
            with self.assertRaises(ValueError):
                topology.save_layout(c, topo_id,
                                     [{"device_id": "x", "x": float("nan"), "y": 1}], "admin")
        finally:
            c.close()

    # ---------------------------------------------------------------- 平面约束

    def test_single_plane_constraint(self) -> None:
        c = self.connect()
        try:
            with self.assertRaises(ValueError):
                topology.create_topology(c, {"name": "跨平面", "vrf": db.ALL_VRFS,
                                             "device_ids": []}, "admin")
            with self.assertRaises(ValueError):
                topology.create_topology(c, {"name": "不存在的平面", "vrf": "vrf-x",
                                             "device_ids": []}, "admin")
            lab_ids = self.devices("vrf-lab")
            self.assertTrue(lab_ids)
            with self.assertRaises(ValueError):
                topology.create_topology(c, {"name": "设备跨平面", "vrf": "default",
                                             "device_ids": lab_ids}, "admin")
        finally:
            c.close()

    def test_all_view_is_readonly_for_existing_topology(self) -> None:
        topo_id = self.make()
        db.set_current_vrf(db.ALL_VRFS)
        c = self.connect()
        try:
            detail = topology.get_topology(c, topo_id)
            self.assertFalse(detail["writable"])
            for call in (
                lambda: topology.update_topology(c, topo_id, {"name": "改名"}, "admin"),
                lambda: topology.save_layout(c, topo_id, [], "admin"),
                lambda: topology.relayout_topology(c, topo_id, "admin"),
                lambda: topology.delete_topology(c, topo_id, "admin"),
            ):
                with self.assertRaises(ValueError):
                    call()
        finally:
            c.close()

    def test_writing_other_plane_is_rejected(self) -> None:
        topo_id = self.make()
        db.set_current_vrf("vrf-prod")
        c = self.connect()
        try:
            with self.assertRaises(ValueError):
                topology.save_layout(c, topo_id, [], "admin")
        finally:
            c.close()

    def test_create_in_all_view_is_allowed_when_plane_is_explicit(self) -> None:
        db.set_current_vrf(db.ALL_VRFS)
        c = self.connect()
        try:
            res = topology.create_topology(c, {"name": "显式平面", "vrf": "default",
                                               "device_ids": self.devices()[:2]}, "admin")
            self.assertTrue(res["id"].startswith("topo-"))
            row = c.execute("SELECT vrf FROM topologies WHERE id=?", (res["id"],)).fetchone()
            self.assertEqual(row[0], "default")
        finally:
            c.close()

    def test_catalog_returns_only_requested_plane(self) -> None:
        cat = None
        c = self.connect()
        try:
            cat = topology.catalog(c, "vrf-lab")
        finally:
            c.close()
        self.assertEqual(cat["vrf"], "vrf-lab")
        self.assertTrue(all(d["vrf"] == "vrf-lab" for d in cat["items"]))
        self.assertEqual(len(cat["items"]), len(self.devices("vrf-lab")))

    def test_catalog_items_carry_location_fields_for_pool_filter(self) -> None:
        """设备池按位置筛选依赖 catalog 的 location_id / location_name。

        本次筛选完全在前端完成，后端零改动，此处只确认所需字段一直都在返回里。
        """
        c = self.connect()
        try:
            cat = topology.catalog(c, "default")
        finally:
            c.close()
        self.assertTrue(cat["items"])
        for d in cat["items"]:
            self.assertIn("location_id", d)
            self.assertIn("location_name", d)

    def test_change_root_clears_pinned_coordinates(self) -> None:
        """根因回归：改根节点时后端会 reset_pinned，清掉全部手动固定坐标。

        这是前端必须在改根前弹确认的原因；本用例锁定该行为，防止以后误改后端
        语义却让确认条变成多余的惊吓提示。
        """
        topo_id = self.make()
        device_ids = self.devices()
        c = self.connect()
        try:
            topology.save_layout(c, topo_id, [
                {"device_id": device_ids[0], "x": 123.0, "y": 456.0}])
            before = c.execute(
                "SELECT COUNT(*) FROM topology_nodes WHERE topology_id=? AND pinned=1",
                (topo_id,)).fetchone()[0]
            self.assertEqual(before, 1)
            topology.update_topology(c, topo_id, {
                "root_mode": "manual", "root_device_id": device_ids[1]}, "admin")
            after = c.execute(
                "SELECT COUNT(*) FROM topology_nodes WHERE topology_id=? AND pinned=1",
                (topo_id,)).fetchone()[0]
            self.assertEqual(after, 0)
        finally:
            c.close()


class TopologyCanvasOnlyLayoutTest(unittest.TestCase):
    """拓扑只读展示页布局契约：只保留中间画布，左右「设备池 / 属性」不显示。

    编辑页（#topology/<id>/edit，.app.topo-fullscreen）仍是三栏全屏大画幅，
    因此修饰类只由 fullscreen=false 的只读展示页添加。
    """
    ROOT = Path(__file__).resolve().parents[1]

    def setUp(self) -> None:
        self.view = (self.ROOT / "frontend/src/views/TopologyView.tsx").read_text(encoding="utf-8")
        self.css = (self.ROOT / "frontend/src/styles.css").read_text(encoding="utf-8")

    def test_readonly_page_adds_canvas_only_class(self) -> None:
        self.assertIn("fullscreen ? '' : ' topo-grid-canvas-only'", self.view)
        self.assertEqual(self.view.count("topo-grid-canvas-only"), 1)

    def test_css_hides_both_sides_and_uses_single_column(self) -> None:
        self.assertIn(
            ".topo-grid.topo-grid-canvas-only{grid-template-columns:minmax(0,1fr)}", self.css)
        self.assertIn(
            ".topo-grid.topo-grid-canvas-only>.topo-side{display:none}", self.css)
        # 编辑页三栏规则必须保留，本次只改展示页
        self.assertIn("grid-template-columns:212px minmax(0,1fr) 232px", self.css)
        self.assertIn(".app.topo-fullscreen .topo-grid", self.css)

    def test_readonly_footer_no_longer_mentions_props(self) -> None:
        """右侧属性栏隐藏后，画布底部提示不能再写「查看属性」；
        C1 落地后改为提示悬停摘要 / 点击浮层 / 滚轮缩放。"""
        self.assertIn("只读视图：悬停看摘要、点击看详情", self.view)
        self.assertNotIn("点选节点 / 连线查看属性", self.view)


class TopologyPoolLocationFilterTest(unittest.TestCase):
    """拓扑编辑页「设备池」按位置筛选下拉的前端契约。

    下拉复用资产位置树：选父级一并包含所有下级位置；只列出当前拓扑平面里
    有设备的位置及其祖先。筛选只影响设备列表显示，不改变已勾选的设备范围，
    也不改后端数据（后端零改动）。
    """
    ROOT = Path(__file__).resolve().parents[1]

    def setUp(self) -> None:
        self.view = (self.ROOT / "frontend/src/views/TopologyView.tsx").read_text(encoding="utf-8")
        self.css = (self.ROOT / "frontend/src/styles.css").read_text(encoding="utf-8")

    def test_location_select_rendered_in_device_pool(self) -> None:
        self.assertIn('id="topo-location-filter"', self.view)
        self.assertIn('<option value="all">全部位置</option>', self.view)
        self.assertIn('value={locationFilter}', self.view)
        self.assertIn('setLocationFilter(e.target.value)', self.view)
        # 下拉与「筛选设备…」输入框同属一组筛选控件
        self.assertIn('<div className="topo-pool-filters">', self.view)
        self.assertIn('placeholder="筛选设备…"', self.view)

    def test_none_option_only_when_unassigned_devices_exist(self) -> None:
        self.assertIn('detail.catalog.items.some(d => !d.location_id)', self.view)
        self.assertIn('<option value="__none__">未指定位置</option>', self.view)
        self.assertIn("if (locationFilter === '__none__')", self.view)

    def test_location_tree_supports_hierarchy_and_fallback(self) -> None:
        self.assertIn("api.assets('locations')", self.view)
        self.assertIn("data.options?.locations ?? []", self.view)
        # 只保留「自身或下级在当前平面有设备」的节点，且用缩进表达层级
        self.assertIn("p.startsWith(o.path + ' / ')", self.view)
        self.assertIn("'　'.repeat(depth)", self.view)
        # 位置树未就绪 / 请求失败时回退到设备池里出现过的位置
        self.assertIn("if (locationOptions.length)", self.view)
        self.assertIn("seen.set(String(d.location_id)", self.view)

    def test_filter_matches_parent_prefix_and_keeps_selection(self) -> None:
        self.assertIn("const poolRows = useMemo", self.view)
        self.assertIn("current.startsWith(locationPath + ' / ')", self.view)
        self.assertIn("const checked = nodeMap.has(device.id)", self.view)
        # 已选计数仍取全量 catalog，不随筛选变化；另给一个「显示 n」反馈
        self.assertIn("已选 {nodes.length} / {detail.catalog.items.length}", self.view)
        self.assertIn("· 显示 ${poolRows.length}", self.view)

    def test_filter_resets_on_topology_switch_and_stale_value(self) -> None:
        self.assertIn("useEffect(() => { setLocationFilter('all') }, [topologyId])", self.view)
        self.assertIn("!locationPathById.has(locationFilter)", self.view)

    def test_empty_state_and_css(self) -> None:
        self.assertIn("该筛选条件下没有设备", self.view)
        self.assertIn(
            ".topo-pool-filters{display:flex;flex-direction:column;gap:8px;margin:10px 12px}",
            self.css)
        self.assertIn(".topo-pool-filters .topo-filter{margin:0;width:100%}", self.css)
        self.assertIn(".topo-device-empty{", self.css)

    def test_readonly_canvas_only_layout_unchanged(self) -> None:
        """本次只加筛选控件：只读展示页仍隐藏左右栏，编辑页仍是三栏全屏。"""
        self.assertIn("fullscreen ? '' : ' topo-grid-canvas-only'", self.view)
        self.assertIn(".topo-grid.topo-grid-canvas-only>.topo-side{display:none}", self.css)
        self.assertIn(".app.topo-fullscreen .topo-grid", self.css)


class TopologyManualEditGuardTest(unittest.TestCase):
    """改根节点先确认 + 保存类刷新保留选中态的前端契约。

    ABC 三类画布增强落地后，这里继续锁定两项缺陷修复不被回归，并确认
    滚轮缩放 / 撤销等新能力确实存在（不再是「本轮不做」的占位断言）。
    """
    ROOT = Path(__file__).resolve().parents[1]

    def setUp(self) -> None:
        self.view = (self.ROOT / "frontend/src/views/TopologyView.tsx").read_text(encoding="utf-8")

    # ---- 1. 改根节点先确认 ----
    def test_root_change_uses_local_draft_and_confirm_state(self) -> None:
        self.assertIn("const [rootSelect, setRootSelect] = useState('')", self.view)
        self.assertIn("const [confirmRoot, setConfirmRoot] = useState(false)", self.view)
        self.assertIn("const onRootSelect = (value: string) => {", self.view)
        self.assertIn("<select value={rootSelect} disabled={busy}", self.view)
        self.assertIn("onChange={e => onRootSelect(e.target.value)}", self.view)

    def test_root_change_confirms_only_when_pinned_exists(self) -> None:
        self.assertIn("if ((detail.stats.pinned ?? 0) > 0) {", self.view)
        self.assertIn("setConfirmRoot(true)", self.view)
        self.assertIn("<b>确认修改根节点？</b>", self.view)
        self.assertIn(
            "个手动固定的坐标，所有节点按新的根设备重新生成星型布局，且不可撤销", self.view)
        self.assertIn("onClick={cancelRootChange}>取消</button>", self.view)
        self.assertIn("onClick={runRootChange}>确认修改</button>", self.view)

    def test_root_change_cancel_and_failure_roll_back_draft(self) -> None:
        self.assertIn("const cancelRootChange = () => {", self.view)
        self.assertIn("setRootSelect(rootCurrent)", self.view)
        self.assertIn("() => setRootSelect(rootCurrent)", self.view)
        self.assertIn("onError?: () => void", self.view)
        self.assertIn("onError?.()", self.view)

    def test_root_help_mentions_pinned_loss(self) -> None:
        self.assertIn("并清除手动固定的坐标（会先确认）", self.view)

    # ---- 2. 保存类刷新保留选中态 ----
    def test_loaddetail_has_reset_selection_flag(self) -> None:
        self.assertIn("resetSelection = false", self.view)
        self.assertIn("if (resetSelection) {", self.view)
        self.assertIn("setSelection(prev => {", self.view)

    def test_selection_kept_for_valid_and_cleared_for_removed(self) -> None:
        self.assertIn("next.nodes.some(n => n.id === prev.id)", self.view)
        self.assertIn("next.edges.some(e => e.id === prev.id)", self.view)

    def test_only_topology_switch_resets_selection(self) -> None:
        self.assertIn("void loadDetail(topologyId, fresh, fresh)", self.view)
        # 保存类刷新仍是两参数形式：不重置选中、不自动 fit
        self.assertIn("await loadDetail(detail.id, false)", self.view)

    # ---- 回归：既有能力保持 + ABC 增强已落地 ----
    def test_existing_canvas_features_still_present(self) -> None:
        self.assertIn("fullscreen ? '' : ' topo-grid-canvas-only'", self.view)
        self.assertIn('id="topo-location-filter"', self.view)
        self.assertIn("const SNAP_PX = 7", self.view)
        self.assertIn("function computeGuides", self.view)
        self.assertIn("function buildExportSvg", self.view)
        self.assertIn("onWheel", self.view)         # A1 滚轮缩放已落地
        self.assertIn("undoStack", self.view)       # B1 撤销已落地


class TopologyOverlayBackendTest(unittest.TestCase):
    """ABC 后端：手工覆盖层表 / 单节点 unpin / 手工连线 / 自由分组 / 复制与删除清理。

    关键边界：手工连线与分组只写拓扑自己的表，绝不写回 asset_links。
    """
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.addCleanup(setattr, db, "DB_PATH", REAL_DB_PATH)
        self.addCleanup(db.set_current_vrf, "default")
        db.DB_PATH = Path(self.tmp.name) / "ipam.db"
        db.set_current_vrf("default")
        with mock.patch.dict(os.environ, {"IPAM_DEMO_SEED": "1"}):
            db.init_db()

    def connect(self):
        return db.connect()

    def devices(self, vrf: str = "default") -> list[str]:
        c = self.connect()
        try:
            return [r[0] for r in c.execute(
                "SELECT id FROM asset_devices WHERE vrf=? ORDER BY id", (vrf,))]
        finally:
            c.close()

    def make(self) -> str:
        c = self.connect()
        try:
            return topology.create_topology(c, {
                "name": "覆盖层测试", "vrf": "default",
                "device_ids": self.devices(), "description": ""}, "admin")["id"]
        finally:
            c.close()

    # ---------------------------------------------------------------- 表结构
    def test_schema_has_overlay_tables_and_group_id_column(self) -> None:
        c = self.connect()
        try:
            names = {r[0] for r in c.execute(
                "SELECT name FROM sqlite_master WHERE type='table'")}
            self.assertIn("topology_manual_edges", names)
            self.assertIn("topology_groups", names)
            cols = {r[1] for r in c.execute("PRAGMA table_info(topology_nodes)")}
            self.assertIn("group_id", cols)
        finally:
            c.close()

    def test_detail_returns_empty_overlays_and_group_id(self) -> None:
        topo_id = self.make()
        c = self.connect()
        try:
            d = topology.get_topology(c, topo_id)
            self.assertEqual(d["manual_edges"], [])
            self.assertEqual(d["groups"], [])
            self.assertTrue(all(n["group_id"] is None for n in d["nodes"]))
        finally:
            c.close()

    # ---------------------------------------------------------------- B1 unpin
    def test_save_layout_unpin_resets_only_that_node(self) -> None:
        topo_id = self.make()
        ids = self.devices()
        c = self.connect()
        try:
            topology.save_layout(c, topo_id, [
                {"device_id": ids[0], "x": 300.0, "y": 400.0},
                {"device_id": ids[1], "x": 500.0, "y": 600.0}])
            self.assertEqual(c.execute(
                "SELECT COUNT(*) FROM topology_nodes WHERE topology_id=? AND pinned=1",
                (topo_id,)).fetchone()[0], 2)
            result = topology.save_layout(c, topo_id, [
                {"device_id": ids[0], "x": 0, "y": 0, "pinned": False}])
            self.assertEqual(result["unpinned"], 1)
            rows = {r[0]: (r[1], r[2]) for r in c.execute(
                "SELECT device_id,pinned,x FROM topology_nodes WHERE topology_id=?", (topo_id,))}
            self.assertEqual(rows[ids[0]][0], 0)
            self.assertEqual(rows[ids[1]][0], 1)
            # 未固定的节点被重排到自动坐标，其余手动坐标原样保留
            d = topology.get_topology(c, topo_id)
            auto = next(n for n in d["nodes"] if n["id"] == ids[0])
            self.assertEqual((auto["x"], auto["y"]), (auto["auto_x"], auto["auto_y"]))
        finally:
            c.close()

    def test_save_layout_accepts_zero_and_string_false_as_unpin(self) -> None:
        topo_id = self.make()
        ids = self.devices()
        c = self.connect()
        try:
            topology.save_layout(c, topo_id, [{"device_id": ids[0], "x": 1, "y": 2}])
            self.assertEqual(topology.save_layout(c, topo_id, [
                {"device_id": ids[0], "x": 1, "y": 2, "pinned": 0}])["unpinned"], 1)
            topology.save_layout(c, topo_id, [{"device_id": ids[0], "x": 1, "y": 2}])
            self.assertEqual(topology.save_layout(c, topo_id, [
                {"device_id": ids[0], "x": 1, "y": 2, "pinned": "false"}])["unpinned"], 1)
        finally:
            c.close()

    # ---------------------------------------------------------------- C2 手工连线
    def test_manual_edge_crud_and_validation(self) -> None:
        topo_id = self.make()
        a, b, unused = self.devices()[0], self.devices()[1], "NOT-IN-TOPO"
        c = self.connect()
        try:
            with self.assertRaises(ValueError):
                topology.add_manual_edge(c, topo_id, {
                    "local_device_id": a, "remote_device_id": a}, "admin")
            with self.assertRaises(ValueError):
                topology.add_manual_edge(c, topo_id, {
                    "local_device_id": a, "remote_device_id": unused}, "admin")
            edge = topology.add_manual_edge(c, topo_id, {
                "local_device_id": a, "remote_device_id": b, "label": "备用跳线"}, "admin")
            self.assertTrue(edge["id"].startswith("me-"))
            with self.assertRaises(ValueError):
                topology.add_manual_edge(c, topo_id, {
                    "local_device_id": a, "remote_device_id": b}, "admin")
            d = topology.get_topology(c, topo_id)
            self.assertEqual(len(d["manual_edges"]), 1)
            self.assertEqual(d["manual_edges"][0]["label"], "备用跳线")
            topology.remove_manual_edge(c, topo_id, edge["id"], "admin")
            self.assertEqual(topology.get_topology(c, topo_id)["manual_edges"], [])
            with self.assertRaises(LookupError):
                topology.remove_manual_edge(c, topo_id, edge["id"], "admin")
        finally:
            c.close()

    def test_manual_edge_never_writes_asset_links(self) -> None:
        topo_id = self.make()
        a, b = self.devices()[0], self.devices()[1]
        c = self.connect()
        try:
            before = c.execute("SELECT COUNT(*) FROM asset_links").fetchone()[0]
            edge = topology.add_manual_edge(c, topo_id, {
                "local_device_id": a, "remote_device_id": b}, "admin")
            self.assertEqual(c.execute("SELECT COUNT(*) FROM asset_links").fetchone()[0], before)
            topology.remove_manual_edge(c, topo_id, edge["id"], "admin")
            self.assertEqual(c.execute("SELECT COUNT(*) FROM asset_links").fetchone()[0], before)
        finally:
            c.close()

    # ---------------------------------------------------------------- C2 自由分组
    def test_groups_save_membership_and_full_replace(self) -> None:
        topo_id = self.make()
        ids = self.devices()
        c = self.connect()
        try:
            result = topology.save_groups(c, topo_id, [
                {"name": "核心区", "x": 0, "y": 0, "w": 320, "h": 180,
                 "device_ids": [ids[0], ids[1], "UNKNOWN"]}], "admin")
            self.assertEqual(result["groups"], 1)
            d = topology.get_topology(c, topo_id)
            self.assertEqual(len(d["groups"]), 1)
            self.assertEqual(d["groups"][0]["device_ids"], [ids[0], ids[1]])
            self.assertEqual(d["groups"][0]["name"], "核心区")
            grouped = [n for n in d["nodes"] if n["group_id"]]
            self.assertEqual({n["id"] for n in grouped}, {ids[0], ids[1]})
            # 全量替换：旧分组与旧归属一并清掉
            topology.save_groups(c, topo_id, [
                {"name": "接入区", "x": 10, "y": 20, "w": 200, "h": 120,
                 "device_ids": [ids[2]]}], "admin")
            d2 = topology.get_topology(c, topo_id)
            self.assertEqual([g["name"] for g in d2["groups"]], ["接入区"])
            self.assertEqual({n["id"] for n in d2["nodes"] if n["group_id"]}, {ids[2]})
        finally:
            c.close()

    def test_group_rejects_duplicate_membership_and_bad_payload(self) -> None:
        topo_id = self.make()
        ids = self.devices()
        c = self.connect()
        try:
            with self.assertRaises(ValueError):
                topology.save_groups(c, topo_id, [
                    {"name": "A", "device_ids": [ids[0]]},
                    {"name": "B", "device_ids": [ids[0]]}], "admin")
            with self.assertRaises(ValueError):
                topology.save_groups(c, topo_id, {"groups": []}, "admin")
            with self.assertRaises(ValueError):
                topology.save_groups(c, topo_id, [{"name": "", "device_ids": []}], "admin")
        finally:
            c.close()

    def test_delete_and_duplicate_clean_or_copy_overlays(self) -> None:
        topo_id = self.make()
        ids = self.devices()
        c = self.connect()
        try:
            topology.add_manual_edge(c, topo_id, {
                "local_device_id": ids[0], "remote_device_id": ids[1]}, "admin")
            topology.save_groups(c, topo_id, [
                {"name": "核心区", "x": 0, "y": 0, "w": 300, "h": 180,
                 "device_ids": [ids[0], ids[1]]}], "admin")
            new_id = topology.duplicate_topology(c, topo_id, "admin")["id"]
            d = topology.get_topology(c, new_id)
            self.assertEqual(len(d["manual_edges"]), 1)
            self.assertEqual(len(d["groups"]), 1)
            self.assertNotEqual(d["groups"][0]["id"],
                                topology.get_topology(c, topo_id)["groups"][0]["id"])
            self.assertEqual(len(d["groups"][0]["device_ids"]), 2)
            self.assertTrue(all(n["group_id"] == d["groups"][0]["id"]
                                for n in d["nodes"] if n["group_id"]))
            topology.delete_topology(c, new_id, "admin")
            self.assertEqual(c.execute(
                "SELECT COUNT(*) FROM topology_manual_edges WHERE topology_id=?",
                (new_id,)).fetchone()[0], 0)
            self.assertEqual(c.execute(
                "SELECT COUNT(*) FROM topology_groups WHERE topology_id=?",
                (new_id,)).fetchone()[0], 0)
        finally:
            c.close()

    def test_overlay_writes_require_matching_plane(self) -> None:
        topo_id = self.make()
        ids = self.devices()
        db.set_current_vrf(db.ALL_VRFS)
        c = self.connect()
        try:
            with self.assertRaises(ValueError):
                topology.add_manual_edge(c, topo_id, {
                    "local_device_id": ids[0], "remote_device_id": ids[1]}, "admin")
            with self.assertRaises(ValueError):
                topology.save_groups(c, topo_id, [], "admin")
        finally:
            c.close()


class TopologyAbcFeatureContractTest(unittest.TestCase):
    """ABC 三类 12 项画布增强的前端 / API 契约：源码里必须存在对应实现标记。"""
    ROOT = Path(__file__).resolve().parents[1]

    def setUp(self) -> None:
        self.view = (self.ROOT / "frontend/src/views/TopologyView.tsx").read_text(encoding="utf-8")
        self.css = (self.ROOT / "frontend/src/styles.css").read_text(encoding="utf-8")
        self.api = (self.ROOT / "frontend/src/api.ts").read_text(encoding="utf-8")
        self.types = (self.ROOT / "frontend/src/types.ts").read_text(encoding="utf-8")
        self.app = (self.ROOT / "backend/app.py").read_text(encoding="utf-8")

    # ---- A 类 5 项 ----
    def test_a1_wheel_zoom_blank_click_and_reset_view(self) -> None:
        self.assertIn("const onWheel = (e: WheelEvent) => {", self.view)
        self.assertIn("addEventListener('wheel', onWheel, { passive: false })", self.view)
        self.assertIn("zoomAt(e.deltaY < 0 ? 0.9 : 1.1, p)", self.view)
        self.assertIn("if (pan && !pan.moved) {", self.view)
        self.assertIn('id="topo-zoom-level"', self.view)
        self.assertIn('id="topo-reset-view"', self.view)
        self.assertIn("const resetView = () => {", self.view)

    def test_a2_batch_pool_and_create_dialog_filter(self) -> None:
        self.assertIn('id="topo-batch-add"', self.view)
        self.assertIn('id="topo-batch-remove"', self.view)
        self.assertIn("const batchToggle = (checked: boolean) => {", self.view)
        self.assertIn('id="topo-create-search"', self.view)
        self.assertIn('id="topo-create-location"', self.view)
        self.assertIn("const createGroups = useMemo(", self.view)

    # ---- B 类 4 项 ----
    def test_b1_undo_and_single_node_unpin(self) -> None:
        self.assertIn("const [undoStack, setUndoStack] = useState<UndoSnapshot[]>([])", self.view)
        self.assertIn("const runUndo = async () => {", self.view)
        self.assertIn("if (meta && key === 'z')", self.view)
        self.assertIn('id="topo-unpin-node"', self.view)
        self.assertIn("pinned: false", self.view)
        self.assertIn("pinned?: boolean", self.types)
        self.assertIn("unpinned?: number", self.types)

    def test_b2_multiselect_arrange_and_grid_snap(self) -> None:
        self.assertIn("const [selectedIds, setSelectedIds] = useState<string[]>([])", self.view)
        self.assertIn("const [gridSnap, setGridSnap] = useState(false)", self.view)
        self.assertIn('id="topo-grid-snap"', self.view)
        self.assertIn('id="topo-batch-arrange"', self.view)
        self.assertIn("const applyArrange = (mode: ArrangeMode) => {", self.view)
        self.assertIn("marqueeRef.current", self.view)
        self.assertIn("const GRID = 20", self.view)

    def test_b3_export_svg_enhancement_and_png(self) -> None:
        self.assertIn("function downloadPng(", self.view)
        self.assertIn('id="topo-export-png"', self.view)
        self.assertIn("detail.manual_edges ?? []", self.view)
        self.assertIn("detail.groups ?? []", self.view)
        self.assertIn("图例", self.view)
        self.assertIn("合计 ${bandwidth}G", self.view)

    # ---- C 类 3 项 ----
    def test_c1_readonly_tooltip_and_info_card(self) -> None:
        self.assertIn("topo-tooltip", self.view)
        self.assertIn('className="topo-info-card"', self.view)
        self.assertIn("const showHover = (", self.view)
        self.assertIn("const openInfoCard = (", self.view)
        self.assertIn(".topo-tooltip{", self.css)
        self.assertIn(".topo-info-card{", self.css)

    def test_c2_manual_edges_and_free_groups(self) -> None:
        self.assertIn('id="topo-link-mode"', self.view)
        self.assertIn('id="topo-add-group"', self.view)
        self.assertIn('id="topo-manual-edge-props"', self.view)
        self.assertIn('id="topo-group-props"', self.view)
        self.assertIn("className=\"topo-group\"", self.view)
        self.assertIn("addTopologyManualEdge", self.api)
        self.assertIn("removeTopologyManualEdge", self.api)
        self.assertIn("saveTopologyGroups", self.api)
        self.assertIn('"/api/topologies/{topo_id}/manual-edges"', self.app)
        self.assertIn('"/api/topologies/{topo_id}/groups"', self.app)
        self.assertIn("export interface TopologyManualEdge", self.types)
        self.assertIn("export interface TopologyGroup", self.types)

    def test_c3_keyboard_and_touch(self) -> None:
        self.assertIn("window.addEventListener('keydown', onKeyDown)", self.view)
        self.assertIn("ArrowLeft: [-step, 0]", self.view)
        self.assertIn("key === 'g'", self.view)
        self.assertIn("e.key === 'Delete' || e.key === 'Backspace'", self.view)
        self.assertIn("pinchRef.current", self.view)
        self.assertIn("pointersRef.current.size === 2", self.view)
        self.assertIn("touch-action:none", self.css)

    def test_toast_overlay_does_not_block_toolbar_clicks(self) -> None:
        """通知只是纯展示，不能拦截全屏编辑页右上工具栏（撤销等按钮）的点击。

        真机验证发现：两条通知叠加时 .toast-wrap 盖住 #topo-undo，点击被浮层吞掉。
        """
        wrap = next(line for line in self.css.splitlines()
                    if line.startswith(".toast-wrap{"))
        self.assertIn("pointer-events:none", wrap)


class TopologyStarLayoutTest(unittest.TestCase):
    """星型布局契约：后端只产出单圈中心辐射坐标，方向字段不再读写。

    树形 / 横向树整体移除后，布局固定为「根设备居中 + 其余设备均匀分布在同一圆周」；
    但「手动拖动固定坐标」「重新布局复位」「改根节点清固定坐标」这些既有行为
    不能回退；真实库里残留的 layout_direction 列也不应再暴露给前端。
    """
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.addCleanup(setattr, db, "DB_PATH", REAL_DB_PATH)
        self.addCleanup(db.set_current_vrf, "default")
        db.DB_PATH = Path(self.tmp.name) / "ipam.db"
        db.set_current_vrf("default")
        with mock.patch.dict(os.environ, {"IPAM_DEMO_SEED": "1"}):
            db.init_db()

    def connect(self):
        return db.connect()

    def devices(self, vrf: str = "default") -> list[str]:
        c = self.connect()
        try:
            return [r[0] for r in c.execute(
                "SELECT id FROM asset_devices WHERE vrf=? ORDER BY id", (vrf,))]
        finally:
            c.close()

    def make(self, **kwargs) -> str:
        c = self.connect()
        try:
            payload = {"name": "星型布局", "vrf": "default",
                       "device_ids": self.devices(), "description": ""}
            payload.update(kwargs)
            return topology.create_topology(c, payload, "admin")["id"]
        finally:
            c.close()

    def _centers(self, lay: dict) -> dict[str, tuple[float, float]]:
        """coords 里 x 是中心、y 是顶边；统一还原成中心点便于算半径与间距。"""
        return {i: (xy[0], xy[1] + topology.NODE_H / 2)
                for i, xy in lay["coords"].items()}

    def _ring_radii(self, lay: dict) -> list[float]:
        ccx = ccy = lay["width"] / 2
        pts = self._centers(lay)
        return [math.dist(pts[i], (ccx, ccy)) for i in pts if i != lay["root"]]

    # ---------------------------------------------------------------- 纯函数布局
    def test_layout_is_single_ring_star(self) -> None:
        links = [link("core", "a1"), link("core", "a2"), link("core", "a3"),
                 link("a1", "b1")]
        ids = ["core", "a1", "a2", "a3", "b1"]
        lay = topology.layout(ids, links)
        self.assertNotIn("direction", lay)
        self.assertEqual(lay["root"], "core")
        self.assertEqual(lay["levels"], [["core"], ["a1", "a2", "a3"], ["b1"]])
        self.assertEqual(len(lay["coords"]), len(ids))
        # 星型画布为正方形，且不小于最小画布
        self.assertEqual(lay["width"], lay["height"])
        self.assertGreaterEqual(lay["width"], topology.MIN_CANVAS)
        ccx = ccy = lay["width"] / 2
        pts = self._centers(lay)
        # 根设备位于画布正中
        self.assertAlmostEqual(pts["core"][0], ccx, places=1)
        self.assertAlmostEqual(pts["core"][1], ccy, places=1)
        # 其余设备均匀分布在同一个圆周上
        radii = self._ring_radii(lay)
        self.assertEqual(len(radii), len(ids) - 1)
        self.assertGreaterEqual(radii[0], topology.MIN_RADIUS)
        self.assertTrue(all(abs(r - radii[0]) < 0.2 for r in radii))
        # 任意两节点中心距都大于一个节点宽度：单圈不会互相压住
        for i, p in enumerate(ids):
            for q in ids[i + 1:]:
                self.assertGreater(math.dist(pts[p], pts[q]), topology.NODE_W)

    def test_layout_manual_root_becomes_center(self) -> None:
        links = [link("core", "a1"), link("core", "a2"), link("a1", "b1")]
        ids = ["core", "a1", "a2", "b1"]
        lay = topology.layout(ids, links, root="b1")
        self.assertEqual(lay["root"], "b1")
        pts = self._centers(lay)
        self.assertAlmostEqual(pts["b1"][0], lay["width"] / 2, places=1)
        self.assertAlmostEqual(pts["b1"][1], lay["height"] / 2, places=1)
        self.assertEqual(len(self._ring_radii(lay)), len(ids) - 1)

    def test_layout_radius_grows_with_device_count(self) -> None:
        small = topology.layout([f"d{i}" for i in range(5)], [])
        big = topology.layout([f"d{i}" for i in range(21)], [])
        self.assertEqual(small["width"], small["height"])
        self.assertEqual(small["width"], topology.MIN_CANVAS)
        self.assertEqual(self._ring_radii(small)[0], topology.MIN_RADIUS)
        self.assertGreater(big["width"], small["width"])
        self.assertGreater(self._ring_radii(big)[0], topology.MIN_RADIUS)
        # 半径变大后相邻节点仍不重叠
        pts = self._centers(big)
        ids = list(pts)
        for i, p in enumerate(ids):
            for q in ids[i + 1:]:
                self.assertGreater(math.dist(pts[p], pts[q]), topology.NODE_W)

    def test_layout_empty_is_safe_and_square(self) -> None:
        empty = topology.layout([], [])
        self.assertNotIn("direction", empty)
        self.assertEqual(empty["coords"], {})
        self.assertIsNone(empty["root"])
        self.assertEqual(empty["width"], empty["height"])
        self.assertEqual(empty["width"], topology.MIN_CANVAS)

    def test_layout_has_no_direction_parameter(self) -> None:
        # 旧的 direction= 关键字必须彻底消失，避免残留横向分支被悄悄调用
        with self.assertRaises(TypeError):
            topology.layout(["a"], [], direction="horizontal")

    # ---------------------------------------------------------------- API 契约
    def test_detail_and_list_do_not_expose_direction(self) -> None:
        tid = self.make()
        c = self.connect()
        try:
            detail = topology.get_topology(c, tid)
            self.assertNotIn("layout_direction", detail)
            items = topology.list_topologies(c)["items"]
            self.assertEqual(len(items), 1)
            self.assertNotIn("layout_direction", items[0])
            self.assertIn("device_count", items[0])
        finally:
            c.close()

    def test_direction_payload_is_ignored(self) -> None:
        # 老前端 / 老客户端若仍带 layout_direction，后端不再读写、不再报错
        tid = self.make(layout_direction="horizontal")
        c = self.connect()
        try:
            r = topology.update_topology(c, tid, {"layout_direction": "horizontal"}, "admin")
            self.assertNotIn("direction_changed", r)
            self.assertNotIn("layout_direction", r)
            self.assertNotIn("layout_direction", topology.get_topology(c, tid))
        finally:
            c.close()

    def test_list_uses_explicit_columns(self) -> None:
        # 老库可能残留 layout_direction 列；列表必须显式列查询，不再 SELECT *
        tid = self.make()
        c = self.connect()
        try:
            c.execute("ALTER TABLE topologies ADD COLUMN layout_direction TEXT "
                      "NOT NULL DEFAULT 'horizontal'")
            c.commit()
            items = topology.list_topologies(c)["items"]
            self.assertNotIn("layout_direction", items[0])
        finally:
            c.close()

    # ---------------------------------------------------------------- pinned 语义保持
    def test_saved_coordinates_stay_pinned(self) -> None:
        tid = self.make()
        c = self.connect()
        try:
            target = topology.get_topology(c, tid)["nodes"][0]["id"]
            topology.save_layout(c, tid,
                                 [{"device_id": target, "x": -321.0, "y": -123.0}], "admin")
            d = topology.get_topology(c, tid)
            p = next(n for n in d["nodes"] if n["id"] == target)
            self.assertEqual((p["x"], p["y"]), (-321.0, -123.0))
            self.assertEqual(p["pinned"], 1)
            # 未固定节点仍按星型自动坐标排布（不会因结构改动被清掉）
            auto = [n for n in d["nodes"] if not n["pinned"]]
            self.assertTrue(auto)
            self.assertTrue(all(n["x"] == n["auto_x"] and n["y"] == n["auto_y"]
                                for n in auto))
        finally:
            c.close()

    def test_relayout_restores_star_layout(self) -> None:
        tid = self.make()
        c = self.connect()
        try:
            target = topology.get_topology(c, tid)["nodes"][0]["id"]
            topology.save_layout(c, tid,
                                 [{"device_id": target, "x": 999.0, "y": 999.0}], "admin")
            topology.relayout_topology(c, tid, "admin")
            d = topology.get_topology(c, tid)
            self.assertEqual(d["stats"]["pinned"], 0)
            self.assertNotIn(999.0, {n["x"] for n in d["nodes"]})
            self.assertTrue(all(n["x"] == n["auto_x"] and n["y"] == n["auto_y"]
                                for n in d["nodes"]))
        finally:
            c.close()

    def test_duplicate_stays_star_layout(self) -> None:
        tid = self.make()
        c = self.connect()
        try:
            dup = topology.duplicate_topology(c, tid, "admin")
            d = topology.get_topology(c, dup["id"])
            self.assertNotIn("layout_direction", d)
            self.assertTrue(all(n["x"] == n["auto_x"] and n["y"] == n["auto_y"]
                                for n in d["nodes"]))
        finally:
            c.close()


class TopologyStarContractTest(unittest.TestCase):
    """源码契约：树形 / 横向树已移除，改为单圈星型 + 直线连线。"""
    ROOT = Path(__file__).resolve().parents[1]

    def setUp(self) -> None:
        self.view = (self.ROOT / "frontend/src/views/TopologyView.tsx").read_text(encoding="utf-8")
        self.css = (self.ROOT / "frontend/src/styles.css").read_text(encoding="utf-8")
        self.api = (self.ROOT / "frontend/src/api.ts").read_text(encoding="utf-8")
        self.types = (self.ROOT / "frontend/src/types.ts").read_text(encoding="utf-8")
        self.dbpy = (self.ROOT / "backend/db.py").read_text(encoding="utf-8")
        self.topo = (self.ROOT / "backend/topology.py").read_text(encoding="utf-8")
        self.app = (self.ROOT / "frontend/src/App.tsx").read_text(encoding="utf-8")

    def test_shared_straight_edge_path_replaces_orthogonal_routing(self) -> None:
        self.assertIn("function straightEdgePath(a: TopologyNode, b: TopologyNode)", self.view)
        # 画布渲染与导出 SVG 必须共用同一个路由函数，避免两处路径逻辑再次分叉
        self.assertEqual(self.view.count("straightEdgePath(a, b)"), 2)
        self.assertIn("const halfW = NODE_W / 2, halfH = NODE_H / 2", self.view)
        self.assertIn("const t = Math.min(", self.view)
        self.assertIn("星型直线连线", self.view)
        # 旧的自适应正交折线与固定父节点底部出线都已彻底移除
        self.assertNotIn("adaptiveEdgePath", self.view)
        self.assertNotIn("const gapX = Math.abs(dx) - NODE_W", self.view)
        self.assertNotIn("包围盒外侧通道", self.view)
        self.assertNotIn("const py = parent.y + NODE_H", self.view)
        self.assertNotIn("V ${midY} H ${child.x} V ${child.y}", self.view)

    def test_star_markers_present(self) -> None:
        # 导出 SVG 标题、工具栏 meta、属性面板与帮助文案都明确标注「星型」
        self.assertIn("星型结构 · 直线连线", self.view)
        self.assertIn("{' · 星型结构 · 直线连线'}", self.view)
        self.assertIn('<Prop label="拓扑结构" value="星型（中心辐射）" />', self.view)
        self.assertIn(
            "自动布局为单圈星型（根设备居中，其余设备均匀分布在一圈），连线为直线", self.view)
        self.assertIn("按链路关系生成单圈星型布局", self.topo)
        self.assertIn(
            "结构固定为单圈星型：根设备居中，其余设备均匀分布在同一个圆周上", self.topo)
        self.assertIn("自动生成单圈星型网络拓扑", self.app)
        self.assertIn("自动星型布局不受影响", self.dbpy)

    def test_direction_ui_is_gone(self) -> None:
        banned = [
            "topo-direction-switch", "topo-direction-vertical",
            "topo-direction-horizontal", "topo-create-direction",
            "const changeDirection", "api.setTopologyDirection",
            "layout_direction", "TopologyLayoutDirection", "横向树", "布局方向",
            "纵向树", "连线自适应", "adaptiveEdgePath",
            "个手动固定坐标已保留",
        ]
        for token in banned:
            self.assertNotIn(token, self.view, f"编辑页仍残留方向控件：{token}")
        self.assertNotIn(".topo-direction{", self.css)

    def test_direction_type_and_api_are_gone(self) -> None:
        for token in ["TopologyLayoutDirection", "layout_direction",
                      "pinned_kept", "direction_changed", "setTopologyDirection"]:
            self.assertNotIn(token, self.types, f"types.ts 仍残留：{token}")
            self.assertNotIn(token, self.api, f"api.ts 仍残留：{token}")

    def test_backend_has_only_star_layout(self) -> None:
        self.assertIn(
            "def layout(device_ids: list[str], links: list[dict], root: str | None = None) -> dict:",
            self.topo)
        self.assertIn("others = [i for i in ids if i != chosen]", self.topo)
        self.assertIn("ang = -math.pi / 2 + 2 * math.pi * idx / n", self.topo)
        self.assertIn("coords[did] = (round(x, 1), round(y, 1))", self.topo)
        self.assertIn('"width": size, "height": size', self.topo)
        for token in ["ORIGIN_Y", "ROW_GAP", "COL_GAP", "ORIGIN_X", "MIN_HEIGHT",
                      "horizontal", "layout_direction", "direction_changed",
                      "pinned_kept", "DIRECTIONS", "'direction': direction"]:
            self.assertNotIn(token, self.topo, f"topology.py 仍残留：{token}")
        self.assertNotIn("layout_direction", self.dbpy)
        self.assertNotIn("TEXT NOT NULL DEFAULT 'vertical'", self.dbpy)
        # 列表改为显式列，避免老库残留列被 SELECT * 暴露给前端
        self.assertIn("SELECT t.id,t.name,t.description,t.vrf,t.root_mode,t.root_device_id,",
                      self.topo)
        self.assertIn("AS device_count FROM topologies t", self.topo)
        self.assertIn("reset_pinned=root_changed", self.topo)

    def test_readme_describes_star_layout(self) -> None:
        readme = (self.ROOT / "README.md").read_text(encoding="utf-8")
        self.assertIn("单圈星型 / 直线连线", readme)
        self.assertIn("单圈星型与直线连线", readme)
        for token in ["纵向与横向树切换", "布局方向与连线自适应", "新建拓扑默认横向",
                      "layout_direction", "横向树切换", "纵向树与连线自适应",
                      "自动生成树形拓扑", "树形连线"]:
            self.assertNotIn(token, readme, f"README 仍残留旧说明：{token}")


if __name__ == "__main__":
    unittest.main(verbosity=2)
