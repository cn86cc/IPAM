"""设备清单「复制」回归测试。

覆盖：
  * 复制 = 以原设备为模板预填新建表单，只清空 rack_id / rack_u / mgmt_ip，
    其余字段照搬；后端能安全创建出「未上架」的新设备；
  * 编号重复、'all' 汇总视图、多 U 高度保留等边界；
  * 前端源码契约：复制按钮排在「下架」之前，且只清三个冲突字段。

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


class DeviceCopyTest(unittest.TestCase):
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

    def template(self, did: str = "DEV-0002") -> dict:
        """模拟前端 copyRow()：字段照搬，只清空机柜 / U 位 / 管理 IP。"""
        c = self.connect()
        try:
            row = dict(c.execute(
                "SELECT * FROM asset_devices WHERE id=?", (did,)).fetchone())
        finally:
            c.close()
        payload = {k: row[k] for k in assets.FIELDS["devices"]}
        payload["rack_id"] = ""
        payload["rack_u"] = ""
        payload["mgmt_ip"] = ""
        return payload

    def create_copy(self, new_id: str, did: str = "DEV-0002", **overrides) -> dict:
        payload = self.template(did)
        payload.update(overrides)
        payload["id"] = new_id
        c = self.connect()
        try:
            return assets.create_asset(c, "devices", payload, "admin")
        finally:
            c.close()

    def row(self, did: str) -> dict:
        c = self.connect()
        try:
            return dict(c.execute(
                "SELECT * FROM asset_devices WHERE id=?", (did,)).fetchone())
        finally:
            c.close()

    # ------------------------------------------------------------ 后端可行性

    def test_copy_creates_unplaced_device_and_keeps_fields(self) -> None:
        res = self.create_copy("DEV-COPY-01")
        self.assertEqual(res["id"], "DEV-COPY-01")
        row = self.row("DEV-COPY-01")
        self.assertIsNone(row["rack_id"])
        self.assertIsNone(row["rack_u"])
        self.assertIsNone(row["mgmt_ip"])
        # 其余字段照搬
        self.assertEqual(row["name"], "core-sw-02")
        self.assertEqual(row["role"], "core_switch")
        self.assertEqual(row["vrf"], "default")
        self.assertEqual(row["u_height"], 1)
        self.assertEqual(row["location_id"], "LOC-A3-R01")
        # 原设备不受影响
        self.assertEqual(self.row("DEV-0002")["rack_u"], 38)

    def test_copied_device_enters_unplaced_list(self) -> None:
        self.create_copy("DEV-COPY-01")
        c = self.connect()
        try:
            d = assets.rack_detail(c, "RACK-A3-01")
        finally:
            c.close()
        self.assertIn("DEV-COPY-01", [x["id"] for x in d["unplaced_devices"]])

    def test_copy_rejects_duplicate_id(self) -> None:
        self.create_copy("DEV-COPY-01")
        with self.assertRaisesRegex(ValueError, "已存在"):
            self.create_copy("DEV-COPY-01")

    def test_copy_rejects_all_plane(self) -> None:
        db.set_current_vrf("all")
        with self.assertRaisesRegex(ValueError, "汇总视图"):
            self.create_copy("DEV-COPY-01")

    def test_copy_keeps_multi_u_height_without_u_conflict(self) -> None:
        """复制多 U 设备时高度照搬；未上架不占 U 位，不与机柜区间校验冲突。"""
        self.create_copy("DEV-COPY-01", u_height=3)
        row = self.row("DEV-COPY-01")
        self.assertEqual(row["u_height"], 3)
        self.assertIsNone(row["rack_u"])
        self.assertIsNone(row["rack_id"])

    # ------------------------------------------------------------ 前端源码契约

    def test_frontend_copy_action_before_unmount(self) -> None:
        view = (ROOT / "frontend/src/views/AssetView.tsx").read_text(encoding="utf-8")
        self.assertIn("asset-copy-", view)
        self.assertIn("copyRow", view)
        self.assertLess(view.index("asset-copy-"), view.index(">下架</button>"))
        self.assertLess(view.index(">复制</button>"), view.index(">编辑</button>"))
        self.assertIn("mode: 'create', copyFrom:", view)
        self.assertIn("template.rack_id = ''", view)
        self.assertIn("template.rack_u = ''", view)
        self.assertIn("template.mgmt_ip = ''", view)
        self.assertIn("copyFrom", view)
