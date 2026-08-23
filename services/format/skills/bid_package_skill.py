"""投标文件打包技能。

把项目的导出产物打包为一个 zip：Word 正文（排版后版本优先，若无则现场生成）
+ 已存在的同名 PDF；include_pdf=True 时 PDF 不存在会尝试现场转换。
"""
from __future__ import annotations

import logging
import re
import time
import zipfile
from pathlib import Path

from core.skill_engine.base import Skill, SkillContext, SkillResult

logger = logging.getLogger(__name__)


class BidPackageSkill(Skill):
    name = "bid_package"
    description = "把项目的投标文件打包为 zip 压缩包（Word 正文，可含 PDF）"
    category = "output"
    version = "1.0.0"
    triggers = ["打包投标文件", "文件打包", "打包下载", "打包导出"]

    async def execute(self, ctx: SkillContext) -> SkillResult:
        from sqlalchemy import select

        from services.models import Project

        project_id = str(ctx.parameters.get("project_id") or ctx.project_id or "").strip()
        template = str(ctx.parameters.get("template", "default") or "default")
        include_pdf = bool(ctx.parameters.get("include_pdf", False))

        if not ctx.db:
            return SkillResult(success=False, error="缺少数据库上下文，无法查询项目")
        if not project_id:
            return SkillResult(success=False, error="缺少project_id")

        result = await ctx.db.execute(select(Project).where(Project.id == project_id))
        project = result.scalar_one_or_none()
        if not project:
            return SkillResult(success=False, error="项目不存在")

        safe_name = re.sub(r'[\\/:*?"<>|]', "_", (project.name or "投标文件"))[:50]
        export_dir = Path("./exports")
        export_dir.mkdir(parents=True, exist_ok=True)

        # 1) Word 正文：取本项目最新导出（_formatted 优先），没有则现场生成
        docx_path = self._latest_export(export_dir, safe_name, "_formatted.docx") \
            or self._latest_export(export_dir, safe_name, ".docx")
        if docx_path is None:
            from services.format.skills.bid_docx_export_skill import BidDocxExportSkill

            gen = await BidDocxExportSkill().safe_execute(
                SkillContext(
                    project_id=project_id,
                    db=ctx.db,
                    llm=ctx.llm,
                    parameters={"project_id": project_id, "template": template},
                )
            )
            if not gen.success:
                return SkillResult(success=False, error=f"生成Word失败：{gen.error}")
            docx_path = Path(gen.data["output_path"])

        files: list[tuple[Path, str]] = [(docx_path, f"{safe_name}.docx")]

        # 2) PDF：同名已存在则带上；include_pdf=True 且不存在时尝试现场转换
        warnings: list[str] = []
        pdf_path = docx_path.with_suffix(".pdf")
        if not pdf_path.exists() and include_pdf:
            pdf_result = await self._try_convert_pdf(str(docx_path), str(export_dir))
            if pdf_result:
                pdf_path = Path(pdf_result)
            else:
                warnings.append("PDF 转换失败，打包中仅含 Word（可先调用 pdf_export 或安装 LibreOffice）")
        if pdf_path.exists():
            files.append((pdf_path, f"{safe_name}.pdf"))

        # 3) 打包 zip
        zip_path = export_dir / f"{safe_name}_bundle_{time.strftime('%Y%m%d_%H%M%S')}.zip"
        try:
            with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as zf:
                for src, arcname in files:
                    zf.write(src, arcname)
        except Exception as e:
            return SkillResult(success=False, error=f"打包失败：{e}")

        return SkillResult(
            success=True,
            data={
                "output_path": str(zip_path),
                "filename": f"{safe_name}.zip",
                "files": [{"name": arc, "size": src.stat().st_size} for src, arc in files],
                "total_size": zip_path.stat().st_size,
            },
            warnings=warnings,
        )

    @staticmethod
    def _latest_export(export_dir: Path, safe_name: str, suffix: str) -> Path | None:
        """项目导出文件按 时间戳_修改时间 取最新一份"""
        candidates = list(export_dir.glob(f"{safe_name}_*{suffix}"))
        if not candidates:
            return None
        return max(candidates, key=lambda p: (p.stem, p.stat().st_mtime))

    @staticmethod
    async def _try_convert_pdf(docx_path: str, output_dir: str) -> str | None:
        try:
            from services.format.skills.pdf_export_skill import PdfExportSkill

            result = await PdfExportSkill().safe_execute(
                SkillContext(
                    project_id="",
                    db=None,
                    llm=None,
                    parameters={"input_path": docx_path, "output_dir": output_dir},
                )
            )
            if result.success:
                return (result.data or {}).get("output_path", "")
        except Exception as e:
            logger.warning(f"[打包] PDF 转换异常: {e}")
        return None
