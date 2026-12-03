"""投标文件打包技能。

把项目的导出产物打包为一个 zip：Word 正文（支持按当前所选模板实时重新生成或复用最新排版件）
+ 同名高保真 PDF（include_pdf=True 时自动转换）。
"""
from __future__ import annotations

import logging
import re
import time
import zipfile
from pathlib import Path

from core.settings import get_settings
from core.skill_engine.base import Skill, SkillContext, SkillResult

logger = logging.getLogger(__name__)


class BidPackageSkill(Skill):
    name = "bid_package"
    description = "把项目的投标文件打包为 zip 压缩包（含排版后 Word 与高保真 PDF）"
    category = "output"
    version = "1.1.0"
    triggers = ["打包投标文件", "文件打包", "打包下载", "打包导出"]

    async def execute(self, ctx: SkillContext) -> SkillResult:
        from sqlalchemy import select

        from services.format.skills.bid_docx_export_skill import (
            export_project_volumes,
            normalize_export_template,
        )
        from services.models import Project

        project_id = str(ctx.parameters.get("project_id") or ctx.project_id or "").strip()
        raw_template = ctx.parameters.get("template")
        copy_type = str(ctx.parameters.get("copy_type") or "").strip() or None
        include_pdf = bool(ctx.parameters.get("include_pdf", True))
        fresh_export = bool(ctx.parameters.get("fresh_export", False))
        split_volumes = bool(ctx.parameters.get("split_volumes", False))

        if not ctx.db:
            return SkillResult(success=False, error="缺少数据库上下文，无法查询项目")
        if not project_id:
            return SkillResult(success=False, error="缺少project_id")

        result = await ctx.db.execute(select(Project).where(Project.id == project_id))
        project = result.scalar_one_or_none()
        if not project:
            return SkillResult(success=False, error="项目不存在")

        if not raw_template and isinstance(project.config, dict) and project.config.get("export_template"):
            raw_template = project.config.get("export_template")
        template = normalize_export_template(raw_template)

        if split_volumes:
            vol_kwargs: dict = {
                "template": template,
                "include_pdf": include_pdf,
                "copy_type": copy_type,
                "llm": ctx.llm,
            }
            for forward_key in (
                "company_profile_id",
                "enable_watermark",
                "watermark_text",
                "allow_expired_certs",
            ):
                if forward_key in ctx.parameters and ctx.parameters[forward_key] is not None:
                    vol_kwargs[forward_key] = ctx.parameters[forward_key]
            try:
                vol_res = await export_project_volumes(project_id, ctx.db, **vol_kwargs)
            except (LookupError, ValueError) as exc:
                return SkillResult(success=False, error=str(exc))
            except Exception as exc:
                return SkillResult(success=False, error=f"分册打包失败：{exc}")

            return SkillResult(
                success=True,
                data={
                    "output_path": vol_res["zip_path"],
                    "zip_path": vol_res["zip_path"],
                    "filename": vol_res["zip_filename"],
                    "zip_filename": vol_res["zip_filename"],
                    "template": vol_res["template"],
                    "split_volumes": True,
                    "volumes": vol_res["volumes"],
                    "generated_chapters": vol_res.get("generated_chapters", ""),
                    "files": vol_res.get("files", []),
                    "total_size": vol_res.get("total_size", 0),
                },
                warnings=vol_res.get("warnings") or [],
            )

        safe_name = re.sub(r'[\\/:*?"<>|]', "_", (project.name or "投标文件"))[:50]
        export_dir = get_settings().get_exports_dir() / str(project.id)
        export_dir.mkdir(parents=True, exist_ok=True)

        docx_path: Path | None = None
        generated_chapters = ""
        if not fresh_export:
            docx_path = self._latest_export(export_dir, safe_name, "_formatted.docx") \
                or self._latest_export(export_dir, safe_name, ".docx")

        if docx_path is None:
            from services.format.skills.bid_docx_export_skill import BidDocxExportSkill

            gen_params: dict = {"project_id": project_id, "template": template}
            if copy_type:
                gen_params["copy_type"] = copy_type
            for forward_key in (
                "company_profile_id",
                "enable_watermark",
                "watermark_text",
                "allow_expired_certs",
            ):
                if forward_key in ctx.parameters and ctx.parameters[forward_key] is not None:
                    gen_params[forward_key] = ctx.parameters[forward_key]
            gen = await BidDocxExportSkill().safe_execute(
                SkillContext(
                    project_id=project_id,
                    db=ctx.db,
                    llm=ctx.llm,
                    parameters=gen_params,
                )
            )
            if not gen.success:
                err_msg = str(gen.error or "生成Word失败")
                if "导出已拦截" in err_msg:
                    return SkillResult(success=False, error=err_msg)
                return SkillResult(success=False, error=f"生成Word失败：{err_msg}")
            gen_data = gen.data or {}
            docx_path = Path(gen_data["output_path"])
            generated_chapters = str(gen_data.get("generated_chapters", ""))

        files: list[tuple[Path, str]] = [(docx_path, f"{safe_name}.docx")]

        warnings: list[str] = []
        pdf_path = docx_path.with_suffix(".pdf")
        if include_pdf and (fresh_export or not pdf_path.exists()):
            pdf_result = await self._try_convert_pdf(str(docx_path), str(export_dir), template=template)
            if pdf_result:
                pdf_path = Path(pdf_result)
            else:
                warnings.append("PDF 转换失败，打包中仅含 Word")
        if include_pdf and pdf_path.exists():
            files.append((pdf_path, f"{safe_name}.pdf"))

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
                "zip_path": str(zip_path),
                "filename": f"{safe_name}.zip",
                "zip_filename": f"{safe_name}.zip",
                "template": template,
                "split_volumes": False,
                "generated_chapters": generated_chapters,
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
    async def _try_convert_pdf(docx_path: str, output_dir: str, template: str = "通用标准标书") -> str | None:
        try:
            from services.format.skills.pdf_export_skill import PdfExportSkill

            result = await PdfExportSkill().safe_execute(
                SkillContext(
                    project_id="",
                    db=None,
                    llm=None,
                    parameters={
                        "input_path": docx_path,
                        "output_dir": output_dir,
                        "template": template,
                    },
                )
            )
            if result.success:
                return (result.data or {}).get("output_path", "")
        except Exception as e:
            logger.warning(f"[打包] PDF 转换异常: {e}")
        return None
