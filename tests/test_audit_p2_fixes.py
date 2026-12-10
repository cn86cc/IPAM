"""全项目体检 P2 三项修复的回归测试。

P2-1 favicon：frontend/index.html 内联 SVG data-URI，消除 /favicon.ico 404 噪音。
P2-2 分页契约：limit / offset / page / page_size 统一 ge/le 约束，非法值 422；
     /api/assets/{kind} 的 limit=0 仍返回全量，>0 才切片 items。
P2-3 原型归档：根目录 index.html 移入 docs/prototype/，只移动、内容不变、不删除。

只用标准库 unittest，每个用例独立临时库，不触碰项目根目录的 ipam.db。
运行：.venv/bin/python -m unittest discover -s tests
"""
from __future__ import annotations

import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from pydantic import ValidationError

from backend import app as app_module, assets, db

REAL_DB_PATH = db.DB_PATH
ROOT = Path(__file__).resolve().parents[1]


class FaviconContractTest(unittest.TestCase):
    """P2-1：源文件与构建产物都声明内联 favicon，不再依赖 /favicon.ico。"""

    def setUp(self) -> None:
        self.src = (ROOT / "frontend" / "index.html").read_text(encoding="utf-8")
        self.dist = (ROOT / "frontend" / "dist" / "index.html").read_text(encoding="utf-8")

    def _icon_line(self, text: str) -> str:
        lines = [l for l in text.splitlines() if '<link rel="icon"' in l]
        self.assertEqual(len(lines), 1, "应当只有一条 favicon 声明")
        return lines[0]

    def test_source_has_inline_svg_icon(self) -> None:
        line = self._icon_line(self.src)
        self.assertIn('type="image/svg+xml"', line)
        self.assertIn('data:image/svg+xml,', line)

    def test_dist_has_inline_svg_icon(self) -> None:
        line = self._icon_line(self.dist)
        self.assertIn('data:image/svg+xml,', line)
        self.assertIn('%23185FA5', line)

    def test_no_binary_or_external_icon(self) -> None:
        line = self._icon_line(self.src)
        href = line.split('href="', 1)[1].split('"', 1)[0]
        # SVG 里的 http://www.w3.org/2000/svg 是命名空间，不是外部资源请求。
        self.assertTrue(href.startswith("data:image/svg+xml,"))
        self.assertFalse(href.startswith(("http://", "https://", "/")))
        self.assertNotIn(".ico", href)
        self.assertNotIn("src=", line)

    def test_icon_renders_ipam_mark(self) -> None:
        line = self._icon_line(self.src)
        self.assertIn('%3Csvg', line)
        self.assertIn('%3EIP%3C/text%3E', line)


class PaginationQueryContractTest(unittest.TestCase):
    """P2-2：OpenAPI schema 中每个分页参数都有明确的上下界与默认值。"""

    @classmethod
    def setUpClass(cls) -> None:
        cls.schema = app_module.app.openapi()

    def _params(self, path: str, method: str = "get") -> dict:
        return {p["name"]: p["schema"]
                for p in self.schema["paths"][path][method].get("parameters", [])}

    def test_ips_page_and_page_size_bounded(self) -> None:
        p = self._params("/api/ips")
        self.assertEqual(p["page"]["minimum"], 1)
        self.assertEqual(p["page"]["default"], 1)
        self.assertEqual(p["page_size"]["minimum"], 1)
        self.assertEqual(p["page_size"]["maximum"], 50)
        self.assertEqual(p["page_size"]["default"], 10)

    def test_audit_limit_bounded(self) -> None:
        p = self._params("/api/audit")["limit"]
        self.assertEqual((p["minimum"], p["maximum"], p["default"]), (1, 500, 100))

    def test_discovery_limit_bounded(self) -> None:
        p = self._params("/api/discovery")["limit"]
        self.assertEqual((p["minimum"], p["maximum"], p["default"]), (1, 500, 50))

    def test_asset_list_limit_offset_bounded(self) -> None:
        p = self._params("/api/assets/{kind}")
        self.assertEqual((p["limit"]["minimum"], p["limit"]["maximum"],
                          p["limit"]["default"]), (0, 500, 0))
        self.assertEqual((p["offset"]["minimum"], p["offset"]["default"]), (0, 0))

    def test_subnet_plan_body_bounded(self) -> None:
        props = self.schema["components"]["schemas"]["SubnetPlanIn"]["properties"]
        self.assertEqual((props["offset"]["minimum"], props["offset"]["default"]), (0, 0))
        self.assertEqual((props["limit"]["minimum"], props["limit"]["maximum"],
                          props["limit"]["default"]), (0, 2000, 0))


class SubnetPlanFieldTest(unittest.TestCase):
    """P2-2：POST /api/subnets/plan 的请求体不再静默 clamp 负数 / 超大值。"""

    def _model(self, **kwargs):
        return app_module.SubnetPlanIn(parent="10.0.0.0/8", **kwargs)

    def test_negative_offset_rejected(self) -> None:
        with self.assertRaises(ValidationError) as ctx:
            self._model(offset=-1)
        self.assertEqual(ctx.exception.errors()[0]["type"], "greater_than_equal")

    def test_limit_above_cap_rejected(self) -> None:
        with self.assertRaises(ValidationError) as ctx:
            self._model(limit=2001)
        self.assertEqual(ctx.exception.errors()[0]["type"], "less_than_equal")

    def test_non_numeric_limit_rejected(self) -> None:
        with self.assertRaises(ValidationError) as ctx:
            self._model(limit="abc")
        self.assertEqual(ctx.exception.errors()[0]["type"], "int_parsing")

    def test_zero_limit_keeps_all_subnets_semantics(self) -> None:
        body = self._model().model_dump()
        self.assertEqual((body["offset"], body["limit"]), (0, 0))

    def test_upper_boundary_accepted(self) -> None:
        self.assertEqual(self._model(offset=10, limit=2000).limit, 2000)


class AssetListPaginationTest(unittest.TestCase):
    """P2-2：/api/assets/{kind} 的分页真实生效，且默认行为完全不变。"""

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.addCleanup(setattr, db, "DB_PATH", REAL_DB_PATH)
        self.addCleanup(db.set_current_vrf, "default")
        db.DB_PATH = Path(self.tmp.name) / "ipam.db"
        db.set_current_vrf("default")
        with mock.patch.dict(os.environ, {"IPAM_DEMO_SEED": "0"}):
            db.init_db()
        conn = db.connect()
        try:
            conn.executemany(
                "INSERT INTO asset_devices (id, name, mgmt_ip, created_at) "
                "VALUES (?, ?, ?, ?)",
                [(f"D{i}", f"dev-{i}", f"10.0.0.{i}", "2026-12-09 00:00:00")
                 for i in range(5)],
            )
            conn.commit()
        finally:
            conn.close()

    def _list(self, *args):
        conn = db.connect()
        try:
            return assets.list_assets(conn, "devices", None, *args)
        finally:
            conn.close()

    def test_default_returns_all_five(self) -> None:
        r = self._list()
        self.assertEqual(len(r["items"]), 5)
        self.assertEqual(r["total"], 5)
        self.assertEqual(r["offset"], 0)
        self.assertEqual(r["page_size"], 5)
        self.assertEqual(r["stats"]["total"], 5)

    def test_explicit_limit_slices_items(self) -> None:
        full = self._list()
        r = self._list(2, 1)
        self.assertEqual(r["items"], full["items"][1:3])
        self.assertEqual((r["offset"], r["page_size"], r["total"]), (1, 2, 5))

    def test_offset_beyond_total_returns_empty(self) -> None:
        r = self._list(2, 99)
        self.assertEqual(r["items"], [])
        self.assertEqual(r["total"], 5)

    def test_stats_and_options_stay_full_on_page(self) -> None:
        r = self._list(1, 0)
        self.assertEqual(r["stats"]["total"], 5)
        self.assertEqual(len(r["options"]["devices"]), 5)


class PaginationSourceContractTest(unittest.TestCase):
    """P2-2：防止把 Query/Field 约束或分页实现单独回退。"""

    def setUp(self) -> None:
        self.app_src = (ROOT / "backend" / "app.py").read_text(encoding="utf-8")
        self.assets_src = (ROOT / "backend" / "assets.py").read_text(encoding="utf-8")

    def test_query_helpers_imported(self) -> None:
        self.assertIn("from fastapi import FastAPI, HTTPException, Query, Request", self.app_src)
        self.assertIn("from pydantic import BaseModel, ConfigDict, Field", self.app_src)

    def test_query_constraints_present(self) -> None:
        for snippet in ("page: int = Query(1, ge=1)",
                        "page_size: int = Query(10, ge=1, le=50)",
                        "limit: int = Query(100, ge=1, le=500)",
                        "limit: int = Query(50, ge=1, le=500)",
                        "limit: int = Query(0, ge=0, le=500)",
                        "offset: int = Query(0, ge=0)"):
            self.assertIn(snippet, self.app_src, snippet)

    def test_field_constraints_present(self) -> None:
        self.assertIn("offset: int = Field(0, ge=0)", self.app_src)
        self.assertIn("limit: int = Field(0, ge=0, le=2000)", self.app_src)

    def test_silent_clamps_removed(self) -> None:
        self.assertNotIn("page=max(1, page)", self.app_src)
        self.assertNotIn("min(50, max(1, page_size))", self.app_src)

    def test_asset_route_forwards_pagination(self) -> None:
        self.assertIn("_run(assets.list_assets, kind, _sql_scopes(), limit, offset)",
                      self.app_src)

    def test_assets_slice_and_full_stats(self) -> None:
        self.assertIn("items = source[offset:offset + limit] if limit > 0 else source",
                      self.assets_src)
        self.assertIn('"total": total', self.assets_src)
        self.assertIn('"page_size": len(items)', self.assets_src)
        self.assertIn("limit: int = 0, offset: int = 0", self.assets_src)


class PrototypeArchiveTest(unittest.TestCase):
    """P2-3：早期原型页只做归档（rename），内容不变、不删除、不再是生产入口。"""

    def setUp(self) -> None:
        self.readme = (ROOT / "README.md").read_text(encoding="utf-8")

    def test_root_prototype_removed(self) -> None:
        self.assertFalse((ROOT / "index.html").exists())

    def test_archived_file_exists_and_intact(self) -> None:
        archived = ROOT / "docs" / "prototype" / "index.html"
        self.assertTrue(archived.is_file())
        data = archived.read_bytes()
        self.assertEqual(len(data), 45596, "归档后字节数应与原原型页一致")
        self.assertIn(b"<!DOCTYPE html>", data)
        self.assertIn(b"<style>", data)
        self.assertNotIn(b"/src/main.tsx", data, "归档页不是 Vite 生产入口")

    def test_no_delete_recorded_for_prototype(self) -> None:
        """只移动不删除：git 状态里不应出现任何删除标记（提交前后都成立）。"""
        out = subprocess.run(
            ["git", "status", "--porcelain", "--", "index.html",
             "docs/prototype/index.html"],
            cwd=ROOT, capture_output=True, text=True, check=True,
        ).stdout
        deletions = [line for line in out.splitlines() if line[:2].strip() == "D"]
        self.assertEqual(deletions, [], f"原型页被删除而非归档：{out!r}")

    def test_readme_tree_updated(self) -> None:
        self.assertNotIn("├── index.html", self.readme)
        self.assertIn("docs/prototype/index.html", self.readme)
        self.assertIn("原型页已归档", self.readme)

    def test_readme_documents_pagination_contract(self) -> None:
        self.assertIn("接口分页参数口径", self.readme)
        self.assertIn("HTTP 422", self.readme)

    def test_install_scripts_do_not_use_root_index(self) -> None:
        for name in ("install.sh", "bootstrap.sh", "start.sh"):
            text = (ROOT / name).read_text(encoding="utf-8")
            self.assertNotIn('"$ROOT/index.html"', text, name)
            self.assertNotIn("./index.html", text, name)


if __name__ == "__main__":
    unittest.main()
