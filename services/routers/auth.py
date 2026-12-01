from __future__ import annotations

import base64
import hashlib
import html
import logging
import secrets
import time
from collections import defaultdict
from datetime import datetime, timedelta
from urllib.parse import urlencode

import httpx
from fastapi import APIRouter, Body, Depends, HTTPException, Request
from fastapi.responses import HTMLResponse, RedirectResponse
from pydantic import BaseModel
from sqlalchemy import delete as sa_delete, func, select, update as sa_update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from core.security import hash_password, is_legacy_hash, verify_password
from core.settings import get_settings
from services.audit import record_audit, record_audit_detached
from services.database import get_db
from services.middleware.rbac_middleware import (
    _extract_request_token,
    get_or_create_local_user,
)
from services.models import (
    OAuthState,
    RBACPermission,
    RBACRole,
    RBACRolePermission,
    RBACUserRole,
    User,
    UserIdentity,
    UserRole,
    UserSession,
)

logger = logging.getLogger(__name__)
router = APIRouter()

# 兼容旧引用常量；运行期实际有效期由 Settings.get_session_ttl_seconds() 决定
SESSION_TTL = 86400

_OAUTH_PENDING_TTL_SECONDS = 300
_OAUTH_TICKET_TTL_SECONDS = 120
_SESSION_TOUCH_INTERVAL_SECONDS = 300
_MIN_PASSWORD_LENGTH = 8

# 登录失败滑动窗口限流（防外网暴力破解）
_LOGIN_WINDOW_SECONDS = 300
_LOGIN_MAX_FAILURES_PER_IP = 15
_LOGIN_MAX_FAILURES_PER_EMAIL = 5
_LOGIN_RATE_LIMIT_MAX_BUCKETS = 10_000
_login_failures_by_ip: dict[str, list[float]] = defaultdict(list)
_login_failures_by_email: dict[str, list[float]] = defaultdict(list)

# 自动建号禁止通过配置误赋 admin 权限，防止外网租户全员提权；双角色体系统一落位为 member
_ALLOWED_AUTO_PROVISION_ROLES = {
    UserRole.MEMBER.value,
}
_LEGACY_AUTO_PROVISION_ROLE_ALIASES = {
    "project_manager",
    "writer",
    "reviewer",
}


class LoginRequest(BaseModel):
    email: str
    password: str


class ChangePasswordRequest(BaseModel):
    old_password: str
    new_password: str


class FeishuStartRequest(BaseModel):
    client_type: str = "web"


class FeishuExchangeRequest(BaseModel):
    ticket: str


class FeishuPollRequest(BaseModel):
    state: str
    poll_secret: str


def hash_secret_token(raw_token: str) -> str:
    return hashlib.sha256(raw_token.encode("utf-8")).hexdigest()


def _extract_client_ip(request: Request | None) -> str:
    if request is None:
        return ""
    x_real_ip = (request.headers.get("X-Real-IP") or "").strip()
    if x_real_ip:
        return x_real_ip[:64]
    xff = (request.headers.get("X-Forwarded-For") or "").strip()
    if xff:
        first_hop = xff.split(",", 1)[0].strip()
        if first_hop:
            return first_hop[:64]
    if request.client and request.client.host:
        return str(request.client.host)[:64]
    return ""


def _prune_failure_bucket(bucket: dict[str, list[float]], now: float) -> None:
    cutoff = now - _LOGIN_WINDOW_SECONDS
    stale_keys: list[str] = []
    for key, timestamps in bucket.items():
        recent = [ts for ts in timestamps if ts > cutoff]
        if recent:
            bucket[key] = recent
        else:
            stale_keys.append(key)
    for key in stale_keys:
        del bucket[key]
    if len(bucket) > _LOGIN_RATE_LIMIT_MAX_BUCKETS:
        bucket.clear()


def _check_login_rate_limit(client_ip: str, email_key: str) -> None:
    now = time.time()
    cutoff = now - _LOGIN_WINDOW_SECONDS
    if client_ip:
        recent_ip = [ts for ts in _login_failures_by_ip.get(client_ip, []) if ts > cutoff]
        if len(recent_ip) >= _LOGIN_MAX_FAILURES_PER_IP:
            raise HTTPException(status_code=429, detail="登录尝试过于频繁，请 5 分钟后再试")
    if email_key:
        recent_email = [ts for ts in _login_failures_by_email.get(email_key, []) if ts > cutoff]
        if len(recent_email) >= _LOGIN_MAX_FAILURES_PER_EMAIL:
            raise HTTPException(status_code=429, detail="该账号密码连续错误次数过多，请 5 分钟后再试")


def _record_login_failure(client_ip: str, email_key: str) -> None:
    now = time.time()
    _prune_failure_bucket(_login_failures_by_ip, now)
    _prune_failure_bucket(_login_failures_by_email, now)
    if client_ip:
        _login_failures_by_ip[client_ip].append(now)
    if email_key:
        _login_failures_by_email[email_key].append(now)


def _clear_login_failures(email_key: str) -> None:
    if email_key:
        _login_failures_by_email.pop(email_key, None)


def reset_login_rate_limits() -> None:
    """清空内存登录限流窗口（主要用于测试隔离）。"""
    _login_failures_by_ip.clear()
    _login_failures_by_email.clear()


async def create_session(
    db: AsyncSession,
    user: User,
    *,
    auth_method: str = "password",
    request: Request | None = None,
) -> str:
    now = datetime.now()
    ttl_seconds = get_settings().get_session_ttl_seconds()
    expires_at = now + timedelta(seconds=ttl_seconds)
    raw_token = secrets.token_urlsafe(32)
    token_hash = hash_secret_token(raw_token)

    await db.execute(sa_delete(UserSession).where(UserSession.expires_at <= now))
    db.add(
        UserSession(
            token_hash=token_hash,
            user_id=str(user.id),
            auth_method=auth_method,
            expires_at=expires_at,
            created_at=now,
            last_seen_at=now,
            client_ip=_extract_client_ip(request),
            user_agent=((request.headers.get("User-Agent") or "")[:255] if request else ""),
        )
    )
    await db.flush()
    return raw_token


async def verify_session_token(db: AsyncSession, raw_token: str) -> UserSession | None:
    cleaned = (raw_token or "").strip()
    if not cleaned:
        return None
    token_hash = hash_secret_token(cleaned)
    result = await db.execute(
        select(UserSession).where(UserSession.token_hash == token_hash)
    )
    session = result.scalar_one_or_none()
    if not session:
        return None
    now = datetime.now()
    if session.expires_at <= now:
        await db.delete(session)
        await db.flush()
        return None
    if (
        session.last_seen_at is None
        or (now - session.last_seen_at).total_seconds() >= _SESSION_TOUCH_INTERVAL_SECONDS
    ):
        session.last_seen_at = now
        await db.flush()
    return session


async def revoke_session_token(db: AsyncSession, raw_token: str) -> bool:
    cleaned = (raw_token or "").strip()
    if not cleaned:
        return False
    token_hash = hash_secret_token(cleaned)
    result = await db.execute(
        sa_delete(UserSession).where(UserSession.token_hash == token_hash)
    )
    await db.flush()
    return bool(result.rowcount)


async def revoke_user_sessions(
    db: AsyncSession,
    user_id: str,
    *,
    except_token_hash: str | None = None,
) -> int:
    stmt = sa_delete(UserSession).where(UserSession.user_id == str(user_id))
    if except_token_hash:
        stmt = stmt.where(UserSession.token_hash != except_token_hash)
    result = await db.execute(stmt)
    await db.flush()
    return int(result.rowcount or 0)


async def build_user_profile(
    db: AsyncSession,
    user: User,
    *,
    auth_required: bool,
) -> dict:
    ur_result = await db.execute(
        select(RBACUserRole.role_id).where(RBACUserRole.user_id == user.id)
    )
    role_ids = [row[0] for row in ur_result.all()]

    roles: list[dict] = []
    permissions: list[str] = []
    if role_ids:
        role_result = await db.execute(
            select(RBACRole).where(RBACRole.id.in_(role_ids))
        )
        roles = [
            {"id": str(r.id), "name": r.name, "display_name": r.display_name}
            for r in role_result.scalars().all()
        ]
        perm_result = await db.execute(
            select(RBACPermission.code)
            .join(RBACRolePermission, RBACRolePermission.permission_id == RBACPermission.id)
            .where(RBACRolePermission.role_id.in_(role_ids))
            .distinct()
            .order_by(RBACPermission.code)
        )
        permissions = [str(row[0]) for row in perm_result.all()]
    elif not auth_required:
        perm_result = await db.execute(
            select(RBACPermission.code).order_by(RBACPermission.code)
        )
        permissions = [str(row[0]) for row in perm_result.all()]

    id_result = await db.execute(
        select(UserIdentity.provider)
        .where(UserIdentity.user_id == user.id)
        .distinct()
        .order_by(UserIdentity.provider)
    )
    auth_providers = [str(row[0]) for row in id_result.all()]

    return {
        "id": str(user.id),
        "email": user.email,
        "name": user.name,
        "role": user.role,
        "avatar": user.avatar,
        "is_active": bool(getattr(user, "is_active", True)),
        "has_password": bool((user.password_hash or "").strip()),
        "auth_providers": auth_providers,
        "roles": roles,
        "permissions": permissions,
    }


def _build_pkce_pair() -> tuple[str, str]:
    verifier = secrets.token_urlsafe(48)
    digest = hashlib.sha256(verifier.encode("ascii")).digest()
    challenge = base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")
    return verifier, challenge


def _build_feishu_authorize_url(
    *,
    state: str,
    code_challenge: str,
) -> str:
    settings = get_settings()
    params = {
        "client_id": settings.feishu_app_id.strip(),
        "response_type": "code",
        "redirect_uri": settings.feishu_redirect_uri.strip(),
        "state": state,
        "code_challenge": code_challenge,
        "code_challenge_method": "S256",
    }
    scope = (settings.feishu_scope or "").strip()
    if scope:
        params["scope"] = scope
    base_url = (settings.feishu_authorize_url or "").strip() or "https://accounts.feishu.cn/open-apis/authen/v1/authorize"
    return f"{base_url}?{urlencode(params)}"


async def _exchange_feishu_code_and_fetch_user(
    *,
    code: str,
    code_verifier: str,
) -> dict:
    """使用飞书授权码 + PKCE code_verifier 换取 user_access_token 并获取用户身份信息。"""
    settings = get_settings()
    api_base = (settings.feishu_api_base or "https://open.feishu.cn").strip().rstrip("/")
    token_url = f"{api_base}/open-apis/authen/v2/oauth/token"
    user_info_url = f"{api_base}/open-apis/authen/v1/user_info"

    token_payload = {
        "grant_type": "authorization_code",
        "client_id": settings.feishu_app_id.strip(),
        "client_secret": settings.feishu_app_secret.strip(),
        "code": code,
        "redirect_uri": settings.feishu_redirect_uri.strip(),
        "code_verifier": code_verifier,
    }

    async with httpx.AsyncClient(timeout=15.0) as client:
        token_resp = await client.post(
            token_url,
            json=token_payload,
            headers={"Content-Type": "application/json; charset=utf-8"},
        )
        if token_resp.status_code != 200:
            logger.warning("飞书换取令牌 HTTP 异常: status=%s", token_resp.status_code)
            raise ValueError("飞书认证服务响应异常，请稍后重试")
        token_data = token_resp.json()
        if not isinstance(token_data, dict):
            raise ValueError("飞书令牌响应格式无效")
        if token_data.get("code", 0) != 0:
            err_code = token_data.get("code")
            err_msg = token_data.get("error_description") or token_data.get("msg") or "未知错误"
            logger.warning("飞书换取令牌失败: code=%s msg=%s", err_code, err_msg)
            raise ValueError("飞书授权码无效或已过期，请重新登录")

        user_access_token = str(
            token_data.get("access_token")
            or (token_data.get("data") or {}).get("access_token")
            or ""
        ).strip()
        if not user_access_token:
            raise ValueError("飞书未返回有效的用户访问令牌")

        info_resp = await client.get(
            user_info_url,
            headers={"Authorization": f"Bearer {user_access_token}"},
        )
        if info_resp.status_code != 200:
            logger.warning("飞书获取用户信息 HTTP 异常: status=%s", info_resp.status_code)
            raise ValueError("获取飞书用户信息失败，请稍后重试")
        info_payload = info_resp.json()
        if not isinstance(info_payload, dict) or info_payload.get("code", 0) != 0:
            logger.warning(
                "飞书获取用户信息失败: code=%s msg=%s",
                info_payload.get("code") if isinstance(info_payload, dict) else "invalid",
                info_payload.get("msg") if isinstance(info_payload, dict) else "",
            )
            raise ValueError("无法读取飞书用户信息，请检查应用权限配置")

        user_data = info_payload.get("data")
        if not isinstance(user_data, dict):
            raise ValueError("飞书用户信息格式无效")
        return user_data


def _build_feishu_placeholder_email(open_id: str) -> str:
    digest = hashlib.sha256(open_id.encode("utf-8")).hexdigest()[:16]
    return f"feishu_{digest}@feishu.local"


def _resolve_feishu_default_role_name() -> str:
    raw = (get_settings().feishu_default_role or UserRole.MEMBER.value).strip().lower()
    if raw in _ALLOWED_AUTO_PROVISION_ROLES:
        return raw
    if raw in _LEGACY_AUTO_PROVISION_ROLE_ALIASES:
        logger.info("BMP_FEISHU_DEFAULT_ROLE=%s 已按双角色体系归一化为 member", raw)
        return UserRole.MEMBER.value
    if raw == UserRole.ADMIN.value:
        logger.warning("BMP_FEISHU_DEFAULT_ROLE 不允许设为 admin，已安全回退为 member")
    return UserRole.MEMBER.value


async def _find_or_provision_feishu_user(
    db: AsyncSession,
    feishu_user: dict,
) -> User:
    settings = get_settings()
    open_id = str(feishu_user.get("open_id") or "").strip()
    union_id = str(feishu_user.get("union_id") or "").strip()
    tenant_key = str(feishu_user.get("tenant_key") or "").strip()
    display_name = str(
        feishu_user.get("name") or feishu_user.get("en_name") or ""
    ).strip()[:100]
    avatar_url = str(
        feishu_user.get("avatar_url")
        or feishu_user.get("avatar_middle")
        or feishu_user.get("avatar_thumb")
        or ""
    ).strip()[:500] or None
    real_email = str(
        feishu_user.get("enterprise_email") or feishu_user.get("email") or ""
    ).strip().lower()[:255]

    if not open_id:
        raise ValueError("飞书未返回有效的用户 open_id")

    allowed_tenants = settings.get_feishu_allowed_tenant_keys()
    if allowed_tenants:
        if not tenant_key or tenant_key not in allowed_tenants:
            logger.warning(
                "拒绝非白名单飞书企业登录: tenant_key=%s open_id_prefix=%s",
                tenant_key or "<empty>",
                open_id[:8],
            )
            raise PermissionError("您所在的飞书企业无权访问本系统")

    # 1) 优先按 (provider='feishu', external_open_id) 匹配
    identity = (
        await db.execute(
            select(UserIdentity).where(
                UserIdentity.provider == "feishu",
                UserIdentity.external_open_id == open_id,
            )
        )
    ).scalar_one_or_none()

    # 2) 若未命中且 union_id 非空，按同企业 union_id 兼容匹配
    if identity is None and union_id:
        union_stmt = select(UserIdentity).where(
            UserIdentity.provider == "feishu",
            UserIdentity.external_union_id == union_id,
        )
        if tenant_key:
            union_stmt = union_stmt.where(UserIdentity.tenant_key == tenant_key)
        identity = (await db.execute(union_stmt)).scalars().first()

    if identity is not None:
        user = (
            await db.execute(select(User).where(User.id == identity.user_id))
        ).scalar_one_or_none()
        if not user:
            raise ValueError("关联的系统账号不存在，请联系管理员")
        if not bool(getattr(user, "is_active", True)):
            raise PermissionError("该账号已被管理员停用")

        identity.external_open_id = open_id
        if union_id:
            identity.external_union_id = union_id
        if tenant_key:
            identity.tenant_key = tenant_key
        if display_name:
            identity.external_name = display_name
            user.name = display_name
        if real_email:
            identity.external_email = real_email
        if avatar_url:
            user.avatar = avatar_url
        await db.flush()
        return user

    # 3) 首次飞书登录：检查是否与存量邮箱冲突或允许受控关联
    if real_email:
        existing_user = (
            await db.execute(
                select(User).where(func.lower(User.email) == real_email).limit(1)
            )
        ).scalars().first()
        if existing_user is not None:
            existing_feishu = (
                await db.execute(
                    select(UserIdentity).where(
                        UserIdentity.user_id == existing_user.id,
                        UserIdentity.provider == "feishu",
                    )
                )
            ).scalar_one_or_none()
            if existing_feishu is not None:
                raise PermissionError("该邮箱已绑定其他飞书账号，请联系管理员处理")

            # 仅当显式开启自动邮箱关联且锁定了企业白名单时才允许关联存量账号，防止账号劫持
            if not (settings.feishu_auto_link_email and bool(allowed_tenants)):
                raise PermissionError(
                    "该邮箱已存在本地账号，出于安全策略禁止自动接管，请联系管理员处理"
                )
            if not bool(getattr(existing_user, "is_active", True)):
                raise PermissionError("该账号已被管理员停用")

            if existing_user.role == UserRole.ADMIN.value:
                logger.warning(
                    "飞书首次登录按企业邮箱关联到管理员账号: user_id=%s tenant_key=%s",
                    existing_user.id,
                    tenant_key,
                )
            if avatar_url and not existing_user.avatar:
                existing_user.avatar = avatar_url
            db.add(
                UserIdentity(
                    user_id=existing_user.id,
                    provider="feishu",
                    tenant_key=tenant_key,
                    external_open_id=open_id,
                    external_union_id=union_id,
                    external_name=display_name,
                    external_email=real_email,
                )
            )
            await db.flush()
            return existing_user

    # 4) 自动创建新账号（JIT Provisioning）
    if not settings.feishu_auto_provision:
        raise PermissionError("当前系统未开放飞书自动注册，请联系管理员预先开通账号")

    default_role_name = _resolve_feishu_default_role_name()
    role_obj = (
        await db.execute(select(RBACRole).where(RBACRole.name == default_role_name))
    ).scalar_one_or_none()
    if role_obj is None:
        role_obj = (
            await db.execute(select(RBACRole).where(RBACRole.name == UserRole.MEMBER.value))
        ).scalar_one_or_none()
        default_role_name = UserRole.MEMBER.value

    user_email = real_email or _build_feishu_placeholder_email(open_id)
    final_name = display_name or f"飞书用户_{open_id[-6:]}"

    new_user = User(
        email=user_email,
        name=final_name,
        role=default_role_name,
        avatar=avatar_url,
        password_hash=None,
        is_active=True,
    )
    try:
        async with db.begin_nested():
            db.add(new_user)
            await db.flush()
            if role_obj is not None:
                db.add(RBACUserRole(user_id=new_user.id, role_id=role_obj.id))
            db.add(
                UserIdentity(
                    user_id=new_user.id,
                    provider="feishu",
                    tenant_key=tenant_key,
                    external_open_id=open_id,
                    external_union_id=union_id,
                    external_name=display_name,
                    external_email=real_email,
                )
            )
            await db.flush()
        logger.info(
            "飞书首次登录自动创建用户: user_id=%s role=%s tenant_key=%s",
            new_user.id,
            default_role_name,
            tenant_key or "<empty>",
        )
        return new_user
    except IntegrityError:
        # 并发首次回调时回查已落库的身份记录
        existing_identity = (
            await db.execute(
                select(UserIdentity).where(
                    UserIdentity.provider == "feishu",
                    UserIdentity.external_open_id == open_id,
                )
            )
        ).scalar_one_or_none()
        if existing_identity is not None:
            existing = (
                await db.execute(select(User).where(User.id == existing_identity.user_id))
            ).scalar_one_or_none()
            if existing and bool(getattr(existing, "is_active", True)):
                return existing
        raise ValueError("创建飞书账号时发生冲突，请重试登录")


def _web_login_redirect(params: dict[str, str]) -> RedirectResponse:
    origin = get_settings().get_feishu_frontend_origin()
    query = urlencode(params)
    target = f"{origin}/#/login?{query}" if origin else f"/#/login?{query}"
    resp = RedirectResponse(url=target, status_code=302)
    resp.headers["Cache-Control"] = "no-store"
    resp.headers["Referrer-Policy"] = "no-referrer"
    return resp


def _desktop_callback_html(*, success: bool, title: str, message: str) -> HTMLResponse:
    safe_title = html.escape(title)
    safe_msg = html.escape(message)
    accent = "#16a34a" if success else "#dc2626"
    badge = "授权成功" if success else "授权失败"
    content = f"""<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>{safe_title} - BidMaster Pro</title>
  <style>
    body {{
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #f8fafc;
      color: #0f172a;
      padding: 24px;
      box-sizing: border-box;
    }}
    .card {{
      max-width: 420px;
      width: 100%;
      background: #ffffff;
      border: 1px solid #e2e8f0;
      border-radius: 14px;
      padding: 28px;
      box-shadow: 0 12px 32px rgba(15, 23, 42, 0.08);
      text-align: center;
    }}
    .badge {{
      display: inline-block;
      padding: 4px 12px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
      color: {accent};
      background: #f1f5f9;
      margin-bottom: 14px;
    }}
    h1 {{
      font-size: 19px;
      margin: 0 0 10px;
    }}
    p {{
      font-size: 14px;
      color: #475569;
      line-height: 1.6;
      margin: 0;
    }}
  </style>
</head>
<body>
  <div class="card">
    <div class="badge">{badge}</div>
    <h1>{safe_title}</h1>
    <p>{safe_msg}</p>
  </div>
</body>
</html>"""
    resp = HTMLResponse(content=content, status_code=200 if success else 400)
    resp.headers["Cache-Control"] = "no-store"
    resp.headers["Referrer-Policy"] = "no-referrer"
    resp.headers["Content-Security-Policy"] = "default-src 'none'; style-src 'unsafe-inline'"
    return resp


@router.get("/providers")
async def get_auth_providers():
    """公开查询当前认证方式（不暴露敏感凭证）。"""
    settings = get_settings()
    feishu_active = settings.is_feishu_login_active()
    return {
        "auth_required": settings.is_auth_required(),
        "password_enabled": settings.is_password_login_active(),
        "feishu_enabled": feishu_active,
        "feishu_misconfigured": bool(settings.feishu_enabled and not settings.is_feishu_configured()),
        "session_ttl_seconds": settings.get_session_ttl_seconds(),
    }


def _mask_email_for_audit(email: str) -> str:
    raw = (email or "").strip().lower()
    if "@" not in raw:
        return "***" if raw else ""
    local, domain = raw.split("@", 1)
    if len(local) <= 1:
        masked_local = "*"
    elif len(local) == 2:
        masked_local = f"{local[0]}*"
    else:
        masked_local = f"{local[0]}***{local[-1]}"
    return f"{masked_local}@{domain}"


@router.post("/login")
async def login(
    data: LoginRequest,
    request: Request,
    db: AsyncSession = Depends(get_db),
):
    settings = get_settings()
    if not settings.is_password_login_active():
        raise HTTPException(status_code=403, detail="当前系统已关闭邮箱密码登录，请使用飞书登录")

    cleaned_email = (data.email or "").strip().lower()
    masked_email = _mask_email_for_audit(cleaned_email)
    client_ip = _extract_client_ip(request)
    _check_login_rate_limit(client_ip, cleaned_email)

    result = await db.execute(
        select(User).where(func.lower(User.email) == cleaned_email).limit(1)
    )
    user = result.scalars().first()

    if not user:
        _record_login_failure(client_ip, cleaned_email)
        await record_audit_detached(
            request=request,
            actor_email=masked_email,
            category="auth",
            action="auth.login.failure",
            target_type="user",
            target_name=masked_email,
            result="failure",
            detail={"email": masked_email, "reason": "user_not_found"},
        )
        raise HTTPException(status_code=401, detail="邮箱或密码错误")

    if not bool(getattr(user, "is_active", True)):
        await record_audit_detached(
            actor=user,
            request=request,
            category="auth",
            action="auth.login.failure",
            target_type="user",
            target_id=str(user.id),
            target_name=user.name or "",
            result="denied",
            detail={"email": masked_email, "reason": "user_disabled"},
        )
        raise HTTPException(status_code=403, detail="该账号已被停用，请联系管理员")

    if not (user.password_hash or "").strip():
        _record_login_failure(client_ip, cleaned_email)
        await record_audit_detached(
            actor=user,
            request=request,
            category="auth",
            action="auth.login.failure",
            target_type="user",
            target_id=str(user.id),
            target_name=user.name or "",
            result="failure",
            detail={"email": masked_email, "reason": "no_local_password"},
        )
        raise HTTPException(status_code=401, detail="该账户未设置本地密码，请使用飞书登录或联系管理员")

    if not verify_password(data.password, user.password_hash):
        _record_login_failure(client_ip, cleaned_email)
        await record_audit_detached(
            actor=user,
            request=request,
            category="auth",
            action="auth.login.failure",
            target_type="user",
            target_id=str(user.id),
            target_name=user.name or "",
            result="failure",
            detail={"email": masked_email, "reason": "invalid_password"},
        )
        raise HTTPException(status_code=401, detail="邮箱或密码错误")

    _clear_login_failures(cleaned_email)

    # 历史 SHA-256 口令在首次登录成功时升级为加盐 PBKDF2
    if is_legacy_hash(user.password_hash):
        user.password_hash = hash_password(data.password)
        await db.flush()

    token = await create_session(db, user, auth_method="password", request=request)
    await record_audit(
        db,
        actor=user,
        request=request,
        category="auth",
        action="auth.login.success",
        target_type="user",
        target_id=str(user.id),
        target_name=user.name or "",
        result="success",
        detail={"auth_method": "password"},
    )
    profile = await build_user_profile(db, user, auth_required=settings.is_auth_required())

    return {
        "token": token,
        "user": profile,
    }


@router.post("/feishu/start")
async def start_feishu_oauth(
    data: FeishuStartRequest | None = Body(default=None),
    db: AsyncSession = Depends(get_db),
):
    """生成带高熵 state 与 PKCE (S256) 的飞书 OAuth2 授权跳转地址。"""
    settings = get_settings()
    if not settings.is_feishu_login_active():
        raise HTTPException(status_code=400, detail="当前服务端未启用飞书登录或配置不完整")

    client_type = (data.client_type if data else "web").strip().lower()
    if client_type not in ("web", "desktop"):
        raise HTTPException(status_code=400, detail="无效的 client_type，仅支持 web 或 desktop")

    now = datetime.now()
    await db.execute(sa_delete(OAuthState).where(OAuthState.expires_at <= now))

    state = secrets.token_urlsafe(32)
    code_verifier, code_challenge = _build_pkce_pair()
    poll_secret = secrets.token_urlsafe(32) if client_type == "desktop" else None

    db.add(
        OAuthState(
            state=state,
            provider="feishu",
            client_type=client_type,
            code_verifier=code_verifier,
            status="pending",
            poll_secret_hash=hash_secret_token(poll_secret) if poll_secret else None,
            expires_at=now + timedelta(seconds=_OAUTH_PENDING_TTL_SECONDS),
            created_at=now,
        )
    )
    await db.flush()

    resp = {
        "authorize_url": _build_feishu_authorize_url(state=state, code_challenge=code_challenge),
        "state": state,
        "expires_in": _OAUTH_PENDING_TTL_SECONDS,
    }
    if poll_secret is not None:
        resp["poll_secret"] = poll_secret
    return resp


@router.get("/feishu/authorize")
async def redirect_feishu_oauth(db: AsyncSession = Depends(get_db)):
    """Web 端直接 302 跳转至飞书授权页的便捷入口。"""
    started = await start_feishu_oauth(FeishuStartRequest(client_type="web"), db=db)
    resp = RedirectResponse(url=started["authorize_url"], status_code=302)
    resp.headers["Cache-Control"] = "no-store"
    return resp


@router.get("/feishu/callback")
async def feishu_oauth_callback(
    request: Request,
    code: str = "",
    state: str = "",
    error: str = "",
    error_description: str = "",
    db: AsyncSession = Depends(get_db),
):
    """飞书 OAuth2 回调端点：校验 state 防 CSRF、换取身份并签发短效一次性 ticket。"""
    settings = get_settings()
    if not settings.is_feishu_login_active():
        return _web_login_redirect({"feishu_error": "当前服务端未启用飞书登录"})

    cleaned_state = (state or "").strip()
    if not cleaned_state:
        return _web_login_redirect({"feishu_error": "缺少授权状态参数，请重新发起飞书登录"})

    state_row = (
        await db.execute(select(OAuthState).where(OAuthState.state == cleaned_state))
    ).scalar_one_or_none()
    if state_row is None:
        return _web_login_redirect({"feishu_error": "授权请求无效或已过期，请重新登录"})

    client_type = state_row.client_type
    now = datetime.now()

    def _fail_response(msg: str):
        if client_type == "desktop":
            return _desktop_callback_html(success=False, title="飞书登录未完成", message=msg)
        return _web_login_redirect({"feishu_error": msg})

    # 原子抢占 pending 状态，彻底防止并发重放同一 state / code
    claim_res = await db.execute(
        sa_update(OAuthState)
        .where(
            OAuthState.state == cleaned_state,
            OAuthState.status == "pending",
            OAuthState.expires_at > now,
        )
        .values(status="processing")
    )
    await db.flush()
    if not claim_res.rowcount:
        return _fail_response("授权链接已过期或已被使用，请重新点击飞书登录")
    await db.refresh(state_row)

    if error:
        err_text = (
            "已取消飞书授权登录"
            if error == "access_denied"
            else f"飞书授权失败：{error_description or error}"
        )
        state_row.status = "failed"
        state_row.error_message = err_text[:500]
        state_row.expires_at = now + timedelta(seconds=_OAUTH_TICKET_TTL_SECONDS)
        await db.flush()
        return _fail_response(err_text)

    cleaned_code = (code or "").strip()
    if not cleaned_code:
        err_text = "飞书未返回授权码，请重试"
        state_row.status = "failed"
        state_row.error_message = err_text
        state_row.expires_at = now + timedelta(seconds=_OAUTH_TICKET_TTL_SECONDS)
        await db.flush()
        return _fail_response(err_text)

    try:
        feishu_user = await _exchange_feishu_code_and_fetch_user(
            code=cleaned_code,
            code_verifier=state_row.code_verifier,
        )
        user = await _find_or_provision_feishu_user(db, feishu_user)
    except (PermissionError, ValueError) as exc:
        err_text = str(exc) or "飞书登录校验失败"
        state_row.status = "failed"
        state_row.error_message = err_text[:500]
        state_row.expires_at = now + timedelta(seconds=_OAUTH_TICKET_TTL_SECONDS)
        await db.flush()
        await record_audit_detached(
            request=request,
            category="auth",
            action="auth.feishu.login.failure",
            target_type="user",
            target_name="feishu_oauth",
            result="failure",
            detail={"client_type": client_type, "reason": err_text[:200]},
        )
        return _fail_response(err_text)
    except httpx.HTTPError as exc:
        logger.warning("调用飞书开放平台网络失败: %s", exc)
        err_text = "无法连接飞书服务器，请检查服务端外网连通性后重试"
        state_row.status = "failed"
        state_row.error_message = err_text
        state_row.expires_at = now + timedelta(seconds=_OAUTH_TICKET_TTL_SECONDS)
        await db.flush()
        return _fail_response(err_text)
    except Exception:
        logger.exception("飞书 OAuth 回调处理异常")
        err_text = "飞书登录处理异常，请联系管理员查看服务端日志"
        state_row.status = "failed"
        state_row.error_message = err_text
        state_row.expires_at = now + timedelta(seconds=_OAUTH_TICKET_TTL_SECONDS)
        await db.flush()
        return _fail_response(err_text)

    ticket = secrets.token_urlsafe(32)
    state_row.status = "completed"
    state_row.user_id = str(user.id)
    state_row.ticket_hash = hash_secret_token(ticket)
    state_row.error_message = ""
    state_row.expires_at = datetime.now() + timedelta(seconds=_OAUTH_TICKET_TTL_SECONDS)
    await db.flush()

    if client_type == "desktop":
        return _desktop_callback_html(
            success=True,
            title="飞书登录成功",
            message="请返回 BidMaster Pro 桌面客户端，页面将自动完成登录；本标签页可直接关闭。",
        )
    return _web_login_redirect({"feishu_ticket": ticket})


@router.post("/feishu/exchange")
async def exchange_feishu_ticket(
    data: FeishuExchangeRequest,
    request: Request,
    db: AsyncSession = Depends(get_db),
):
    """Web 端使用一次性 ticket 换取正式会话令牌（消费后立即作废）。"""
    settings = get_settings()
    if not settings.is_feishu_login_active():
        raise HTTPException(status_code=400, detail="当前服务端未启用飞书登录")

    raw_ticket = (data.ticket or "").strip()
    if not raw_ticket:
        raise HTTPException(status_code=400, detail="缺少飞书登录票据")

    ticket_hash = hash_secret_token(raw_ticket)
    now = datetime.now()
    state_row = (
        await db.execute(
            select(OAuthState).where(
                OAuthState.ticket_hash == ticket_hash,
                OAuthState.client_type == "web",
            )
        )
    ).scalar_one_or_none()
    if state_row is None:
        raise HTTPException(status_code=401, detail="飞书登录票据无效或已过期，请重新登录")

    claim_res = await db.execute(
        sa_update(OAuthState)
        .where(
            OAuthState.state == state_row.state,
            OAuthState.status == "completed",
            OAuthState.expires_at > now,
        )
        .values(status="consumed", ticket_hash=None)
    )
    await db.flush()
    if not claim_res.rowcount or not state_row.user_id:
        raise HTTPException(status_code=401, detail="飞书登录票据已失效或已被使用，请重新登录")

    user = (
        await db.execute(select(User).where(User.id == state_row.user_id))
    ).scalar_one_or_none()
    if not user:
        raise HTTPException(status_code=401, detail="用户不存在")
    if not bool(getattr(user, "is_active", True)):
        await record_audit_detached(
            actor=user,
            request=request,
            category="auth",
            action="auth.feishu.login.failure",
            target_type="user",
            target_id=str(user.id),
            target_name=user.name or "",
            result="denied",
            detail={"client_type": "web", "reason": "user_disabled"},
        )
        raise HTTPException(status_code=403, detail="该账号已被停用，请联系管理员")

    token = await create_session(db, user, auth_method="feishu", request=request)
    await record_audit(
        db,
        actor=user,
        request=request,
        category="auth",
        action="auth.feishu.login.success",
        target_type="user",
        target_id=str(user.id),
        target_name=user.name or "",
        result="success",
        detail={"auth_method": "feishu", "client_type": "web"},
    )
    profile = await build_user_profile(db, user, auth_required=settings.is_auth_required())
    return {"token": token, "user": profile}


@router.post("/feishu/poll")
async def poll_feishu_desktop_login(
    data: FeishuPollRequest,
    request: Request,
    db: AsyncSession = Depends(get_db),
):
    """桌面端远程模式使用 (state, poll_secret) 轮询系统浏览器中的飞书授权结果。"""
    settings = get_settings()
    if not settings.is_feishu_login_active():
        raise HTTPException(status_code=400, detail="当前服务端未启用飞书登录")

    cleaned_state = (data.state or "").strip()
    cleaned_secret = (data.poll_secret or "").strip()
    if not cleaned_state or not cleaned_secret:
        raise HTTPException(status_code=400, detail="缺少轮询凭证")

    state_row = (
        await db.execute(
            select(OAuthState).where(
                OAuthState.state == cleaned_state,
                OAuthState.client_type == "desktop",
            )
        )
    ).scalar_one_or_none()
    if (
        state_row is None
        or not state_row.poll_secret_hash
        or not secrets.compare_digest(state_row.poll_secret_hash, hash_secret_token(cleaned_secret))
    ):
        raise HTTPException(status_code=401, detail="无效的登录轮询凭证")

    now = datetime.now()
    if state_row.status in ("pending", "processing"):
        if state_row.expires_at <= now:
            return {"status": "expired", "detail": "飞书登录已超时，请重新发起"}
        return {"status": "pending"}

    if state_row.status == "failed":
        detail = state_row.error_message or "飞书登录失败"
        state_row.status = "consumed"
        await db.flush()
        return {"status": "failed", "detail": detail}

    if state_row.status == "completed":
        if state_row.expires_at <= now:
            return {"status": "expired", "detail": "飞书授权结果已过期，请重新登录"}
        claim_res = await db.execute(
            sa_update(OAuthState)
            .where(
                OAuthState.state == cleaned_state,
                OAuthState.status == "completed",
                OAuthState.expires_at > now,
            )
            .values(status="consumed", ticket_hash=None)
        )
        await db.flush()
        if not claim_res.rowcount or not state_row.user_id:
            return {"status": "expired", "detail": "登录结果已被使用，请重新登录"}

        user = (
            await db.execute(select(User).where(User.id == state_row.user_id))
        ).scalar_one_or_none()
        if not user or not bool(getattr(user, "is_active", True)):
            return {"status": "failed", "detail": "该账号不可用或已被停用"}

        token = await create_session(db, user, auth_method="feishu", request=request)
        await record_audit(
            db,
            actor=user,
            request=request,
            category="auth",
            action="auth.feishu.login.success",
            target_type="user",
            target_id=str(user.id),
            target_name=user.name or "",
            result="success",
            detail={"auth_method": "feishu", "client_type": "desktop"},
        )
        profile = await build_user_profile(db, user, auth_required=settings.is_auth_required())
        return {"status": "completed", "token": token, "user": profile}

    return {"status": "expired", "detail": "本次登录会话已结束"}


@router.get("/me")
async def get_current_user_info(
    request: Request,
    token: str = "",
    db: AsyncSession = Depends(get_db),
):
    auth_required = get_settings().is_auth_required()

    candidate_tokens: list[str] = []
    auth_header = request.headers.get("Authorization", "")
    if auth_header[:7].lower() == "bearer ":
        header_token = auth_header[7:].strip()
        if header_token.lower() not in ("", "null", "undefined"):
            candidate_tokens.append(header_token)
    raw_query_token = (token or "").strip()
    if raw_query_token.lower() not in ("", "null", "undefined") and raw_query_token not in candidate_tokens:
        candidate_tokens.append(raw_query_token)

    session: UserSession | None = None
    for candidate in candidate_tokens:
        session = await verify_session_token(db, candidate)
        if session:
            break

    user: User | None = None
    if session:
        result = await db.execute(select(User).where(User.id == session.user_id))
        user = result.scalar_one_or_none()
        if not user and auth_required:
            raise HTTPException(status_code=401, detail="用户不存在")
        if user and auth_required and not bool(getattr(user, "is_active", True)):
            raise HTTPException(status_code=401, detail="该账号已被停用，请联系管理员")

    if not user:
        if auth_required:
            raise HTTPException(status_code=401, detail="未登录或会话已过期")
        user = await get_or_create_local_user(db)

    profile = await build_user_profile(db, user, auth_required=auth_required)
    profile["auth_required"] = auth_required
    return profile


@router.post("/logout")
async def logout(
    request: Request,
    token: str = "",
    db: AsyncSession = Depends(get_db),
):
    target_token = _extract_request_token(request) or (token or "").strip()
    if target_token:
        session = await verify_session_token(db, target_token)
        actor = None
        if session:
            actor = (
                await db.execute(select(User).where(User.id == session.user_id))
            ).scalar_one_or_none()
        revoked = await revoke_session_token(db, target_token)
        if revoked:
            await record_audit(
                db,
                actor=actor,
                actor_id=str(session.user_id) if (session and actor is None) else None,
                request=request,
                category="auth",
                action="auth.logout",
                target_type="user",
                target_id=str(actor.id) if actor else (str(session.user_id) if session else ""),
                target_name=(actor.name if actor else "") or "",
                result="success",
                detail={"auth_method": session.auth_method if session else ""},
            )
    return {"success": True}


@router.put("/change-password")
async def change_password(
    request: Request,
    payload: ChangePasswordRequest | None = Body(default=None),
    token: str = "",
    old_password: str = "",
    new_password: str = "",
    db: AsyncSession = Depends(get_db),
):
    raw_token = _extract_request_token(request) or (token or "").strip()
    session = await verify_session_token(db, raw_token)
    if not session:
        raise HTTPException(status_code=401, detail="未登录或会话已过期")

    effective_old = payload.old_password if payload is not None else old_password
    effective_new = payload.new_password if payload is not None else new_password

    result = await db.execute(select(User).where(User.id == session.user_id))
    user = result.scalar_one_or_none()
    if not user:
        raise HTTPException(status_code=401, detail="用户不存在")
    if not bool(getattr(user, "is_active", True)):
        raise HTTPException(status_code=403, detail="该账号已被停用")

    if not (user.password_hash or "").strip():
        raise HTTPException(status_code=400, detail="当前账号通过飞书等外部方式登录，未设置本地密码")

    if not verify_password(effective_old, user.password_hash):
        raise HTTPException(status_code=400, detail="原密码错误")

    if len(effective_new or "") < _MIN_PASSWORD_LENGTH:
        raise HTTPException(status_code=400, detail=f"新密码长度至少为 {_MIN_PASSWORD_LENGTH} 位")

    user.password_hash = hash_password(effective_new)
    await db.flush()
    # 修改密码后吊销其他终端会话，仅保留当前会话
    revoked_others = await revoke_user_sessions(db, str(user.id), except_token_hash=session.token_hash)
    await record_audit(
        db,
        actor=user,
        request=request,
        category="auth",
        action="auth.password.change",
        target_type="user",
        target_id=str(user.id),
        target_name=user.name or "",
        result="success",
        detail={"revoked_other_sessions": revoked_others},
    )

    return {"success": True}
