"""地址空间树顶部按钮、行尾操作与「新增汇聚前缀」入口的契约回归测试。

背景：原先顶部工具栏的「新增前缀」传的是
setEditor({ mode: 'create', parent: roots[0]?.cidr })，与树根行尾 + 打开的是
同一个 PrefixEditor 抽屉、同一份字段值，且抽屉默认层级是 subnet、父前缀永远只能
预选 roots[0]；空平面 / 汇总视图下还会给出误导性预检。该按钮已移除。
随后按「恢复位置、换掉语义」重新加回一个显式承载 aggregate 的入口，并按用户要求
去掉树行行尾的 ＋ 图标：

  * 顶部「新增顶级空间」→ kind=root；
  * 顶部「新增汇聚前缀」→ kind=aggregate，父前缀由 addAggregateParent 跟随当前
    选中范围（选中 subnet 时上溯到最近容器），汇总视图回落 default 平面，平面内
    无容器时给出「先新增顶级空间」提示；
  * 行尾只保留编辑 / 删除；新建前缀统一走顶部入口与「子网划分」。

覆盖：
  1. 旧「新增前缀」按钮与 roots[0]?.cidr 预选不复活；
  2. 工具栏三个按钮（两个 AdminOnly + 清除范围）与权限包裹不变；
  3. addAggregateParent 的上溯、同平面、汇总回落、空平面回落逻辑；
  4. 新入口传 kind='aggregate' 且带 parent，并对空父前缀明确提示；
  5. 行尾 ＋ 及其 title / p.cidr 预选 / 条件渲染彻底移除，只剩编辑与删除；
  6. PrefixEditor 的 EditorState 仍兼容 parent / kind，标题补 aggregate 分支，
     层级下拉保留三种取值并有 aggregate 语义说明；
  7. 图例与页面描述文案同步为「编辑 / 删除」口径。

只用标准库 unittest，不触碰项目根目录的 ipam.db。
运行：.venv/bin/python -m unittest discover -s tests
"""
from __future__ import annotations

import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
APP = ROOT / "frontend" / "src" / "App.tsx"
EDITOR = ROOT / "frontend" / "src" / "views" / "PrefixEditor.tsx"


def text(path: Path) -> str:
    return path.read_text(encoding="utf-8")


class ToolbarContractTest(unittest.TestCase):
    """顶部工具栏：旧入口不复活，新入口语义明确，权限包裹不变。"""

    @classmethod
    def setUpClass(cls) -> None:
        cls.src = text(APP)

    def test_redundant_add_prefix_button_not_revived(self) -> None:
        self.assertNotIn("新增前缀</button>", self.src)
        self.assertNotIn("setEditor({ mode: 'create', parent: roots[0]?.cidr })", self.src)

    def test_root_space_entry_kept(self) -> None:
        self.assertIn("setEditor({ mode: 'create', kind: 'root' })", self.src)
        self.assertIn("新增顶级空间", self.src)

    def test_aggregate_entry_added(self) -> None:
        self.assertIn("setEditor({ mode: 'create', kind: 'aggregate', parent: addAggregateParent })", self.src)
        self.assertIn("<Icon name=\"layers\" size={12} />新增汇聚前缀", self.src)

    def test_all_create_entries_carry_explicit_kind(self) -> None:
        # 两个新建入口都显式带 kind，create 兜底不会让层级下拉出现 options 外的 value
        self.assertEqual(self.src.count("setEditor({ mode: 'create'"), 2)
        self.assertIn("setEditor({ mode: 'create', kind: 'root' })", self.src)
        self.assertIn("setEditor({ mode: 'create', kind: 'aggregate', parent: addAggregateParent })", self.src)

    def test_aggregate_entry_guards_empty_plane(self) -> None:
        self.assertIn("if (!addAggregateParent) {", self.src)
        self.assertIn("当前地址平面还没有顶级空间，请先新增顶级空间", self.src)
        self.assertIn("notify('当前地址平面还没有顶级空间，请先新增顶级空间', 'error')", self.src)

    def test_clear_scope_entry_kept(self) -> None:
        self.assertIn("<button className=\"btn sm ghost\" onClick={() => setScope('all')}>清除范围</button>", self.src)

    def test_admin_only_wraps_both_create_entries(self) -> None:
        # 只看「地址空间树」这张卡片的 extra 区块，避免命中 App.tsx 里其它 AdminOnly
        start = self.src.index('Card title="地址空间树"')
        extra = self.src[start:start + 1300]
        self.assertIn("新增顶级空间", extra)
        self.assertIn("新增汇聚前缀", extra)
        self.assertLess(extra.index("<AdminOnly>"), extra.index("新增顶级空间"))
        self.assertLess(extra.index("新增顶级空间"), extra.index("新增汇聚前缀"))
        self.assertLess(extra.index("新增汇聚前缀"), extra.index("</AdminOnly>"))

    def test_detail_edit_entry_kept(self) -> None:
        self.assertIn("setEditor({ mode: 'edit', cidr: current.cidr })", self.src)

    def test_legend_matches_remaining_row_actions(self) -> None:
        self.assertIn("行尾按钮可编辑 / 删除前缀", self.src)
        self.assertNotIn("行尾按钮可新增 / 编辑 / 删除前缀", self.src)

    def test_page_desc_matches_remaining_row_actions(self) -> None:
        self.assertIn("行内可编辑 / 删除前缀", self.src)
        self.assertNotIn("行内可新增 / 编辑 / 删除前缀", self.src)


class AggregateParentContractTest(unittest.TestCase):
    """新入口的父前缀跟随选中范围，且不与平面 / 层级语义串台。"""

    @classmethod
    def setUpClass(cls) -> None:
        cls.src = text(APP)

    def test_helper_uses_target_plane(self) -> None:
        self.assertIn("const targetPlane = plane === 'all' ? 'default' : plane", self.src)
        self.assertIn("const inPlane = prefixes.filter(p => p.vrf === targetPlane)", self.src)

    def test_helper_walks_up_from_selected_subnet(self) -> None:
        self.assertIn("while (node && node.kind === 'subnet')", self.src)
        self.assertIn("inPlane.find(p => p.cidr === parentCidr)", self.src)

    def test_helper_falls_back_to_first_container_then_empty(self) -> None:
        self.assertIn("node?.cidr ?? inPlane.find(p => p.kind !== 'subnet')?.cidr ?? ''", self.src)

    def test_helper_memo_dependencies(self) -> None:
        self.assertIn("}, [prefixes, plane, scope])", self.src)


class RowActionsContractTest(unittest.TestCase):
    """行尾 ＋ 已移除，行内只保留编辑 / 删除两个图标按钮。"""

    @classmethod
    def setUpClass(cls) -> None:
        cls.src = text(APP)
        start = cls.src.index('className="tree-actions"')
        cls.actions = cls.src[start:start + 900]

    def test_row_add_button_removed(self) -> None:
        self.assertNotIn('title="在此节点下新增前缀"', self.src)
        self.assertNotIn("setEditor({ mode: 'create', parent: p.cidr })", self.src)
        self.assertNotIn("p.kind !== 'subnet' && (", self.src)
        self.assertNotIn('<Icon name="plus" size={13} />', self.src)

    def test_only_edit_and_delete_remain(self) -> None:
        self.assertIn('title="编辑此前缀"', self.actions)
        self.assertIn('title="删除此前缀"', self.actions)
        self.assertEqual(self.actions.count('<button className="tree-act'), 2)

    def test_edit_delete_still_stop_propagation(self) -> None:
        # 点击行尾按钮不得触发行的单击选范围 / 双击进工作台
        self.assertIn("e.stopPropagation(); setEditor({ mode: 'edit', cidr: p.cidr })", self.actions)
        self.assertIn("e.stopPropagation(); setEditor({ mode: 'edit', cidr: p.cidr, focusDelete: true })", self.actions)

    def test_admin_only_wrapper_kept(self) -> None:
        prefix = self.src[:self.src.index('className="tree-actions"')]
        self.assertIn("{isAdmin && (", prefix[-80:])


class EditorStateCompatTest(unittest.TestCase):
    """新入口不收窄 PrefixEditor 的 state 契约，并补上 aggregate 标题 / 说明。"""

    @classmethod
    def setUpClass(cls) -> None:
        cls.src = text(EDITOR)

    def test_parent_and_kind_still_supported(self) -> None:
        self.assertIn("parent?: string", self.src)
        self.assertIn("kind?: Prefix['kind']", self.src)
        self.assertIn("state.parent ?? parent?.cidr ?? ''", self.src)

    def test_create_fallback_matches_dropdown_options(self) -> None:
        # create 兜底必须与层级下拉选项一致，否则受控 select 的 value 会落在 options 外
        self.assertIn("const kind = state.kind ?? 'aggregate'", self.src)
        self.assertNotIn("const kind = state.kind ?? 'subnet'", self.src)

    def test_root_create_locks_parent(self) -> None:
        self.assertIn("parent_cidr: kind === 'root' ? '' : (state.parent ?? parent?.cidr ?? '')", self.src)

    def test_aggregate_title_branch(self) -> None:
        self.assertIn(": state.kind === 'aggregate' ? '新建汇聚前缀' : '新建前缀'", self.src)

    def test_aggregate_kind_help(self) -> None:
        self.assertIn("{form.kind === 'aggregate' && (", self.src)
        self.assertIn("汇聚前缀是不登记 IP 的容器层，容量按其下属子网实时汇总", self.src)

    def test_kind_options_only_containers(self) -> None:
        # 新建抽屉不再提供「可分配子网」：单条 subnet 登记统一交给「子网划分」。
        # 编辑态另有一份 subnet/aggregate 下拉且位置在前，因此取最后一个 select
        # （新建分支）来数选项，避免把编辑态选项算进新建契约里。
        self.assertNotIn('<option value="subnet">可分配子网</option>', self.src)
        self.assertIn('<option value="aggregate">汇聚前缀（可再下挂子网）</option>', self.src)
        self.assertIn('<option value="root">根空间（顶级地址空间）</option>', self.src)
        start = self.src.rindex('<select value={form.kind}')
        block = self.src[start:start + 700]
        self.assertEqual(block.count('<option value='), 2)
        self.assertIn('<option value="aggregate">', block)
        self.assertIn('<option value="root">', block)
        self.assertNotIn('<option value="subnet">', block)

    def test_edit_mode_kind_conversion_guarded(self) -> None:
        # 编辑态只允许 subnet ↔ aggregate 互转，root 仍是只读展示
        self.assertIn("PREFIX_KIND_LABEL[target.kind]", self.src)
        self.assertIn("根空间是顶级地址空间入口，层级不可转换。", self.src)
        self.assertIn("target?.kind === 'root' ? (", self.src)
        self.assertIn('<option value="subnet">可分配子网（登记 IP 的叶子层）</option>', self.src)
        self.assertIn("kind: form.kind", self.src)
        self.assertNotIn("isEdit ? target?.kind : form.kind", self.src)
        self.assertIn("payload.kind = form.kind", self.src)
        self.assertIn("转为汇聚前缀后本段不再登记 IP", self.src)
        self.assertIn("转为可分配子网后本段重新按自身网段计算容量", self.src)
