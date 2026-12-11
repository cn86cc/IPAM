"""地址空间树「父前缀必须挂到最近上层容器」护栏回归测试。

背景
----
正式环境曾出现 `10.254.32.0/20 深圳办公室` 地址上完全落在 `10.254.0.0/16` 内，
`parent_cidr` 却挂在根空间 `10.0.0.0/8` 下：树结构（parent_cidr 链）与 db 层按
CIDR 包含计算的容量 / 子网数口径分家。原先只有「有人去编辑那个上层容器」时才会以含糊的
「与平面内已有前缀重叠」报错，误挂的新建与编辑自身都静默通过。

本护栏在共用的 `_validate()` 里新增「最近上层容器」判定，让新建、编辑、实时预检三处
统一阻断并直接点名应挂的父前缀。豁免 root、父前缀为 subnet 的嵌套（子网划分产生）、
平面内无更大容器（根下空白区新建平级容器）、其它 VRF 平面。

写操作全部落在临时库，真实 ipam.db 不受影响。
运行：.venv/bin/python -m unittest discover -s tests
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
PLANE = "vrf-parent"
OTHER = "vrf-parent-other"
ROOT_CIDR = "10.0.0.0/8"
BIG = "10.254.0.0/16"           # 成都 / 上海 / 深圳的共同上层容器
CHENGDU = "10.254.0.0/20"
SHENZHEN = "10.254.32.0/20"     # 位于 BIG 内、且自身也是容器
MESSAGE = "父前缀应挂到最近的上层容器"


class ParentGuardTest(unittest.TestCase):
    """后端行为：真实临时库 + 直接调 preflight / create_prefix / update_prefix。"""

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        db.DB_PATH = Path(self.tmp.name) / "ipam.db"
        db.set_current_vrf("default")
        with mock.patch.dict(os.environ, {"IPAM_DEMO_SEED": "1"}):
            db.init_db()
        self.conn = db.connect()
        self.conn.row_factory = sqlite3.Row
        for plane in (PLANE, OTHER):
            extended.create_vrf(self.conn, {"name": plane, "tenant": "父前缀回归", "description": ""})
        self.create(ROOT_CIDR, "root", None, "企业内网根空间")
        self.create(BIG, "aggregate", ROOT_CIDR, "分支办公室")
        self.create(CHENGDU, "aggregate", BIG, "成都办公室")
        self.create(SHENZHEN, "aggregate", BIG, "深圳办公室")
        extended.commit_subnets(self.conn, {
            "parent": CHENGDU, "cidrs": ["10.254.1.0/24"], "vrf": PLANE,
        })
        # 子网划分产生的 subnet → subnet 嵌套：新护栏必须豁免
        extended.commit_subnets(self.conn, {
            "parent": "10.254.1.0/24", "cidrs": ["10.254.1.0/25"], "vrf": PLANE,
        })
        # 另一个平面只有根空间，用于验证 VRF 隔离
        self.create(ROOT_CIDR, "root", None, "另一平面根空间", plane=OTHER)

    def tearDown(self) -> None:
        self.conn.close()
        db.set_current_vrf("default")
        db.DB_PATH = REAL_DB_PATH
        self.tmp.cleanup()

    def create(self, cidr: str, kind: str, parent: str | None, name: str,
               plane: str = PLANE):
        return prefix_admin.create_prefix(self.conn, {
            "cidr": cidr, "name": name, "kind": kind,
            "parent_cidr": parent, "vrf": plane,
        }, plane)

    def insert_raw(self, cidr: str, kind: str, parent: str | None,
                   plane: str = PLANE) -> None:
        """绕过 create_prefix 直接插入错挂数据，复刻正式环境现场。"""
        self.conn.execute(
            "INSERT INTO prefixes (vrf,cidr,parent_cidr,name,kind,site,updated_at) "
            "VALUES (?,?,?,?,?,?,?)",
            (plane, cidr, parent, "手工错挂", kind, "全局", db.now()))
        self.conn.commit()

    def row(self, cidr: str, plane: str = PLANE):
        r = self.conn.execute("SELECT * FROM prefixes WHERE vrf=? AND cidr=?",
                              (plane, cidr)).fetchone()
        return dict(r) if r else None

    def pf(self, cidr: str, current=None, parent=None, kind="aggregate", vrf=PLANE):
        return prefix_admin.preflight(self.conn, cidr, current=current,
                                      parent=parent, kind=kind, vrf=vrf)

    # --- 误挂必须被阻断并点名正确父前缀 ---
    def test_preflight_create_misparented_is_blocked(self) -> None:
        r = self.pf("10.254.48.0/20", parent=ROOT_CIDR)
        self.assertFalse(r["valid"])
        self.assertFalse(r["can_apply"])
        self.assertTrue(any(MESSAGE in x and BIG in x and ROOT_CIDR in x
                            for x in r["issues"]), r["issues"])

    def test_create_prefix_misparented_raises_and_writes_nothing(self) -> None:
        with self.assertRaises(ValueError) as ctx:
            self.create("10.254.48.0/20", "aggregate", ROOT_CIDR, "误挂网段")
        self.assertIn(MESSAGE, str(ctx.exception))
        self.assertIn(BIG, str(ctx.exception))
        self.assertIsNone(self.row("10.254.48.0/20"))

    def test_preflight_edit_misparented_prefix_is_blocked(self) -> None:
        self.insert_raw("10.254.48.0/20", "aggregate", ROOT_CIDR)
        r = self.pf("10.254.48.0/20", current="10.254.48.0/20", parent=ROOT_CIDR)
        self.assertFalse(r["valid"])
        self.assertTrue(any(MESSAGE in x and BIG in x for x in r["issues"]), r["issues"])

    def test_update_prefix_misparented_is_blocked_even_for_name_only(self) -> None:
        self.insert_raw("10.254.48.0/20", "aggregate", ROOT_CIDR)
        with self.assertRaises(ValueError) as ctx:
            prefix_admin.update_prefix(self.conn, "10.254.48.0/20",
                                       {"name": "仅改名称"}, PLANE)
        self.assertIn(MESSAGE, str(ctx.exception))
        self.assertEqual(self.row("10.254.48.0/20")["name"], "手工错挂")
        self.assertEqual(self.row("10.254.48.0/20")["parent_cidr"], ROOT_CIDR)

    def test_preflight_too_coarse_parent_is_blocked(self) -> None:
        # 挂得「不够具体」同样是父级错误：/24 应挂 SHENZHEN 而不是 BIG
        r = self.pf("10.254.32.0/24", parent=BIG, kind="subnet")
        self.assertFalse(r["valid"])
        self.assertTrue(any(MESSAGE in x and SHENZHEN in x for x in r["issues"]), r["issues"])
        self.assertTrue(self.pf("10.254.32.0/24", parent=SHENZHEN, kind="subnet")["valid"])

    def test_create_prefix_correct_parent_allowed(self) -> None:
        self.create("10.254.48.0/20", "aggregate", BIG, "正确挂载")
        self.assertEqual(self.row("10.254.48.0/20")["parent_cidr"], BIG)

    # --- 合法场景必须放行 ---
    def test_existing_correct_tree_all_pass_preflight(self) -> None:
        for cidr, parent, kind in (
            (ROOT_CIDR, None, "root"),
            (BIG, ROOT_CIDR, "aggregate"),
            (CHENGDU, BIG, "aggregate"),
            (SHENZHEN, BIG, "aggregate"),
            ("10.254.1.0/24", CHENGDU, "subnet"),
            ("10.254.1.0/25", "10.254.1.0/24", "subnet"),
        ):
            with self.subTest(cidr=cidr):
                r = self.pf(cidr, current=cidr, parent=parent, kind=kind)
                self.assertTrue(r["valid"], f"{cidr}: {r['issues']}")

    def test_subnet_to_subnet_nesting_is_exempt(self) -> None:
        # 父前缀是 subnet，最近的容器是 CHENGDU，但嵌套由「子网划分」写入，属合法结构
        r = self.pf("10.254.1.0/25", current="10.254.1.0/25",
                    parent="10.254.1.0/24", kind="subnet")
        self.assertTrue(r["valid"], r["issues"])
        prefix_admin.update_prefix(self.conn, "10.254.1.0/25", {"name": "改名成功"}, PLANE)
        self.assertEqual(self.row("10.254.1.0/25")["name"], "改名成功")

    def test_commit_subnets_path_still_works(self) -> None:
        # 子网划分不走 _validate，护栏不影响既有入口
        extended.commit_subnets(self.conn, {
            "parent": SHENZHEN, "cidrs": ["10.254.33.0/24"], "vrf": PLANE,
        })
        self.assertEqual(self.row("10.254.33.0/24")["parent_cidr"], SHENZHEN)

    def test_root_kind_is_exempt(self) -> None:
        r = self.pf("172.16.0.0/12", parent=None, kind="root")
        self.assertTrue(r["valid"], r["issues"])
        self.create("172.16.0.0/12", "root", None, "新顶级空间")

    def test_parallel_container_in_free_space_allowed(self) -> None:
        # 根下空白区没有更具体的容器，挂到根空间是正常结构
        r = self.pf("10.99.0.0/16", parent=ROOT_CIDR)
        self.assertTrue(r["valid"], r["issues"])
        self.create("10.99.0.0/16", "aggregate", ROOT_CIDR, "平级容器")

    def test_vrf_isolation(self) -> None:
        # OTHER 平面没有 BIG 容器，同 CIDR 挂到根空间应当放行
        r = self.pf("10.254.48.0/20", parent=ROOT_CIDR, vrf=OTHER)
        self.assertTrue(r["valid"], r["issues"])
        self.create("10.254.48.0/20", "aggregate", ROOT_CIDR, "另一平面", plane=OTHER)
        self.assertEqual(self.row("10.254.48.0/20", OTHER)["parent_cidr"], ROOT_CIDR)
        # PLANE 里同样的请求仍被阻断
        self.assertFalse(self.pf("10.254.48.0/20", parent=ROOT_CIDR, vrf=PLANE)["valid"])

    def test_nearest_container_picks_most_specific_and_respects_exclusion(self) -> None:
        self.assertEqual(prefix_admin._nearest_container(self.conn, "10.254.32.0/24", PLANE, set()),
                         SHENZHEN)
        # 编辑 SHENZHEN 自身时，它及后代被排除，最近上层容器回落到 BIG
        excluded = {SHENZHEN} | set(prefix_admin._descendants(self.conn, SHENZHEN, PLANE))
        self.assertEqual(prefix_admin._nearest_container(self.conn, SHENZHEN, PLANE, excluded), BIG)


class ParentGuardContractTest(unittest.TestCase):
    """源码契约：护栏落在共用规则引擎，且前端把 issue 渲染成红色并禁用保存。"""

    def setUp(self) -> None:
        self.backend = (ROOT / "backend" / "prefix_admin.py").read_text(encoding="utf-8")
        self.frontend = (ROOT / "frontend" / "src" / "views" / "PrefixEditor.tsx").read_text(encoding="utf-8")

    def test_rule_lives_in_shared_validate(self) -> None:
        self.assertIn("def _nearest_container", self.backend)
        self.assertIn("def _validate", self.backend)
        self.assertIn(MESSAGE, self.backend)
        self.assertIn('prow["kind"] != "subnet" and kind != "root"', self.backend)
        self.assertIn("nearest != parent", self.backend)

    def test_three_write_paths_share_validate(self) -> None:
        for src in ("backend/prefix_admin.py",):
            text = (ROOT / src).read_text(encoding="utf-8")
            self.assertGreaterEqual(text.count("check = _validate("), 3)

    def test_frontend_renders_issues_and_disables_save(self) -> None:
        self.assertIn("pf?.issues.map", self.frontend)
        self.assertIn('className="pf-line bad"', self.frontend)
        self.assertIn("disabled={!canSave}", self.frontend)
        self.assertIn("!pf?.can_apply", self.frontend)
