"""「子网划分」写入的 subnet → subnet 嵌套前缀可二次编辑的回归测试。

背景
----
extended.commit_subnets() 允许对任意前缀（含 kind='subnet' 的可分配子网）等分
划入子网，写入的子节点 parent_cidr 指向一个 subnet，于是库里会出现
subnet → subnet 的嵌套关系。历史上 prefix_admin._validate() 无条件拒绝
「父前缀是 subnet」，导致这类节点连改名称 / 站点 / VLAN / 备注都无法保存：
前端预检 can_apply=false 禁用保存按钮，写操作直接抛 ValueError。

修复
----
编辑既有节点且父子关系未变时豁免该条规则；新建、或编辑时主动把父前缀
改成另一个 subnet，仍按原规则拒绝，保持「可分配子网是地址分配叶子」的约束。

只用标准库 unittest，每个用例独立临时数据库；写操作全部落在临时库，
真实 ipam.db 不受影响。运行：.venv/bin/python -m unittest discover -s tests
"""
from __future__ import annotations

import os
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from backend import db, extended, prefix_admin

REAL_DB_PATH = db.DB_PATH
ROOT = Path(__file__).resolve().parent.parent
PLANE = "vrf-subnet"
CHILDREN = ("10.255.0.0/24", "10.255.1.0/24", "10.255.2.0/24", "10.255.3.0/24")


class SubnetSplitEditTest(unittest.TestCase):
    """后端行为：复刻真实库现场，验证「能编辑」与「原规则不破」两条线。"""

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        db.DB_PATH = Path(self.tmp.name) / "ipam.db"
        db.set_current_vrf("default")
        # 固定演示种子，不依赖外部 IPAM_DEMO_SEED 环境变量
        with mock.patch.dict(os.environ, {"IPAM_DEMO_SEED": "1"}):
            db.init_db()
        self.conn = db.connect()
        self.conn.row_factory = sqlite3.Row
        self.build_fixture()

    def tearDown(self) -> None:
        self.conn.close()
        db.set_current_vrf("default")
        db.DB_PATH = REAL_DB_PATH
        self.tmp.cleanup()

    def build_fixture(self) -> None:
        """在独立 vrf-subnet 平面复刻真实库：root → subnet 父 → 4 个 /24 子网。"""
        extended.create_vrf(self.conn, {"name": PLANE, "tenant": "回归", "description": ""})
        prefix_admin.create_prefix(self.conn, {
            "cidr": "10.0.0.0/8", "name": "私有地址段", "kind": "root",
            "parent_cidr": None, "vrf": PLANE,
        }, PLANE)
        prefix_admin.create_prefix(self.conn, {
            "cidr": "10.255.0.0/16", "name": "北京办公网", "kind": "subnet",
            "parent_cidr": "10.0.0.0/8", "vrf": PLANE,
        }, PLANE)
        extended.commit_subnets(self.conn, {
            "parent": "10.255.0.0/16", "cidrs": list(CHILDREN), "vrf": PLANE,
        })

    def row(self, cidr: str) -> dict:
        r = self.conn.execute(
            "SELECT * FROM prefixes WHERE vrf=? AND cidr=?", (PLANE, cidr)).fetchone()
        self.assertIsNotNone(r, f"{cidr} 应存在于 {PLANE} 平面")
        return dict(r)

    # ------------------------------------------------------------ 前提复现

    def test_split_writes_subnet_under_subnet_parent(self) -> None:
        """前提：commit_subnets 允许 subnet 父，写入的子节点确实指向 subnet。"""
        self.assertEqual(self.row("10.255.0.0/16")["kind"], "subnet")
        for cidr in CHILDREN:
            child = self.row(cidr)
            self.assertEqual(child["kind"], "subnet")
            self.assertEqual(child["parent_cidr"], "10.255.0.0/16")

    # ------------------------------------------------------------ 主修复

    def test_preflight_edit_of_split_subnet_is_allowed(self) -> None:
        """打开编辑弹窗的预检必须放行，否则保存按钮会被禁用。"""
        pf = prefix_admin.preflight(self.conn, "10.255.1.0/24",
                                    current="10.255.1.0/24",
                                    parent="10.255.0.0/16", kind="subnet", vrf=PLANE)
        self.assertTrue(pf["can_apply"], pf)
        self.assertEqual(pf["issues"], [])
        self.assertEqual(pf["conflicts"], [])

    def test_update_name_of_split_subnet(self) -> None:
        """只改名称：能保存，父前缀 / 层级 / CIDR / 其它字段全部不变。"""
        before = self.row("10.255.1.0/24")
        res = prefix_admin.update_prefix(self.conn, "10.255.1.0/24",
                                         {"name": "北京办公网-研发"}, vrf=PLANE)
        self.assertEqual(res["previous_cidr"], "10.255.1.0/24")
        self.assertEqual(res["cidr"], "10.255.1.0/24")
        self.assertEqual(res["changes"], ["名称：新划分子网 2 → 北京办公网-研发"])
        after = self.row("10.255.1.0/24")
        self.assertEqual(after["name"], "北京办公网-研发")
        self.assertEqual(after["parent_cidr"], "10.255.0.0/16")
        self.assertEqual(after["kind"], "subnet")
        for key in ("cidr", "site", "vlan", "description"):
            self.assertEqual(after[key], before[key], f"{key} 不应被改动")

    def test_update_site_vlan_description_of_split_subnet(self) -> None:
        """改站点 / VLAN / 备注也可保存，且父子关系保持。"""
        res = prefix_admin.update_prefix(
            self.conn, "10.255.1.0/24",
            {"site": "北京", "vlan": 210, "description": "二次修改验证"}, vrf=PLANE)
        self.assertEqual(len(res["changes"]), 3)
        after = self.row("10.255.1.0/24")
        self.assertEqual((after["site"], after["vlan"], after["description"]),
                         ("北京", 210, "二次修改验证"))
        self.assertEqual(after["parent_cidr"], "10.255.0.0/16")

    def test_update_cidr_within_parent_is_allowed(self) -> None:
        """改 CIDR 但仍落在父网段内、父子关系不变，也应放行。"""
        res = prefix_admin.update_prefix(self.conn, "10.255.1.0/24",
                                         {"cidr": "10.255.1.0/25"}, vrf=PLANE)
        self.assertEqual(res["cidr"], "10.255.1.0/25")
        self.assertEqual(self.row("10.255.1.0/25")["parent_cidr"], "10.255.0.0/16")
        self.assertIsNone(self.conn.execute(
            "SELECT 1 FROM prefixes WHERE vrf=? AND cidr=?",
            (PLANE, "10.255.1.0/24")).fetchone())

    # ------------------------------------------------------------ 原规则不破

    def test_change_parent_to_another_subnet_still_rejected(self) -> None:
        """主动把父前缀改成另一个 subnet（包含关系成立）仍按原规则拒绝。

        10.128.0.0/9 覆盖 10.128–10.255，包含 10.255.1.0/24；手工造一个 subnet 父，
        保证「不被包含」不会先命中，从而精确覆盖豁免条件本身。
        """
        self.conn.execute(
            "INSERT INTO prefixes(vrf,cidr,parent_cidr,name,kind,updated_at) "
            "VALUES(?,?,?,?,?,?)",
            (PLANE, "10.128.0.0/9", "10.0.0.0/8", "大子网", "subnet", db.now()))
        self.conn.commit()
        with self.assertRaisesRegex(ValueError, "父前缀不能是可分配子网"):
            prefix_admin.update_prefix(self.conn, "10.255.1.0/24",
                                       {"parent_cidr": "10.128.0.0/9"}, vrf=PLANE)

    def test_create_with_subnet_parent_still_rejected(self) -> None:
        """新建时把可分配子网当父前缀仍被拒。"""
        with self.assertRaisesRegex(ValueError, "父前缀不能是可分配子网"):
            prefix_admin.create_prefix(self.conn, {
                "cidr": "10.255.9.0/24", "name": "测试", "kind": "subnet",
                "parent_cidr": "10.255.0.0/16", "vrf": PLANE,
            }, PLANE)

    def test_normal_subnet_edit_still_allowed(self) -> None:
        """对照：父为 root 的普通 subnet 编辑仍正常，修复没有误伤。"""
        pf = prefix_admin.preflight(self.conn, "10.255.0.0/16",
                                    current="10.255.0.0/16",
                                    parent="10.0.0.0/8", kind="subnet", vrf=PLANE)
        self.assertTrue(pf["can_apply"], pf)
        res = prefix_admin.update_prefix(self.conn, "10.255.0.0/16",
                                         {"name": "北京办公网改名"}, vrf=PLANE)
        self.assertEqual(res["cidr"], "10.255.0.0/16")

    def test_cidr_outside_parent_reports_precise_issue(self) -> None:
        """改 CIDR 越出父网段时给出「不被包含」，不再被 subnet 分支掩盖。"""
        with self.assertRaisesRegex(ValueError, "不被父前缀"):
            prefix_admin.update_prefix(self.conn, "10.255.1.0/24",
                                       {"cidr": "10.99.1.0/24"}, vrf=PLANE)

    def test_exemption_is_plane_scoped(self) -> None:
        """豁免按 (vrf, cidr) 判定：另一平面的同名节点不会被误放行。"""
        other = "vrf-subnet-other"
        extended.create_vrf(self.conn, {"name": other, "tenant": "回归", "description": ""})
        prefix_admin.create_prefix(self.conn, {
            "cidr": "10.0.0.0/8", "name": "私有地址段", "kind": "root",
            "parent_cidr": None, "vrf": other,
        }, other)
        prefix_admin.create_prefix(self.conn, {
            "cidr": "10.255.0.0/16", "name": "北京办公网", "kind": "subnet",
            "parent_cidr": "10.0.0.0/8", "vrf": other,
        }, other)
        # other 平面里 10.255.1.0/24 并不存在，不应被 PLANE 平面的既有关系误判为可编辑
        self.assertIsNone(self.conn.execute(
            "SELECT 1 FROM prefixes WHERE vrf=? AND cidr=?",
            (other, "10.255.1.0/24")).fetchone())
        pf = prefix_admin.preflight(self.conn, "10.255.1.0/24",
                                    current="10.255.1.0/24",
                                    parent="10.255.0.0/16", kind="subnet", vrf=other)
        self.assertFalse(pf["can_apply"], pf)
        self.assertIn("父前缀不能是可分配子网", pf["issues"])


class SubnetSplitEditFrontendContractTest(unittest.TestCase):
    """源码级契约：前端下拉与后端豁免必须同时存在，避免任一侧单独回退。"""

    @classmethod
    def setUpClass(cls) -> None:
        cls.view = (ROOT / "frontend/src/views/PrefixEditor.tsx").read_text(encoding="utf-8")
        cls.admin = (ROOT / "backend/prefix_admin.py").read_text(encoding="utf-8")

    def test_parent_options_keeps_current_subnet_parent(self) -> None:
        """编辑态下拉必须保留当前 subnet 父前缀，否则受控 select 值会与选项错位。"""
        self.assertIn(
            "p.kind === 'subnet' && !(target && p.cidr === target.parent_cidr)", self.view)
        self.assertNotIn(
            "if (p.kind === 'subnet' || p.cidr === target?.cidr) return false", self.view)

    def test_preflight_forwards_current_parent_cidr(self) -> None:
        """预检必须把当前父前缀与 current 一起传给后端，豁免才有判据。"""
        self.assertIn("parent: form.parent_cidr || undefined", self.view)
        self.assertIn("current: isEdit ? target?.cidr : undefined", self.view)

    def test_backend_exemption_helper_exists(self) -> None:
        self.assertIn("def _existing_parent_cidr(conn, cidr: str | None, vrf: str)", self.admin)
        self.assertIn("and parent != _existing_parent_cidr(conn, current, src)", self.admin)

    def test_backend_subnet_rule_not_unconditional(self) -> None:
        """旧的「无条件拒绝」elif 必须已移除。"""
        self.assertNotIn('elif prow["kind"] == "subnet":', self.admin)
        self.assertIn('elif (prow["kind"] == "subnet"', self.admin)

    def test_backend_contains_still_checked_for_subnet_parent(self) -> None:
        """subnet 父前缀下仍会检查「指向自身 / 不被包含」，不被分支掩盖。"""
        block = self.admin[self.admin.index("if parent:"):
                           self.admin.index('elif kind != "root":')]
        self.assertIn("父前缀不能指向自身", block)
        self.assertIn("不被父前缀", block)
