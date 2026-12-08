"""链路清单「复制」回归测试。

覆盖：
  * 复制 = 以原链路为模板预填新建表单，字段全部照搬——链路没有管理 IP / U 位
    唯一性约束，也不绑定 VRF 地址平面，填好新编号即可安全创建；
  * 原链路不变、编号重复被拒、'all' 汇总视图下链路仍可写（与设备复制相反）；
  * 前端源码契约：复制按钮同时覆盖 devices / links，排在「编辑」之前；
    copyRow 只对 devices 调用 guardPlaneWrite()，对 links 不清空任何字段。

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


class LinkCopyTest(unittest.TestCase):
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

    def template(self, lid: str = "LNK-0001") -> dict:
        """模拟前端 copyRow() 对 links：只按 CONFIG.links.fields 取字段，全部照搬，
        不新增 / 不清除任何字段（链路无唯一性冲突需要规避）。"""
        c = self.connect()
        try:
            row = dict(c.execute(
                "SELECT * FROM asset_links WHERE id=?", (lid,)).fetchone())
        finally:
            c.close()
        return {k: row[k] for k in assets.FIELDS["links"]}

    def create_copy(self, new_id: str, lid: str = "LNK-0001", **overrides) -> dict:
        payload = self.template(lid)
        payload.update(overrides)
        payload["id"] = new_id
        c = self.connect()
        try:
            return assets.create_asset(c, "links", payload, "admin")
        finally:
            c.close()

    def row(self, lid: str) -> dict:
        c = self.connect()
        try:
            return dict(c.execute(
                "SELECT * FROM asset_links WHERE id=?", (lid,)).fetchone())
        finally:
            c.close()

    # ------------------------------------------------------------ 后端可行性

    def test_copy_creates_link_and_keeps_all_fields(self) -> None:
        src = self.row("LNK-0001")
        res = self.create_copy("LNK-COPY-01")
        self.assertEqual(res["id"], "LNK-COPY-01")
        row = self.row("LNK-COPY-01")
        # 十个字段全部照搬，一个都不清空
        for k in assets.FIELDS["links"]:
            self.assertEqual(row[k], src[k], f"字段 {k} 应原样照搬")
        # 抽查关键值
        self.assertEqual(row["name"], "核心双机堆叠")
        self.assertEqual(row["local_device_id"], "DEV-0001")
        self.assertEqual(row["local_port"], "Eth1/1")
        self.assertEqual(row["remote_device_id"], "DEV-0002")
        self.assertEqual(row["remote_port"], "Eth1/1")
        self.assertEqual(row["kind"], "stack")
        self.assertEqual(row["bandwidth_gbps"], 100)
        self.assertEqual(row["status"], "up")
        self.assertEqual(row["note"], "IRF 堆叠链路")
        # 原链路不受影响
        self.assertEqual(self.row("LNK-0001")["name"], "核心双机堆叠")

    def test_copy_rejects_duplicate_id(self) -> None:
        self.create_copy("LNK-COPY-01")
        with self.assertRaisesRegex(ValueError, "已存在"):
            self.create_copy("LNK-COPY-01")

    def test_copy_allowed_in_all_plane(self) -> None:
        """链路是平面无关物理资源：'all' 汇总视图下仍可复制创建。
        与 test_device_copy.test_copy_rejects_all_plane 形成对照。"""
        db.set_current_vrf("all")
        res = self.create_copy("LNK-COPY-01")
        self.assertEqual(res["id"], "LNK-COPY-01")
        self.assertEqual(self.row("LNK-COPY-01")["name"], "核心双机堆叠")

    def test_copy_keeps_ports_vlan_bandwidth(self) -> None:
        """复制不清除端口 / VLAN / 带宽，由用户在表单里核对两端端口。"""
        self.create_copy("LNK-COPY-01", lid="LNK-0002")
        row = self.row("LNK-COPY-01")
        self.assertEqual(row["local_port"], "Eth1/10")
        self.assertEqual(row["remote_port"], "eth1/1")
        self.assertEqual(row["vlan"], "101,102")
        self.assertEqual(row["bandwidth_gbps"], 10)
        self.assertEqual(row["note"], "边界上联")

    def test_copy_rejects_invalid_device_ref(self) -> None:
        """复制态仍是新建：两端设备引用有效性由后端 _validate 复核。"""
        with self.assertRaisesRegex(ValueError, "不存在"):
            self.create_copy("LNK-COPY-01", local_device_id="DEV-NOPE")

    # ------------------------------------------------------------ 前端源码契约

    def test_frontend_copy_action_covers_links_before_edit(self) -> None:
        view = (ROOT / "frontend/src/views/AssetView.tsx").read_text(encoding="utf-8")
        self.assertIn("asset-copy-", view)
        self.assertIn("copyRow", view)
        # 复制按钮条件同时覆盖 devices 与 links
        self.assertIn("kind === 'devices' || kind === 'links'", view)
        # 复制排在编辑之前；下架仅设备且排在复制之后
        self.assertLess(view.index(">复制</button>"), view.index(">编辑</button>"))
        self.assertIn("{kind === 'devices' && !!row.rack_id && (", view)
        self.assertLess(view.index("asset-copy-"), view.index("asset-unmount-"))

    def test_copy_guard_only_applies_to_devices(self) -> None:
        """copyRow 里 guardPlaneWrite 只在 kind === 'devices' 时调用，
        链路不应被汇总视图写保护拦截，也不清空任何链路字段。"""
        view = (ROOT / "frontend/src/views/AssetView.tsx").read_text(encoding="utf-8")
        start = view.index("function copyRow")
        end = view.index("async function save", start)
        body = view[start:end]
        self.assertIn("if (kind === 'devices' && !guardPlaneWrite()) return", body)
        self.assertIn("if (kind === 'devices') {", body)
        # links 分支不改写任何链路字段（字段全部照搬）
        for field in ("name", "kind", "local_device_id", "local_port",
                      "remote_device_id", "remote_port", "bandwidth_gbps",
                      "vlan", "status", "note"):
            self.assertNotIn(f"template.{field}", body)
        # 清空的三个冲突字段只属于设备复制
        self.assertIn("template.rack_id = ''", body)
        self.assertIn("template.rack_u = ''", body)
        self.assertIn("template.mgmt_ip = ''", body)

    def test_copy_drawer_subtitle_distinguishes_links(self) -> None:
        view = (ROOT / "frontend/src/views/AssetView.tsx").read_text(encoding="utf-8")
        self.assertIn("两端设备、端口与参数已照搬", view)
        self.assertIn("ASSET_KIND_LABEL[kind]", view)
