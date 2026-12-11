"""地址空间树「编辑抽屉改层级」方案 A 回归测试。

背景
----
编辑抽屉原先层级是 disabled 输入框，后端 PrefixUpdateIn 也没有 kind 字段，
update_prefix() 校验与落库都用 row["kind"]，因此已有前缀层级无法通过 Web 修改。
方案 A 打通「可分配子网 ↔ 汇聚前缀」互转，并在 prefix_admin._kind_guard() 里
加护栏，避免转换后留下孤儿 IP / 重复计数：

  * root 是顶级入口，不参与转换；
  * subnet → aggregate：若该前缀自身挂着 IP、待处理对账差异或待审批工单，拒绝；
  * aggregate → subnet：若还有子前缀，拒绝（自身容量 + 子网容量会重复计数）。

覆盖三条线：后端真实临时库行为、后端源码契约、前端源码契约。
只用标准库 unittest，写操作全部落在临时库，真实 ipam.db 不受影响。
运行：.venv/bin/python -m unittest discover -s tests
"""
from __future__ import annotations

import ipaddress
import os
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from backend import db, extended, prefix_admin

REAL_DB_PATH = db.DB_PATH
ROOT = Path(__file__).resolve().parent.parent
PLANE = "vrf-kind"
TARGET = "10.255.0.0/16"
CHILDREN = ("10.255.0.0/24", "10.255.1.0/24", "10.255.2.0/24", "10.255.3.0/24")
EMPTY_AGG = "10.254.0.0/16"


class KindConversionTest(unittest.TestCase):
    """后端行为：复刻本地库现场（root → subnet 父 → 4 个 /24）。"""

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        db.DB_PATH = Path(self.tmp.name) / "ipam.db"
        db.set_current_vrf("default")
        with mock.patch.dict(os.environ, {"IPAM_DEMO_SEED": "1"}):
            db.init_db()
        self.conn = db.connect()
        self.conn.row_factory = sqlite3.Row
        extended.create_vrf(self.conn, {"name": PLANE, "tenant": "层级回归", "description": ""})
        prefix_admin.create_prefix(self.conn, {
            "cidr": "10.0.0.0/8", "name": "私有地址段", "kind": "root",
            "parent_cidr": None, "vrf": PLANE,
        }, PLANE)
        prefix_admin.create_prefix(self.conn, {
            "cidr": TARGET, "name": "北京办公网", "kind": "subnet",
            "parent_cidr": "10.0.0.0/8", "vrf": PLANE,
        }, PLANE)
        extended.commit_subnets(self.conn, {
            "parent": TARGET, "cidrs": list(CHILDREN), "vrf": PLANE,
        })
        # 无子前缀的汇聚前缀，用于验证 aggregate → subnet 的放行分支
        prefix_admin.create_prefix(self.conn, {
            "cidr": EMPTY_AGG, "name": "分支办公室", "kind": "aggregate",
            "parent_cidr": "10.0.0.0/8", "vrf": PLANE,
        }, PLANE)

    def tearDown(self) -> None:
        self.conn.close()
        db.set_current_vrf("default")
        db.DB_PATH = REAL_DB_PATH
        self.tmp.cleanup()

    def row(self, cidr: str, plane: str = PLANE) -> dict:
        r = self.conn.execute(
            "SELECT * FROM prefixes WHERE vrf=? AND cidr=?", (plane, cidr)).fetchone()
        self.assertIsNotNone(r, f"{cidr} 应存在于 {plane} 平面")
        return dict(r)

    def update(self, cidr: str, **payload):
        return prefix_admin.update_prefix(self.conn, cidr, payload, PLANE)

    def add_ip(self, prefix: str = TARGET, plane: str = PLANE) -> None:
        addr = "10.255.7.7"
        self.conn.execute(
            "INSERT INTO ip_addresses (vrf,addr,addr_int,prefix_cidr,status,updated_at) "
            "VALUES (?,?,?,?,?,?)",
            (plane, addr, int(ipaddress.IPv4Address(addr)), prefix, "assigned", db.now()))
        self.conn.commit()

    def add_diff(self, status: str = "open", prefix: str = TARGET, plane: str = PLANE) -> None:
        self.conn.execute(
            "INSERT INTO reconciliation_diffs "
            "(addr,prefix_cidr,type,severity,source,detail,status,discovered_at,vrf) "
            "VALUES (?,?,?,?,?,?,?,?,?)",
            ("10.255.7.7", prefix, "missing", "warn", "scan", "回归用例", status, db.now(), plane))
        self.conn.commit()

    def add_ticket(self, status: str = "pending", prefix: str = TARGET, plane: str = PLANE) -> None:
        self.conn.execute(
            "INSERT INTO tickets (id,type,title,applicant,prefix_cidr,count,status,created_at,updated_at,vrf) "
            "VALUES (?,?,?,?,?,?,?,?,?,?)",
            ("TK-REG-001", "allocate", "回归工单", "tester", prefix, 1, status,
             db.now(), db.now(), plane))
        self.conn.commit()

    # ------------------------------------------------------------ 主路径

    def test_subnet_to_aggregate_succeeds(self) -> None:
        res = self.update(TARGET, kind="aggregate")
        self.assertEqual(res["cidr"], TARGET)
        row = self.row(TARGET)
        self.assertEqual(row["kind"], "aggregate")
        self.assertEqual(row["parent_cidr"], "10.0.0.0/8")
        self.assertEqual(row["name"], "北京办公网")
        for cidr in CHILDREN:
            self.assertEqual(self.row(cidr)["kind"], "subnet")
            self.assertEqual(self.row(cidr)["parent_cidr"], TARGET)
        self.assertTrue(any("层级：" in c for c in res["changes"]), res["changes"])
        audit = self.conn.execute(
            "SELECT detail FROM audit_logs WHERE action='space.update' AND vrf=?", (PLANE,)).fetchall()
        self.assertTrue(any("层级：" in r[0] for r in audit), [r[0] for r in audit])

    def test_conversion_updates_derived_metrics(self) -> None:
        before = db.dashboard(self.conn, PLANE)
        pfx = {p["cidr"]: p for p in db.list_prefixes(self.conn, PLANE)}
        self.assertEqual(before["subnet_count"], 5)
        self.assertEqual(pfx[TARGET]["total"], 65536)
        self.assertEqual(pfx[TARGET]["child_count"], 0)
        self.update(TARGET, kind="aggregate")
        after = db.dashboard(self.conn, PLANE)
        pfx2 = {p["cidr"]: p for p in db.list_prefixes(self.conn, PLANE)}
        # 消除「/16 自身 65536 + 4 个 /24 各 256」的重复计数
        self.assertEqual(after["subnet_count"], 4)
        self.assertEqual(after["total"], 1024)
        self.assertEqual(pfx2[TARGET]["total"], 1024)
        self.assertEqual(pfx2[TARGET]["child_count"], 4)

    def test_preflight_accepts_new_kind(self) -> None:
        pf = prefix_admin.preflight(self.conn, TARGET, current=TARGET,
                                    parent="10.0.0.0/8", kind="aggregate", vrf=PLANE)
        self.assertTrue(pf["can_apply"], pf["issues"])

    def test_same_kind_edit_has_no_kind_change(self) -> None:
        res = self.update(TARGET, kind="subnet", name="北京办公网（改名）")
        self.assertEqual(self.row(TARGET)["kind"], "subnet")
        self.assertEqual(self.row(TARGET)["name"], "北京办公网（改名）")
        self.assertFalse(any("层级：" in c for c in res["changes"]), res["changes"])

    # ------------------------------------------------------------ 护栏：subnet → aggregate

    def test_reject_when_ip_registered_on_self(self) -> None:
        self.add_ip()
        with self.assertRaises(ValueError) as ctx:
            self.update(TARGET, kind="aggregate")
        self.assertIn("已登记地址", str(ctx.exception))
        self.assertEqual(self.row(TARGET)["kind"], "subnet")

    def test_reject_when_open_diff(self) -> None:
        self.add_diff("open")
        with self.assertRaises(ValueError) as ctx:
            self.update(TARGET, kind="aggregate")
        self.assertIn("待处理对账差异", str(ctx.exception))
        self.assertEqual(self.row(TARGET)["kind"], "subnet")

    def test_resolved_diff_does_not_block(self) -> None:
        self.add_diff("resolved")
        self.assertEqual(self.update(TARGET, kind="aggregate")["cidr"], TARGET)
        self.assertEqual(self.row(TARGET)["kind"], "aggregate")

    def test_reject_when_pending_ticket(self) -> None:
        self.add_ticket("pending")
        with self.assertRaises(ValueError) as ctx:
            self.update(TARGET, kind="aggregate")
        self.assertIn("待审批工单", str(ctx.exception))
        self.assertEqual(self.row(TARGET)["kind"], "subnet")

    def test_approved_ticket_does_not_block(self) -> None:
        self.add_ticket("approved")
        self.assertEqual(self.update(TARGET, kind="aggregate")["cidr"], TARGET)

    def test_guard_is_plane_scoped(self) -> None:
        other = "vrf-kind-other"
        extended.create_vrf(self.conn, {"name": other, "tenant": "回归", "description": ""})
        prefix_admin.create_prefix(self.conn, {
            "cidr": TARGET, "name": "同名前缀", "kind": "root",
            "parent_cidr": None, "vrf": other,
        }, other)
        # 另一平面同 CIDR 上挂 IP，不应影响本平面转换
        self.add_ip(TARGET, other)
        self.assertEqual(self.update(TARGET, kind="aggregate")["cidr"], TARGET)
        self.assertEqual(self.row(TARGET)["kind"], "aggregate")

    # ------------------------------------------------------------ 护栏：aggregate → subnet

    def test_aggregate_to_subnet_rejected_with_children(self) -> None:
        self.update(TARGET, kind="aggregate")
        with self.assertRaises(ValueError) as ctx:
            self.update(TARGET, kind="subnet")
        self.assertIn("重复计数", str(ctx.exception))
        self.assertEqual(self.row(TARGET)["kind"], "aggregate")

    def test_aggregate_to_subnet_succeeds_without_children(self) -> None:
        self.assertEqual(self.update(EMPTY_AGG, kind="subnet")["cidr"], EMPTY_AGG)
        self.assertEqual(self.row(EMPTY_AGG)["kind"], "subnet")

    def test_root_conversion_rejected(self) -> None:
        with self.assertRaises(ValueError) as ctx:
            self.update("10.0.0.0/8", kind="aggregate")
        self.assertIn("根空间层级不可转换", str(ctx.exception))
        self.assertEqual(self.row("10.0.0.0/8")["kind"], "root")

    # ------------------------------------------------------------ 既有规则不破

    def test_split_subnet_edit_still_allowed(self) -> None:
        """subnet → subnet 嵌套豁免不能被护栏误伤。"""
        pf = prefix_admin.preflight(self.conn, CHILDREN[0], current=CHILDREN[0],
                                    parent=TARGET, kind="subnet", vrf=PLANE)
        self.assertTrue(pf["can_apply"], pf["issues"])
        res = self.update(CHILDREN[0], name="新划分子网 1（改名）")
        self.assertEqual(res["cidr"], CHILDREN[0])
        self.assertEqual(self.row(CHILDREN[0])["parent_cidr"], TARGET)


class KindConversionBackendContractTest(unittest.TestCase):
    """后端源码契约：写入链确实贯通 kind，且护栏集中在 _kind_guard。"""

    @classmethod
    def setUpClass(cls) -> None:
        cls.app = (ROOT / "backend" / "app.py").read_text(encoding="utf-8")
        cls.admin = (ROOT / "backend" / "prefix_admin.py").read_text(encoding="utf-8")

    def test_update_model_accepts_kind(self) -> None:
        self.assertIn("kind: Literal[\"root\", \"aggregate\", \"subnet\"] | None = None", self.app)

    def test_kind_label_added_for_audit(self) -> None:
        self.assertIn('"kind": "层级"', self.admin)
        self.assertIn('KIND_LABELS = {"root": "根空间", "aggregate": "汇聚前缀", "subnet": "可分配子网"}', self.admin)

    def test_guard_exists_and_is_called(self) -> None:
        self.assertIn("def _kind_guard(", self.admin)
        self.assertIn("guard = _kind_guard(conn, cidr, row[\"kind\"], new_kind, src)", self.admin)

    def test_validate_and_sql_use_new_kind(self) -> None:
        self.assertIn("_validate(conn, new_cidr, cidr, parent, new_kind, src, dst)", self.admin)
        self.assertIn("SET cidr=?,parent_cidr=?,name=?,site=?,vlan=?,kind=?,description=?,updated_at=?", self.admin)
        self.assertNotIn("_validate(conn, new_cidr, cidr, parent, row[\"kind\"], src, dst)", self.admin)

    def test_guard_rules_present(self) -> None:
        for phrase in ("根空间层级不可转换", "已登记地址挂在该前缀下", "待处理对账差异",
                       "待审批工单", "容量重复计数"):
            self.assertIn(phrase, self.admin)


class KindConversionFrontendContractTest(unittest.TestCase):
    """前端源码契约：预检、提交与编辑态下拉都跟随 form.kind。"""

    @classmethod
    def setUpClass(cls) -> None:
        cls.src = (ROOT / "frontend" / "src" / "views" / "PrefixEditor.tsx").read_text(encoding="utf-8")

    def test_preflight_follows_form_kind(self) -> None:
        self.assertIn("kind: form.kind", self.src)
        self.assertNotIn("isEdit ? target?.kind : form.kind", self.src)

    def test_edit_payload_sends_kind(self) -> None:
        self.assertIn("payload.kind = form.kind", self.src)

    def test_edit_dropdown_only_two_options(self) -> None:
        self.assertIn("target?.kind === 'root' ? (", self.src)
        self.assertIn('<option value="subnet">可分配子网（登记 IP 的叶子层）</option>', self.src)
        self.assertIn("根空间是顶级地址空间入口，层级不可转换。", self.src)
        start = self.src.index('<select value={form.kind}')
        block = self.src[start:start + 700]
        self.assertIn('<option value="subnet">', block)
        self.assertIn('<option value="aggregate">', block)
        self.assertNotIn('<option value="root">', block)

    def test_conversion_help_present(self) -> None:
        self.assertIn("转为汇聚前缀后本段不再登记 IP", self.src)
        self.assertIn("转为可分配子网后本段重新按自身网段计算容量", self.src)
