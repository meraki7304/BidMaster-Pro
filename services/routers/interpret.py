from __future__ import annotations

import logging
import uuid
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, UploadFile, File
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select

from services.database import get_db, async_session
from services.middleware.rbac_middleware import get_current_user, load_project_with_access
from services.models import Project, Document, Analysis, ProjectStatus, User
from services.llm_factory import get_agent_llm, get_llm_gateway
from services.interpret.persistence import upsert_analysis
from core.settings import get_settings
from core.skill_engine.base import SkillContext
from core.task_manager import TaskManager, TaskStatus

logger = logging.getLogger(__name__)
router = APIRouter(dependencies=[Depends(get_current_user)])

MAX_FILE_SIZE = 100 * 1024 * 1024
ALLOWED_EXTENSIONS = {".pdf", ".docx", ".doc", ".txt", ".wps", ".md"}


def clean_filename(filename: str | None) -> str:
    """清洗上传文件名：去目录部分与非法字符，防路径穿越与同名覆盖。"""
    import re

    name = Path(filename or "").name
    name = re.sub(r'[\\/:*?"<>|\s]+', "_", name)
    return name or f"upload_{uuid.uuid4().hex[:8]}"


# project_id -> {task_type: task_id}，用于防止同项目解析/解读并发双跑
_PROJECT_TASKS: dict[str, dict[str, str]] = {}


def _running_task(project_id: str, task_type: str):
    tid = _PROJECT_TASKS.get(project_id, {}).get(task_type)
    if not tid:
        return None
    task = TaskManager.instance().get_task(tid)
    if task and task.status in (TaskStatus.PENDING, TaskStatus.RUNNING):
        return task
    return None


def _remember_task(project_id: str, task_type: str, task_id: str):
    tasks = _PROJECT_TASKS.setdefault(project_id, {})
    # 清理终态旧条目，避免字典只增不减（项目删除后残留）
    for ttype, tid in list(tasks.items()):
        t = TaskManager.instance().get_task(tid)
        if not t or t.status not in (TaskStatus.PENDING, TaskStatus.RUNNING):
            del tasks[ttype]
    tasks[task_type] = task_id


async def get_project_tender_text(db: AsyncSession, project) -> str:
    """返回项目全部已解析招标文件的合并文本。

    多文件上传时不再只取第一个（tender_doc_id）；按 type='tender' 过滤，
    避免把合规检查阶段上传的投标文件混入。
    """
    doc_result = await db.execute(
        select(Document).where(
            Document.project_id == project.id,
            Document.type == "tender",
        ).order_by(Document.created_at)
    )
    docs = doc_result.scalars().all()
    texts = [d.parsed_content for d in docs if d.parsed_content]
    return "\n\n".join(texts)


@router.post("/upload/{project_id}")
async def upload_tender_file(
    project_id: str,
    files: list[UploadFile] = File(...),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    project = await load_project_with_access(db, project_id, current_user)

    upload_dir = get_settings().get_projects_dir() / project_id
    upload_dir.mkdir(parents=True, exist_ok=True)

    uploaded = []
    for file in files:
        file_ext = Path(file.filename).suffix.lower() if file.filename else ""
        if file_ext not in ALLOWED_EXTENSIONS:
            raise HTTPException(status_code=400, detail=f"不支持的文件格式: {file_ext}")

        content = await file.read()
        if len(content) > MAX_FILE_SIZE:
            raise HTTPException(status_code=400, detail=f"文件大小超过限制({MAX_FILE_SIZE // 1024 // 1024}MB)")

        safe_name = clean_filename(file.filename)
        file_path = upload_dir / f"{uuid.uuid4().hex[:8]}_{safe_name}"
        with open(file_path, "wb") as f:
            f.write(content)

        doc = Document(
            project_id=project.id,
            type="tender",
            file_path=str(file_path),
            original_name=file.filename,
            file_size=len(content),
        )
        db.add(doc)
        await db.flush()

        if not project.tender_doc_id:
            project.tender_doc_id = doc.id
            await db.flush()

        uploaded.append({
            "document_id": str(doc.id),
            "file_name": file.filename,
            "file_size": len(content),
        })

    return {"uploaded": uploaded, "total": len(uploaded)}


@router.get("/documents/{project_id}")
async def list_documents(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    await load_project_with_access(db, project_id, current_user)
    result = await db.execute(
        select(Document).where(Document.project_id == project_id).order_by(Document.created_at)
    )
    docs = result.scalars().all()
    return {"documents": [
        {
            "id": str(d.id),
            "file_name": d.original_name,
            "file_size": d.file_size,
            "type": d.type,
            "parsed": d.parsed_content is not None,
            "created_at": d.created_at.isoformat() if d.created_at else None,
        }
        for d in docs
    ]}


@router.get("/document/{document_id}")
async def get_document_content(
    document_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    result = await db.execute(select(Document).where(Document.id == document_id))
    doc = result.scalar_one_or_none()
    if not doc:
        raise HTTPException(status_code=404, detail="文档不存在")
    # 文档内容按所属项目校验归属，防止越权读取他人项目文件
    await load_project_with_access(db, str(doc.project_id), current_user)

    content_preview = None
    if doc.parsed_content:
        from core.doc_engine.parsers.pdf_parser import strip_page_anchors

        content_preview = strip_page_anchors(doc.parsed_content)[:50000]

    return {
        "id": str(doc.id),
        "file_name": doc.original_name,
        "file_size": doc.file_size,
        "type": doc.type,
        "parsed_content": content_preview,
        "doc_metadata": doc.doc_metadata,
        "created_at": doc.created_at.isoformat() if doc.created_at else None,
    }


@router.get("/task/{task_id}")
async def get_task_status(task_id: str):
    """查询解析/解读异步任务状态（前端轮询）"""
    tm = TaskManager.instance()
    task = tm.get_task(task_id)
    if not task:
        raise HTTPException(status_code=404, detail="任务不存在")
    return task.to_dict()


def _doc_parse_error_message(file_name: str, error: Exception) -> str:
    ext = Path(file_name).suffix.lower()
    hint = ""
    if ext in (".doc", ".wps"):
        hint = "（.doc/.wps 老格式请先在Word中另存为 .docx 或导出 PDF 后重新上传）"
    return f"{file_name}: 解析失败 {error} {hint}".strip()


async def _do_parse(task, project_id: str) -> dict:
    """后台解析：逐个解析项目全部文件，兼容部分失败，空文本/扫描件明确报错。"""
    import asyncio

    from core.doc_engine import get_parser, SectionDetector

    session_factory = async_session()
    async with session_factory() as db:
        try:
            result = await db.execute(select(Project).where(Project.id == project_id))
            project = result.scalar_one_or_none()
            if not project:
                return {"success": False, "error": "项目不存在"}

            doc_result = await db.execute(
                select(Document).where(
                    Document.project_id == project.id,
                    Document.type == "tender",
                ).order_by(Document.created_at)
            )
            docs = doc_result.scalars().all()
            if not docs:
                return {"success": False, "error": "招标文件未上传"}

            errors: list[str] = []
            total_text_len = 0
            tables_count = 0
            parsed_docs: list[Document] = []

            for i, doc in enumerate(docs):
                # 响应取消：每文件一个检查点，取消后不再继续解析与写库
                if task.cancel_event.is_set():
                    return {"success": False, "error": "任务已取消"}
                task.progress = (i + 1) / (len(docs) + 1)
                task.progress_message = f"正在解析文件 {i + 1}/{len(docs)}: {doc.original_name}"
                file_ext = Path(doc.file_path).suffix
                try:
                    parser = get_parser(file_ext)
                    # pdfplumber/python-docx 是同步阻塞库，放到线程里跑，
                    # 避免大文件解析期间卡住整个事件循环（包括轮询接口）
                    parsed = await asyncio.to_thread(parser.parse, doc.file_path)
                except Exception as e:
                    errors.append(_doc_parse_error_message(doc.original_name, e))
                    continue

                if not parsed.text.strip():
                    errors.append(
                        f"{doc.original_name}: 未提取到文本，疑似扫描件/图片版PDF，"
                        "请转换为文字版PDF或Word后重新上传"
                    )
                    continue

                doc.parsed_content = parsed.text
                doc.doc_metadata = parsed.metadata
                total_text_len += len(parsed.text)
                tables_count += len(parsed.tables)
                parsed_docs.append(doc)

            if not parsed_docs:
                await db.rollback()
                return {"success": False, "error": "；".join(errors) or "文件解析失败"}

            project.status = ProjectStatus.INTERPRETING.value
            await db.flush()

            combined = "\n\n".join(d.parsed_content for d in parsed_docs if d.parsed_content)
            # 章节检测失败不应连累已解析文本（此前异常会导致整个事务回滚）
            try:
                detector = SectionDetector(llm_gateway=get_llm_gateway())
                sections = await detector.detect_async(combined)
            except Exception as e:
                logger.warning(f"[标书解析] 章节检测失败，已跳过: {e}")
                sections = []

            # 章节检测结果落库：此前只放在任务返回值里，刷新后 /analysis 的
            # sections 恒为空
            if sections:
                analysis_result = await db.execute(
                    select(Analysis).where(Analysis.project_id == project.id)
                )
                analysis = analysis_result.scalar_one_or_none()
                if analysis:
                    analysis.sections = sections
                else:
                    db.add(Analysis(project_id=project.id, sections=sections))

            await db.commit()

            return {
                "success": True,
                "project_id": project_id,
                "text_length": total_text_len,
                "tables_count": tables_count,
                "sections_count": len(sections),
                "sections": sections,
                "doc_metadata": parsed_docs[0].doc_metadata if parsed_docs else {},
                "documents_parsed": len(parsed_docs),
                "warnings": errors,
            }
        except Exception:
            await db.rollback()
            raise


@router.post("/parse/{project_id}")
async def parse_tender_file(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    project = await load_project_with_access(db, project_id, current_user)

    doc_result = await db.execute(
        select(Document).where(
            Document.project_id == project.id,
            Document.type == "tender",
        )
    )
    if not doc_result.scalars().all():
        raise HTTPException(status_code=404, detail="招标文件未上传")

    running = _running_task(project_id, "tender_parse") or _running_task(project_id, "tender_interpret")
    if running:
        return {
            "task_id": running.task_id, "task_type": running.task_type,
            "status": running.status.value, "already_running": True,
        }

    tm = TaskManager.instance()
    task = await tm.submit("tender_parse", _do_parse, project_id, pass_task=True)
    _remember_task(project_id, "tender_parse", task.task_id)
    return {"task_id": task.task_id, "task_type": "tender_parse", "status": "pending", "already_running": False}


def _split_dimensions(raw_dims) -> tuple[dict, dict | None]:
    """分离 15 维度与存储在 dimensions['_key_points'] 的重点提炼结果，剥离所有 '_' 开头内部键。"""
    if not isinstance(raw_dims, dict):
        return {}, None
    raw_kp = raw_dims.get("_key_points")
    key_points = raw_kp if isinstance(raw_kp, dict) and raw_kp else None
    clean_dims = {k: v for k, v in raw_dims.items() if not str(k).startswith("_")}
    return clean_dims, key_points


def _pack_dimensions(clean_dims: dict | None, key_points: dict | None) -> dict:
    """打包写入 Analysis.dimensions 的全新字典（确保触发 SQLAlchemy JSON 变更追踪）。"""
    packed = {
        k: v for k, v in (clean_dims or {}).items()
        if not str(k).startswith("_")
    }
    if isinstance(key_points, dict) and key_points:
        packed["_key_points"] = key_points
    return packed


def _has_scoring_rows(matrix) -> bool:
    return isinstance(matrix, dict) and isinstance(matrix.get("rows"), list) and len(matrix["rows"]) > 0


def _has_risk_entries(risk_flags) -> bool:
    return isinstance(risk_flags, dict) and isinstance(risk_flags.get("risks"), list) and len(risk_flags["risks"]) > 0


@router.get("/analysis/{project_id}")
async def get_analysis(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    project = await load_project_with_access(db, project_id, current_user)

    analysis_result = await db.execute(
        select(Analysis).where(Analysis.project_id == project.id)
    )
    analysis = analysis_result.scalar_one_or_none()

    tender_doc_result = await db.execute(
        select(Document).where(
            Document.project_id == project.id,
            Document.type == "tender",
        ).order_by(Document.created_at)
    )
    tender_docs = tender_doc_result.scalars().all()
    has_documents = len(tender_docs) > 0
    has_parsed = any(d.parsed_content is not None for d in tender_docs)

    parsed_docs = [d for d in tender_docs if d.parsed_content]
    clean_dims, key_points = _split_dimensions(analysis.dimensions if analysis else None)
    # clean_dims 或 key_points 任一非空即视为已有 AI 解读结果
    has_analysis = analysis is not None and (bool(clean_dims) or bool(key_points))

    return {
        "has_documents": has_documents,
        "has_parsed": has_parsed,
        "has_analysis": has_analysis,
        "analysis": {
            "dimensions": clean_dims if clean_dims else None,
            "key_points": key_points,
            "scoring_matrix": analysis.scoring_matrix if analysis else None,
            "risk_flags": analysis.risk_flags if analysis else None,
            "sections": analysis.sections if analysis else None,
        } if analysis else None,
        "parse_info": {
            "text_length": sum(len(d.parsed_content) for d in parsed_docs),
            "doc_metadata": parsed_docs[0].doc_metadata if parsed_docs else None,
            "sections_count": len(analysis.sections) if (analysis and analysis.sections) else 0,
        } if parsed_docs else None,
    }


def _is_empty_value(value) -> bool:
    return value is None or value == "" or value == [] or value == {}


def _merge_dimensions(old_dims, new_dims) -> dict:
    """字段级合并：新一轮为空或出错的维度/字段不覆盖上一轮已有结果。

    这是解决"重跑解读后原来提取到的信息反而消失"的关键：
    每轮 LLM 提取都有随机性，只有"更完整"的结果才允许覆盖。
    """
    merged = (
        {k: v for k, v in old_dims.items() if not str(k).startswith("_")}
        if isinstance(old_dims, dict)
        else {}
    )
    if not isinstance(new_dims, dict):
        return merged

    for dim_id, new_val in new_dims.items():
        if str(dim_id).startswith("_"):
            continue
        old_val = merged.get(dim_id)
        new_ok = isinstance(new_val, dict) and "error" not in new_val
        old_ok = isinstance(old_val, dict) and "error" not in old_val

        if not new_ok:
            # 本轮该维度失败 → 保留上一轮结果（首轮失败才落error，便于前端展示）
            if old_val is None:
                merged[dim_id] = new_val
            continue

        if not old_ok:
            merged[dim_id] = new_val
            continue

        combined = dict(old_val)
        for k, v in new_val.items():
            if _is_empty_value(v):
                continue  # 本轮为空 → 保留旧值
            combined[k] = v
        merged[dim_id] = combined
    return merged


async def _do_interpret(task, project_id: str) -> dict:
    """后台全量解读：15维度提取 + 6大类全量重点提炼 + 评分矩阵与风险预警同步落库。"""
    import asyncio

    from services.interpret.skills.tender_interpret_skill import TenderInterpretSkill
    from services.interpret.skills.key_points_skill import (
        KeyPointsExtractSkill,
        build_risk_flags_from_key_points,
        merge_key_points,
        verify_quotes,
    )
    from services.interpret.skills.scoring_matrix_skill import (
        build_matrix_from_dimensions,
        build_matrix_from_key_points,
    )

    session_factory = async_session()
    async with session_factory() as db:
        try:
            result = await db.execute(select(Project).where(Project.id == project_id))
            project = result.scalar_one_or_none()
            if not project:
                return {"success": False, "error": "项目不存在"}

            doc_result = await db.execute(
                select(Document).where(
                    Document.project_id == project.id,
                    Document.type == "tender",
                ).order_by(Document.created_at)
            )
            docs = doc_result.scalars().all()
            parsed_texts = [d.parsed_content for d in docs if d.parsed_content]
            if not parsed_texts:
                return {"success": False, "error": "请先解析招标文件"}

            combined_text = "\n\n".join(parsed_texts)
            gateway = await get_agent_llm("interpret", db, fallback_gateway=get_llm_gateway())

            # 1) 阶段一：15 维度解读（进度 0.0 -> 0.55）
            async def progress_cb_dims(skill_name: str, event: str, data: dict):
                if task.cancel_event.is_set():
                    raise asyncio.CancelledError("任务已取消")
                if event == "progress" and isinstance(data, dict) and data.get("total"):
                    task.progress = min(0.55, round(0.55 * data["done"] / data["total"], 4))
                    task.progress_message = f"AI解读进行中(1/2)：已完成 {data['done']}/{data['total']} 个维度"
                elif event == "started":
                    task.progress_message = "AI解读启动中(1/2)：开始15维度全量提取..."

            skill = TenderInterpretSkill()
            ctx = SkillContext(
                project_id=project_id,
                db=db,
                llm=gateway,
                parameters={"document_text": combined_text},
                progress_callback=progress_cb_dims,
            )
            skill_result = await skill.safe_execute(ctx)

            if task.cancel_event.is_set():
                raise asyncio.CancelledError("任务已取消")

            if not skill_result.success:
                await db.rollback()
                return {"success": False, "error": skill_result.error, "warnings": skill_result.warnings}

            # 2) 阶段二：全量 6 大类重点提炼（进度 0.55 -> 0.92）
            async def progress_cb_kp(skill_name: str, event: str, data: dict):
                if task.cancel_event.is_set():
                    raise asyncio.CancelledError("任务已取消")
                if event == "progress" and isinstance(data, dict) and data.get("total"):
                    task.progress = min(0.92, round(0.55 + 0.37 * data["done"] / data["total"], 4))
                    task.progress_message = f"全量重点提炼进行中(2/2)：已完成 {data['done']}/{data['total']} 大类要点"
                elif event == "started":
                    task.progress = max(task.progress, 0.55)
                    task.progress_message = "全量重点提炼进行中(2/2)：正在扫描★▲参数与六大类具体要点..."

            kp_skill = KeyPointsExtractSkill()
            kp_ctx = SkillContext(
                project_id=project_id,
                db=db,
                llm=gateway,
                parameters={
                    "document_text": combined_text,
                    "cancel_event": task.cancel_event,
                },
                progress_callback=progress_cb_kp,
            )
            kp_result = await kp_skill.safe_execute(kp_ctx)

            if task.cancel_event.is_set():
                raise asyncio.CancelledError("任务已取消")

            # 3) 非破坏合并 15 维度与 key_points 并落库
            analysis_result = await db.execute(
                select(Analysis).where(Analysis.project_id == project.id)
            )
            analysis = analysis_result.scalar_one_or_none()

            old_clean_dims, old_kp = _split_dimensions(analysis.dimensions if analysis else None)
            new_dims = skill_result.data.get("dimensions", {})
            merged_dims = _merge_dimensions(old_clean_dims, new_dims)

            new_kp = kp_result.data if (kp_result.success and isinstance(kp_result.data, dict)) else None
            merged_kp = merge_key_points(old_kp, new_kp) if (old_kp or new_kp) else None
            if merged_kp and combined_text:
                merged_kp = await asyncio.to_thread(verify_quotes, merged_kp, combined_text)
            packed_dims = _pack_dimensions(merged_dims, merged_kp)

            # 4) 构建评分矩阵（优先用 key_points.scoring_points，其次 dimensions.scoring）
            task.progress = 0.95
            task.progress_message = "正在汇总评分矩阵与风险预警..."
            scoring_matrix = build_matrix_from_key_points(merged_kp) if merged_kp else {}
            if not _has_scoring_rows(scoring_matrix):
                scoring_matrix = skill_result.data.get("scoring_matrix") or build_matrix_from_dimensions(merged_dims)
            if not _has_scoring_rows(scoring_matrix) and analysis and _has_scoring_rows(analysis.scoring_matrix):
                scoring_matrix = analysis.scoring_matrix

            # 若现有 risk_flags 为空且 key_points.risk_clarification 非空，自动生成结构化 risk_flags
            existing_risks = analysis.risk_flags if analysis else None
            resolved_risk_flags = skill_result.data.get("risk_flags")
            if not _has_risk_entries(resolved_risk_flags) and not _has_risk_entries(existing_risks):
                if merged_kp and merged_kp.get("risk_clarification"):
                    resolved_risk_flags = build_risk_flags_from_key_points(merged_kp)

            analysis = await upsert_analysis(
                db,
                project.id,
                dimensions=packed_dims,
                scoring_matrix=scoring_matrix,
                risk_flags=resolved_risk_flags if _has_risk_entries(resolved_risk_flags) else None,
                sections=skill_result.data.get("sections") or None,
                merge=False,
            )
            if not _has_risk_entries(analysis.risk_flags) and _has_risk_entries(existing_risks):
                analysis.risk_flags = existing_risks
                await db.flush()
            await db.commit()

            error_dims = [
                d for d, v in new_dims.items()
                if isinstance(v, dict) and "error" in v
            ]
            all_warnings = list(skill_result.warnings) + list(kp_result.warnings)
            if not kp_result.success and kp_result.error:
                all_warnings.append(f"重点提炼阶段失败，已保留15维度解读结果: {kp_result.error}")
            if error_dims:
                all_warnings.append(
                    f"以下维度本轮提取失败，已保留历史结果（首轮失败则显示为空）: {', '.join(error_dims)}"
                )

            task.progress = 1.0
            task.progress_message = "全量招标解读与重点提炼完成"

            return {
                "success": True,
                "data": {
                    "dimensions": merged_dims,
                    "key_points": merged_kp,
                    "scoring_matrix": analysis.scoring_matrix,
                    "risk_flags": analysis.risk_flags,
                },
                "warnings": all_warnings,
            }
        except Exception:
            await db.rollback()
            raise


@router.post("/interpret/{project_id}")
async def interpret_tender(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    project = await load_project_with_access(db, project_id, current_user)

    doc_result = await db.execute(
        select(Document).where(
            Document.project_id == project.id,
            Document.type == "tender",
        )
    )
    docs = doc_result.scalars().all()
    if not any(d.parsed_content for d in docs):
        raise HTTPException(status_code=400, detail="请先解析招标文件")

    # 前置校验 interpret Agent 启用状态（若已停用立刻抛 AgentDisabledError -> 409）
    await get_agent_llm("interpret", db, fallback_gateway=get_llm_gateway())

    running = _running_task(project_id, "tender_interpret") or _running_task(project_id, "tender_parse")
    if running:
        return {
            "task_id": running.task_id, "task_type": running.task_type,
            "status": running.status.value, "already_running": True,
        }

    tm = TaskManager.instance()
    task = await tm.submit("tender_interpret", _do_interpret, project_id, pass_task=True)
    _remember_task(project_id, "tender_interpret", task.task_id)
    return {"task_id": task.task_id, "task_type": "tender_interpret", "status": "pending", "already_running": False}


@router.post("/key-points/{project_id}")
async def extract_key_points(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """对项目全部已解析招标文本执行全量 6 大类重点提炼，并合并落库。"""
    project = await load_project_with_access(db, project_id, current_user)

    tender_text = await get_project_tender_text(db, project)
    if not tender_text:
        raise HTTPException(status_code=400, detail="请先解析招标文件")

    from services.interpret.skills.key_points_skill import (
        KeyPointsExtractSkill,
        build_risk_flags_from_key_points,
        merge_key_points,
        verify_quotes,
    )
    from services.interpret.skills.scoring_matrix_skill import build_matrix_from_key_points

    gateway = await get_agent_llm("interpret", db, fallback_gateway=get_llm_gateway())
    skill = KeyPointsExtractSkill()
    ctx = SkillContext(
        project_id=project_id,
        db=db,
        llm=gateway,
        parameters={"document_text": tender_text},
    )
    skill_result = await skill.safe_execute(ctx)

    if not skill_result.success:
        return {
            "success": False,
            "data": None,
            "error": skill_result.error,
            "warnings": skill_result.warnings,
        }

    analysis_result = await db.execute(
        select(Analysis).where(Analysis.project_id == project.id)
    )
    analysis = analysis_result.scalar_one_or_none()
    old_clean_dims, old_kp = _split_dimensions(analysis.dimensions if analysis else None)
    merged_kp = merge_key_points(old_kp, skill_result.data)
    if merged_kp and tender_text:
        import asyncio

        merged_kp = await asyncio.to_thread(verify_quotes, merged_kp, tender_text)
    packed_dims = _pack_dimensions(old_clean_dims, merged_kp)

    kp_matrix = build_matrix_from_key_points(merged_kp)
    kp_risk_flags = build_risk_flags_from_key_points(merged_kp)

    if analysis:
        analysis.dimensions = packed_dims
        if not _has_scoring_rows(analysis.scoring_matrix) and _has_scoring_rows(kp_matrix):
            analysis.scoring_matrix = kp_matrix
        if not _has_risk_entries(analysis.risk_flags) and _has_risk_entries(kp_risk_flags):
            analysis.risk_flags = kp_risk_flags
    else:
        analysis = Analysis(
            project_id=project.id,
            dimensions=packed_dims,
            scoring_matrix=kp_matrix,
            risk_flags=kp_risk_flags,
            sections=[],
        )
        db.add(analysis)

    await db.commit()

    return {
        "success": True,
        "data": merged_kp,
        "error": None,
        "warnings": skill_result.warnings,
    }


@router.post("/scoring-matrix/{project_id}")
async def build_scoring_matrix(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    project = await load_project_with_access(db, project_id, current_user)

    analysis_result = await db.execute(
        select(Analysis).where(Analysis.project_id == project.id)
    )
    analysis = analysis_result.scalar_one_or_none()
    tender_text = await get_project_tender_text(db, project)
    clean_dims, key_points = _split_dimensions(analysis.dimensions if analysis else None)

    if not tender_text and not clean_dims and not key_points:
        raise HTTPException(status_code=400, detail="请先完成招标解读")

    from services.interpret.skills.scoring_matrix_skill import ScoringMatrixSkill

    gateway = await get_agent_llm("interpret", db, fallback_gateway=get_llm_gateway())
    skill = ScoringMatrixSkill()
    ctx = SkillContext(
        project_id=project_id,
        db=db,
        llm=gateway,
        parameters={
            "scoring_data": clean_dims.get("scoring", {}),
            "tender_text": tender_text,
            "key_points": key_points,
        },
    )
    skill_result = await skill.safe_execute(ctx)

    if skill_result.success and skill_result.data:
        if analysis:
            analysis.scoring_matrix = skill_result.data
        else:
            db.add(Analysis(project_id=project.id, scoring_matrix=skill_result.data))
        await db.commit()

    return {
        "success": skill_result.success,
        "data": skill_result.data,
        "error": skill_result.error,
    }


@router.post("/risk-alert/{project_id}")
async def risk_alert(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    project = await load_project_with_access(db, project_id, current_user)

    tender_text = await get_project_tender_text(db, project)
    if not tender_text:
        raise HTTPException(status_code=400, detail="请先上传招标文件")

    from services.interpret.skills.risk_alert_skill import RiskAlertSkill

    gateway = await get_agent_llm("interpret", db, fallback_gateway=get_llm_gateway())
    skill = RiskAlertSkill()
    ctx = SkillContext(
        project_id=project_id,
        db=db,
        llm=gateway,
        parameters={"tender_text": tender_text},
    )
    skill_result = await skill.safe_execute(ctx)

    # 风险预警结果落库并显式 commit，避免刷新后丢失
    if skill_result.success and skill_result.data:
        analysis_result = await db.execute(
            select(Analysis).where(Analysis.project_id == project.id)
        )
        analysis = analysis_result.scalar_one_or_none()
        if analysis:
            analysis.risk_flags = skill_result.data
        else:
            db.add(Analysis(project_id=project.id, risk_flags=skill_result.data))
        await db.commit()

    return {
        "success": skill_result.success,
        "data": skill_result.data,
        "error": skill_result.error,
    }


@router.post("/export/{project_id}")
async def export_interpret(
    project_id: str,
    format: str = "markdown",
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    from fastapi.responses import PlainTextResponse

    project = await load_project_with_access(db, project_id, current_user)

    analysis_result = await db.execute(
        select(Analysis).where(Analysis.project_id == project.id)
    )
    analysis = analysis_result.scalar_one_or_none()
    clean_dims, key_points = _split_dimensions(analysis.dimensions if analysis else None)
    if not analysis or (
        not clean_dims
        and not key_points
        and not _has_scoring_rows(analysis.scoring_matrix)
        and not _has_risk_entries(analysis.risk_flags)
    ):
        raise HTTPException(status_code=400, detail="请先完成招标解读")

    from services.interpret.skills.interpret_export_skill import InterpretExportSkill

    gateway = get_llm_gateway()
    skill = InterpretExportSkill()
    ctx = SkillContext(
        project_id=project_id,
        db=db,
        llm=gateway,
        parameters={
            "interpret_data": {
                "dimensions": clean_dims,
                "key_points": key_points,
                "scoring_matrix": analysis.scoring_matrix,
                "risk_flags": analysis.risk_flags,
            },
            "format": format,
            "project_name": project.name,
        },
    )
    skill_result = await skill.safe_execute(ctx)

    if not skill_result.success:
        raise HTTPException(status_code=500, detail=skill_result.error)

    content = skill_result.data.get("content", "")
    content_type = "text/markdown" if format == "markdown" else "text/html" if format == "html" else "application/json"
    return PlainTextResponse(content=content, media_type=content_type)
