"""全项目体检 P1 两项修复的回归测试。

P1-1 读请求的 VRF 存在性：中间件不再只校验「格式」，指向已删除 / 改名
平面的读请求必须明确报错，而不是 200 返回空列表让用户误判「数据被清空」。
P1-2 过期会话清理：服务启动与每次登录都清理过期 sessions / sso_states，
并给 expires_at 建索引，避免无人访问的过期 token 永久堆积。

只用标准库 unittest，每个用例独立临时库，不触碰项目根目录的 ipam.db。
运行：.venv/bin/python -m unittest discover -s tests
"""
from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from backend import app, auth, db

REAL_DB_PATH = db.DB_PATH
ROOT = Path(__file__).resolve().parents[1]


class VrfReadableTest(unittest.TestCase):
    """P1-1 纯函数：读请求的 VRF 必须真实存在，'all' 汇总视图例外。"""

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        db.DB_PATH = Path(self.tmp.name) / "ipam.db"
        db.set_current_vrf("default")
        db.init_db()

    def tearDown(self) -> None:
        db.set_current_vrf("default")
        db.DB_PATH = REAL_DB_PATH
        self.tmp.cleanup()

    def test_default_plane_is_readable(self) -> None:
        self.assertTrue(app._plane_readable("default"))

    def test_configured_plane_is_readable(self) -> None:
        self.assertTrue(app._plane_readable("vrf-prod"))

    def test_all_summary_view_is_always_readable(self) -> None:
        self.assertTrue(app._plane_readable("all"))

    def test_unknown_plane_is_not_readable(self) -> None:
        self.assertFalse(app._plane_readable("__no_such_vrf__"))

    def test_plane_deleted_then_not_readable(self) -> None:
        conn = db.connect()
        conn.execute("DELETE FROM vrfs WHERE name=?", ("vrf-prod",))
        conn.commit()
        conn.close()
        self.assertFalse(app._plane_readable("vrf-prod"))

    def test_purge_does_not_touch_vrfs(self) -> None:
        """会话清理与平面校验互不干扰。"""
        conn = db.connect()
        db.purge_expired_sessions(conn)
        conn.commit()
        conn.close()
        self.assertTrue(app._plane_readable("default"))


class VrfReadGuardContractTest(unittest.TestCase):
    """P1-1 中间件接入契约：校验位置、状态码、白名单都不能被单独回退。"""

    def setUp(self) -> None:
        self.src = (ROOT / "backend" / "app.py").read_text(encoding="utf-8")

    def test_guard_calls_plane_readable(self) -> None:
        self.assertIn("and not _plane_readable(vrf)", self.src)

    def test_guard_returns_400_with_clear_detail(self) -> None:
        self.assertIn("不存在，请先在顶栏切换到有效地址平面", self.src)
        self.assertIn("status_code=400", self.src)

    def test_exempt_whitelist_keeps_plane_management_reachable(self) -> None:
        self.assertIn('_VRF_READ_EXEMPT = (', self.src)
        self.assertIn('"/api/vrfs"', self.src)
        self.assertIn('"/api/auth/"', self.src)

    def test_guard_runs_after_login_and_module_checks(self) -> None:
        """未登录仍应 401、越权仍应 403，平面校验不能抢在鉴权之前。"""
        guard = self.src.index("and not _plane_readable(vrf)")
        self.assertLess(self.src.index('"未登录或会话已过期，请重新登录"'), guard)
        self.assertLess(self.src.index('"当前账号无权访问该模块"'), guard)

    def test_all_summary_write_protection_still_present(self) -> None:
        self.assertIn("请先选择具体的 VRF 地址平面", self.src)
        self.assertIn("_is_plane_write(request.method, path)", self.src)


class ExpiredSessionPurgeTest(unittest.TestCase):
    """P1-2：过期会话清理的行为覆盖（真实临时库，不写项目库）。"""

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        db.DB_PATH = Path(self.tmp.name) / "ipam.db"
        db.init_db()

    def tearDown(self) -> None:
        db.DB_PATH = REAL_DB_PATH
        self.tmp.cleanup()

    def _session(self, token: str, expires_at: str) -> None:
        conn = db.connect()
        conn.execute(
            "INSERT INTO sessions(token,username,source,created_at,expires_at,last_seen,user_agent) "
            "VALUES(?,?,?,?,?,?,?)",
            (token, "admin", "local", "2000-01-01 00:00:00", expires_at,
             "2000-01-01 00:00:00", ""),
        )
        conn.commit()
        conn.close()

    def test_purge_removes_expired_and_keeps_active(self) -> None:
        self._session("expired-1", "2000-01-01 00:00:00")
        self._session("expired-2", "2000-01-01 00:00:00")
        self._session("live-1", "2999-01-01 00:00:00")
        conn = db.connect()
        removed = db.purge_expired_sessions(conn)
        conn.commit()
        rows = [r[0] for r in conn.execute("SELECT token FROM sessions ORDER BY token")]
        conn.close()
        self.assertEqual(removed, 2)
        self.assertEqual(rows, ["live-1"])

    def test_purge_clears_expired_sso_states_too(self) -> None:
        conn = db.connect()
        conn.execute(
            "INSERT INTO sso_states(state,mode,created_at,expires_at) VALUES(?,?,?,?)",
            ("stale", "login", "2000-01-01 00:00:00", "2000-01-01 00:00:00"),
        )
        conn.commit()
        db.purge_expired_sessions(conn)
        conn.commit()
        left = conn.execute("SELECT COUNT(*) FROM sso_states").fetchone()[0]
        conn.close()
        self.assertEqual(left, 0)

    def test_purge_is_idempotent(self) -> None:
        self._session("expired-1", "2000-01-01 00:00:00")
        conn = db.connect()
        self.assertEqual(db.purge_expired_sessions(conn), 1)
        self.assertEqual(db.purge_expired_sessions(conn), 0)
        conn.commit()
        conn.close()

    def test_login_purges_expired_sessions(self) -> None:
        self._session("stale-before-login", "2000-01-01 00:00:00")
        conn = db.connect()
        token = auth.create_session(conn, "admin", "local", "unit-test")
        left = conn.execute(
            "SELECT COUNT(*) FROM sessions WHERE token=?", ("stale-before-login",)
        ).fetchone()[0]
        active = conn.execute(
            "SELECT COUNT(*) FROM sessions WHERE token=?", (token,)
        ).fetchone()[0]
        conn.close()
        self.assertEqual(left, 0)
        self.assertEqual(active, 1)

    def test_startup_purges_stale_sessions(self) -> None:
        """服务重启即清理存量过期会话（真实库里曾堆积 65 条）。"""
        self._session("stale-on-boot", "2000-01-01 00:00:00")
        db.init_db()
        conn = db.connect()
        left = conn.execute(
            "SELECT COUNT(*) FROM sessions WHERE token=?", ("stale-on-boot",)
        ).fetchone()[0]
        conn.close()
        self.assertEqual(left, 0)

    def test_expires_at_indexes_exist(self) -> None:
        conn = db.connect()
        names = {r[0] for r in conn.execute(
            "SELECT name FROM sqlite_master WHERE type='index'")}
        conn.close()
        self.assertIn("idx_sessions_expires", names)
        self.assertIn("idx_sso_states_expires", names)


class SessionPurgeSourceContractTest(unittest.TestCase):
    """P1-2 源码契约：三处接入点缺一不可。"""

    def setUp(self) -> None:
        self.db_src = (ROOT / "backend" / "db.py").read_text(encoding="utf-8")
        self.auth_src = (ROOT / "backend" / "auth.py").read_text(encoding="utf-8")

    def test_purge_function_defined(self) -> None:
        self.assertIn("def purge_expired_sessions(conn: sqlite3.Connection) -> int:", self.db_src)

    def test_init_db_calls_purge(self) -> None:
        self.assertIn("purge_expired_sessions(conn)", self.db_src)

    def test_create_session_calls_purge(self) -> None:
        self.assertIn("db.purge_expired_sessions(conn)", self.auth_src)

    def test_schema_declares_both_indexes(self) -> None:
        self.assertIn("CREATE INDEX IF NOT EXISTS idx_sessions_expires", self.db_src)
        self.assertIn("CREATE INDEX IF NOT EXISTS idx_sso_states_expires", self.db_src)


class VrfFallbackFrontendContractTest(unittest.TestCase):
    """P1-1 前端契约：清单加载后必须校验并回落，不能只留幽灵 option。"""

    def setUp(self) -> None:
        self.src = (ROOT / "frontend" / "src" / "App.tsx").read_text(encoding="utf-8")

    def test_effect_waits_for_list(self) -> None:
        self.assertIn("if (!vrfList.length) return", self.src)

    def test_effect_skips_all_and_valid_plane(self) -> None:
        self.assertIn("vrf === 'all' || vrfList.some(v => v.name === vrf)", self.src)

    def test_effect_switches_and_notifies(self) -> None:
        self.assertIn("setVrf(fallback)", self.src)
        self.assertIn("已自动切回", self.src)

    def test_fallback_prefers_default(self) -> None:
        self.assertIn(
            "vrfList.some(v => v.name === 'default') ? 'default' : vrfList[0].name",
            self.src,
        )

    def test_ghost_option_kept_as_safety_net(self) -> None:
        """清单请求失败时保留受控 select 的兜底选项，避免崩成失配。"""
        self.assertIn("<option value={vrf}>{vrf}</option>", self.src)
