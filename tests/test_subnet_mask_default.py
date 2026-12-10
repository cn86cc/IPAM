"""子网划分「默认父前缀写死导致目标掩码选不到 /16」的回归测试。

根因：SubnetPlannerView 把默认父前缀写死为历史演示数据 10.1.0.0/16，
真实库里该前缀已不存在；受控 select 视觉回落首项 10.0.0.0/8 而 React state
仍旧，于是 prefixChoices 按 parentLen=16 计算，选项从 /17 开始，/16 不可选，
且「计算划分」实际提交的是看不见的 10.1.0.0/16。

覆盖：
  1. 前端不再写死 CIDR 默认值，改为从 /api/spaces 真实清单推导；
  2. 目标掩码状态钳制，保证 select 的 value 一定落在 options 里；
  3. initialParent（继续划分）不在当前平面时落到自定义输入；
  4. 选项生成公式与后端 domain.subnet_grid 的等分语义一致（后端零改动）。

只用标准库 unittest，不触碰项目根目录的 ipam.db。
运行：.venv/bin/python -m unittest discover -s tests
"""
from __future__ import annotations

import unittest
from pathlib import Path

from backend import domain

ROOT = Path(__file__).resolve().parents[1]
PLANNER = ROOT / "frontend" / "src" / "views" / "SubnetPlannerView.tsx"
DOMAIN = ROOT / "backend" / "domain.py"


def text(path: Path) -> str:
    return path.read_text(encoding="utf-8")


class PlannerDefaultContractTest(unittest.TestCase):
    """父前缀默认值必须来自当前地址平面的真实前缀清单。"""

    @classmethod
    def setUpClass(cls) -> None:
        cls.src = text(PLANNER)

    def test_no_hardcoded_parent_cidr(self) -> None:
        self.assertNotIn("10.1.0.0/16", self.src)
        self.assertNotIn("10.0.0.0/8", self.src)

    def test_parent_choice_starts_empty_until_data_arrives(self) -> None:
        self.assertIn("useState(initialParent ?? '')", self.src)

    def test_fallback_prefers_root_prefix_from_real_list(self) -> None:
        self.assertIn("prefixes.find(p => !p.parent_cidr) ?? prefixes[0]", self.src)
        self.assertIn("if (!prefixes.length || parentChoice === CUSTOM) return", self.src)
        self.assertIn("if (parentChoice && prefixes.some(p => p.cidr === parentChoice)) return", self.src)

    def test_fallback_derives_new_prefix_from_chosen_parent(self) -> None:
        self.assertIn("const len = Number(fallback.split('/')[1] ?? NaN)", self.src)
        self.assertIn("setNewPrefix(Math.min(32, len + 8))", self.src)

    def test_initial_parent_out_of_plane_falls_back_to_custom(self) -> None:
        self.assertIn("const inTree = prefixes.some(p => p.cidr === initialParent)", self.src)
        self.assertIn("if (initialParent && !inTree)", self.src)
        self.assertIn("setParentChoice(CUSTOM)", self.src)
        self.assertIn("setCustomParent(initialParent)", self.src)

    def test_mask_choices_start_at_parent_len_plus_one(self) -> None:
        self.assertIn("Array.from({ length: 32 - parentLen }, (_, i) => parentLen + i + 1)", self.src)
        self.assertIn("const validParentLen = Number.isInteger(parentLen) && parentLen >= 0 && parentLen < 32", self.src)

    def test_new_prefix_is_clamped_into_valid_choices(self) -> None:
        self.assertIn("if (newPrefix <= parentLen || newPrefix > 32) setNewPrefix(Math.min(32, parentLen + 8))", self.src)
        self.assertIn("[parent, parentLen, validParentLen, newPrefix]", self.src)

    def test_auto_plan_waits_for_valid_parent(self) -> None:
        self.assertIn("const parentReady = validParentLen && !!parent", self.src)
        self.assertIn("useEffect(() => { if (parentReady) void runPlan() }, [vrf, parentReady])", self.src)

    def test_manual_parent_choice_still_resets_mask(self) -> None:
        self.assertIn("function chooseParent(v: string)", self.src)
        self.assertIn("if (Number.isInteger(len) && len >= 0 && len < 32) setNewPrefix(Math.min(32, len + 8))", self.src)


class BackendGridContractTest(unittest.TestCase):
    """后端零改动：等分语义本来就正确，前端选项公式必须与之对齐。"""

    def test_grid_rejects_mask_not_finer_than_parent(self) -> None:
        for cidr, bad in (("10.0.0.0/8", 8), ("10.0.0.0/8", 7),
                          ("10.255.0.0/16", 16), ("192.168.1.0/24", 23)):
            with self.subTest(cidr=cidr, bad=bad):
                with self.assertRaisesRegex(ValueError, "目标掩码必须大于父前缀且不超过 /32"):
                    domain.subnet_grid(cidr, bad)

    def test_grid_rejects_mask_over_32(self) -> None:
        with self.assertRaises(ValueError):
            domain.subnet_grid("10.0.0.0/8", 33)

    def test_grid_accepts_8_to_16_as_reported_by_user(self) -> None:
        base, size, total = domain.subnet_grid("10.0.0.0/8", 16)
        self.assertEqual((base, size, total), (int(domain.net("10.0.0.0/8").network_address), 65536, 256))
        self.assertEqual(domain.subnets_of("10.0.0.0/8", 16, 0, 2),
                         ["10.0.0.0/16", "10.1.0.0/16"])

    def test_option_formula_matches_backend_for_every_parent_len(self) -> None:
        """前端 prefixChoices 与后端 subnet_grid 的 (子网数 / 每段地址数) 逐一对齐。"""
        # 用 0.0.0.0/n 保证包括 /0 在内的每个 n 都是合法网络号
        cidr = "0.0.0.0/{}"
        for parent_len in range(0, 32):
            choices = list(range(parent_len + 1, 33))
            self.assertEqual(choices[0], parent_len + 1)
            self.assertEqual(choices[-1], 32)
            self.assertEqual(len(choices), 32 - parent_len)
            for n in (choices[0], choices[len(choices) // 2], choices[-1]):
                _, size, total = domain.subnet_grid(cidr.format(parent_len), n)
                self.assertEqual(total, 2 ** (n - parent_len))
                self.assertEqual(size, 2 ** (32 - n))
                self.assertEqual(total * size, 2 ** (32 - parent_len))

    def test_backend_source_still_enforces_constraint(self) -> None:
        self.assertIn("if new_prefix <= parent.prefixlen or new_prefix > 32", text(DOMAIN))
