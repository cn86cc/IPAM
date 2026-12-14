"""网络计算器页面契约回归：第一个模块「私有地址类别」+ 页头功能介绍 + 离线子网计算器。

演进过程
--------
1. 先写第一个模块：A / B / C 类私有子网三个文字选项（纯文字提示）；
2. 红框位置补充各自的地址范围与掩码；
3. 删除绿框内的提示文字（卡片 hint、卡内提示语、页面底部全局统计口径说明），
   并把红框内的页头描述改为「本页面功能介绍」；
4. 按参考截图新增第二个模块「网络和IP地址计算器」：所有方框（含结果方框）
   均可自由输入，点「计算」用本地纯函数 ./subnetCalc.ts 回填，点「清空」全部置空。

约束（用户 2026-12-14）：本页面为离线计算页面，所有子网信息与其它页面不冲突、不共用；
计算全在浏览器本地完成，不请求后端、不读写地址库、不依赖 VRF 地址平面。
运行：.venv/bin/python -m unittest discover -s tests
"""
from __future__ import annotations

import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
VIEW = ROOT / "frontend" / "src" / "views" / "NetworkCalculatorView.tsx"
CALC = ROOT / "frontend" / "src" / "views" / "subnetCalc.ts"
APP = ROOT / "frontend" / "src" / "App.tsx"
CSS = ROOT / "frontend" / "src" / "styles.css"
AUTH = ROOT / "backend" / "auth.py"


class CalculatorFirstModuleTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.src = VIEW.read_text(encoding="utf-8")
        cls.calc = CALC.read_text(encoding="utf-8")
        cls.app = APP.read_text(encoding="utf-8")
        cls.css = CSS.read_text(encoding="utf-8")
        cls.auth = AUTH.read_text(encoding="utf-8")
        # 第一个模块（纯文字 Card）的源码片段，用于把「无控件」断言限定在该模块内
        start = cls.src.index('<Card title="私有地址类别">')
        cls.first_card = cls.src[start:cls.src.index("</Card>", start)]

    # ------------------------------------------------------------ 卡片与提示语删除
    def test_single_card_without_hint(self) -> None:
        self.assertIn('<Card title="私有地址类别">', self.src)
        self.assertEqual(self.src.count("<Card "), 1)
        self.assertNotIn('hint="纯文字提示"', self.src)
        self.assertIn("import { Card, Icon } from '../components/ui'", self.src)
        self.assertIn('<div className="calc2-card">', self.src)
        self.assertIn('<div className="stack-col">', self.src)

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

    # ------------------------------------------------------------ 第一模块只读与无交互
    def test_no_interactive_controls(self) -> None:
        """纯文字约束只针对第一个模块；第二个模块本身要求所有方框可输入。"""
        for banned in ("<button", "<input", "<select", "<textarea", "onClick",
                       "onChange", "useState", "useMemo", "useEffect", "<Segmented"):
            self.assertNotIn(banned, self.first_card, f"纯文字模块不应包含 {banned}")

    def test_no_computation_or_backend_access(self) -> None:
        """整页均不得请求后端 / 读写地址库；本地纯函数计算是允许的。"""
        for banned in ("api.", "fetch(", "/api/", "csvDownload", "parseCidr",
                       "calcNetwork", "splitSubnets", "ipam.db", "X-IPAM-VRF"):
            self.assertNotIn(banned, self.src, f"离线计算页不应包含 {banned}")
        self.assertIn("不请求后端、不读写地址库", self.src)
        self.assertIn("离线计算页面", self.src)
        # calculator 不进入后端路径规则（离线页，不与其它页面共用地址数据）
        rules = self.auth[self.auth.index("PATH_MODULE_RULES"):]
        rules = rules[:rules.index("}") + 1] if "}" in rules else rules
        self.assertNotIn("calculator", rules)

    def test_navigation_moved_to_workbench(self) -> None:
        """用户要求「整体挪动位置到工作台的概览看板后面」：前端 NAV 与后端 MODULES 同步。"""
        self.assertIn(
            "{ key: 'dashboard', label: '概览看板', icon: 'grid', group: '工作台' },\n"
            "  { key: 'calculator', label: '网络计算器', icon: 'calculator', group: '工作台' },\n"
            "  { key: 'spaces', label: '地址空间树', icon: 'layers', group: '地址管理' },\n"
            "  { key: 'subnets', label: '子网划分', icon: 'split', group: '地址管理' },",
            self.app)
        self.assertIn(
            '{"key": "dashboard", "label": "概览看板", "group": "工作台"},\n'
            '    {"key": "calculator", "label": "网络计算器", "group": "工作台"},\n'
            '    {"key": "spaces", "label": "地址空间树", "group": "地址管理"},',
            self.auth)
        # NAV_GROUPS 分组顺序不变，工作台仍是第一组
        self.assertIn("const NAV_GROUPS = ['工作台', '地址管理'", self.app)

    def test_view_still_renders_without_props(self) -> None:
        self.assertIn("{view === 'calculator' && <NetworkCalculatorView />}", self.app)


class OfflineSubnetCalculatorTest(unittest.TestCase):
    """第二个模块：参考页复刻的「网络和IP地址计算器」，离线、方框全部可输入。"""

    @classmethod
    def setUpClass(cls) -> None:
        cls.src = VIEW.read_text(encoding="utf-8")
        cls.calc = CALC.read_text(encoding="utf-8")
        cls.css = CSS.read_text(encoding="utf-8")

    def test_module_title_and_labels(self) -> None:
        self.assertIn('<span className="calc2-title-text">网络和IP地址计算器</span>', self.src)
        static = ["输入IP", "掩码位"]
        self.assertEqual([self.src.index(f'>{t}</span>') for t in static],
                         sorted(self.src.index(f'>{t}</span>') for t in static))
        rows = ["可用IP", "掩码", "网络", "第一可用", "最后可用", "广播"]
        pos = [self.src.index(f"label: '{t}'") for t in rows]
        self.assertEqual(pos, sorted(pos))
        self.assertEqual(self.src.count("{ key: 'usable', label: '可用IP', count: 1 }"), 1)
        self.assertEqual(self.src.count("count: 4 }"), 5)
        self.assertIn('<button className="calc2-btn primary" onClick={calculate}>计算</button>', self.src)
        self.assertIn('<button className="calc2-btn" onClick={clearAll}>清空</button>', self.src)
        self.assertIn("显示网络，广播，第一次和最后一个给定的网络地址", self.src)
        self.assertIn("CIDR格式（CIDR=无类别域间路由选择）", self.src)

    def test_all_boxes_are_freely_editable_inputs(self) -> None:
        """三个模块的输入与结果方框都受控于 state 且无只读限制。"""
        self.assertEqual(self.src.count('className="calc2-box"'), 3)
        self.assertIn('className="calcm-box"', self.src)
        self.assertIn('className="calcm-box calcm-wide"', self.src)
        self.assertGreaterEqual(self.src.count("onChange={e =>"), 3)
        self.assertNotIn("readOnly", self.src)
        self.assertNotIn("disabled", self.src)
        self.assertNotIn('type="number"', self.src)

    def test_initial_values_match_reference(self) -> None:
        for text in ("usable: '254'", "mask: ['255', '255', '255', '0']",
                     "network: ['10', '0', '0', '0']", "first: ['10', '0', '0', '1']",
                     "last: ['10', '0', '0', '254']", "broadcast: ['10', '0', '0', '255']"):
            self.assertIn(text, self.src)
        self.assertIn("useState<Box4>(['10', '0', '0', '5'])", self.src)
        self.assertIn("useState('24')", self.src)
        self.assertIn("useState<Results>(INITIAL)", self.src)

    def test_local_pure_calculation_core(self) -> None:
        for fn in ("calcSubnet", "parseBox", "parsePrefix", "parseCount",
                   "maskOctets", "prefixCounts", "prefixForHosts"):
            self.assertIn(fn, self.src[:self.src.index("from './subnetCalc'")])
        for banned in ("api.", "fetch(", "/api/", "document.", "window.", "localStorage", "ipam.db"):
            self.assertNotIn(banned, self.calc, f"计算核心不应包含 {banned}")
        self.assertIn(">>> 0", self.calc)
        self.assertIn("prefix === 31", self.calc)
        self.assertIn("prefix === 32", self.calc)
        self.assertIn("RFC 3021", self.calc)
        for fn in ("calcSubnet", "maskNumber", "maskOctets", "prefixCounts", "prefixForHosts", "parseCount"):
            self.assertIn(f"export function {fn}", self.calc)

    def test_calculate_and_clear_behaviour(self) -> None:
        self.assertIn("const octets = nextIp.map(parseBox)", self.src)
        self.assertIn("const p = parsePrefix(nextPrefix)", self.src)
        self.assertIn("calcSubnet(octets as number[], p)", self.src)
        self.assertIn("function applyValues(nextIp: Box4, nextPrefix: string)", self.src)
        self.assertIn("function calculate() { applyValues(ip, prefix) }", self.src)
        self.assertIn("请输入合法的 IPv4 地址（4 段 0–255）与掩码位（0–32）", self.src)
        self.assertIn("setResults(EMPTY)", self.src)
        self.assertIn("setIp(['', '', '', ''])", self.src)

    def test_styles_present(self) -> None:
        for cls in (".calc2-card,.calcm-card{", ".calc2-title,.calcm-title{", ".calc2-title{",
                    ".calc2-inputs,.calcm-inputs{", ".calc2-results,.calcm-results{",
                    ".calc2-line,.calcm-line{", ".calc2-label,.calcm-label{",
                    ".calc2-box,.calcm-box{", ".calc2-btn,.calcm-btn{", ".calc2-btn.primary,.calcm-btn.primary{",
                    ".calc2-notes{", ".calc2-modules{", ".calc2-col{",
                    ".calcm-note{", ".calcm-wide{"):
            self.assertIn(cls, self.css)

    def test_class_option_buttons(self) -> None:
        """标题栏右侧 A/B/C 类三个按钮：内置数据、点击填入并立即回填、选中态、清选中。"""
        self.assertIn("interface PrivateClass { key: string; label: string; ip: Box4; prefix: string }", self.src)
        for decl in (
            "{ key: 'A', label: 'A 类', ip: ['10', '0', '0', '0'], prefix: '8' }",
            "{ key: 'B', label: 'B 类', ip: ['172', '16', '0', '0'], prefix: '12' }",
            "{ key: 'C', label: 'C 类', ip: ['192', '168', '0', '0'], prefix: '16' }",
        ):
            self.assertIn(decl, self.src)
        self.assertIn("const PRIVATE_CLASSES: PrivateClass[] = [", self.src)
        self.assertIn("{PRIVATE_CLASSES.map(c => (", self.src)
        self.assertIn("className={`calc2-opt${selected === c.key ? ' active' : ''}`}", self.src)
        self.assertIn('aria-label={`${c.label}私有子网`}', self.src)
        self.assertIn("onClick={() => chooseClass(c)}", self.src)
        self.assertIn("function chooseClass(c: PrivateClass)", self.src)
        for decl in ("setIp(c.ip)", "setPrefix(c.prefix)", "setSelected(c.key)", "applyValues(c.ip, c.prefix)"):
            self.assertIn(decl, self.src)
        self.assertIn("setSelected('')", self.src)
        self.assertEqual(self.src.count("setSelected('')"), 3)  # 输入 IP / 掩码位手改 + 清空
        for cls in (".calc2-opts{", ".calc2-opt{", ".calc2-opt.active{"):
            self.assertIn(cls, self.css)
        self.assertIn("gap:8px;margin-left:12px", self.css)

    def test_project_style_sizing(self) -> None:
        """用户要求按本项目风格调整方框格式、字体格式与大小：弃用参考页大字号与 zoom。"""
        card = self.css[self.css.index(".calc2-card,.calcm-card{"):]
        card = card[:card.index("}") + 1]
        for decl in ("border:1px solid var(--border)", "border-radius:var(--r)", "width:100%"):
            self.assertIn(decl, card)
        self.assertNotIn("zoom:.5", self.css)  # 不再用整卡缩放
        modules = self.css[self.css.index(".calc2-modules{"):]
        modules = modules[:modules.index("}") + 1]
        self.assertIn("grid-template-columns:repeat(2,minmax(0,1fr))", modules)
        # 与 .field input / .btn 同规格：12px 字号、8px 圆角、--border-2 边框、蓝色 focus
        for decl in ("width:56px;height:36px", "border:1px solid var(--border-2);border-radius:8px",
                     "font-size:12px", "box-shadow:0 0 0 3px rgba(24,95,165,.09)",
                     "font-size:14px;font-weight:600;color:var(--blue)",
                     ".calc2-btn.primary,.calcm-btn.primary{", "height:34px;min-width:50px",
                     ".calcm-wide{width:140px}"):
            self.assertIn(decl, self.css)
        self.assertIn("@media(max-width:1100px){", self.css)


class FunctionModulesTest(unittest.TestCase):
    """功能模块区：等分两列，右列新增的两个功能模块。"""

    @classmethod
    def setUpClass(cls) -> None:
        cls.src = VIEW.read_text(encoding="utf-8")
        cls.calc = CALC.read_text(encoding="utf-8")
        cls.css = CSS.read_text(encoding="utf-8")

    def test_two_equal_columns_layout(self) -> None:
        self.assertIn('<div className="calc2-modules">', self.src)
        self.assertEqual(self.src.count('<div className="calc2-col">'), 2)
        self.assertIn('<div className="calc2-col"><IpCalcModule /></div>', self.src)
        self.assertIn('<div className="calc2-col"><HostCountModule /><MaskCountModule /></div>', self.src)
        grid = self.css[self.css.index(".calc2-modules{"):]
        self.assertIn("grid-template-columns:repeat(2,minmax(0,1fr))", grid[:grid.index("}") + 1])
        for name in ("function IpCalcModule()", "function HostCountModule()", "function MaskCountModule()",
                     "export default function NetworkCalculatorView()"):
            self.assertIn(name, self.src)

    def test_host_count_module(self) -> None:
        self.assertIn('<div className="calcm-title">通过主机数量计算掩码地址转换器</div>', self.src)
        for decl in ("interface HostCountResults { prefix: string; mask: Box4; usable: string }",
                     "const HOST_INITIAL: HostCountResults = {",
                     "prefix: '29', mask: ['255', '255', '255', '248'], usable: '6'",
                     "useState('5')", "useState<HostCountResults>(HOST_INITIAL)",
                     "const n = parseCount(need)", "const p = prefixForHosts(n)",
                     "const m = p === null ? null : maskOctets(p)",
                     "setResults({ prefix: String(p), mask: m.map(String) as Box4, usable: String(c.usable) })",
                     "setResults(HOST_EMPTY)"):
            self.assertIn(decl, self.src)
        for text in ("需要数量", "dotted dec. 掩码", "可用数量", "掩码位结果"):
            self.assertIn(text, self.src)

    def test_mask_count_module(self) -> None:
        self.assertIn('<div className="calcm-title">掩码转换到网络可用地址的数量</div>', self.src)
        for decl in ("interface MaskCountResults { usable: string; total: string; mask: Box4 }",
                     "const MASK_INITIAL: MaskCountResults = {",
                     "usable: '30', total: '32', mask: ['255', '255', '255', '224']",
                     "useState('27')", "useState<MaskCountResults>(MASK_INITIAL)",
                     "const p = parsePrefix(prefix)", "const m = maskOctets(p)",
                     "const c = prefixCounts(p)",
                     "setResults({ usable: String(c.usable), total: String(c.total), mask: m.map(String) as Box4 })",
                     "setResults(MASK_EMPTY)"):
            self.assertIn(decl, self.src)
        for text in ("可用地址量", "可用总量", "点分十进制", "掩码输入"):
            self.assertIn(text, self.src)

    def test_offline_constraint_kept(self) -> None:
        """三个模块都不请求后端、不读写地址库。"""
        for banned in ("api.", "fetch(", "/api/", "csvDownload", "ipam.db", "X-IPAM-VRF"):
            self.assertNotIn(banned, self.src, f"离线计算页不应包含 {banned}")
        self.assertIn("不请求后端、不读写地址库", self.src)

    def test_module_styles(self) -> None:
        for decl in (".calc2-title,.calcm-title{", ".calc2-inputs,.calcm-inputs{",
                     ".calc2-results,.calcm-results{", ".calc2-line,.calcm-line{",
                     ".calc2-label,.calcm-label{", ".calcm-label-spaced{", ".calcm-note{",
                     ".calcm-wide{", ".calc2-err,.calcm-err{"):
            self.assertIn(decl, self.css)
        self.assertIn("width:140px", self.css)
        self.assertIn("margin-left:16px", self.css)
        self.assertIn('className="calcm-btn primary"', self.src)


if __name__ == "__main__":
    unittest.main()
