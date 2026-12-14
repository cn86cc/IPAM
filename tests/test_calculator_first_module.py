"""网络计算器第一个模块「私有地址类别」与页头功能介绍的契约回归。

演进过程
--------
1. 先写第一个模块：A / B / C 类私有子网三个文字选项（纯文字提示）；
2. 红框位置补充各自的地址范围与掩码；
3. 删除绿框内的提示文字（卡片 hint、卡内提示语、页面底部全局统计口径说明），
   并把红框内的页头描述改为「本页面功能介绍」。

当前状态：一张 Card + 三行「选项名 + 地址范围/掩码」纯文字；页头描述为四行功能介绍；
不含任何交互控件、计算逻辑、后端请求与地址库读写。
运行：.venv/bin/python -m unittest discover -s tests
"""
from __future__ import annotations

import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
VIEW = ROOT / "frontend" / "src" / "views" / "NetworkCalculatorView.tsx"
APP = ROOT / "frontend" / "src" / "App.tsx"
CSS = ROOT / "frontend" / "src" / "styles.css"


class CalculatorFirstModuleTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.src = VIEW.read_text(encoding="utf-8")
        cls.app = APP.read_text(encoding="utf-8")
        cls.css = CSS.read_text(encoding="utf-8")

    # ------------------------------------------------------------ 卡片与提示语删除
    def test_single_card_without_hint(self) -> None:
        self.assertIn('<Card title="私有地址类别">', self.src)
        self.assertEqual(self.src.count("<Card "), 1)
        self.assertNotIn('hint="纯文字提示"', self.src)
        self.assertIn("import { Card } from '../components/ui'", self.src)

    def test_hint_texts_removed(self) -> None:
        """绿框内的提示文字全部删除。"""
        self.assertNotIn("请选择要计算的私有子网类别：", self.src)
        self.assertNotIn('className="help"', self.src)
        self.assertNotIn("纯文字提示", self.src)

    def test_global_footnote_hidden_only_on_calculator(self) -> None:
        """页面底部统计口径说明只在计算器页隐藏，其它页面照旧。"""
        self.assertIn("{view !== 'calculator' && (\n                <p className=\"footnote\">", self.app)
        start = self.app.index("{view !== 'calculator' && (")
        block = self.app[start:start + 900]
        self.assertIn("统计口径：当前地址平面", block)
        self.assertIn("容量阈值", block)
        # 条件包裹内只有这一处全局 footnote
        self.assertEqual(block.count('<p className="footnote">'), 1)

    # ------------------------------------------------------------ 页头功能介绍
    def test_feature_introduction_in_page_head(self) -> None:
        desc = "核心功能\n子网划分与掩码计算：根据给定的 IP 地址和掩码位（CIDR 前缀），自动计算网络地址、广播地址、可用主机地址范围及最大主机数。\nIP 地址换算：支持 IP 地址在十进制、二进制、十六进制等不同进制间的相互转换，以及点分十进制格式与位格式的转换。\n网络参数识别：自动判断 IP 地址类别（A/B/C 类），显示子网位、主机位数量及通配符掩码等关键参数。"
        for line in desc.split("\n"):
            self.assertIn(line, self.app)
        self.assertIn("calculator: { title: '网络计算器', desc: '核心功能\\n'", self.app)
        self.assertNotIn("预留页面，暂未放置内容", self.app)
        self.assertIn(".page-head p{color:var(--text-2);font-size:12px;margin-top:4px;white-space:pre-line}", self.css)

    # ------------------------------------------------------------ 三个文字选项
    def test_three_options_in_order(self) -> None:
        options = ["A 类私有子网", "B 类私有子网", "C 类私有子网"]
        pos = [self.src.index(f"<b>{o}</b>") for o in options]
        self.assertEqual(pos, sorted(pos))
        for o in options:
            self.assertEqual(self.src.count(f"<b>{o}</b>"), 1)
        self.assertIn('className="kv"', self.src)

    def test_address_ranges_and_masks(self) -> None:
        """红框位置补充的三组地址范围与掩码，纯文字、顺序与选项一致。"""
        expected = [
            "10.0.0.0/8，掩码 255.0.0.0",
            "172.16.0.0/12，掩码 255.240.0.0",
            "192.168.0.0/16，掩码 255.255.0.0",
        ]
        for text in expected:
            self.assertIn(f'<small className="calc-range">{text}</small>', self.src)
        pos = [self.src.index(f'<small className="calc-range">{t}</small>') for t in expected]
        self.assertEqual(pos, sorted(pos))
        # 每个选项与其地址范围在同一个网格单元内、范围紧跟在选项名之后
        for label, text in zip(["A 类私有子网", "B 类私有子网", "C 类私有子网"], expected):
            self.assertIn(f'<div className="inline"><b>{label}</b><small className="calc-range">{text}</small></div>', self.src)
        self.assertIn(".calc-range{font-size:11px;color:var(--text-3);white-space:nowrap}", self.css)

    # ------------------------------------------------------------ 只读与无交互
    def test_no_interactive_controls(self) -> None:
        for banned in ("<button", "<input", "<select", "<textarea", "onClick",
                       "onChange", "useState", "useMemo", "useEffect", "<Segmented"):
            self.assertNotIn(banned, self.src, f"纯文字模块不应包含 {banned}")

    def test_no_computation_or_backend_access(self) -> None:
        for banned in ("api.", "fetch(", "/api/", "csvDownload", "parseCidr",
                       "calcNetwork", "splitSubnets", "ipam.db", "X-IPAM-VRF"):
            self.assertNotIn(banned, self.src, f"第一个模块不应包含 {banned}")
        self.assertIn("不做交互、不做计算、不请求后端", self.src)

    def test_navigation_order_unchanged(self) -> None:
        """本轮不改导航顺序。"""
        self.assertIn(
            "{ key: 'spaces', label: '地址空间树', icon: 'layers', group: '地址管理' },\n"
            "  { key: 'calculator', label: '网络计算器', icon: 'calculator', group: '地址管理' },\n"
            "  { key: 'subnets', label: '子网划分', icon: 'split', group: '地址管理' },",
            self.app)

    def test_view_still_renders_without_props(self) -> None:
        self.assertIn("{view === 'calculator' && <NetworkCalculatorView />}", self.app)


if __name__ == "__main__":
    unittest.main()
