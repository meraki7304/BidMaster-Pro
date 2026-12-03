"""标讯标题与正文清洗：源站高亮标签、页面杂项与脱敏占位。"""
from __future__ import annotations

import unittest

from services.models import CrawlResult
from services.news.extractor import build_structured_notice
from services.news.html_cleaner import clean_inline_text, clean_masked_field, strip_page_noise
from services.news.identity import content_id
from services.routers.news import _serialize_notice

HIGHLIGHT_TITLE = "河南大学附属中学<em style='color:#FF2626;font-style:normal;'>心理咨询</em>室改扩建项目-变更公告"
CLEAN_TITLE = "河南大学附属中学心理咨询室改扩建项目-变更公告"

NOISY_CONTENT = "\n\n".join(
    [
        CLEAN_TITLE,
        "收藏",
        "打印",
        "转载",
        "字小",
        "字大+",
        "基本信息",
        "信息类型：变更通知",
        "项目名称：******[查看]",
        "招标联系电话：******[查看]",
        "本项目采购产品推荐合作供应商（点击产品名称查看更多合作供应商）",
        "点击加入供采通，创建供应商名片",
        "公司名称",
        "某某数字技术股份有限公司",
        "招标文件下载",
        "我要报名",
        "免登录浏览次数已用完，正文中****为隐藏内容，微信扫码登录后免费查看完整商机。",
        "一、合同编号：N******",
        "联系人：张三 ******[查看]",
    ]
)


class CleanInlineTextTest(unittest.TestCase):
    def test_strips_highlight_tags_and_entities(self) -> None:
        self.assertEqual(clean_inline_text(HIGHLIGHT_TITLE), CLEAN_TITLE)
        self.assertEqual(clean_inline_text("A&amp;B&nbsp;项目 <b>招标</b>  公告"), "A&B 项目 招标 公告")
        self.assertEqual(
            clean_inline_text("&lt;em&gt;心理&lt;/em&gt;咨询服务"),
            "心理咨询服务",
        )

    def test_keeps_plain_text_and_non_tag_angle_brackets(self) -> None:
        self.assertEqual(clean_inline_text("预算金额<100万元的采购项目"), "预算金额<100万元的采购项目")
        self.assertEqual(clean_inline_text(None), "")

    def test_fingerprint_matches_between_raw_and_cleaned_title(self) -> None:
        self.assertEqual(content_id(HIGHLIGHT_TITLE), content_id(CLEAN_TITLE))


class CleanMaskedFieldTest(unittest.TestCase):
    def test_masked_placeholders_become_empty(self) -> None:
        for raw in ("******[查看]", "******", " ＊＊＊ ", None, ""):
            self.assertEqual(clean_masked_field(raw), "", raw)

    def test_keeps_real_value_and_strips_inline_mask(self) -> None:
        self.assertEqual(clean_masked_field("某某市第一中学"), "某某市第一中学")
        self.assertEqual(clean_masked_field("<em>某某</em>局******[查看]"), "某某局")


class StripPageNoiseTest(unittest.TestCase):
    def test_removes_toolbar_ads_login_prompts_and_masked_fields(self) -> None:
        cleaned = strip_page_noise(NOISY_CONTENT)
        for noise in ("收藏", "打印", "字小", "字大+", "基本信息", "[查看]", "项目名称", "招标联系电话",
                      "推荐合作供应商", "供采通", "某某数字技术", "招标文件下载", "我要报名", "免登录"):
            self.assertNotIn(noise, cleaned)
        self.assertTrue(cleaned.startswith(CLEAN_TITLE))
        self.assertIn("信息类型：变更通知", cleaned)
        # 只脱敏了部分内容的行保留可读部分
        self.assertIn("一、合同编号：N******", cleaned)
        self.assertIn("联系人：张三", cleaned)
        self.assertNotIn("\n\n\n", cleaned)

    def test_toolbar_on_single_line_is_removed(self) -> None:
        cleaned = strip_page_noise("收藏 打印 转载 字小 字大+\n基本信息\n一、项目概况")
        self.assertEqual(cleaned, "一、项目概况")

    def test_clean_content_is_returned_unchanged(self) -> None:
        text = "一、基本信息\n\n基本信息\n\n| 项目名称 | 数据中心 |\n| --- | --- |\n\n\n联系人：李四  \n点击[查看]附件"
        self.assertEqual(strip_page_noise(text), text)
        self.assertEqual(strip_page_noise(None), "")

    def test_ad_block_without_end_marker_only_drops_heading(self) -> None:
        text = "本项目采购产品推荐合作供应商（点击产品名称查看更多合作供应商）\n一、采购需求\n二、评分办法"
        self.assertEqual(strip_page_noise(text), "一、采购需求\n二、评分办法")


class NoticeCleaningIntegrationTest(unittest.TestCase):
    def test_build_structured_notice_cleans_before_ingest(self) -> None:
        notice = build_structured_notice(
            title=HIGHLIGHT_TITLE,
            url="https://www.chinamae.com/notice/1",
            source="机电设备采购平台",
            detail_text=NOISY_CONTENT,
        )
        self.assertEqual(notice["title"], CLEAN_TITLE)
        self.assertEqual(notice["content_id"], content_id(CLEAN_TITLE))
        self.assertNotIn("[查看]", notice["content"])
        self.assertNotIn("字大+", notice["content"])

    def test_serialize_notice_cleans_legacy_rows(self) -> None:
        row = CrawlResult(
            id="legacy-1",
            task_id="task-1",
            title=HIGHLIGHT_TITLE,
            url="https://www.chinamae.com/notice/1",
            content=NOISY_CONTENT,
            purchaser="******[查看]",
        )
        data = _serialize_notice(row, include_full_content=True)
        self.assertEqual(data["title"], CLEAN_TITLE)
        self.assertIsNone(data["purchaser"])
        self.assertNotIn("字小", data["brief_text"])
        self.assertNotIn("[查看]", data["brief_text"])
        self.assertNotIn("[查看]", data["content"])
        # 序列化不回写 ORM 行，历史数据保持原样
        self.assertEqual(row.title, HIGHLIGHT_TITLE)


if __name__ == "__main__":
    unittest.main()
