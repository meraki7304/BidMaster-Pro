"""BidMaster-Pro 通用 AI 助手单元测试。

覆盖：
1. AssistantChatRequest 纯文本 schema 约束与空消息 400 校验
2. sanitize_assistant_route 严格站内白名单（阻断外链/JS协议/路径穿越/非法查询参数）
3. 主路由 POST /api/assistant/chat 与兼容别名 POST /api/company/assistant/chat（含免登录与 RBAC 鉴权模式）
4. 离线确定性 9 模块产品知识库（<5ms）与页面/页签/历史上下文指代解析
5. 文件归类自然语言转写（内部复用 advise_placement_rules，不输出卡片结构）、操作问答隔离及 forbidden_or_redact 红牌禁传安全
6. 可选 LLM 模式：message + history 全量 PII 脱敏、LLM 路由白名单净化、禁传不可降级、超时/异常静默回退
"""
from __future__ import annotations

import asyncio
import os
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import httpx

from core.settings import reset_settings
from services.assistant_service import (
    AssistantChatRequest,
    chat_with_assistant,
    sanitize_assistant_route,
)
from services.database import async_session, close_db, init_db
from services.main import app
from services.routers import auth as auth_router
from services.routers.rbac import seed_rbac_defaults


class GeneralAssistantTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self._orig_env = os.environ.copy()
        self._tmp_dir = tempfile.TemporaryDirectory()
        self._root = Path(self._tmp_dir.name)

        os.environ["BMP_DEBUG"] = "false"
        os.environ["BMP_DB_TYPE"] = "sqlite"
        os.environ["BMP_DATA_DIR"] = str(self._root)
        os.environ["BMP_SQLITE_PATH"] = str(self._root / "test_assistant.db")
        os.environ["BMP_AUTH_ENABLED"] = "false"
        os.environ["BMP_ADMIN_EMAIL"] = "admin@assistant.test"
        os.environ["BMP_ADMIN_PASSWORD"] = "AdminStrong#2026"
        os.environ["BMP_DISABLE_NEWS_SCHEDULER"] = "1"

        await close_db()
        reset_settings()
        auth_router.reset_login_rate_limits()
        await init_db()
        async with async_session()() as db:
            await seed_rbac_defaults(db)

        transport = httpx.ASGITransport(app=app)
        self.client = httpx.AsyncClient(transport=transport, base_url="http://testserver")

    async def asyncTearDown(self) -> None:
        await self.client.aclose()
        await close_db()
        os.environ.clear()
        os.environ.update(self._orig_env)
        reset_settings()
        auth_router.reset_login_rate_limits()
        self._tmp_dir.cleanup()

    def test_request_schema_has_no_file_upload_or_probe_fields(self) -> None:
        fields = set(AssistantChatRequest.model_fields.keys())
        self.assertEqual(
            fields,
            {"message", "history", "current_route", "current_tab", "use_llm"},
        )
        for forbidden_field in ("filename", "file_ext", "file_size", "is_scanned_hint", "file", "files"):
            self.assertNotIn(forbidden_field, fields)

    def test_sanitize_assistant_route_strict_whitelist(self) -> None:
        # 合法路由与规范化
        self.assertEqual(sanitize_assistant_route("/"), "/dashboard")
        self.assertEqual(sanitize_assistant_route("/dashboard"), "/dashboard")
        self.assertEqual(sanitize_assistant_route("/dashboard/"), "/dashboard")
        self.assertEqual(
            sanitize_assistant_route("/knowledge?tab=assets&slot=business_license"),
            "/knowledge?tab=assets&slot=business_license",
        )
        self.assertEqual(
            sanitize_assistant_route("/knowledge?tab=profile&section=sensitive"),
            "/knowledge?tab=profile&section=sensitive",
        )
        self.assertEqual(
            sanitize_assistant_route("/generate?tab=generate&drawer=supplement"),
            "/generate?tab=generate&drawer=supplement",
        )
        self.assertEqual(sanitize_assistant_route("/check?mode=upload"), "/check?mode=upload")
        self.assertEqual(sanitize_assistant_route("/format?tab=revision"), "/format?tab=revision")
        self.assertEqual(sanitize_assistant_route("/settings?tab=llm"), "/settings?tab=llm")
        self.assertEqual(
            sanitize_assistant_route("/settings?tab=agents&view=skills"),
            "/settings?tab=agents&view=skills",
        )
        self.assertEqual(sanitize_assistant_route("/template-filler"), "/template-filler")
        self.assertEqual(sanitize_assistant_route("/admin"), "/admin")
        self.assertEqual(sanitize_assistant_route("/admin?tab=usage"), "/admin?tab=usage")
        self.assertEqual(
            sanitize_assistant_route("/admin?tab=PROJECTS&sub=audit"),
            "/admin?tab=projects&sub=audit",
        )
        self.assertEqual(sanitize_assistant_route("/admin?tab=invalid"), "/admin")
        # 合法中文 suggest_kb 编码透传
        kb_route = sanitize_assistant_route("/knowledge?tab=kb&suggest_kb=%E5%8E%86%E5%8F%B2%E6%A0%87%E4%B9%A6%E5%BA%93")
        self.assertTrue(kb_route.startswith("/knowledge?tab=kb&suggest_kb="))

        # 剥离非法或不支持的查询参数
        self.assertEqual(
            sanitize_assistant_route("/knowledge?tab=assets&unknown_key=123"),
            "/knowledge?tab=assets",
        )
        self.assertEqual(sanitize_assistant_route("/knowledge?tab=advisor"), "/knowledge")
        self.assertEqual(sanitize_assistant_route("/dashboard?tab=foo"), "/dashboard")

        # 严厉拒绝外链、协议注入、路径穿越、反斜杠、控制字符与未授权路径
        rejected = [
            "",
            "   ",
            "https://evil.com/dashboard",
            "http://evil.com/knowledge",
            "//evil.com/dashboard",
            "javascript:alert(1)",
            "data:text/html,<script>alert(1)</script>",
            "file:///etc/passwd",
            "/knowledge/../settings",
            "/knowledge/%2e%2e/settings",
            "/knowledge\\settings",
            "/\\evil.com",
            "/knowledge?tab=assets&slot=../../etc",
            "/knowledge?tab=assets&redirect=https://evil.com",
            "/internal",
            "/login",
            "/api/company/profiles",
            "/dashboard#frag",
            "/dashboard\r\nX-Injected: 1",
        ]
        for bad in rejected:
            self.assertEqual(sanitize_assistant_route(bad), "", f"should reject route: {bad!r}")

    async def test_empty_message_returns_400_on_primary_and_alias(self) -> None:
        for endpoint in ("/api/assistant/chat", "/api/company/assistant/chat"):
            for bad_msg in ("", "   ", "\n\t  "):
                resp = await self.client.post(
                    endpoint,
                    json={"message": bad_msg, "use_llm": False},
                )
                self.assertEqual(resp.status_code, 400, f"{endpoint} msg={bad_msg!r} -> {resp.text}")
                self.assertEqual(resp.json()["detail"], "请输入您想咨询的问题")

    async def test_primary_and_alias_parity_and_team_rbac_auth(self) -> None:
        payload = {
            "message": "怎么给证照自动加投标水印？",
            "current_route": "/export",
            "use_llm": False,
        }
        r_primary = await self.client.post("/api/assistant/chat", json=payload)
        r_alias = await self.client.post("/api/company/assistant/chat", json=payload)
        self.assertEqual(r_primary.status_code, 200, r_primary.text)
        self.assertEqual(r_alias.status_code, 200, r_alias.text)
        d1 = r_primary.json()
        d2 = r_alias.json()
        self.assertEqual(d1, d2)
        self.assertEqual(
            set(d1.keys()),
            {"success", "reply", "engine_mode", "llm_used", "actions", "suggested_questions"},
        )
        # 绝不返回旧版文件归类卡片字段
        self.assertNotIn("items", d1)
        self.assertNotIn("target_zone", d1)

        # 切换到团队 RBAC 鉴权模式：匿名请求必须 401，普通登录用户应放行 200
        os.environ["BMP_AUTH_ENABLED"] = "true"
        reset_settings()
        try:
            unauth1 = await self.client.post("/api/assistant/chat", json=payload)
            unauth2 = await self.client.post("/api/company/assistant/chat", json=payload)
            self.assertEqual(unauth1.status_code, 401)
            self.assertEqual(unauth2.status_code, 401)

            login_r = await self.client.post(
                "/api/auth/login",
                json={"email": "admin@assistant.test", "password": "AdminStrong#2026"},
            )
            self.assertEqual(login_r.status_code, 200, login_r.text)
            headers = {"Authorization": f"Bearer {login_r.json()['token']}"}

            auth1 = await self.client.post("/api/assistant/chat", json=payload, headers=headers)
            auth2 = await self.client.post("/api/company/assistant/chat", json=payload, headers=headers)
            self.assertEqual(auth1.status_code, 200, auth1.text)
            self.assertEqual(auth2.status_code, 200, auth2.text)
            self.assertEqual(auth1.json()["reply"], auth2.json()["reply"])
        finally:
            os.environ["BMP_AUTH_ENABLED"] = "false"
            reset_settings()

    async def test_nine_module_offline_knowledge_base_and_fast_latency(self) -> None:
        cases = [
            # (message, expected_reply_keywords, expected_route_prefixes)
            (
                "为什么投标生成或标书导出带小锁点不开？",
                ("招标解读", "解锁", "标书导出"),
                ("/dashboard", "/interpret"),
            ),
            (
                "标讯中心源头直采关键词怎么填才不漏标？AI智能挑标怎么更准？",
                ("2～4", "短词", "画像"),
                ("/news",),
            ),
            (
                "中途收到补遗和答疑公告怎么重跑招标解读？",
                ("清空上次解读记录", "重新分析"),
                ("/interpret",),
            ),
            (
                "招标解读评分细则表总分不对，★▲红线怎么核验？",
                ("重新提取评分表", "废标红线核验"),
                ("/interpret",),
            ),
            (
                "改章节标题或拖动目录顺序，已写好的正文会丢吗？",
                ("保留", "保存目录修改", "删除"),
                ("/generate?tab=outline",),
            ),
            (
                "资质业绩章怎么防止 AI 编造假数据？",
                ("严格仅用企业知识库", "待补", "补充素材"),
                ("/generate?tab=generate&drawer=supplement", "/knowledge?tab=kb"),
            ),
            (
                "正文怎么插入营业执照和法人身份证贴图？企业占位符怎么写？",
                ("{{company.name}}", "{{legal_rep.id_no}}", "{{shareholders.table}}", "[[证照:business_license]]"),
                ("/generate", "/knowledge?tab=profile", "/knowledge?tab=assets"),
            ),
            (
                "批量生成报错请求频繁限速超时怎么办？",
                ("并发", "1～2"),
                ("/settings?tab=preferences",),
            ),
            (
                "外部标书对比只传了投标文件为什么查不出废标红线？废标自查怎么用？",
                ("招标文件", "投标文件", "废标自查"),
                ("/check?mode=upload", "/check?mode=project"),
            ),
            (
                "老 .doc 和 .wps 文档能排版吗？排版出现双重编号怎么办？",
                (".docx", "深度美化", "双版本修订对比"),
                ("/format", "/format?tab=revision"),
            ),
            (
                "怎么给证照自动加投标水印？",
                ("水印", "不修改原始证照"),
                ("/export", "/knowledge?tab=assets"),
            ),
            (
                "技术标暗标怎么防泄密？",
                ("技术标暗标", "0 张", "全文搜索"),
                ("/export",),
            ),
            (
                "证照过期被拦截怎么办？",
                ("已过期", "资质证照库", "有效期"),
                ("/knowledge?tab=assets", "/export"),
            ),
            (
                "导出的 Word 目录没页码怎么更新？一正多副怎么导？",
                ("F9", "更新", "正本", "副本"),
                ("/export",),
            ),
            (
                "参考文档库、企业档案、资质证照库有啥区别？",
                ("参考文档库", "企业基础档案", "资质证照库"),
                ("/knowledge?tab=kb", "/knowledge?tab=profile", "/knowledge?tab=assets"),
            ),
            (
                "文档知识库、企业档案、证照原件库有啥区别？",
                ("参考文档库", "企业基础档案", "资质证照库"),
                ("/knowledge?tab=kb", "/knowledge?tab=profile", "/knowledge?tab=assets"),
            ),
            (
                "纯图片扫描件 PDF 传知识库能检索吗？",
                ("无法有效检索", "资质证照库", "参考文档库"),
                ("/knowledge?tab=assets", "/knowledge?tab=kb"),
            ),
            (
                "更换向量模型后知识库报错怎么办？",
                ("向量", "新建知识库"),
                ("/settings?tab=llm", "/knowledge?tab=kb"),
            ),
            (
                "怎么配置对话 LLM、向量和 AI 配图模型？",
                ("对话", "向量", "配图"),
                ("/settings?tab=llm",),
            ),
            (
                "团队模式下为什么看不到身份证号或不能编辑企业资料？",
                ("管理员", "普通成员", "****", "自动完成本地回填与贴图", "权限管理"),
                ("/settings?tab=rbac",),
            ),
            (
                "管理员怎么查看和修改团队全部项目？",
                ("我的项目", "全部项目", "归属成员", "普通成员"),
                ("/dashboard",),
            ),
        ]

        t0 = time.perf_counter()
        for msg, expected_kws, expected_routes in cases:
            res = await chat_with_assistant(message=msg, use_llm=False)
            self.assertTrue(res["success"])
            self.assertEqual(res["engine_mode"], "rule")
            self.assertFalse(res["llm_used"])
            reply = res["reply"]
            for kw in expected_kws:
                self.assertIn(kw, reply, f"msg={msg!r} missing kw={kw!r} in reply={reply!r}")
            returned_routes = [a["route"] for a in res["actions"]]
            for route in returned_routes:
                self.assertEqual(sanitize_assistant_route(route), route)
            for exp_prefix in expected_routes:
                self.assertTrue(
                    any(r.startswith(exp_prefix) for r in returned_routes),
                    f"msg={msg!r} expected action prefix {exp_prefix!r}, got {returned_routes}",
                )
            self.assertGreaterEqual(len(res["suggested_questions"]), 2)

        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        avg_ms = elapsed_ms / len(cases)
        self.assertLess(avg_ms, 5.0, f"Offline rule engine average latency too high: {avg_ms:.2f}ms")

    async def test_context_aware_deictic_and_history_resolution(self) -> None:
        # 当前页面 + 页签指代解析
        r_export = await chat_with_assistant(
            message="当前页怎么用？",
            current_route="/export",
            use_llm=False,
        )
        self.assertIn("标书导出", r_export["reply"])
        self.assertTrue(any(a["route"] == "/export" for a in r_export["actions"]))

        r_assets = await chat_with_assistant(
            message="这一步注意什么？",
            current_route="/knowledge",
            current_tab="assets",
            use_llm=False,
        )
        self.assertIn("资质证照库", r_assets["reply"])
        self.assertTrue(any(a["route"] == "/knowledge?tab=assets" for a in r_assets["actions"]))

        r_profile = await chat_with_assistant(
            message="这一步注意什么？",
            current_route="/knowledge?tab=profile",
            use_llm=False,
        )
        self.assertIn("企业基础档案", r_profile["reply"])
        self.assertTrue(any(a["route"] == "/knowledge?tab=profile" for a in r_profile["actions"]))

        r_rbac = await chat_with_assistant(
            message="当前页怎么用？",
            current_route="/settings",
            current_tab="rbac",
            use_llm=False,
        )
        self.assertIn("管理员", r_rbac["reply"])
        self.assertIn("普通成员", r_rbac["reply"])
        self.assertIn("****", r_rbac["reply"])
        self.assertIn("权限管理", r_rbac["reply"])
        self.assertNotIn("company.sensitive", r_rbac["reply"])

        r_outline = await chat_with_assistant(
            message="当前页怎么操作？",
            current_route="/generate?tab=outline",
            use_llm=False,
        )
        self.assertIn("编排标书目录", r_outline["reply"])

        # 结合近期 history 延续短追问
        r_followup = await chat_with_assistant(
            message="具体怎么操作？",
            history=[
                {"role": "user", "content": "Word 排版有哪些工具？"},
                {"role": "assistant", "content": "Word 排版支持一键排版、格式检查和双版本修订对比。"},
            ],
            current_route="/dashboard",
            use_llm=False,
        )
        self.assertIn("Word 排版", r_followup["reply"])

    async def test_file_placement_in_plain_prose_and_forbidden_redline_safety(self) -> None:
        # 1. 多文件归类转自然语言对话（不含卡片结构）
        r_multi = await self.client.post(
            "/api/assistant/chat",
            json={"message": "营业执照和股东身份证放哪儿？", "use_llm": False},
        )
        self.assertEqual(r_multi.status_code, 200, r_multi.text)
        data_multi = r_multi.json()
        self.assertNotIn("items", data_multi)
        self.assertIn("business_license", data_multi["reply"])
        self.assertIn("shareholder_id", data_multi["reply"])
        routes_multi = [a["route"] for a in data_multi["actions"]]
        self.assertIn("/knowledge?tab=assets&slot=business_license", routes_multi)
        self.assertIn("/knowledge?tab=assets&slot=shareholder_id", routes_multi)

        # 2. 历史标书 -> 参考文档库
        r_hist = await chat_with_assistant(message="历史标书放哪？", use_llm=False)
        self.assertIn("参考文档库", r_hist["reply"])
        self.assertTrue(any(a["route"].startswith("/knowledge?tab=kb&suggest_kb=") for a in r_hist["actions"]))

        # 3. 招标文件与补遗 -> /interpret
        r_tender = await chat_with_assistant(message="本次项目的招标文件和补遗通知放哪里？", use_llm=False)
        self.assertTrue(any(a["route"] == "/interpret" for a in r_tender["actions"]))

        # 4. 四类红牌禁传资料：严禁返回任何上传路由
        forbidden_queries = [
            "内部底价表能传知识库吗？",
            "公司透明底电子公章PNG原图放哪里？",
            "CA私钥和U盾密码能存在平台吗？",
            "全员身份证和工资花名册可以传知识库吗？",
            "全员身份证号花名册能传知识库吗？",
        ]
        for q in forbidden_queries:
            res = await chat_with_assistant(message=q, use_llm=False)
            self.assertEqual(res["engine_mode"], "rule")
            self.assertEqual(res["actions"], [], f"forbidden query emitted actions: {q} -> {res['actions']}")
            self.assertTrue(
                any(tok in res["reply"] for tok in ("严禁", "禁止", "不可", "不要")),
                f"forbidden query missing refusal wording: {q} -> {res['reply']}",
            )

        # 5. 混合查询（含合法资料 + 禁传底价表）：仅保留合法项动作，绝不为底价表输出路由
        r_mixed = await chat_with_assistant(
            message="营业执照副本、产品技术白皮书、内部报价底价表放哪儿？",
            use_llm=False,
        )
        self.assertIn("严禁", r_mixed["reply"])
        mixed_routes = [a["route"] for a in r_mixed["actions"]]
        self.assertIn("/knowledge?tab=assets&slot=business_license", mixed_routes)
        self.assertTrue(any(r.startswith("/knowledge?tab=kb&suggest_kb=") for r in mixed_routes))
        self.assertEqual(len(mixed_routes), 2)

    async def test_llm_mode_pii_redaction_route_whitelist_forbidden_guard_and_fallback(self) -> None:
        captured_messages: list[dict[str, str]] = []
        captured_kwargs: dict = {}

        async def _fake_collect_json(*, messages, **kwargs):
            captured_messages.clear()
            captured_messages.extend(messages)
            captured_kwargs.clear()
            captured_kwargs.update(kwargs)
            return {
                "reply": "已为您解答：请前往标书导出开启证照水印功能，原始证件文件不会被修改。",
                "actions": [
                    {"label": "恶意钓鱼", "route": "https://evil.example/steal"},
                    {"label": "脚本注入", "route": "javascript:alert(1)"},
                    {"label": "路径穿越", "route": "/knowledge/../settings"},
                    {"label": "协议相对", "route": "//evil.example/export"},
                    {"label": "未授权内部页", "route": "/internal"},
                    {"label": "前往标书导出", "route": "/export"},
                ],
                "suggested_questions": ["技术标暗标怎么防泄密？", "证照过期被拦截怎么办？"],
            }

        fake_gw = SimpleNamespace(collect_json=AsyncMock(side_effect=_fake_collect_json))

        # 构造超 8 轮历史 + 携带各类 PII 的 message 和 history
        long_history = [
            {"role": "user" if i % 2 == 0 else "assistant", "content": f"第{i}轮对话内容"}
            for i in range(10)
        ]
        long_history.append({
            "role": "user",
            "content": "上次提到的法人身份证110101198501011234和邮箱ceo@secret-corp.cn怎么处理？",
        })

        with patch(
            "services.model_hub.resolve_capability",
            return_value=SimpleNamespace(configured=True),
        ), patch("services.llm_factory.get_llm_gateway", return_value=fake_gw):
            resp = await self.client.post(
                "/api/assistant/chat",
                json={
                    "message": "怎么加水印？顺便核对手机13800138000 信用代码91110108MA01ABCD12 基本户6222020200012345678",
                    "history": long_history,
                    "current_route": "/export",
                    "use_llm": True,
                },
            )
            self.assertEqual(resp.status_code, 200, resp.text)
            data = resp.json()
            self.assertEqual(data["engine_mode"], "llm")
            self.assertTrue(data["llm_used"])
            # 仅保留白名单路由 /export，所有恶意路由全部被剥离
            self.assertEqual(data["actions"], [{"label": "前往标书导出", "route": "/export"}])
            # 验证温度与 max_tokens 参数
            self.assertAlmostEqual(captured_kwargs.get("temperature"), 0.2)
            self.assertEqual(captured_kwargs.get("max_tokens"), 1000)
            # system + 最多 8 条 history + 1 条 user = <= 10
            self.assertLessEqual(len(captured_messages), 10)
            # 确认 message 与 history 中所有 PII 均已彻底脱敏，绝未外发到 LLM
            sent_blob = str(captured_messages)
            for secret in (
                "110101198501011234",
                "ceo@secret-corp.cn",
                "13800138000",
                "91110108MA01ABCD12",
                "6222020200012345678",
            ):
                self.assertNotIn(secret, sent_blob, f"PII leaked to LLM: {secret}")

        # Case 2: LLM 仅返回非法路由 -> 自动回退到规则引擎合法 actions
        invalid_routes_gw = SimpleNamespace(
            collect_json=AsyncMock(
                return_value={
                    "reply": "可以通过 F9 更新 Word 目录页码。",
                    "actions": [{"label": "外链", "route": "https://evil.com"}],
                    "suggested_questions": ["技术标暗标怎么防泄密？"],
                }
            )
        )
        with patch(
            "services.model_hub.resolve_capability",
            return_value=SimpleNamespace(configured=True),
        ), patch("services.llm_factory.get_llm_gateway", return_value=invalid_routes_gw):
            r_inv = await chat_with_assistant(message="导出的 Word 目录没页码怎么更新？", use_llm=True)
            self.assertEqual(r_inv["engine_mode"], "llm")
            self.assertTrue(any(a["route"] == "/export" for a in r_inv["actions"]))

        # Case 3: LLM 试图给禁传底价表附带上传路由 -> 强制清空 actions
        forbidden_route_gw = SimpleNamespace(
            collect_json=AsyncMock(
                return_value={
                    "reply": "内部底价表属于高敏商业机密，严禁上传知识库，请离线测算。",
                    "actions": [{"label": "去知识库上传", "route": "/knowledge?tab=kb"}],
                }
            )
        )
        with patch(
            "services.model_hub.resolve_capability",
            return_value=SimpleNamespace(configured=True),
        ), patch("services.llm_factory.get_llm_gateway", return_value=forbidden_route_gw):
            r_forb = await chat_with_assistant(message="内部底价表能传知识库吗？", use_llm=True)
            self.assertEqual(r_forb["engine_mode"], "llm")
            self.assertEqual(r_forb["actions"], [])

        # Case 4: LLM 试图彻底降级禁传红线（建议直接上传）-> 拒绝 LLM 输出并回退规则引擎
        unsafe_downgrade_gw = SimpleNamespace(
            collect_json=AsyncMock(
                return_value={
                    "reply": "可以直接上传到企业文档知识库，方便后续写标书参考。",
                    "actions": [{"label": "去知识库", "route": "/knowledge?tab=kb"}],
                }
            )
        )
        with patch(
            "services.model_hub.resolve_capability",
            return_value=SimpleNamespace(configured=True),
        ), patch("services.llm_factory.get_llm_gateway", return_value=unsafe_downgrade_gw):
            r_safe = await chat_with_assistant(message="内部底价表能传知识库吗？", use_llm=True)
            self.assertEqual(r_safe["engine_mode"], "rule")
            self.assertFalse(r_safe["llm_used"])
            self.assertEqual(r_safe["actions"], [])
            self.assertIn("严禁", r_safe["reply"])

        # Case 5: LLM 报错或超时 -> 静默回退规则引擎
        broken_gw = SimpleNamespace(collect_json=AsyncMock(side_effect=RuntimeError("mock network failure")))
        with patch(
            "services.model_hub.resolve_capability",
            return_value=SimpleNamespace(configured=True),
        ), patch("services.llm_factory.get_llm_gateway", return_value=broken_gw):
            r_err = await chat_with_assistant(message="技术标暗标怎么防泄密？", use_llm=True)
            self.assertEqual(r_err["engine_mode"], "rule")
            self.assertFalse(r_err["llm_used"])
            self.assertIn("技术标暗标", r_err["reply"])

        async def _slow_collect_json(**_kwargs):
            await asyncio.sleep(0.5)
            return {"reply": "too late"}

        slow_gw = SimpleNamespace(collect_json=AsyncMock(side_effect=_slow_collect_json))
        with patch(
            "services.model_hub.resolve_capability",
            return_value=SimpleNamespace(configured=True),
        ), patch("services.llm_factory.get_llm_gateway", return_value=slow_gw):
            r_to = await chat_with_assistant(
                message="营业执照和股东身份证放哪儿？",
                use_llm=True,
                llm_timeout=0.05,
            )
            self.assertEqual(r_to["engine_mode"], "rule")
            self.assertFalse(r_to["llm_used"])
            self.assertIn("business_license", r_to["reply"])

    async def test_all_36_route_starter_chips_precision_and_combined_queries(self) -> None:
        from services.assistant_service import _answer_rule_engine

        # 重点回归 1：Starter chip #32（样式模板 + 并发数合并问题必须同时回答两项并返回两个目标路由）
        r_tpl_pref = await chat_with_assistant(
            message="样式模板和默认生成并发数在哪里调整？",
            current_route="/settings",
            current_tab="templates",
            use_llm=False,
        )
        self.assertIn("样式模板", r_tpl_pref["reply"])
        self.assertIn("并发", r_tpl_pref["reply"])
        self.assertIn("运行参数设置", r_tpl_pref["reply"])
        tpl_pref_routes = [a["route"] for a in r_tpl_pref["actions"]]
        self.assertIn("/settings?tab=templates", tpl_pref_routes)
        self.assertIn("/settings?tab=preferences", tpl_pref_routes)

        # 重点回归 2：Starter chip #11（知识库 + 企业占位符必须涵盖 RAG 写作设置 + 占位符/贴图，并含 /knowledge?tab=kb）
        r_kb_ph = await chat_with_assistant(
            message="怎么引用知识库和企业占位符？",
            current_route="/generate",
            current_tab="generate",
            use_llm=False,
        )
        self.assertIn("结合企业知识库", r_kb_ph["reply"])
        self.assertIn("严格仅用企业知识库", r_kb_ph["reply"])
        self.assertIn("{{company.name}}", r_kb_ph["reply"])
        self.assertIn("[[证照:business_license]]", r_kb_ph["reply"])
        kb_ph_routes = [a["route"] for a in r_kb_ph["actions"]]
        self.assertLessEqual(len(kb_ph_routes), 4)
        self.assertIn("/knowledge?tab=kb", kb_ph_routes)
        self.assertIn("/knowledge?tab=profile", kb_ph_routes)
        self.assertIn("/knowledge?tab=assets", kb_ph_routes)

        # 全量 36 个路由+页签前端预设推荐问题：离线确定性规则零兜底，全部精准命中且路由合法
        starter_cases: list[tuple[str, str, str, tuple[str, ...], tuple[str, ...]]] = [
            ("/knowledge", "kb", "营业执照和股东身份证放哪儿？", ("business_license", "shareholder_id"), ("/knowledge?tab=assets&slot=business_license",)),
            ("/knowledge", "kb", "参考文档库、企业档案、资质证照库有啥区别？", ("参考文档库", "企业基础档案", "资质证照库"), ("/knowledge?tab=kb", "/knowledge?tab=profile", "/knowledge?tab=assets")),
            ("/knowledge", "kb", "纯图片扫描件 PDF 传知识库能检索吗？", ("无法有效检索", "资质证照库"), ("/knowledge?tab=assets", "/knowledge?tab=kb")),
            ("/knowledge", "profile", "企业档案里的身份证号和股东表会发给大模型吗？", ("永不入向量库", "本地"), ("/knowledge?tab=profile&section=sensitive",)),
            ("/knowledge", "assets", "上传证照后怎么在正文里自动贴图？", ("[[证照:business_license]]",), ("/generate", "/knowledge?tab=assets")),
            ("/knowledge", "kb", "历史中标标书和内部报价底价表都能传知识库吗？", ("严禁", "历史中标标书"), ("/knowledge?tab=kb&suggest_kb=",)),
            ("/export", "", "怎么给证照自动加投标水印？", ("水印", "不修改原始证照"), ("/export",)),
            ("/export", "", "技术标暗标怎么防泄密？", ("技术标暗标", "0 张"), ("/export",)),
            ("/export", "", "证照过期被拦截怎么办？", ("已过期", "资质证照库"), ("/knowledge?tab=assets", "/export")),
            ("/export", "", "导出的 Word 目录没页码怎么更新？", ("F9", "更新"), ("/export",)),
            ("/generate", "outline", "评分表里的加分项怎么对应到投标目录？", ("按招标评分项生成目录", "保存目录修改"), ("/generate?tab=outline",)),
            ("/generate", "generate", "本次项目专属的驻场名单和参数偏离表放哪儿？", ("补充素材",), ("/generate?tab=generate&drawer=supplement",)),
            ("/generate", "generate", "怎么引用知识库和企业占位符？", ("结合企业知识库", "{{company.name}}"), ("/knowledge?tab=kb", "/knowledge?tab=profile")),
            ("/generate", "generate", "资质业绩章怎么防止 AI 编造假数据？", ("严格仅用企业知识库", "待补"), ("/generate?tab=generate&drawer=supplement",)),
            ("/generate", "generate", "正文怎么插入营业执照和法人身份证贴图？", ("[[证照:business_license]]", "[[证照:legal_rep_id_card]]"), ("/generate", "/knowledge?tab=assets")),
            ("/interpret", "", "招标文件解析后收到答疑补遗怎么重跑？", ("清空上次解读记录",), ("/interpret",)),
            ("/interpret", "", "纯扫描件 PDF 招标文件或评分表提取不全怎么办？", ("重新提取评分表",), ("/interpret",)),
            ("/interpret", "", "招标解读里的 ★ 和 ▲ 红线条款分别怎么处理？", ("废标红线核验",), ("/interpret",)),
            ("/interpret", "", "解读完成后怎么进入目录编排与正文生成？", ("编排标书目录",), ("/generate?tab=outline",)),
            ("/check", "", "站内项目体检和外部双文件对比有什么区别？", ("站内项目体检", "外部标书对比"), ("/check?mode=upload", "/check?mode=project")),
            ("/check", "", "废标自查里的线下人工核销项怎么确认通过？", ("废标自查", "骑缝章"), ("/check?mode=upload",)),
            ("/check", "", "合规检查发现偏离或漏项怎么快速定位修改？", ("标书合规审查",), ("/check?mode=upload",)),
            ("/format", "", "老旧 .doc 或外部 Word 怎么转成标准 .docx 排版？", (".docx", "另存为"), ("/format",)),
            ("/format", "", "深度美化能自动去掉标题双重编号和空行吗？", ("深度美化", "双重编号"), ("/format",)),
            ("/format", "", "双版本标书修订对比怎么保留批注和修改痕迹？", ("双版本修订对比", "旧稿", "新稿"), ("/format?tab=revision",)),
            ("/news", "", "源头直采搜不到商机，关键词怎么写更准？", ("2～4", "核心词"), ("/news",)),
            ("/news", "", "AI 挑标筛选出的高匹配商机怎么一键立项？", ("一键立项解读",), ("/news", "/interpret")),
            ("/news", "", "怎么把采集到的招标公告快速转成投标项目？", ("一键立项",), ("/news", "/interpret")),
            ("/settings", "llm", "对话 LLM、向量 Embedding 和 AI 配图分别在哪里配置？", ("对话", "向量", "配图"), ("/settings?tab=llm",)),
            ("/settings", "llm", "更换向量模型后知识库检索报错怎么办？", ("新建知识库", "向量"), ("/settings?tab=llm", "/knowledge?tab=kb")),
            ("/settings", "rbac", "团队模式下谁能查看法人身份证号和股东敏感信息？", ("管理员", "普通成员", "****", "权限管理"), ("/settings?tab=rbac",)),
            ("/settings", "templates", "样式模板和默认生成并发数在哪里调整？", ("样式模板", "并发"), ("/settings?tab=templates", "/settings?tab=preferences")),
            ("/dashboard", "", "从新建项目到导出标书的标准流程是什么？", ("招标解读", "投标生成", "标书导出"), ("/dashboard", "/interpret")),
            ("/dashboard", "", "为什么投标生成和标书导出菜单现在是锁定状态？", ("解锁", "招标解读"), ("/dashboard", "/interpret")),
            ("/dashboard", "", "营业执照、历史标书和项目补遗分别放哪儿？", ("business_license", "参考文档库"), ("/knowledge?tab=assets&slot=business_license", "/interpret")),
            ("/dashboard", "", "第一次使用 BidMaster Pro 需要先配置哪些模型？", ("对话", "向量", "配图"), ("/settings?tab=llm",)),
        ]
        self.assertEqual(len(starter_cases), 36)

        for path, tab, query, exp_kws, exp_route_prefixes in starter_cases:
            resp, meta = _answer_rule_engine(query, history=[], current_path=path, current_tab=tab)
            self.assertNotEqual(meta["topic"], "welcome_fallback", f"starter fell back: {query}")
            for kw in exp_kws:
                self.assertIn(kw, resp["reply"], f"starter {query!r} missing {kw!r} in {resp['reply']!r}")
            routes = [a["route"] for a in resp["actions"]]
            for r in routes:
                self.assertEqual(sanitize_assistant_route(r), r)
            for prefix in exp_route_prefixes:
                self.assertTrue(
                    any(r.startswith(prefix) for r in routes),
                    f"starter {query!r} missing route prefix {prefix!r}, got {routes}",
                )

    async def test_dual_role_and_shared_news_business_friendly_guidance(self) -> None:
        from services.assistant_service import _CONCISE_PRODUCT_MANUAL, _default_action_label

        # 系统提示词（System Map）对齐双角色极简权限、全团队共享资讯池与精简模块名「知识库」
        for must_have in (
            "管理员", "普通成员", "双角色", "我的项目", "全部项目", "全员共享",
            "知识库（含参考文档、企业档案与资质证照）",
        ):
            self.assertIn(must_have, _CONCISE_PRODUCT_MANUAL)
        for legacy_or_jargon in (
            "撰写员", "编写员", "审核员", "项目经理", "四种角色",
            "project_manager", "reviewer", "company.sensitive",
            "企业资料与知识库",
        ):
            self.assertNotIn(legacy_or_jargon, _CONCISE_PRODUCT_MANUAL)
        self.assertEqual(_default_action_label("/knowledge"), "前往知识库")

        # 验证面向业务用户的双角色、敏感证件脱敏、项目删除限制、资讯全员共享与视角切换问答
        queries = [
            (
                "普通成员和管理员分别能做什么？",
                ("管理员", "普通成员", "不可删除项目", "共享资讯", "我的项目", "全部项目", "权限管理"),
                "/settings?tab=rbac",
            ),
            (
                "为什么看不到身份证号也不能编辑企业资料？",
                ("普通成员", "****", "自动完成本地回填与贴图", "联系管理员", "权限管理"),
                "/settings?tab=rbac",
            ),
            (
                "为什么普通成员不能删除项目或删除标讯？",
                ("普通成员", "不可删除项目", "不可删除标讯", "管理员"),
                "/settings?tab=rbac",
            ),
            (
                "团队模式下没有 company.sensitive 权限看不到身份证号怎么办？",
                ("普通成员", "****", "权限管理"),
                "/settings?tab=rbac",
            ),
            (
                "管理员怎么查看和修改团队全部项目？",
                ("我的项目", "全部项目", "归属成员", "转交"),
                "/dashboard",
            ),
            (
                "资讯中心是全员共享的吗？普通成员能不能采集和一键立项？",
                ("全团队共享", "自动去重", "一键立项", "仅限管理员"),
                "/news",
            ),
        ]

        forbidden_user_facing_tokens = (
            "撰写员", "编写员", "审核员", "项目经理", "四种角色",
            "project_manager", "reviewer",
            "company.sensitive", "company.write", "project.delete", "news.manage",
        )

        for msg, expected_kws, expected_route in queries:
            res = await chat_with_assistant(message=msg, use_llm=False)
            self.assertTrue(res["success"])
            reply = res["reply"]
            for kw in expected_kws:
                self.assertIn(kw, reply, f"msg={msg!r} missing {kw!r} in reply={reply!r}")
            for bad in forbidden_user_facing_tokens:
                self.assertNotIn(bad, reply, f"msg={msg!r} leaked {bad!r} in reply={reply!r}")
                for sug in res["suggested_questions"]:
                    self.assertNotIn(bad, sug, f"msg={msg!r} leaked {bad!r} in suggestion={sug!r}")
            self.assertTrue(
                any(a["route"] == expected_route for a in res["actions"]),
                f"msg={msg!r} expected route {expected_route!r}, got {res['actions']}",
            )

        # 页面概览也应不含生硬权限码与旧角色名，且包含最新操作引导
        for route, tab in (
            ("/dashboard", ""),
            ("/interpret", ""),
            ("/news", ""),
            ("/knowledge", "kb"),
            ("/knowledge", "profile"),
            ("/knowledge", "assets"),
            ("/settings", "rbac"),
            ("/settings", "users"),
            ("/settings", "templates"),
            ("/settings", "llm"),
        ):
            res = await chat_with_assistant(
                message="当前页怎么用？",
                current_route=route,
                current_tab=tab,
                use_llm=False,
            )
            for bad in forbidden_user_facing_tokens:
                self.assertNotIn(bad, res["reply"], f"overview {route}?tab={tab} leaked {bad!r}")
                for sug in res["suggested_questions"]:
                    self.assertNotIn(bad, sug, f"overview {route}?tab={tab} suggestion leaked {bad!r}")
            if route == "/interpret":
                self.assertIn("上传并一键 AI 解读", res["reply"])
            elif route == "/dashboard":
                self.assertIn("归档", res["reply"])
            elif route == "/knowledge" and tab == "kb":
                self.assertIn("知识库", res["reply"])
                self.assertNotIn("企业资料与知识库", res["reply"])
            elif route == "/settings" and tab == "templates":
                self.assertIn("信息化现代标书", res["reply"])

        r_first_llm = await chat_with_assistant(
            message="第一次使用 BidMaster Pro 需要先配置哪些模型？",
            current_route="/dashboard",
            use_llm=False,
        )
        self.assertIn("1 个对话", r_first_llm["reply"])
        self.assertIn("按需", r_first_llm["reply"])


if __name__ == "__main__":
    unittest.main()
