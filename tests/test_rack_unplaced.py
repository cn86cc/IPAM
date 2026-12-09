"""机柜详情页「未上架设备清单 + 拖放上架」回归测试。

覆盖：
  * rack_detail 返回 unplaced_devices / plane / writable：单平面视图只列当前平面，
    'all' 汇总视图列全部平面用于跨平面对比但标记为只读；
  * 上架写操作只提交 rack_id / rack_u / u_height，其余字段由 existing 补齐；
  * 落到被占用 U 位 / 越界区间被 _validate 拒绝，且不留下半套落位；
  * 多 U 未上架设备按标注高度连续占用，统计按实际 U 数累加；
  * 前端源码含拖放来源标记、落点预检与只读门控。

每个用例独立临时库，不触碰项目根目录的 ipam.db。
运行：.venv/bin/python -m unittest discover -s tests -v
"""
from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from backend import assets, db

REAL_DB_PATH = db.DB_PATH
ROOT = Path(__file__).resolve().parent.parent


class RackUnplacedTest(unittest.TestCase):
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

    def create_unplaced(self, did: str, **payload) -> dict:
        """只建设备、不落机柜：rack_id / rack_u 留空。"""
        c = self.connect()
        try:
            body = {"id": did, "name": did, "role": "server", "vrf": "default",
                    "location_id": "LOC-A3-R01", "mgmt_ip": "",
                    "owner": "网络组 · 赵强", "note": "待上架"}
            body.update(payload)
            return assets.create_asset(c, "devices", body, "admin")
        finally:
            c.close()

    def update(self, did: str, **payload) -> dict:
        c = self.connect()
        try:
            return assets.update_asset(c, "devices", did, payload, "admin")
        finally:
            c.close()

    def detail(self, rack_id: str = "RACK-A3-01") -> dict:
        c = self.connect()
        try:
            return assets.rack_detail(c, rack_id)
        finally:
            c.close()

    # ------------------------------------------------------------ 清单口径

    def test_unplaced_list_is_plane_scoped(self) -> None:
        self.create_unplaced("DEV-U-01")
        d = self.detail()
        self.assertEqual(d["plane"], "default")
        self.assertTrue(d["writable"])
        ids = [x["id"] for x in d["unplaced_devices"]]
        self.assertIn("DEV-U-01", ids)
        # 种子里的 DEV-0012 属于 vrf-lab，不能出现在 default 平面的清单里
        self.assertNotIn("DEV-0012", ids)

        db.set_current_vrf("all")
        d = self.detail()
        self.assertFalse(d["writable"])
        ids = [x["id"] for x in d["unplaced_devices"]]
        self.assertIn("DEV-U-01", ids)
        self.assertIn("DEV-0012", ids)

    def test_unplaced_excludes_devices_with_rack_or_u(self) -> None:
        """已上架设备、以及只填了机柜没填 U 位的设备都不算未上架。"""
        self.create_unplaced("DEV-U-01")
        self.create_unplaced("DEV-U-02", rack_id="RACK-A3-01", rack_u=12)
        d = self.detail()
        ids = [x["id"] for x in d["unplaced_devices"]]
        self.assertIn("DEV-U-01", ids)
        self.assertNotIn("DEV-U-02", ids)

    # ------------------------------------------------------------ 上架写路径

    def test_place_unplaced_preserves_other_fields(self) -> None:
        self.create_unplaced("DEV-U-01")
        res = self.update("DEV-U-01", rack_id="RACK-A3-01", rack_u=20, u_height=1)
        self.assertFalse(res["unchanged"])
        self.assertIn("rack_id", res["changes"])
        self.assertIn("rack_u", res["changes"])

        d = self.detail()
        self.assertIn("DEV-U-01", [x["id"] for x in d["devices"]])
        self.assertNotIn("DEV-U-01", [x["id"] for x in d["unplaced_devices"]])
        row = next(x for x in d["devices"] if x["id"] == "DEV-U-01")
        self.assertEqual(row["rack_id"], "RACK-A3-01")
        self.assertEqual(row["rack_u"], 20)
        self.assertEqual(row["u_height"], 1)
        # 只提交落位三字段，其余字段由 _clean 用 existing 补齐
        self.assertEqual(row["owner"], "网络组 · 赵强")
        self.assertEqual(row["note"], "待上架")
        self.assertEqual(row["vrf"], "default")
        self.assertEqual(row["role"], "server")

    def test_place_unplaced_rejects_occupied_u(self) -> None:
        self.create_unplaced("DEV-U-01")
        # U38 是种子里 core-sw-02 的落位
        with self.assertRaisesRegex(ValueError, "重叠"):
            self.update("DEV-U-01", rack_id="RACK-A3-01", rack_u=38, u_height=1)
        d = self.detail()
        self.assertIn("DEV-U-01", [x["id"] for x in d["unplaced_devices"]])
        self.assertNotIn("DEV-U-01", [x["id"] for x in d["devices"]])

    def test_place_unplaced_rejects_out_of_range(self) -> None:
        self.create_unplaced("DEV-U-01")
        with self.assertRaisesRegex(ValueError, "超出机柜"):
            self.update("DEV-U-01", rack_id="RACK-A3-01", rack_u=42, u_height=2)
        self.assertIn("DEV-U-01", [x["id"] for x in self.detail()["unplaced_devices"]])

    def test_place_unplaced_rejects_all_plane(self) -> None:
        self.create_unplaced("DEV-U-01")
        db.set_current_vrf("all")
        with self.assertRaisesRegex(ValueError, "汇总视图"):
            self.update("DEV-U-01", rack_id="RACK-A3-01", rack_u=20, u_height=1)

    def test_multi_u_unplaced_occupies_continuous_range(self) -> None:
        before = self.detail()["stats"]["used"]
        self.create_unplaced("DEV-U-03", u_height=3)
        self.update("DEV-U-03", rack_id="RACK-A3-01", rack_u=20, u_height=3)
        d = self.detail()
        row = next(x for x in d["devices"] if x["id"] == "DEV-U-03")
        self.assertEqual((row["rack_u"], row["u_height"]), (20, 3))
        self.assertEqual(assets.u_interval(row), (20, 22))
        # 统计按实际占用 U 数（3U）而非台数（1 台）累加
        self.assertEqual(d["stats"]["used"], before + 3)

    # ------------------------------------------------------------ 下架（反向）

    def test_unmount_clears_rack_and_keeps_other_fields(self) -> None:
        """设备清单的「下架」：只清空 rack_id / rack_u，且必须写 NULL 而非空串。"""
        d = self.detail()
        row = next(x for x in d["devices"] if x["id"] == "DEV-0002")
        self.assertEqual((row["rack_id"], row["rack_u"]), ("RACK-A3-01", 38))

        res = self.update("DEV-0002", rack_id=None, rack_u=None)
        self.assertFalse(res["unchanged"])
        self.assertIn("rack_id", res["changes"])
        self.assertIn("rack_u", res["changes"])

        after = self.detail()
        self.assertIn("DEV-0002", [x["id"] for x in after["unplaced_devices"]])
        self.assertNotIn("DEV-0002", [x["id"] for x in after["devices"]])
        c = self.connect()
        try:
            r = dict(c.execute("SELECT * FROM asset_devices WHERE id='DEV-0002'").fetchone())
        finally:
            c.close()
        self.assertIsNone(r["rack_id"])
        self.assertIsNone(r["rack_u"])
        self.assertEqual(r["u_height"], 1)
        self.assertEqual(r["vrf"], "default")
        self.assertEqual(r["mgmt_ip"], "10.1.10.3")
        self.assertEqual(r["role"], "core_switch")
        self.assertEqual(r["name"], "core-sw-02")

    def test_unmount_multi_u_keeps_height(self) -> None:
        """多 U 设备下架后高度不能丢，之后拖回机柜仍按原高度连续占用。"""
        self.create_unplaced("DEV-U-03", u_height=3)
        self.update("DEV-U-03", rack_id="RACK-A3-01", rack_u=20, u_height=3)
        self.update("DEV-U-03", rack_id=None, rack_u=None)
        u = next(x for x in self.detail()["unplaced_devices"] if x["id"] == "DEV-U-03")
        self.assertEqual(u["u_height"], 3)

        self.update("DEV-U-03", rack_id="RACK-A3-01", rack_u=20, u_height=3)
        row = next(x for x in self.detail()["devices"] if x["id"] == "DEV-U-03")
        self.assertEqual(assets.u_interval(row), (20, 22))

    def test_unmount_rejects_all_plane(self) -> None:
        db.set_current_vrf("all")
        with self.assertRaisesRegex(ValueError, "汇总视图"):
            self.update("DEV-0002", rack_id=None, rack_u=None)

    def test_drag_unmount_closed_loop_keeps_height_and_stats(self) -> None:
        """拖动下架完整闭环：上架 3U → 拖到右侧面板下架 → 再拖回左侧上架。

        与设备清单「下架」按钮同一写路径，只清 rack_id / rack_u；统计、字段、
        多 U 高度都要能原样回来，保证下架是可逆操作。
        """
        before = self.detail()["stats"]["used"]
        self.create_unplaced("DEV-U-04", u_height=3)
        self.update("DEV-U-04", rack_id="RACK-A3-01", rack_u=20, u_height=3)
        mounted = self.detail()
        self.assertEqual(mounted["stats"]["used"], before + 3)
        row = next(x for x in mounted["devices"] if x["id"] == "DEV-U-04")
        self.assertEqual(assets.u_interval(row), (20, 22))

        self.update("DEV-U-04", rack_id=None, rack_u=None)
        after = self.detail()
        self.assertEqual(after["stats"]["used"], before)
        self.assertIn("DEV-U-04", [x["id"] for x in after["unplaced_devices"]])
        self.assertNotIn("DEV-U-04", [x["id"] for x in after["devices"]])
        u = next(x for x in after["unplaced_devices"] if x["id"] == "DEV-U-04")
        self.assertEqual(u["u_height"], 3)
        self.assertEqual(u["vrf"], "default")
        self.assertEqual(u["owner"], "网络组 · 赵强")
        c = self.connect()
        try:
            r = dict(c.execute(
                "SELECT rack_id, rack_u FROM asset_devices WHERE id='DEV-U-04'").fetchone())
        finally:
            c.close()
        self.assertIsNone(r["rack_id"])
        self.assertIsNone(r["rack_u"])

        self.update("DEV-U-04", rack_id="RACK-A3-01", rack_u=20, u_height=3)
        remounted = next(x for x in self.detail()["devices"] if x["id"] == "DEV-U-04")
        self.assertEqual(assets.u_interval(remounted), (20, 22))
        self.assertEqual(self.detail()["stats"]["used"], before + 3)

    # ------------------------------------------------------------ 前端源码

    def test_frontend_source_has_drag_guards(self) -> None:
        view = (ROOT / "frontend/src/views/RackDetailView.tsx").read_text(encoding="utf-8")
        self.assertIn("unplaced_devices", view)
        self.assertIn("application/x-ipam-unplaced", view)
        self.assertIn("placementCheck", view)
        self.assertIn("const canPlace = isAdmin && writable", view)
        css = (ROOT / "frontend/src/styles.css").read_text(encoding="utf-8")
        self.assertIn(".rack-unplaced-card", css)
        self.assertIn(".rack-slot.rack-slot-detail.unplaced-target", css)

    def test_frontend_unmount_action_before_edit(self) -> None:
        """设备清单操作栏：下架按钮排在编辑之前，且只清空落位两字段。"""
        view = (ROOT / "frontend/src/views/AssetView.tsx").read_text(encoding="utf-8")
        self.assertIn("asset-unmount-", view)
        self.assertIn("{ rack_id: null, rack_u: null }", view)
        self.assertIn("kind === 'devices' && !!row.rack_id", view)
        self.assertLess(view.index("asset-unmount-"), view.index(">编辑</button>"))


class RackUnmountDragFrontendTest(unittest.TestCase):
    """机柜页「机柜内设备 → 右侧未上架面板」拖动下架的前端契约。

    重点验证三件事：三类拖动态严格分离、松开只弹二次确认不写库、
    确认后复用设备清单同一条下架写路径（不新增后端接口）。
    """
    def setUp(self) -> None:
        self.view = (ROOT / "frontend/src/views/RackDetailView.tsx").read_text(encoding="utf-8")
        self.css = (ROOT / "frontend/src/styles.css").read_text(encoding="utf-8")

    def test_mounted_drag_source_mime_is_distinct(self) -> None:
        """反向拖动用独立 MIME，与上架 / 改位两条写路径不能串线。"""
        self.assertIn("application/x-ipam-mounted", self.view)
        self.assertIn("application/x-ipam-unplaced", self.view)
        self.assertIn("e.dataTransfer.setData('application/x-ipam-mounted', occ.id)", self.view)
        # 只在可下架时才挂反向标记：只读账号 / 'all' 汇总视图不设置
        self.assertIn("if (canUnmount) {", self.view)

    def test_drop_handler_only_opens_confirm_bar(self) -> None:
        """二次确认：松开鼠标只弹确认条，绝不直接写库。"""
        drop = self.view[self.view.index("function handleUnmountDrop"):
                         self.view.index("async function runUnmount")]
        self.assertIn("setUnmountCandidate({", drop)
        self.assertIn("if (!id || !canUnmount) return", drop)
        self.assertNotIn("api.updateAsset", drop)

    def test_confirm_bar_writes_only_two_fields(self) -> None:
        """确认后仍只清 rack_id / rack_u，不提交高度等其它字段。"""
        self.assertIn('id="rack-unmount-confirm"', self.view)
        self.assertIn('id="rack-unmount-confirm-ok"', self.view)
        self.assertIn('id="rack-unmount-confirm-cancel"', self.view)
        self.assertIn("onClick={() => { void runUnmount() }}", self.view)
        self.assertIn("onClick={() => setUnmountCandidate(null)}", self.view)
        run = self.view[self.view.index("async function runUnmount"):
                        self.view.index("function openRackIdEditor")]
        self.assertIn("if (!cand || !canUnmount || busy) return", run)
        self.assertIn(
            "await api.updateAsset('devices', cand.id, { rack_id: null, rack_u: null })", run)
        self.assertNotIn("u_height:", run)

    def test_confirm_bar_survives_dragend(self) -> None:
        """dragend 紧跟 drop 触发，endDrag 不能把确认条一起清掉。"""
        end = self.view[self.view.index("function endDrag()"):
                        self.view.index("function focusDevice")]
        self.assertIn("setUnmountHover(false)", end)
        self.assertNotIn("setUnmountCandidate", end)

    def test_drop_wrap_and_highlight_styles(self) -> None:
        """Card 不透传拖放事件，外层 wrapper + 放置区高亮样式必须齐全。"""
        self.assertIn("rack-unplaced-drop-wrap", self.view)
        self.assertIn("onDragOver={handleUnmountDragOver}", self.view)
        self.assertIn("onDragLeave={handleUnmountDragLeave}", self.view)
        self.assertIn("onDrop={handleUnmountDrop}", self.view)
        self.assertIn("unmount-drop-active", self.view)
        self.assertIn("rack-unmount-hint", self.view)
        self.assertIn("↓ 松开即可下架", self.view)
        for cls in (".rack-unplaced-drop-wrap", ".rack-unplaced-card.unmount-drop-active",
                    ".rack-unmount-hint{", ".rack-unmount-confirm{",
                    ".rack-unmount-confirm-actions"):
            self.assertIn(cls, self.css)

    def test_guard_and_copy(self) -> None:
        """门控与文案：只读 / 汇总视图禁用，页面提示同步说明下架入口。"""
        self.assertIn("const canPlace = isAdmin && writable", self.view)
        self.assertIn("const canUnmount = canPlace", self.view)
        self.assertIn("if (!canUnmount) return", self.view)
        self.assertIn("或拖到右侧「未上架设备」面板下架", self.view)
        self.assertIn("上架 / 下架需要在具体 VRF 地址平面下由管理员操作。", self.view)
