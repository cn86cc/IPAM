"""「网络计算器」页回归测试。

背景
----
在「地址管理」分组下新增与「地址空间树 / 子网划分 / IP 分配回收 / VRF 地址平面」
平级的第 5 项「网络计算器」。它是纯前端离线工具：计算核心放在
frontend/src/views/calculator.ts 的纯函数里（无 DOM、无网络请求、无 React 状态），
不新增后端接口、不读写 ipam.db、不依赖当前 VRF 地址平面。

覆盖三条线：纯函数真实执行结果、前端 / 后端 / 样式源码契约、只读边界约束。
纯函数由 Node 22 的 --experimental-strip-types 直接执行 TS，无需构建产物。
运行：.venv/bin/python -m unittest discover -s tests
"""
from __future__ import annotations

import json
import shutil
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CORE_CHECK = ROOT / "tests" / "netcalc_core_check.mjs"
CALC_TS = ROOT / "frontend" / "src" / "views" / "calculator.ts"
VIEW_TSX = ROOT / "frontend" / "src" / "views" / "NetworkCalculatorView.tsx"
APP_TSX = ROOT / "frontend" / "src" / "App.tsx"
TYPES_TS = ROOT / "frontend" / "src" / "types.ts"
UI_TSX = ROOT / "frontend" / "src" / "components" / "ui.tsx"
STYLES_CSS = ROOT / "frontend" / "src" / "styles.css"
AUTH_PY = ROOT / "backend" / "auth.py"
README = ROOT / "README.md"


class CalculatorCoreTest(unittest.TestCase):
    """真实执行 TS 纯函数核心：不经过浏览器、后端或数据库。"""

    @classmethod
    def setUpClass(cls) -> None:
        cls.node = shutil.which("node")
        if not cls.node or not CORE_CHECK.exists():
            raise unittest.SkipTest("缺少 node 或计算核心夹具")
        cls.proc = subprocess.run(
            [cls.node, "--experimental-strip-types", str(CORE_CHECK)],
            capture_output=True, text=True, cwd=str(ROOT), timeout=60,
        )

    def test_core_script_succeeds(self) -> None:
        self.assertEqual(self.proc.returncode, 0,
                         f"stdout={self.proc.stdout}\nstderr={self.proc.stderr}")

    def test_all_calculations_pass(self) -> None:
        out = json.loads(self.proc.stdout.strip().splitlines()[-1])
        self.assertEqual(out["failed"], [], "\n".join(out["failed"]))
        self.assertGreaterEqual(out["passed"], 130)

    def test_core_is_standalone_typescript_module(self) -> None:
        src = CALC_TS.read_text(encoding="utf-8")
        for banned in ("document.", "window.", "fetch(", "api.", "useState", "from 'react'"):
            self.assertNotIn(banned, src, f"计算核心不应依赖 {banned}")
        self.assertIn("export function calcNetwork(", src)
        self.assertIn("export const MAX_SPLIT_ROWS", src)


class CalculatorNavigationContractTest(unittest.TestCase):
    """导航 / 路由 / 权限：平级、放最后、默认可见。"""

    @classmethod
    def setUpClass(cls) -> None:
        cls.app = APP_TSX.read_text(encoding="utf-8")
        cls.types = TYPES_TS.read_text(encoding="utf-8")
        cls.ui = UI_TSX.read_text(encoding="utf-8")
        cls.auth = AUTH_PY.read_text(encoding="utf-8")

    def test_view_type_added(self) -> None:
        self.assertIn("| 'dashboard' | 'spaces' | 'allocation' | 'subnets' | 'vrf' | 'calculator' | 'tickets'",
                      self.types)

    def test_nav_item_is_last_in_address_group(self) -> None:
        vrf = "{ key: 'vrf', label: 'VRF 地址平面', icon: 'database', group: '地址管理' },"
        calc = "{ key: 'calculator', label: '网络计算器', icon: 'calculator', group: '地址管理' },"
        locations = "{ key: 'locations', label: '位置', icon: 'network', group: '设备管理' },"
        self.assertIn(vrf, self.app)
        self.assertIn(calc, self.app)
        self.assertLess(self.app.index(vrf), self.app.index(calc))
        self.assertLess(self.app.index(calc), self.app.index(locations))
        addr_items = [line for line in self.app.splitlines()
                      if "group: '地址管理'" in line]
        self.assertEqual(len(addr_items), 5)
        self.assertIn("'calculator'", addr_items[-1])

    def test_icon_added(self) -> None:
        self.assertIn("calculator: <><rect x=\"4\" y=\"2\" width=\"16\" height=\"20\" rx=\"2\"/>", self.ui)

    def test_hash_route_supported(self) -> None:
        self.assertIn("'dashboard', 'spaces', 'allocation', 'subnets', 'vrf', 'calculator',", self.app)
        self.assertIn("VIEWS.includes(raw as View)", self.app)

    def test_view_meta_and_render(self) -> None:
        self.assertIn("calculator: { title: '网络计算器',", self.app)
        self.assertIn("不依赖当前 VRF 地址平面", self.app)
        self.assertIn("import NetworkCalculatorView from './views/NetworkCalculatorView'", self.app)
        self.assertIn("{view === 'calculator' && <NetworkCalculatorView notify={notify} />}", self.app)

    def test_module_registered_and_default_visible(self) -> None:
        self.assertIn('{"key": "calculator", "label": "网络计算器", "group": "地址管理"}', self.auth)
        self.assertIn('DEFAULT_VIEWER_MODULES = ["dashboard", "spaces", "allocation", "reports", "calculator"]',
                      self.auth)

    def test_no_backend_path_rule_needed(self) -> None:
        """纯前端页面没有后端写接口，不应出现在 PATH_MODULE_RULES 里。"""
        start = self.auth.index("PATH_MODULE_RULES")
        end = self.auth.index("def module_for(", start)
        rules = self.auth[start:end]
        self.assertNotIn('"calculator"', rules)


class CalculatorPageContractTest(unittest.TestCase):
    """页面结构：完整版 5 模块 + 只读边界。"""

    @classmethod
    def setUpClass(cls) -> None:
        cls.src = VIEW_TSX.read_text(encoding="utf-8")

    def test_five_modules_present(self) -> None:
        for title in ("IP / CIDR 计算", "计算结果明细", "掩码互转", "按数量反算",
                      "进制转换", "等分子网清单"):
            self.assertIn(f'title="{title}"', self.src)

    def test_uses_pure_core(self) -> None:
        self.assertIn("from './calculator'", self.src)
        for fn in ("calcNetwork", "maskDetails", "prefixForHosts", "prefixForSubnets",
                   "splitSubnets", "convertNumber", "parseCidr", "parseMask", "ipToBinary"):
            self.assertIn(fn, self.src)

    def test_pure_core_import_is_used(self) -> None:
        """防止残留未导入的标识符（如旧版 intToIp）导致运行时错误。"""
        self.assertIn("ipToBinary(parseIpv4(result.network) ?? 0)", self.src)
        self.assertNotIn("intToIp(", self.src)

    def test_no_backend_or_database_access(self) -> None:
        for banned in ("api.", "fetch(", "/api/", "axios", "X-IPAM-VRF", "ipam.db",
                       "currentVrf", "useAuth", "onChanged", "commitSubnets"):
            self.assertNotIn(banned, self.src, f"网络计算器不应触碰 {banned}")

    def test_split_list_is_readonly(self) -> None:
        self.assertIn('title="等分子网清单" hint="只读查看 / 复制 / 导出，不划入地址平面"', self.src)
        # 没有任何写库 / 提交类按钮，清单只提供复制与导出
        for banned in ('<button className="btn primary" onClick={() => void copy(splits',
                       "划入该平面", "commit", "POST ", "PUT "):
            self.assertNotIn(banned, self.src)
        self.assertIn("csvDownload(", self.src)
        self.assertIn("copy(splits.join('\\n'), '子网清单')", self.src)
        self.assertIn("MAX_SPLIT_ROWS", self.src)
        self.assertIn("MAX_SPLIT_SHOWN", self.src)
        self.assertIn("splits.slice(0, MAX_SPLIT_SHOWN)", self.src)

    def test_special_prefix_rules_visible(self) -> None:
        # /31、/32 说明由计算核心 note 提供，页面负责渲染
        self.assertIn("{result.note}", self.src)
        self.assertIn("RFC 3021", CALC_TS.read_text(encoding="utf-8"))
        self.assertIn("单主机地址", CALC_TS.read_text(encoding="utf-8"))

    def test_calculation_errors_are_reported(self) -> None:
        self.assertIn("请输入合法的 IPv4 地址与掩码", self.src)
        self.assertIn('className="pf-line bad"', self.src)


class CalculatorStylesContractTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.css = STYLES_CSS.read_text(encoding="utf-8")

    def test_new_classes_defined(self) -> None:
        for cls in (".calc-input-row", ".calc-input-main", ".calc-input-mask",
                    ".calc-binary", ".calc-tools", ".calc-kv-2", ".table-tools .hint"):
            self.assertIn(cls, self.css)

    def test_responsive_rules(self) -> None:
        start = self.css.index(".calc-tools{")
        block = self.css[start:start + 220]
        self.assertIn("grid-template-columns:repeat(3,minmax(0,1fr))", block)
        self.assertIn("@media(max-width:900px)", self.css)
        self.assertIn(".calc-tools{grid-template-columns:minmax(0,1fr)}", self.css)

    def test_page_uses_only_defined_classes(self) -> None:
        src = VIEW_TSX.read_text(encoding="utf-8")
        for cls in ("calc-input-row", "calc-input-main", "calc-input-mask", "calc-binary",
                    "calc-tools", "calc-kv-2", "stat-row", "kv", "table-tools", "table-foot"):
            self.assertIn(cls, src)
            self.assertIn("." + cls, self.css)


class CalculatorDocsContractTest(unittest.TestCase):
    def test_readme_documents_the_page(self) -> None:
        text = README.read_text(encoding="utf-8")
        self.assertIn("网络计算器（地址管理第 5 项）", text)
        self.assertIn("tests/netcalc_core_check.mjs", text)
        self.assertIn("136 条计算断言", text)
        self.assertIn("不新增后端接口", text)


if __name__ == "__main__":
    unittest.main()
