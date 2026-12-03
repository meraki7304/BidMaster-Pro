from __future__ import annotations

import asyncio
import base64
import io
import logging
import re
import time
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import urlparse

import httpx

from core.settings import merge_http_headers, normalize_custom_headers, redact_custom_header_secrets
from core.skill_engine.base import Skill, SkillContext, SkillResult
from core.usage_tracker import record_image_usage

try:
    from services import model_hub
except ImportError:  # pragma: no cover - 仅在 model_hub 尚未落地时兜底
    model_hub = None  # type: ignore[assignment]

logger = logging.getLogger(__name__)

IMAGE_SIZES: dict[str, str] = {
    "landscape_16_9": "1792x1024",
    "landscape_4_3": "1024x768",
    "portrait_16_9": "1024x1792",
    "portrait_4_3": "768x1024",
    "square_hd": "1024x1024",
    "square": "512x512",
}

SILICONFLOW_SIZES: dict[str, str] = {
    "landscape_16_9": "1024x576",
    "landscape_4_3": "1024x768",
    "portrait_16_9": "576x1024",
    "portrait_4_3": "768x1024",
    "square_hd": "1024x1024",
    "square": "1024x1024",
}

DASHSCOPE_SIZES: dict[str, str] = {
    "landscape_16_9": "1280*720",
    "landscape_4_3": "1024*768",
    "portrait_16_9": "720*1280",
    "portrait_4_3": "768*1024",
    "square_hd": "1024*1024",
    "square": "1024*1024",
}

SUPPORTED_IMAGE_PROTOCOLS: frozenset[str] = frozenset({
    "openai_image",
    "siliconflow_image",
    "volcengine_ark",
    "dashscope_image",
})

_BUILTIN_DEFAULT_PROTOCOLS: dict[str, str] = {
    "siliconflow": "siliconflow_image",
    "volcengine": "volcengine_ark",
    "dashscope": "dashscope_image",
    "openai": "openai_image",
}

_BUILTIN_DEFAULT_BASES: dict[str, str] = {
    "openai_image": "https://api.openai.com/v1",
    "siliconflow_image": "https://api.siliconflow.cn/v1",
    "volcengine_ark": "https://ark.cn-beijing.volces.com/api/v3",
    "dashscope_image": "https://dashscope.aliyuncs.com/api/v1",
}

_BUILTIN_DEFAULT_MODELS: dict[str, str] = {
    "openai_image": "dall-e-3",
    "siliconflow_image": "Kwai-Kolors/Kolors",
    "volcengine_ark": "doubao-seedream-3-0-t2i-250415",
    "dashscope_image": "wanx2.1-t2i-turbo",
}

_WXH_PATTERN = re.compile(r"^(\d{2,5})\s*[xX*×]\s*(\d{2,5})$")
_QUERY_KEY_RE = re.compile(r"([?&]key=)[^&\s'\"]+", re.IGNORECASE)

WATERMARK_PATTERNS = [
    re.compile(r'[\u00a9\u00ae\u2122]', re.IGNORECASE),
    re.compile(r'(watermark|水印|版权所有|copyright|all\s*rights\s*reserved)', re.IGNORECASE),
    re.compile(r'(getty\s*images|shutterstock|adobe\s*stock|istock|123rf|dreamstime)', re.IGNORECASE),
    re.compile(r'(visual\s*china|视觉中国|东方ic|全景视觉)', re.IGNORECASE),
]


@dataclass
class _FallbackResolvedConfig:
    provider_id: str = ""
    provider_name: str = ""
    api_base: str = ""
    api_key: str = ""
    llm_protocol: str = "openai"
    image_protocol: str = ""
    model: str = ""
    capabilities: list[str] = field(default_factory=lambda: ["image"])
    extra: dict[str, Any] = field(default_factory=dict)
    binding_config: dict[str, Any] = field(default_factory=dict)


def _normalize_provider_alias(raw: str | None) -> str | None:
    if raw is None:
        return None
    cleaned = str(raw).strip()
    lowered = cleaned.lower()
    if not cleaned or lowered in ("default", "auto"):
        return None
    return cleaned


def _extract_host(url: str) -> str:
    raw = (url or "").strip()
    if not raw:
        return ""
    parsed = urlparse(raw if "://" in raw else f"https://{raw}")
    return (parsed.hostname or "").lower()


def _is_official_dashscope_host(url: str) -> bool:
    raw = (url or "").strip()
    if not raw:
        return True
    host = _extract_host(raw)
    return host in ("dashscope.aliyuncs.com", "dashscope-intl.aliyuncs.com") or host.endswith(".aliyuncs.com")


def _parse_dimensions(image_size: str) -> tuple[int, int]:
    raw = (image_size or "").strip()
    preset = IMAGE_SIZES.get(raw, raw)
    m = _WXH_PATTERN.match(preset)
    if m:
        return int(m.group(1)), int(m.group(2))
    return 1792, 1024


def _normalize_wxh(image_size: str) -> str:
    w, h = _parse_dimensions(image_size)
    return f"{w}x{h}"


def _resolve_openai_size(image_size: str, model: str) -> str:
    w, h = _parse_dimensions(image_size)
    direct = f"{w}x{h}"
    m = (model or "").strip().lower()

    if "dall-e-3" in m:
        if direct in ("1024x1024", "1792x1024", "1024x1792"):
            return direct
        if w > h:
            return "1792x1024"
        if h > w:
            return "1024x1792"
        return "1024x1024"

    if "dall-e-2" in m:
        if direct in ("256x256", "512x512", "1024x1024"):
            return direct
        side = max(w, h)
        if side <= 256:
            return "256x256"
        if side <= 512:
            return "512x512"
        return "1024x1024"

    if "gpt-image" in m:
        if direct in ("1024x1024", "1536x1024", "1024x1536"):
            return direct
        if w > h:
            return "1536x1024"
        if h > w:
            return "1024x1536"
        return "1024x1024"

    return direct


def _resolve_siliconflow_size(image_size: str) -> str:
    raw = (image_size or "").strip()
    m = _WXH_PATTERN.match(raw)
    if m:
        return f"{int(m.group(1))}x{int(m.group(2))}"
    return SILICONFLOW_SIZES.get(raw, "1024x576")


def _resolve_dashscope_size(image_size: str) -> str:
    raw = (image_size or "").strip()
    m = _WXH_PATTERN.match(raw)
    if m:
        return f"{int(m.group(1))}*{int(m.group(2))}"
    return DASHSCOPE_SIZES.get(raw, "1280*720")


def _build_images_generations_url(api_base: str, default_base: str) -> str:
    base = (api_base or "").strip().rstrip("/")
    if not base:
        base = default_base.rstrip("/")
    if base.endswith("/images/generations"):
        return base
    if base.endswith("/chat/completions"):
        base = base[: -len("/chat/completions")].rstrip("/")
    if not re.search(r"/v\d+[a-z0-9_-]*$", base):
        parsed = urlparse(base if "://" in base else f"https://{base}")
        if parsed.path in ("", "/"):
            base = f"{base}/v1"
    return f"{base}/images/generations"


def _split_data_uri(url: str) -> tuple[str, str]:
    raw = (url or "").strip()
    if raw.startswith("data:image/") and "," in raw:
        return "", raw.split(",", 1)[1].strip()
    return raw, ""


def _extract_image_from_payload(data: Any) -> tuple[str, str]:
    """统一解析主流文生图响应结构，返回 (image_url, base64_data)。"""
    image_url = ""
    base64_data = ""
    if not isinstance(data, dict):
        return image_url, base64_data

    def _pull_from_obj(obj: Any) -> tuple[str, str]:
        if isinstance(obj, str):
            return _split_data_uri(obj)
        if not isinstance(obj, dict):
            return "", ""
        u = str(obj.get("url") or obj.get("image_url") or "").strip()
        b = str(
            obj.get("b64_json")
            or obj.get("base64")
            or obj.get("b64_image")
            or obj.get("bytesBase64Encoded")
            or obj.get("image")
            or ""
        ).strip()
        if u and not b:
            u, extracted_b64 = _split_data_uri(u)
            if extracted_b64:
                b = extracted_b64
        return u, b

    # 1) OpenAI / Ark / 通用 data 列表或字典
    data_field = data.get("data")
    if isinstance(data_field, list) and data_field:
        image_url, base64_data = _pull_from_obj(data_field[0])
    elif isinstance(data_field, dict):
        image_url, base64_data = _pull_from_obj(data_field)

    # 2) SiliconFlow / 常见 images 列表
    if not image_url and not base64_data:
        images_field = data.get("images")
        if isinstance(images_field, list) and images_field:
            image_url, base64_data = _pull_from_obj(images_field[0])

    # 3) DashScope output.results 列表
    if not image_url and not base64_data:
        output_field = data.get("output")
        if isinstance(output_field, dict):
            results = output_field.get("results")
            if isinstance(results, list) and results:
                image_url, base64_data = _pull_from_obj(results[0])

    # 4) 顶层兜底字段
    if not image_url and not base64_data:
        image_url, base64_data = _pull_from_obj(data)

    return image_url, base64_data


def _extract_http_error_detail(resp: httpx.Response) -> str:
    try:
        payload = resp.json()
        if isinstance(payload, dict):
            err = payload.get("error")
            if isinstance(err, dict):
                msg = err.get("message") or err.get("msg") or err.get("detail") or err.get("code")
                if msg:
                    return str(msg).strip()[:240]
            elif isinstance(err, str) and err.strip():
                return err.strip()[:240]
            for key in ("message", "msg", "detail", "code"):
                val = payload.get(key)
                if val:
                    return str(val).strip()[:240]
    except Exception:
        pass
    return (resp.text or "").strip()[:240]


def _redact_sensitive_text(
    text: str,
    api_key: str = "",
    custom_headers: dict[str, str] | None = None,
) -> str:
    """脱敏异常或响应文本中的查询参数 key=...、明文 API Key 与敏感请求头值。"""
    sanitized = _QUERY_KEY_RE.sub(r"\1***", str(text or ""))
    cleaned_key = (api_key or "").strip()
    if cleaned_key and len(cleaned_key) >= 4:
        sanitized = sanitized.replace(cleaned_key, "***")
    return redact_custom_header_secrets(sanitized, custom_headers)


def _format_http_error(
    provider_name: str,
    resp: httpx.Response,
    api_key: str = "",
    custom_headers: dict[str, str] | None = None,
) -> str:
    status = resp.status_code
    detail = _redact_sensitive_text(_extract_http_error_detail(resp), api_key, custom_headers)
    hint = ""
    if status in (401, 403):
        hint = "（鉴权失败，请检查 API Key 权限或有效性）"
    elif status == 404:
        hint = "（接口地址或模型不存在，请检查 API Base 与模型 ID）"
    elif status == 429:
        hint = "（请求频率受限或账户额度不足）"
    if detail:
        return f"{provider_name} 生图失败（HTTP {status}）{hint}: {detail}"
    return f"{provider_name} 生图失败（HTTP {status}）{hint}"


class AiImageSkill(Skill):
    name = "ai_image"
    description = "AI配图多协议引擎，支持 OpenAI / 硅基流动 / 火山方舟 / 阿里百炼，支持自动去水印"
    category = "generate"
    version = "3.0.0"
    triggers = ["配图", "生成图片", "AI配图", "插图"]

    DASHSCOPE_POLL_INTERVAL: float = 1.5
    DASHSCOPE_MAX_POLLS: int = 40
    DASHSCOPE_POLL_TIMEOUT: float = 90.0

    def _resolve_provider_config(
        self,
        requested_provider: str | None,
        explicit_model: str | None,
    ) -> Any:
        if model_hub is not None:
            return model_hub.resolve_capability(
                "image",
                provider_id=requested_provider,
                model=explicit_model or None,
            )
        pid = (requested_provider or "").strip()
        if not pid:
            return _FallbackResolvedConfig()
        proto = _BUILTIN_DEFAULT_PROTOCOLS.get(pid, "openai_image")
        return _FallbackResolvedConfig(
            provider_id=pid,
            provider_name=pid,
            api_base=_BUILTIN_DEFAULT_BASES.get(proto, ""),
            api_key="",
            image_protocol=proto,
            model=explicit_model or _BUILTIN_DEFAULT_MODELS.get(proto, ""),
        )

    @staticmethod
    def compose_iterated_prompt(
        prompt: str,
        previous_prompt: str = "",
        refinement_instruction: str = "",
    ) -> str:
        """结合基础描述、上一轮提示词与微调修改意见，生成确定性迭代配图提示词。"""
        base_prompt = str(prompt or "").strip()
        prev_prompt = str(previous_prompt or "").strip()
        refine = str(refinement_instruction or "").strip()
        if refine:
            anchor = prev_prompt or base_prompt
            if anchor and base_prompt and base_prompt != anchor:
                return f"{anchor}. Updated focus: {base_prompt}. Refinement adjustments: {refine}"
            if anchor:
                return f"{anchor}. Refinement adjustments: {refine}"
            return refine
        return base_prompt or prev_prompt

    async def execute(self, ctx: SkillContext) -> SkillResult:
        raw_prompt = str(ctx.parameters.get("prompt") or "").strip()
        previous_prompt = str(ctx.parameters.get("previous_prompt") or "").strip()
        refinement_instruction = str(ctx.parameters.get("refinement_instruction") or "").strip()
        prompt = self.compose_iterated_prompt(raw_prompt, previous_prompt, refinement_instruction)
        if not prompt:
            return SkillResult(success=False, error="缺少图片描述prompt")

        progress_cb = ctx.parameters.get("progress_callback")
        cancel_event = ctx.parameters.get("cancel_event")

        async def _report_progress(prog: float, msg: str) -> None:
            if cancel_event is not None and cancel_event.is_set():
                raise asyncio.CancelledError("AI 配图任务已取消")
            if callable(progress_cb):
                try:
                    maybe_coro = progress_cb(prog, msg)
                    if asyncio.iscoroutine(maybe_coro):
                        await maybe_coro
                except asyncio.CancelledError:
                    raise
                except Exception:
                    pass

        await _report_progress(0.15, "正在解析配图模型配置与优化提示词...")

        raw_provider_id = ctx.parameters.get("provider_id")
        raw_provider = ctx.parameters.get("provider")
        requested_raw = raw_provider_id if raw_provider_id not in (None, "") else raw_provider
        requested_provider = _normalize_provider_alias(
            str(requested_raw) if requested_raw is not None else None
        )

        explicit_model = str(ctx.parameters.get("model") or "").strip()
        explicit_protocol = str(ctx.parameters.get("image_protocol") or "").strip()
        explicit_api_base = str(ctx.parameters.get("api_base") or "").strip()
        explicit_api_key = str(ctx.parameters.get("api_key") or "").strip()
        explicit_headers = normalize_custom_headers(ctx.parameters.get("custom_headers"))
        volc_key = str(ctx.parameters.get("volcengine_api_key") or "").strip()
        chapter_title = str(ctx.parameters.get("chapter_title") or "").strip()
        style_hint = str(ctx.parameters.get("style_hint", "professional,business,clean") or "").strip()

        cfg = self._resolve_provider_config(requested_provider, explicit_model)

        provider_id = (getattr(cfg, "provider_id", "") or requested_provider or "").strip()
        provider_name = (getattr(cfg, "provider_name", "") or provider_id).strip()
        stored_api_base = str(getattr(cfg, "api_base", "") or "").strip()
        api_base = explicit_api_base or stored_api_base
        image_protocol = explicit_protocol or str(getattr(cfg, "image_protocol", "") or "").strip()
        capabilities = list(getattr(cfg, "capabilities", []) or [])
        if not image_protocol and provider_id:
            image_protocol = _BUILTIN_DEFAULT_PROTOCOLS.get(provider_id, "")
        if not image_protocol and "image" in capabilities and api_base:
            image_protocol = "openai_image"

        model = explicit_model or str(getattr(cfg, "model", "") or "").strip()
        if not model:
            model = _BUILTIN_DEFAULT_MODELS.get(image_protocol, "")

        # 严禁将已保存的供应商密钥或自定义请求头发送给不同 host 的显式自定义 api_base（防 SSRF/密钥外泄）
        stored_host = _extract_host(stored_api_base)
        explicit_host = _extract_host(explicit_api_base)
        same_host = (not explicit_api_base) or (bool(stored_host) and explicit_host == stored_host)

        if explicit_api_key:
            api_key = explicit_api_key
        elif volc_key and (provider_id == "volcengine" or image_protocol == "volcengine_ark"):
            api_key = volc_key
        elif same_host:
            api_key = str(getattr(cfg, "api_key", "") or "").strip()
        else:
            api_key = ""

        stored_headers = normalize_custom_headers(
            getattr(cfg, "custom_headers", None) or (getattr(cfg, "extra", None) or {}).get("custom_headers")
        )
        if explicit_headers:
            custom_headers = explicit_headers
        elif same_host:
            custom_headers = stored_headers
        else:
            custom_headers = {}

        binding_cfg = getattr(cfg, "binding_config", None)
        if not isinstance(binding_cfg, dict):
            binding_cfg = {}

        raw_size = ctx.parameters.get("image_size")
        if raw_size is not None and str(raw_size).strip():
            image_size = str(raw_size).strip()
        else:
            image_size = str(binding_cfg.get("default_size") or "landscape_16_9").strip() or "landscape_16_9"

        if "remove_watermark" in ctx.parameters and ctx.parameters["remove_watermark"] is not None:
            remove_watermark = bool(ctx.parameters["remove_watermark"])
        elif "remove_watermark" in binding_cfg:
            remove_watermark = bool(binding_cfg["remove_watermark"])
        else:
            remove_watermark = True

        if not provider_id and not image_protocol:
            return SkillResult(
                success=False,
                error="尚未配置 AI 配图供应商，请先在平台设置 → 模型配置中选择并配置配图模型",
            )
        if not image_protocol:
            return SkillResult(
                success=False,
                error=f"供应商「{provider_name or provider_id}」未配置可用的 AI 配图协议",
            )
        if image_protocol not in SUPPORTED_IMAGE_PROTOCOLS:
            return SkillResult(
                success=False,
                error=f"不支持的 AI 配图协议: {image_protocol}",
            )

        enhanced_prompt = self._enhance_prompt(prompt, chapter_title, style_hint)
        await _report_progress(0.32, f"提示词优化完成，准备向「{provider_name or provider_id}」提交生图请求...")

        try:
            result = await self._dispatch_protocol(
                image_protocol=image_protocol,
                provider_id=provider_id,
                provider_name=provider_name or provider_id,
                api_base=api_base,
                api_key=api_key,
                model=model,
                prompt=enhanced_prompt,
                image_size=image_size,
                custom_headers=custom_headers,
                progress_cb=_report_progress,
                cancel_event=cancel_event,
            )
        except asyncio.CancelledError:
            raise
        except httpx.HTTPStatusError as e:
            result = SkillResult(
                success=False,
                error=_format_http_error(provider_name or provider_id, e.response, api_key, custom_headers),
            )
        except httpx.TimeoutException:
            result = SkillResult(
                success=False,
                error=f"{provider_name or provider_id} 生图请求超时，请检查网络或稍后重试",
            )
        except httpx.RequestError as e:
            result = SkillResult(
                success=False,
                error=f"{provider_name or provider_id} 生图网络请求失败: {_redact_sensitive_text(str(e), api_key, custom_headers)}",
            )
        except Exception as e:
            result = SkillResult(
                success=False,
                error=f"{provider_name or provider_id} 生图调用异常: {_redact_sensitive_text(str(e), api_key, custom_headers)}",
            )

        if cancel_event is not None and cancel_event.is_set():
            raise asyncio.CancelledError("AI 配图任务已取消")

        if result.success and isinstance(result.data, dict):
            result.data["user_prompt"] = prompt
            if previous_prompt:
                result.data["previous_prompt"] = previous_prompt
            if refinement_instruction:
                result.data["refinement_instruction"] = refinement_instruction

        if result.success and remove_watermark:
            await _report_progress(0.88, "正在下载图像并执行去水印核验...")
            result = await self._apply_watermark_removal(result, cancel_event=cancel_event)

        if result.success:
            await _report_progress(0.95, "高清配图处理完成，正在保存结果...")

        return result

    async def _dispatch_protocol(
        self,
        *,
        image_protocol: str,
        provider_id: str,
        provider_name: str,
        api_base: str,
        api_key: str,
        model: str,
        prompt: str,
        image_size: str,
        custom_headers: dict[str, str] | None = None,
        progress_cb: Any = None,
        cancel_event: asyncio.Event | None = None,
    ) -> SkillResult:
        if image_protocol == "openai_image":
            return await self._generate_openai_image(
                provider_id=provider_id,
                provider_name=provider_name,
                api_base=api_base,
                api_key=api_key,
                model=model,
                prompt=prompt,
                image_size=image_size,
                reported_protocol="openai_image",
                custom_headers=custom_headers,
                progress_cb=progress_cb,
                cancel_event=cancel_event,
            )

        if image_protocol == "siliconflow_image":
            return await self._generate_siliconflow_image(
                provider_id=provider_id,
                provider_name=provider_name,
                api_base=api_base,
                api_key=api_key,
                model=model,
                prompt=prompt,
                image_size=image_size,
                custom_headers=custom_headers,
                progress_cb=progress_cb,
                cancel_event=cancel_event,
            )

        if image_protocol == "volcengine_ark":
            return await self._generate_volcengine_ark(
                provider_id=provider_id,
                provider_name=provider_name,
                api_base=api_base,
                api_key=api_key,
                model=model,
                prompt=prompt,
                image_size=image_size,
                custom_headers=custom_headers,
                progress_cb=progress_cb,
                cancel_event=cancel_event,
            )

        if image_protocol == "dashscope_image":
            return await self._generate_dashscope_image(
                provider_id=provider_id,
                provider_name=provider_name,
                api_base=api_base,
                api_key=api_key,
                model=model,
                prompt=prompt,
                image_size=image_size,
                custom_headers=custom_headers,
                progress_cb=progress_cb,
                cancel_event=cancel_event,
            )

        return SkillResult(success=False, error=f"不支持的 AI 配图协议: {image_protocol}")

    @staticmethod
    def _extract_image_usage_tokens(payload: Any) -> int:
        if not isinstance(payload, dict):
            return 0
        usage = payload.get("usage")
        if not isinstance(usage, dict):
            return 0
        try:
            return max(0, int(usage.get("total_tokens", 0) or 0))
        except (TypeError, ValueError):
            return 0

    @staticmethod
    def _build_success_result(
        *,
        image_url: str,
        base64_data: str,
        provider_id: str,
        provider_name: str,
        model: str,
        image_protocol: str,
        prompt: str,
        image_size: str,
        latency_ms: int = 0,
        resolved_size: str = "",
        api_base: str = "",
        total_tokens: int = 0,
    ) -> SkillResult:
        if not image_url and not base64_data:
            return SkillResult(
                success=False,
                error=f"{provider_name} 返回结果为空（未包含有效图片 URL 或 base64 数据）",
            )
        final_size = (resolved_size or _normalize_wxh(image_size)).replace("*", "x")
        record_image_usage(
            model=model,
            images_count=1,
            image_size=final_size,
            provider_id=provider_id,
            provider_name=provider_name,
            api_base=api_base,
            image_protocol=image_protocol,
            total_tokens=total_tokens,
            latency_ms=latency_ms,
        )
        return SkillResult(
            success=True,
            data={
                "image_url": image_url,
                "base64": base64_data,
                "provider": provider_id,
                "provider_id": provider_id,
                "provider_name": provider_name,
                "model": model,
                "image_protocol": image_protocol,
                "prompt": prompt,
                "image_size": image_size,
            },
        )

    @staticmethod
    def _require_api_key(
        provider_name: str,
        api_key: str,
        api_base: str,
        custom_headers: dict[str, str] | None = None,
    ) -> str | None:
        if api_key:
            return None
        headers = normalize_custom_headers(custom_headers)
        if any(k.lower() in ("authorization", "x-api-key", "api-key") for k in headers):
            return None
        return f"未配置「{provider_name}」的 API Key，请先在平台设置 → 模型配置中填写"

    def _enhance_prompt(self, prompt: str, chapter_title: str, style_hint: str) -> str:
        parts = []
        if chapter_title:
            parts.append(f"Context: bidding document section about '{chapter_title}'")
        parts.append(prompt)
        if style_hint:
            parts.append(f"Style: {style_hint}")
        parts.append("No text overlay, no watermark, no logo, no copyright mark, clean professional image")
        return ". ".join(parts)

    async def _apply_watermark_removal(
        self,
        result: SkillResult,
        *,
        cancel_event: asyncio.Event | None = None,
    ) -> SkillResult:
        if not result.data:
            return result

        if cancel_event is not None and cancel_event.is_set():
            raise asyncio.CancelledError("AI 配图任务已取消")

        image_url = result.data.get("image_url", "")
        base64_data = result.data.get("base64", "")

        if not image_url and not base64_data:
            return result

        try:
            image_bytes = None
            if base64_data:
                image_bytes = base64.b64decode(base64_data)
            elif image_url:
                async with httpx.AsyncClient(timeout=30, follow_redirects=True) as client:
                    resp = await client.get(image_url)
                    if resp.status_code == 200:
                        image_bytes = resp.content

            if cancel_event is not None and cancel_event.is_set():
                raise asyncio.CancelledError("AI 配图任务已取消")

            if not image_bytes:
                return result

            cleaned = await asyncio.to_thread(self._remove_watermark_from_bytes, image_bytes)
            if cleaned:
                result.data["base64"] = base64.b64encode(cleaned).decode("ascii")
                result.data["watermark_removed"] = True
                result.data["watermark_removal_method"] = "pillow_crop_inpaint"
            else:
                result.data["watermark_removed"] = False
                result.data["watermark_removal_method"] = "none_needed"

        except asyncio.CancelledError:
            raise
        except Exception as e:
            logger.warning(f"Watermark removal failed: {e}")
            result.data["watermark_removed"] = False
            result.data["watermark_removal_error"] = str(e)

        return result

    def _remove_watermark_from_bytes(self, image_bytes: bytes) -> bytes | None:
        try:
            from PIL import Image, ImageFilter
        except ImportError:
            logger.warning("Pillow not available, skipping watermark removal")
            return None

        try:
            img = Image.open(io.BytesIO(image_bytes))
        except Exception:
            return None

        width, height = img.size
        has_watermark = False

        if img.mode in ("RGBA", "RGB", "L"):
            try:
                from pytesseract import image_to_string
                text = image_to_string(img).lower()
                for pattern in WATERMARK_PATTERNS:
                    if pattern.search(text):
                        has_watermark = True
                        break
            except Exception:
                pass

        if not has_watermark:
            bottom_region = img.crop((0, int(height * 0.85), width, height))
            try:
                from pytesseract import image_to_string
                bottom_text = image_to_string(bottom_region).lower()
                for pattern in WATERMARK_PATTERNS:
                    if pattern.search(bottom_text):
                        has_watermark = True
                        break
            except Exception:
                pass

        if not has_watermark:
            return None

        regions_to_clean = []

        corners = [
            (0, 0, int(width * 0.25), int(height * 0.08)),
            (int(width * 0.75), 0, width, int(height * 0.08)),
            (0, int(height * 0.92), int(width * 0.25), height),
            (int(width * 0.75), int(height * 0.92), width, height),
            (0, int(height * 0.85), width, height),
        ]

        for box in corners:
            x1, y1, x2, y2 = box
            if x2 > x1 and y2 > y1:
                region = img.crop(box)
                try:
                    from pytesseract import image_to_string
                    region_text = image_to_string(region).strip().lower()
                    if region_text:
                        for pattern in WATERMARK_PATTERNS:
                            if pattern.search(region_text):
                                regions_to_clean.append(box)
                                break
                except Exception:
                    pass

        if not regions_to_clean:
            regions_to_clean.append((0, int(height * 0.92), width, height))

        for box in regions_to_clean:
            x1, y1, x2, y2 = box
            if x2 <= x1 or y2 <= y1:
                continue

            region = img.crop(box)
            blurred = region.filter(ImageFilter.GaussianBlur(radius=8))

            for _ in range(3):
                blurred = blurred.filter(ImageFilter.GaussianBlur(radius=5))

            try:
                inpainted = Image.blend(region, blurred, alpha=0.85)
            except Exception:
                inpainted = blurred

            img.paste(inpainted, box)

        output = io.BytesIO()
        fmt = img.format or "PNG"
        if fmt.upper() == "JPEG":
            img = img.convert("RGB")
        img.save(output, format=fmt if fmt.upper() in ("PNG", "JPEG", "WEBP") else "PNG", quality=95)
        return output.getvalue()

    @staticmethod
    async def _emit_step(
        progress_cb: Any,
        cancel_event: asyncio.Event | None,
        progress: float,
        message: str,
    ) -> None:
        if cancel_event is not None and cancel_event.is_set():
            raise asyncio.CancelledError("AI 配图任务已取消")
        if callable(progress_cb):
            maybe = progress_cb(progress, message)
            if asyncio.iscoroutine(maybe):
                await maybe

    async def _generate_openai_image(
        self,
        *,
        provider_id: str,
        provider_name: str,
        api_base: str,
        api_key: str,
        model: str,
        prompt: str,
        image_size: str,
        reported_protocol: str = "openai_image",
        custom_headers: dict[str, str] | None = None,
        progress_cb: Any = None,
        cancel_event: asyncio.Event | None = None,
    ) -> SkillResult:
        key_err = self._require_api_key(provider_name, api_key, api_base, custom_headers)
        if key_err:
            return SkillResult(success=False, error=key_err)

        effective_model = model or _BUILTIN_DEFAULT_MODELS["openai_image"]
        url = _build_images_generations_url(api_base, _BUILTIN_DEFAULT_BASES["openai_image"])
        size_str = _resolve_openai_size(image_size, effective_model)

        base_headers = {"Content-Type": "application/json"}
        if api_key:
            base_headers["Authorization"] = f"Bearer {api_key}"
        headers = merge_http_headers(base_headers, custom_headers)

        payload = {
            "model": effective_model,
            "prompt": prompt,
            "size": size_str,
            "n": 1,
        }

        await self._emit_step(progress_cb, cancel_event, 0.40, f"正在向「{provider_name}」提交云端生图请求...")
        t0 = time.perf_counter()
        async with httpx.AsyncClient(timeout=90, follow_redirects=True) as client:
            resp = await client.post(url, headers=headers, json=payload)
            resp.raise_for_status()
            data = resp.json()
        latency_ms = max(0, int((time.perf_counter() - t0) * 1000))

        await self._emit_step(progress_cb, cancel_event, 0.82, "云端生图完成，正在解析图像结果...")
        image_url, base64_data = _extract_image_from_payload(data)
        return self._build_success_result(
            image_url=image_url,
            base64_data=base64_data,
            provider_id=provider_id,
            provider_name=provider_name,
            model=effective_model,
            image_protocol=reported_protocol,
            prompt=prompt,
            image_size=image_size,
            latency_ms=latency_ms,
            resolved_size=size_str,
            api_base=api_base,
            total_tokens=self._extract_image_usage_tokens(data),
        )

    async def _generate_siliconflow_image(
        self,
        *,
        provider_id: str,
        provider_name: str,
        api_base: str,
        api_key: str,
        model: str,
        prompt: str,
        image_size: str,
        custom_headers: dict[str, str] | None = None,
        progress_cb: Any = None,
        cancel_event: asyncio.Event | None = None,
    ) -> SkillResult:
        key_err = self._require_api_key(provider_name, api_key, api_base, custom_headers)
        if key_err:
            return SkillResult(success=False, error=key_err)

        effective_model = model or _BUILTIN_DEFAULT_MODELS["siliconflow_image"]
        url = _build_images_generations_url(api_base, _BUILTIN_DEFAULT_BASES["siliconflow_image"])
        sf_size = _resolve_siliconflow_size(image_size)

        base_headers = {"Content-Type": "application/json"}
        if api_key:
            base_headers["Authorization"] = f"Bearer {api_key}"
        headers = merge_http_headers(base_headers, custom_headers)
        payload = {
            "model": effective_model,
            "prompt": prompt,
            "image_size": sf_size,
            "batch_size": 1,
        }

        await self._emit_step(progress_cb, cancel_event, 0.40, f"正在向「{provider_name}」提交云端生图请求...")
        t0 = time.perf_counter()
        async with httpx.AsyncClient(timeout=90, follow_redirects=True) as client:
            resp = await client.post(url, headers=headers, json=payload)
            resp.raise_for_status()
            data = resp.json()
        latency_ms = max(0, int((time.perf_counter() - t0) * 1000))

        await self._emit_step(progress_cb, cancel_event, 0.82, "云端生图完成，正在解析图像结果...")
        image_url, base64_data = _extract_image_from_payload(data)
        return self._build_success_result(
            image_url=image_url,
            base64_data=base64_data,
            provider_id=provider_id,
            provider_name=provider_name,
            model=effective_model,
            image_protocol="siliconflow_image",
            prompt=prompt,
            image_size=image_size,
            latency_ms=latency_ms,
            resolved_size=sf_size,
            api_base=api_base,
            total_tokens=self._extract_image_usage_tokens(data),
        )

    async def _generate_volcengine_ark(
        self,
        *,
        provider_id: str,
        provider_name: str,
        api_base: str,
        api_key: str,
        model: str,
        prompt: str,
        image_size: str,
        custom_headers: dict[str, str] | None = None,
        progress_cb: Any = None,
        cancel_event: asyncio.Event | None = None,
    ) -> SkillResult:
        key_err = self._require_api_key(provider_name, api_key, api_base, custom_headers)
        if key_err:
            return SkillResult(success=False, error=key_err)

        raw_base = (api_base or "").strip()
        w, h = _parse_dimensions(image_size)
        base_headers = {"Content-Type": "application/json"}
        if api_key:
            base_headers["Authorization"] = f"Bearer {api_key}"
        headers = merge_http_headers(base_headers, custom_headers)

        # 兼容旧版 visual.volcengineapi.com 接口
        if "visual.volcengineapi.com" in raw_base.lower():
            legacy_url = raw_base if raw_base.endswith("/") else f"{raw_base}/"
            effective_model = model or "high_aes"
            await self._emit_step(progress_cb, cancel_event, 0.40, f"正在向「{provider_name}」提交云端生图请求...")
            t0 = time.perf_counter()
            async with httpx.AsyncClient(timeout=90, follow_redirects=True) as client:
                resp = await client.post(
                    legacy_url,
                    headers=headers,
                    json={
                        "req_key": effective_model,
                        "prompt": prompt,
                        "width": w,
                        "height": h,
                    },
                )
                resp.raise_for_status()
                data = resp.json()
            latency_ms = max(0, int((time.perf_counter() - t0) * 1000))

            await self._emit_step(progress_cb, cancel_event, 0.82, "云端生图完成，正在解析图像结果...")
            image_url, base64_data = _extract_image_from_payload(data)
            return self._build_success_result(
                image_url=image_url,
                base64_data=base64_data,
                provider_id=provider_id,
                provider_name=provider_name,
                model=effective_model,
                image_protocol="volcengine_ark",
                prompt=prompt,
                image_size=image_size,
                latency_ms=latency_ms,
                resolved_size=f"{w}x{h}",
                api_base=raw_base,
                total_tokens=self._extract_image_usage_tokens(data),
            )

        effective_model = model or _BUILTIN_DEFAULT_MODELS["volcengine_ark"]
        url = _build_images_generations_url(raw_base, _BUILTIN_DEFAULT_BASES["volcengine_ark"])
        payload = {
            "model": effective_model,
            "prompt": prompt,
            "size": f"{w}x{h}",
            "response_format": "url",
        }

        await self._emit_step(progress_cb, cancel_event, 0.40, f"正在向「{provider_name}」提交云端生图请求...")
        t0 = time.perf_counter()
        async with httpx.AsyncClient(timeout=90, follow_redirects=True) as client:
            resp = await client.post(
                url,
                headers=headers,
                json=payload,
            )
            resp.raise_for_status()
            data = resp.json()
        latency_ms = max(0, int((time.perf_counter() - t0) * 1000))

        await self._emit_step(progress_cb, cancel_event, 0.82, "云端生图完成，正在解析图像结果...")
        image_url, base64_data = _extract_image_from_payload(data)
        return self._build_success_result(
            image_url=image_url,
            base64_data=base64_data,
            provider_id=provider_id,
            provider_name=provider_name,
            model=effective_model,
            image_protocol="volcengine_ark",
            prompt=prompt,
            image_size=image_size,
            latency_ms=latency_ms,
            resolved_size=f"{w}x{h}",
            api_base=raw_base,
            total_tokens=self._extract_image_usage_tokens(data),
        )

    async def _generate_dashscope_image(
        self,
        *,
        provider_id: str,
        provider_name: str,
        api_base: str,
        api_key: str,
        model: str,
        prompt: str,
        image_size: str,
        custom_headers: dict[str, str] | None = None,
        progress_cb: Any = None,
        cancel_event: asyncio.Event | None = None,
    ) -> SkillResult:
        # 自定义中转域名直接走 OpenAI 兼容 /images/generations
        if api_base and not _is_official_dashscope_host(api_base):
            return await self._generate_openai_image(
                provider_id=provider_id,
                provider_name=provider_name,
                api_base=api_base,
                api_key=api_key,
                model=model or _BUILTIN_DEFAULT_MODELS["dashscope_image"],
                prompt=prompt,
                image_size=image_size,
                reported_protocol="dashscope_image",
                custom_headers=custom_headers,
                progress_cb=progress_cb,
                cancel_event=cancel_event,
            )

        key_err = self._require_api_key(provider_name, api_key, api_base, custom_headers)
        if key_err:
            return SkillResult(success=False, error=key_err)

        effective_model = model or _BUILTIN_DEFAULT_MODELS["dashscope_image"]
        parsed = urlparse(api_base) if api_base and "://" in api_base else urlparse("https://dashscope.aliyuncs.com")
        origin = f"{parsed.scheme or 'https'}://{parsed.netloc or 'dashscope.aliyuncs.com'}"
        submit_url = f"{origin}/api/v1/services/aigc/text2image/image-synthesis"

        ds_size = _resolve_dashscope_size(image_size)
        payload = {
            "model": effective_model,
            "input": {"prompt": prompt},
            "parameters": {
                "size": ds_size,
                "n": 1,
            },
        }
        headers = merge_http_headers(
            {
                "Authorization": f"Bearer {api_key}",
                "Content-Type": "application/json",
                "X-DashScope-Async": "enable",
            },
            custom_headers,
        )

        await self._emit_step(progress_cb, cancel_event, 0.40, f"正在向「{provider_name}」提交云端生图请求...")
        t0 = time.perf_counter()
        async with httpx.AsyncClient(timeout=60, follow_redirects=True) as client:
            submit_resp = await client.post(submit_url, headers=headers, json=payload)
            submit_resp.raise_for_status()
            submit_data = submit_resp.json()

            # 兼容同步直接返回结果的情况
            direct_url, direct_b64 = _extract_image_from_payload(submit_data)
            if direct_url or direct_b64:
                latency_ms = max(0, int((time.perf_counter() - t0) * 1000))
                await self._emit_step(progress_cb, cancel_event, 0.82, "云端生图完成，正在解析图像结果...")
                return self._build_success_result(
                    image_url=direct_url,
                    base64_data=direct_b64,
                    provider_id=provider_id,
                    provider_name=provider_name,
                    model=effective_model,
                    image_protocol="dashscope_image",
                    prompt=prompt,
                    image_size=image_size,
                    latency_ms=latency_ms,
                    resolved_size=ds_size.replace("*", "x"),
                    api_base=api_base,
                    total_tokens=self._extract_image_usage_tokens(submit_data),
                )

            output = submit_data.get("output") if isinstance(submit_data, dict) else None
            task_id = str((output or {}).get("task_id") or "").strip() if isinstance(output, dict) else ""
            if not task_id:
                err_msg = (
                    submit_data.get("message") or submit_data.get("code") or "未返回 task_id"
                    if isinstance(submit_data, dict)
                    else "响应格式异常"
                )
                return SkillResult(success=False, error=f"{provider_name} 创建文生图任务失败: {err_msg}")

            await self._emit_step(progress_cb, cancel_event, 0.45, "云端任务已受理，正在排队合成高清画面...")
            task_url = f"{origin}/api/v1/tasks/{task_id}"
            poll_headers = merge_http_headers({"Authorization": f"Bearer {api_key}"}, custom_headers)
            deadline = time.monotonic() + self.DASHSCOPE_POLL_TIMEOUT
            poll_span = max(min(self.DASHSCOPE_MAX_POLLS, 15), 1)

            for attempt in range(self.DASHSCOPE_MAX_POLLS):
                if cancel_event is not None and cancel_event.is_set():
                    raise asyncio.CancelledError("AI 配图任务已取消")
                if attempt > 0:
                    if time.monotonic() >= deadline:
                        break
                    if cancel_event is not None:
                        try:
                            await asyncio.wait_for(
                                cancel_event.wait(), timeout=self.DASHSCOPE_POLL_INTERVAL
                            )
                            raise asyncio.CancelledError("AI 配图任务已取消")
                        except asyncio.TimeoutError:
                            if cancel_event.is_set():
                                raise asyncio.CancelledError("AI 配图任务已取消")
                    else:
                        await asyncio.sleep(self.DASHSCOPE_POLL_INTERVAL)

                poll_resp = await client.get(task_url, headers=poll_headers)
                poll_resp.raise_for_status()
                poll_data = poll_resp.json()
                poll_output = poll_data.get("output") if isinstance(poll_data, dict) else {}
                if not isinstance(poll_output, dict):
                    poll_output = {}

                status = str(poll_output.get("task_status") or "").upper()
                if status == "SUCCEEDED":
                    latency_ms = max(0, int((time.perf_counter() - t0) * 1000))
                    await self._emit_step(progress_cb, cancel_event, 0.82, "云端高清画面合成完成，正在提取图像...")
                    image_url, base64_data = _extract_image_from_payload(poll_data)
                    return self._build_success_result(
                        image_url=image_url,
                        base64_data=base64_data,
                        provider_id=provider_id,
                        provider_name=provider_name,
                        model=effective_model,
                        image_protocol="dashscope_image",
                        prompt=prompt,
                        image_size=image_size,
                        latency_ms=latency_ms,
                        resolved_size=ds_size.replace("*", "x"),
                        api_base=api_base,
                        total_tokens=self._extract_image_usage_tokens(poll_data),
                    )
                if status in ("FAILED", "CANCELED", "UNKNOWN"):
                    err_detail = (
                        poll_output.get("message")
                        or poll_output.get("code")
                        or poll_data.get("message")
                        or status
                    )
                    return SkillResult(
                        success=False,
                        error=f"{provider_name} 文生图任务失败（{status}）: {err_detail}",
                    )
                poll_prog = min(0.82, round(0.45 + ((attempt + 1) / poll_span) * 0.37, 3))
                await self._emit_step(
                    progress_cb,
                    cancel_event,
                    poll_prog,
                    f"云端正在合成高清画面（第 {attempt + 1} 次查询 · {status or '处理中'}）...",
                )

        return SkillResult(
            success=False,
            error=f"{provider_name} 文生图异步任务超时（超过最大轮询次数或时长），请稍后重试",
        )
