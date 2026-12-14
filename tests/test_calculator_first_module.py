"""网络计算器第一个模块「私有地址类别」的契约回归。

用户要求：先写本页面第一个模块，给出 A 类私有子网 / B 类私有子网 /
C 类私有子网三个选项，**纯文字提示**。

因此该模块此刻应当是：一个 Card + 一句提示 + 三行文字选项，
不含任何交互控件、计算逻辑、后端请求与地址库读写。
运行：.venv/bin/python -m unittest discover -s tests
"""
from __future__ import annotations

import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
VIEW = ROOT / "frontend" / "src" / "views" / "NetworkCalculatorView.tsx"
APP = ROOT / "frontend" / "src" / "App.tsx"


class CalculatorFirstModuleTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.src = VIEW.read_text(encoding="utf-8")
        cls.app = APP.read_text(encoding="utf-8")

    def test_single_card_with_title_and_hint(self) -> None:
        self.assertIn('<Card title="私有地址类别" hint="纯文字提示">', self.src)
        self.assertEqual(self.src.count("<Card "), 1)
        self.assertIn("import { Card } from '../components/ui'", self.src)

    def test_pure_text_hint(self) -> None:
        self.assertIn("请选择要计算的私有子网类别：", self.src)
        self.assertIn('className="help"', self.src)

    def test_three_options_in_order(self) -> None:
        options = ["A 类私有子网", "B 类私有子网", "C 类私有子网"]
        pos = [self.src.index(f"<b>{o}</b>") for o in options]
        self.assertEqual(pos, sorted(pos))
        for o in options:
            self.assertEqual(self.src.count(f"<b>{o}</b>"), 1)
        self.assertIn('className="kv"', self.src)
        self.assertGreater(self.src.index('className="kv"'), self.src.index("请选择要计算的私有子网类别："))

    def test_no_interactive_controls(self) -> None:
        for banned in ("<button", "<input", "<select", "<textarea", "onClick",
                       "onChange", "useState", "useMemo", "useEffect", "<Segmented"):
            self.assertNotIn(banned, self.src, f"纯文字提示模块不应包含 {banned}")

    def test_no_computation_or_backend_access(self) -> None:
        for banned in ("api.", "fetch(", "/api/", "csvDownload", "parseCidr",
                       "calcNetwork", "splitSubnets", "ipam.db", "X-IPAM-VRF"):
            self.assertNotIn(banned, self.src, f"第一个模块不应包含 {banned}")
        self.assertIn("不做交互、不做计算、不请求后端", self.src)

    def test_navigation_order_unchanged(self) -> None:
        """本轮只写页面第一个模块，不改导航顺序。"""
        self.assertIn(
            "{ key: 'spaces', label: '地址空间树', icon: 'layers', group: '地址管理' },\n"
            "  { key: 'calculator', label: '网络计算器', icon: 'calculator', group: '地址管理' },\n"
            "  { key: 'subnets', label: '子网划分', icon: 'split', group: '地址管理' },",
            self.app)

    def test_view_still_renders_without_props(self) -> None:
        self.assertIn("{view === 'calculator' && <NetworkCalculatorView />}", self.app)


if __name__ == "__main__":
    unittest.main()
