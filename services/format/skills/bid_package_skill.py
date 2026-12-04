"""投标文件打包技能。

把项目的导出产物打包为一个 zip：Word 正文（支持按当前所选模板实时重新生成或复用最新排版件）
+ 同名高保真 PDF（include_pdf=True 时自动转换）。
"""
from __future__ import annotations

import logging
import re
import shutil
import time
import zipfile
from datetime import datetime
from pathlib import Path
from typing import Any

from core.settings import get_settings
from core.skill_engine.base import Skill, SkillContext, SkillResult

logger = logging.getLogger(__name__)


class BidPackageSkill(Skill):
    name = "bid_package"
    description = "把项目的投标文件打包为 zip 压缩包（含排版后 Word 与高保真 PDF）"
    category = "output"
    version = "1.2.0"
    triggers = ["打包投标文件", "文件打包", "打包下载", "打包导出"]

    async def execute(self, ctx: SkillContext) -> SkillResult:
        from sqlalchemy import select

        from services.company_vault import (
            ExportBlockedError,
            build_dark_bid_identity_probes,
            format_dark_bid_leak_error,
            resolve_dark_bid_identity_profiles,
            scan_pdf_file_for_dark_bid_leaks,
            scan_zip_file_for_dark_bid_leaks,
        )
        from services.format.skills.bid_docx_export_skill import (
            BidDocxExportSkill,
            build_export_download_url,
            export_project_volumes,
            generate_export_id,
            normalize_export_template,
            write_export_manifest,
        )
        from services.format.skills.docx_format_skill import DocxFormatSkill
        from services.models import Project

        project_id = str(ctx.parameters.get("project_id") or ctx.project_id or "").strip()
        raw_template = ctx.parameters.get("template")
        copy_type = str(ctx.parameters.get("copy_type") or "").strip() or None
        include_pdf = bool(ctx.parameters.get("include_pdf", True))
        split_volumes = bool(ctx.parameters.get("split_volumes", False))
        is_draft = bool(ctx.parameters.get("is_draft", False))
        explicit_export_id = str(ctx.parameters.get("export_id") or "").strip() or None
        expected_export_version = str(ctx.parameters.get("expected_export_version") or "").strip() or None
        user_id = str(ctx.parameters.get("user_id") or "").strip() or None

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
        tpl_cfg = DocxFormatSkill._load_template_config(template)
        is_dark_bid = bool(tpl_cfg.get("strip_metadata", False)) or template == "技术标暗标"

        if split_volumes:
            vol_kwargs: dict[str, Any] = {
                "template": template,
                "include_pdf": include_pdf,
                "copy_type": copy_type,
                "is_draft": is_draft,
                "export_id": explicit_export_id,
                "expected_export_version": expected_export_version,
                "user_id": user_id,
                "llm": ctx.llm,
            }
            for forward_key in (
                "company_profile_id",
                "enable_watermark",
                "watermark_text",
                "allow_expired_certs",
                "volume_groups",
            ):
                if forward_key in ctx.parameters and ctx.parameters[forward_key] is not None:
                    vol_kwargs[forward_key] = ctx.parameters[forward_key]
            try:
                vol_res = await export_project_volumes(project_id, ctx.db, **vol_kwargs)
            except ExportBlockedError as exc:
                return SkillResult(
                    success=False,
                    error=exc.message,
                    data={
                        "blocked": True,
                        "code": exc.code,
                        "status_code": exc.status_code,
                        **exc.payload,
                    },
                )
            except LookupError as exc:
                return SkillResult(success=False, error=str(exc), data={"status_code": 404})
            except ValueError as exc:
                return SkillResult(success=False, error=str(exc), data={"status_code": 400})
            except Exception as exc:
                return SkillResult(success=False, error=f"分册打包失败：{exc}")

            return SkillResult(
                success=True,
                data={
                    "output_path": vol_res["zip_path"],
                    "zip_path": vol_res["zip_path"],
                    "filename": vol_res["zip_filename"],
                    "zip_filename": vol_res["zip_filename"],
                    "export_id": vol_res["export_id"],
                    "export_version": vol_res["export_version"],
                    "is_draft": bool(vol_res.get("is_draft", is_draft)),
                    "include_pdf": bool(vol_res.get("include_pdf", include_pdf)),
                    "download_url": vol_res["download_url"],
                    "status": vol_res["status"],
                    "all_completed": bool(vol_res["all_completed"]),
                    "missing_items": vol_res.get("missing_items") or [],
                    "template": vol_res["template"],
                    "split_volumes": True,
                    "volumes": vol_res["volumes"],
                    "completed_chapters": vol_res.get("completed_chapters", 0),
                    "total_chapters": vol_res.get("total_chapters", 0),
                    "progress_ratio": vol_res.get("progress_ratio", ""),
                    "unready_chapters": vol_res.get("unready_chapters") or [],
                    "generated_chapters": vol_res.get("generated_chapters", ""),
                    "files": vol_res.get("files", []),
                    "total_size": vol_res.get("total_size", 0),
                },
                warnings=vol_res.get("warnings") or [],
            )

        # 合并单本打包：每次独立生成 export_id 隔离目录，并经过 A3 完整性与 A4 暗标全链路门禁
        safe_name = re.sub(r'[\\/:*?"<>|]', "_", (project.name or "投标文件"))[:50] or "投标文件"
        effective_export_id = explicit_export_id or generate_export_id()
        export_dir = (get_settings().get_exports_dir() / str(project.id) / effective_export_id).resolve()
        export_dir.mkdir(parents=True, exist_ok=True)

        gen_params: dict[str, Any] = {
            "project_id": project_id,
            "template": template,
            "is_draft": is_draft,
            "export_id": effective_export_id,
        }
        if expected_export_version:
            gen_params["expected_export_version"] = expected_export_version
        if user_id:
            gen_params["user_id"] = user_id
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
            shutil.rmtree(export_dir, ignore_errors=True)
            err_msg = str(gen.error or "生成Word失败")
            if isinstance(gen.data, dict) and gen.data.get("blocked"):
                return SkillResult(success=False, error=err_msg, data=dict(gen.data))
            if "导出已拦截" in err_msg or "没有已生成正文" in err_msg:
                return SkillResult(success=False, error=err_msg, data=gen.data)
            return SkillResult(success=False, error=f"生成Word失败：{err_msg}", data=gen.data)

        gen_data = gen.data or {}
        docx_path = Path(gen_data["output_path"])
        generated_chapters = str(gen_data.get("generated_chapters", ""))
        export_version = str(gen_data.get("export_version", ""))

        dark_probes: list[tuple[str, str]] = []
        if is_dark_bid:
            dark_primary, dark_all = await resolve_dark_bid_identity_profiles(
                ctx.db,
                project,
                explicit_profile_id=str(ctx.parameters.get("company_profile_id") or "").strip() or None,
                user_id=user_id,
            )
            dark_probes = build_dark_bid_identity_probes(
                dark_primary,
                extra_profiles=dark_all,
                project=project,
            )

        draft_prefix = "【草稿】" if is_draft else ""
        draft_suffix = "_草稿" if is_draft else ""
        docx_arcname = f"{draft_prefix}{safe_name}{draft_suffix}.docx"
        pdf_arcname = f"{draft_prefix}{safe_name}{draft_suffix}.pdf"
        zip_download_name = f"{draft_prefix}{safe_name}{draft_suffix}.zip"

        files: list[tuple[Path, str]] = [(docx_path, docx_arcname)]
        warnings: list[str] = list(gen.warnings or [])
        actual_formats = ["docx"]
        missing_formats: list[str] = []
        missing_items: list[dict[str, Any]] = []
        pdf_status = "not_requested"
        pdf_error: str | None = None

        if include_pdf:
            pdf_out, pdf_err, pdf_blocked_data = await self._try_convert_pdf(
                str(docx_path),
                str(export_dir),
                template=template,
                is_dark_bid=is_dark_bid,
                dark_bid_probes=dark_probes if is_dark_bid else None,
                export_version=export_version,
            )
            if pdf_blocked_data is not None:
                shutil.rmtree(export_dir, ignore_errors=True)
                return SkillResult(
                    success=False,
                    error=pdf_err or "导出已拦截：暗标 PDF 检测到身份信息泄露",
                    data=pdf_blocked_data,
                )
            if pdf_out and Path(pdf_out).is_file():
                pdf_path = Path(pdf_out).resolve()
                if is_dark_bid and dark_probes:
                    pdf_leaks = scan_pdf_file_for_dark_bid_leaks(
                        pdf_path,
                        dark_probes,
                        artifact_name=pdf_arcname,
                    )
                    if pdf_leaks:
                        shutil.rmtree(export_dir, ignore_errors=True)
                        return SkillResult(
                            success=False,
                            error=format_dark_bid_leak_error(pdf_leaks, export_version=export_version),
                            data={
                                "blocked": True,
                                "code": "DARK_BID_IDENTITY_LEAK",
                                "status_code": 400,
                                "block_reason": "dark_bid_identity_leak",
                                "export_version": export_version,
                                "leaks": pdf_leaks,
                                "dark_bid_leaks": pdf_leaks,
                            },
                        )
                files.append((pdf_path, pdf_arcname))
                actual_formats.append("pdf")
                pdf_status = "completed"
            else:
                pdf_error = pdf_err or "PDF转换未产出有效文件"
                pdf_status = "failed"
                missing_formats.append("pdf")
                missing_items.append({
                    "volume_index": 0,
                    "volume_title": safe_name,
                    "format": "pdf",
                    "reason": pdf_error,
                })
                warnings.append(f"PDF 转换失败：{pdf_error}（打包中仅含 Word）")

        zip_disk_name = f"{safe_name}{draft_suffix}_bundle_{time.strftime('%Y%m%d_%H%M%S')}.zip"
        zip_path = (export_dir / zip_disk_name).resolve()
        try:
            with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as zf:
                for src, arcname in files:
                    zf.write(src, arcname)
        except Exception as e:
            shutil.rmtree(export_dir, ignore_errors=True)
            return SkillResult(success=False, error=f"打包失败：{e}")

        # A4：暗标 ZIP 封包后逐一扫描包内全部文档条目
        if is_dark_bid and dark_probes:
            zip_leaks = scan_zip_file_for_dark_bid_leaks(zip_path, dark_probes)
            if zip_leaks:
                shutil.rmtree(export_dir, ignore_errors=True)
                return SkillResult(
                    success=False,
                    error=format_dark_bid_leak_error(zip_leaks, export_version=export_version),
                    data={
                        "blocked": True,
                        "code": "DARK_BID_IDENTITY_LEAK",
                        "status_code": 400,
                        "block_reason": "dark_bid_identity_leak",
                        "export_version": export_version,
                        "leaks": zip_leaks,
                        "dark_bid_leaks": zip_leaks,
                    },
                )

        all_completed = len(missing_items) == 0
        export_status = "completed" if all_completed else "partial"
        download_url = build_export_download_url(project_id, effective_export_id)

        write_export_manifest(
            export_dir,
            {
                "export_id": effective_export_id,
                "project_id": str(project.id),
                "export_type": "package",
                "export_version": export_version,
                "is_draft": bool(is_draft),
                "template": template,
                "include_pdf": bool(include_pdf),
                "primary_file": zip_disk_name,
                "download_filename": zip_download_name,
                "status": export_status,
                "all_completed": all_completed,
                "missing_items": missing_items,
                "warnings": warnings,
                "created_at": datetime.now().isoformat(timespec="seconds"),
            },
        )

        return SkillResult(
            success=True,
            data={
                "output_path": str(zip_path),
                "zip_path": str(zip_path),
                "filename": zip_download_name,
                "zip_filename": zip_download_name,
                "export_id": effective_export_id,
                "export_version": export_version,
                "is_draft": bool(is_draft),
                "include_pdf": bool(include_pdf),
                "download_url": download_url,
                "status": export_status,
                "all_completed": all_completed,
                "actual_formats": actual_formats,
                "missing_formats": missing_formats,
                "pdf_status": pdf_status,
                "pdf_error": pdf_error,
                "missing_items": missing_items,
                "template": template,
                "split_volumes": False,
                "completed_chapters": gen_data.get("completed_chapters", 0),
                "total_chapters": gen_data.get("total_chapters", 0),
                "progress_ratio": gen_data.get("progress_ratio", ""),
                "unready_chapters": gen_data.get("unready_chapters") or [],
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
    async def _try_convert_pdf(
        docx_path: str,
        output_dir: str,
        template: str = "通用标准标书",
        *,
        is_dark_bid: bool = False,
        dark_bid_probes: list[tuple[str, str]] | None = None,
        export_version: str = "",
    ) -> tuple[str | None, str | None, dict[str, Any] | None]:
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
                        "is_dark_bid": is_dark_bid,
                        "dark_bid_probes": dark_bid_probes,
                        "export_version": export_version,
                    },
                )
            )
            if result.success:
                return (result.data or {}).get("output_path", "") or None, None, None
            if isinstance(result.data, dict) and result.data.get("code") == "DARK_BID_IDENTITY_LEAK":
                return None, str(result.error or "暗标 PDF 检测到身份信息泄露"), dict(result.data)
            return None, str(result.error or "PDF转换失败"), None
        except Exception as e:
            logger.warning(f"[打包] PDF 转换异常: {e}")
            return None, str(e), None
