from __future__ import annotations

import enum
import sqlalchemy as sql
from sqlalchemy import BigInteger, Column, String, Integer, Float, Boolean, Text, DateTime, ForeignKey, Enum, JSON, UniqueConstraint, Index
# PostgreSQL 与 SQLite 的 Text 均无长度上限，保留 LONGTEXT 别名便于统一引用
LONGTEXT = Text()
from sqlalchemy.orm import DeclarativeBase, relationship
from datetime import datetime
import uuid


class Base(DeclarativeBase):
    pass


class ProjectStatus(str, enum.Enum):
    CREATED = "created"
    INTERPRETING = "interpreting"
    ANALYZING = "analyzing"
    OUTLINING = "outlining"
    GENERATING = "generating"
    CHECKING = "checking"
    FORMATTING = "formatting"
    COMPLETED = "completed"
    ARCHIVED = "archived"


class DocumentType(str, enum.Enum):
    TENDER = "tender"
    BID = "bid"
    TEMPLATE = "template"
    REFERENCE = "reference"


class CheckType(str, enum.Enum):
    COMPLIANCE = "compliance"
    DISQUALIFICATION = "disqualification"
    DUPLICATE = "duplicate"
    CONSISTENCY = "consistency"
    FORMAT = "format"
    QUALIFICATION = "qualification"
    DEPOSIT = "deposit"
    SIGNATURE = "signature"
    PRICING = "pricing"
    MANDATORY = "mandatory"
    VALIDITY = "validity"
    SELFCHECK = "selfcheck"
    FIT_SCORE = "fit_score"
    AI_TEXT = "ai_text"
    CROSS_CHECK = "cross_check"
    SAMPLE_REPORT = "sample_report"
    JOINT_BID = "joint_bid"
    EBID_SUBMIT = "ebid_submit"
    PRICING_LOGIC = "pricing_logic"
    DOC_INTEGRITY = "doc_integrity"
    RISK_SCORE = "risk_score"


class UserRole(str, enum.Enum):
    ADMIN = "admin"
    MEMBER = "member"


def _uuid_default():
    return str(uuid.uuid4())


class User(Base):
    __tablename__ = "users"

    id = Column(String(36), primary_key=True, default=_uuid_default)
    email = Column(String(255), unique=True, nullable=False, index=True)
    name = Column(String(100), nullable=False)
    role = Column(String(20), default=UserRole.MEMBER.value)
    avatar = Column(String(500), nullable=True)
    password_hash = Column(String(255), nullable=True)
    is_active = Column(Boolean, default=True, nullable=False)
    created_at = Column(DateTime, default=datetime.now)
    updated_at = Column(DateTime, default=datetime.now, onupdate=datetime.now)

    projects = relationship("Project", back_populates="user")


class UserIdentity(Base):
    __tablename__ = "user_identities"
    __table_args__ = (
        UniqueConstraint("provider", "external_open_id", name="uq_user_identities_provider_open_id"),
        Index("ix_user_identities_provider_union_id", "provider", "external_union_id"),
    )

    id = Column(String(36), primary_key=True, default=_uuid_default)
    user_id = Column(String(36), ForeignKey("users.id"), nullable=False, index=True)
    provider = Column(String(32), nullable=False)
    tenant_key = Column(String(128), default="", nullable=False)
    external_open_id = Column(String(128), nullable=False)
    external_union_id = Column(String(128), default="", nullable=False)
    external_name = Column(String(100), default="")
    external_email = Column(String(255), default="")
    created_at = Column(DateTime, default=datetime.now)
    updated_at = Column(DateTime, default=datetime.now, onupdate=datetime.now)


class UserSession(Base):
    __tablename__ = "user_sessions"

    token_hash = Column(String(64), primary_key=True)
    user_id = Column(String(36), ForeignKey("users.id"), nullable=False, index=True)
    auth_method = Column(String(32), default="password", nullable=False)
    expires_at = Column(DateTime, nullable=False, index=True)
    created_at = Column(DateTime, default=datetime.now, nullable=False)
    last_seen_at = Column(DateTime, default=datetime.now, nullable=False)
    client_ip = Column(String(64), default="")
    user_agent = Column(String(255), default="")


class OAuthState(Base):
    __tablename__ = "oauth_states"

    state = Column(String(64), primary_key=True)
    provider = Column(String(32), default="feishu", nullable=False)
    client_type = Column(String(20), default="web", nullable=False)
    code_verifier = Column(String(128), nullable=False)
    status = Column(String(20), default="pending", nullable=False, index=True)
    ticket_hash = Column(String(64), nullable=True, index=True)
    poll_secret_hash = Column(String(64), nullable=True)
    user_id = Column(String(36), nullable=True)
    error_message = Column(String(500), default="")
    expires_at = Column(DateTime, nullable=False, index=True)
    created_at = Column(DateTime, default=datetime.now, nullable=False)


class Project(Base):
    __tablename__ = "projects"

    id = Column(String(36), primary_key=True, default=_uuid_default)
    user_id = Column(String(36), ForeignKey("users.id"), nullable=False, index=True)
    name = Column(String(200), nullable=False)
    status = Column(String(50), default=ProjectStatus.CREATED.value, index=True)
    tender_doc_id = Column(String(36), ForeignKey("documents.id"), nullable=True)
    config = Column(JSON, default=dict)
    created_at = Column(DateTime, default=datetime.now)
    updated_at = Column(DateTime, default=datetime.now, onupdate=datetime.now)

    user = relationship("User", back_populates="projects")
    documents = relationship("Document", back_populates="project", foreign_keys="Document.project_id")
    analysis = relationship("Analysis", back_populates="project", uselist=False)
    outline = relationship("Outline", back_populates="project", uselist=False)
    chapters = relationship("Chapter", back_populates="project")
    check_reports = relationship("CheckReport", back_populates="project")


class Document(Base):
    __tablename__ = "documents"

    id = Column(String(36), primary_key=True, default=_uuid_default)
    project_id = Column(String(36), ForeignKey("projects.id"), nullable=True, index=True)
    type = Column(String(20), default=DocumentType.TENDER.value)
    file_path = Column(String(500), nullable=False)
    original_name = Column(String(255), nullable=True)
    file_size = Column(Integer, nullable=True)
    parsed_content = Column(LONGTEXT, nullable=True)
    doc_metadata = Column(JSON, default=dict)
    created_at = Column(DateTime, default=datetime.now)

    project = relationship("Project", back_populates="documents", foreign_keys=[project_id])


class Analysis(Base):
    __tablename__ = "analyses"

    id = Column(String(36), primary_key=True, default=_uuid_default)
    project_id = Column(String(36), ForeignKey("projects.id"), nullable=False, unique=True, index=True)
    dimensions = Column(JSON, default=dict)
    scoring_matrix = Column(JSON, default=dict)
    risk_flags = Column(JSON, default=dict)
    sections = Column(JSON, default=list)
    created_at = Column(DateTime, default=datetime.now)
    updated_at = Column(DateTime, default=datetime.now, onupdate=datetime.now)

    project = relationship("Project", back_populates="analysis")


class Outline(Base):
    __tablename__ = "outlines"

    id = Column(String(36), primary_key=True, default=_uuid_default)
    project_id = Column(String(36), ForeignKey("projects.id"), nullable=False, unique=True, index=True)
    mode = Column(String(20), default="aligned")
    tree = Column(JSON, default=dict)
    score_mapping = Column(JSON, default=dict)
    reviewed = Column(Boolean, default=False)
    created_at = Column(DateTime, default=datetime.now)
    updated_at = Column(DateTime, default=datetime.now, onupdate=datetime.now)

    project = relationship("Project", back_populates="outline")


class Chapter(Base):
    __tablename__ = "chapters"

    id = Column(String(36), primary_key=True, default=_uuid_default)
    project_id = Column(String(36), ForeignKey("projects.id"), nullable=False, index=True)
    outline_id = Column(String(36), ForeignKey("outlines.id"), nullable=True)
    title = Column(String(500), nullable=False)
    content = Column(LONGTEXT, nullable=True)
    mode = Column(String(10), default="A")
    status = Column(String(20), default="pending")
    word_count = Column(Integer, default=0)
    sort_order = Column(Integer, default=0)
    created_at = Column(DateTime, default=datetime.now)
    updated_at = Column(DateTime, default=datetime.now, onupdate=datetime.now)

    project = relationship("Project", back_populates="chapters")


class CheckReport(Base):
    __tablename__ = "check_reports"

    id = Column(String(36), primary_key=True, default=_uuid_default)
    project_id = Column(String(36), ForeignKey("projects.id"), nullable=False, index=True)
    type = Column(String(30), nullable=False, index=True)
    results = Column(JSON, default=dict)
    risk_level = Column(String(20), default="low")
    summary = Column(JSON, default=dict)
    created_at = Column(DateTime, default=datetime.now)

    project = relationship("Project", back_populates="check_reports")


class SkillConfig(Base):
    __tablename__ = "skill_configs"

    id = Column(String(36), primary_key=True, default=_uuid_default)
    name = Column(String(100), unique=True, nullable=False)
    category = Column(String(50), nullable=False)
    version = Column(String(20), default="1.0.0")
    config = Column(JSON, default=dict)
    enabled = Column(Boolean, default=True)
    created_at = Column(DateTime, default=datetime.now)


class AgentConfig(Base):
    __tablename__ = "agent_configs"

    id = Column(String(36), primary_key=True, default=_uuid_default)
    name = Column(String(100), unique=True, nullable=False)
    workflow_dsl = Column(JSON, default=dict)
    skills = Column(JSON, default=list)
    config = Column(JSON, default=dict)
    enabled = Column(Boolean, default=True)
    created_at = Column(DateTime, default=datetime.now)


class Notification(Base):
    __tablename__ = "notifications"

    id = Column(String(36), primary_key=True, default=_uuid_default)
    user_id = Column(String(36), ForeignKey("users.id"), nullable=False, index=True)
    channel = Column(String(50), nullable=False)
    content = Column(Text, nullable=False)
    status = Column(String(20), default="pending")
    sent_at = Column(DateTime, nullable=True)
    created_at = Column(DateTime, default=datetime.now)


class KnowledgeBase(Base):
    __tablename__ = "knowledge_bases"

    id = Column(String(36), primary_key=True, default=_uuid_default)
    name = Column(String(200), nullable=False)
    doc_count = Column(Integer, default=0)
    embedding_model = Column(String(100), default="text-embedding-v3")
    collection_name = Column(String(200), nullable=True)
    created_at = Column(DateTime, default=datetime.now)


class MonitoringTask(Base):
    __tablename__ = "monitoring_tasks"

    id = Column(String(36), primary_key=True, default=_uuid_default)
    user_id = Column(String(36), ForeignKey("users.id"), nullable=False, index=True)
    name = Column(String(200), nullable=False)
    keywords = Column(Text, nullable=False)
    exclude_keywords = Column(Text, default="")
    must_contain_keywords = Column(Text, default="")
    sites = Column(JSON, default=list)
    biz_nets = Column(JSON, default=list)
    lookback_hours = Column(Integer, default=72)
    max_pages = Column(Integer, default=2)
    interval_minutes = Column(Integer, default=60)
    webhook_url = Column(String(500), default="")
    enabled = Column(Boolean, default=True)
    last_run_at = Column(DateTime, nullable=True)
    last_attempt_at = Column(DateTime, nullable=True)
    next_retry_at = Column(DateTime, nullable=True)
    consecutive_failures = Column(Integer, default=0, nullable=False)
    last_error = Column(String(500), default="")
    created_at = Column(DateTime, default=datetime.now)


class CrawlResult(Base):
    __tablename__ = "crawl_results"

    id = Column(String(36), primary_key=True, default=_uuid_default)
    task_id = Column(String(36), ForeignKey("monitoring_tasks.id"), nullable=False, index=True)
    content_id = Column(String(64), default="", index=True)
    title = Column(String(500), nullable=False)
    url = Column(String(1000), nullable=False)
    source = Column(String(500), default="")
    source_id = Column(String(64), default="custom", index=True)
    biz_net = Column(String(64), default="", index=True)
    industry = Column(String(64), default="")
    notice_type = Column(String(64), default="招标公告", index=True)
    area = Column(String(64), default="全国", index=True)
    pub_date = Column(String(50), nullable=True)
    project_code = Column(String(120), nullable=True)
    budget = Column(String(200), nullable=True)
    budget_label = Column(String(64), nullable=True)
    tender_end_time = Column(String(100), nullable=True)
    purchaser = Column(String(300), nullable=True)
    agency = Column(String(300), nullable=True)
    purchase_method = Column(String(100), nullable=True)
    winning_bidder = Column(String(300), nullable=True)
    winning_amount = Column(String(200), nullable=True)
    contacts = Column(JSON, default=list)
    file_urls = Column(JSON, default=list)
    extra_meta = Column(JSON, default=dict)
    content = Column(LONGTEXT, nullable=True)
    keyword_score = Column(Float, default=0.0)
    relevance_score = Column(Float, default=0.0)
    category = Column(String(50), default="general")
    is_hot = Column(Boolean, default=False)
    hot_score = Column(Float, default=0.0)
    created_at = Column(DateTime, default=datetime.now)


class RBACRole(Base):
    __tablename__ = "rbac_roles"

    id = Column(String(36), primary_key=True, default=_uuid_default)
    name = Column(String(100), unique=True, nullable=False)
    display_name = Column(String(200), nullable=False)
    description = Column(Text, default="")
    is_system = Column(Boolean, default=False)
    created_at = Column(DateTime, default=datetime.now)


class RBACPermission(Base):
    __tablename__ = "rbac_permissions"

    id = Column(String(36), primary_key=True, default=_uuid_default)
    code = Column(String(200), unique=True, nullable=False)
    name = Column(String(200), nullable=False)
    category = Column(String(100), nullable=False)
    description = Column(Text, default="")
    created_at = Column(DateTime, default=datetime.now)


class RBACUserRole(Base):
    __tablename__ = "rbac_user_roles"

    id = Column(String(36), primary_key=True, default=_uuid_default)
    user_id = Column(String(36), ForeignKey("users.id"), nullable=False, index=True)
    role_id = Column(String(36), ForeignKey("rbac_roles.id"), nullable=False, index=True)
    created_at = Column(DateTime, default=datetime.now)


class RBACRolePermission(Base):
    __tablename__ = "rbac_role_permissions"

    id = Column(String(36), primary_key=True, default=_uuid_default)
    role_id = Column(String(36), ForeignKey("rbac_roles.id"), nullable=False, index=True)
    permission_id = Column(String(36), ForeignKey("rbac_permissions.id"), nullable=False, index=True)
    created_at = Column(DateTime, default=datetime.now)


class ModelProvider(Base):
    __tablename__ = "model_providers"

    id = Column(String(64), primary_key=True)
    name = Column(String(120), nullable=False)
    api_base = Column(String(500), default="")
    api_key = Column(Text, default="")
    llm_protocol = Column(String(40), default="openai")
    image_protocol = Column(String(40), default="")
    capabilities = Column(JSON, default=list)
    models = Column(JSON, default=dict)
    is_builtin = Column(Boolean, default=False)
    enabled = Column(Boolean, default=True)
    sort_order = Column(Integer, default=100)
    extra = Column(JSON, default=dict)
    created_at = Column(DateTime, default=datetime.now)
    updated_at = Column(DateTime, default=datetime.now, onupdate=datetime.now)


class ModelBinding(Base):
    __tablename__ = "model_bindings"

    capability = Column(String(32), primary_key=True)
    provider_id = Column(String(64), default="")
    model = Column(String(200), default="")
    config = Column(JSON, default=dict)
    updated_at = Column(DateTime, default=datetime.now, onupdate=datetime.now)


class CompanyProfile(Base):
    __tablename__ = "company_profiles"

    id = Column(String(36), primary_key=True, default=_uuid_default)
    # 企业基础档案字段（公开/商务常见信息）
    name = Column(String(200), nullable=False)
    short_name = Column(String(100), default="")
    credit_code = Column(String(64), default="")
    registered_capital = Column(String(100), default="")
    established_date = Column(String(50), default="")
    company_type = Column(String(100), default="")
    registered_address = Column(String(500), default="")
    business_scope = Column(Text, default="")
    phone = Column(String(64), default="")
    email = Column(String(120), default="")
    website = Column(String(255), default="")
    postal_code = Column(String(20), default="")
    bank_name = Column(String(200), default="")
    bank_account = Column(String(100), default="")
    legal_rep_name = Column(String(100), default="")
    legal_rep_title = Column(String(100), default="法定代表人")
    legal_rep_phone = Column(String(64), default="")
    authorized_rep_name = Column(String(100), default="")
    authorized_rep_title = Column(String(100), default="")
    authorized_rep_phone = Column(String(64), default="")
    extra_fields = Column(JSON, default=dict)

    # 严格本地专用敏感 PII 字段（永不入 ChromaDB/Embedding，永不发送给外部 LLM）
    legal_rep_id_no = Column(String(64), default="")
    authorized_rep_id_no = Column(String(64), default="")
    shareholders = Column(JSON, default=list)

    # 元数据（created_by 不设 users 外键，防止 delete_user 触发 SQLite FK 约束冲突）
    is_default = Column(Boolean, default=False, index=True)
    created_by = Column(String(36), nullable=True, index=True)
    created_at = Column(DateTime, default=datetime.now)
    updated_at = Column(DateTime, default=datetime.now, onupdate=datetime.now)

    assets = relationship(
        "CompanyAsset",
        back_populates="profile",
        cascade="all, delete-orphan",
    )


class CompanyAsset(Base):
    __tablename__ = "company_assets"

    id = Column(String(36), primary_key=True, default=_uuid_default)
    profile_id = Column(
        String(36),
        ForeignKey("company_profiles.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    slot_key = Column(String(80), nullable=False, index=True)
    title = Column(String(200), nullable=False)
    cert_no = Column(String(120), default="")
    issued_by = Column(String(200), default="")
    issue_date = Column(String(32), default="")
    expires_at = Column(String(32), nullable=True, index=True)
    is_sensitive = Column(Boolean, default=False)
    notes = Column(Text, default="")

    # 本地落盘原件与页面渲染图元数据（永不入向量库）
    original_filename = Column(String(255), default="")
    mime_type = Column(String(80), default="")
    file_size = Column(Integer, default=0)
    original_file = Column(String(500), default="")
    page_images = Column(JSON, default=list)
    page_count = Column(Integer, default=1)
    width = Column(Integer, default=0)
    height = Column(Integer, default=0)
    sort_order = Column(Integer, default=0)
    created_at = Column(DateTime, default=datetime.now)
    updated_at = Column(DateTime, default=datetime.now, onupdate=datetime.now)

    profile = relationship("CompanyProfile", back_populates="assets")


class UsageLog(Base):
    """全链路模型/向量/生图调用流水（不设 users/projects 外键以保留离职/删除后的历史账单）。"""

    __tablename__ = "usage_logs"
    __table_args__ = (
        Index("ix_usage_logs_user_created", "user_id", "created_at"),
        Index("ix_usage_logs_project_created", "project_id", "created_at"),
        Index("ix_usage_logs_scene_created", "scene", "created_at"),
        Index("ix_usage_logs_cap_created", "capability", "created_at"),
        Index("ix_usage_logs_provider_model", "provider_id", "model"),
    )

    id = Column(String(36), primary_key=True, default=_uuid_default)
    created_at = Column(DateTime, default=datetime.now, nullable=False, index=True)
    user_id = Column(String(36), nullable=True)
    user_name = Column(String(100), default="", nullable=False)
    project_id = Column(String(36), nullable=True)
    project_name = Column(String(200), default="", nullable=False)
    scene = Column(String(40), default="other", nullable=False)
    action = Column(String(80), default="", nullable=False)
    source = Column(String(16), default="api", nullable=False)
    task_id = Column(String(36), default="", nullable=False)
    capability = Column(String(16), nullable=False)  # llm / embedding / image
    provider_id = Column(String(64), default="", nullable=False)
    provider_name = Column(String(120), default="", nullable=False)
    model = Column(String(200), default="", nullable=False)
    protocol = Column(String(40), default="", nullable=False)
    prompt_tokens = Column(Integer, default=0, nullable=False)
    completion_tokens = Column(Integer, default=0, nullable=False)
    total_tokens = Column(Integer, default=0, nullable=False)
    input_texts = Column(Integer, default=0, nullable=False)
    images_count = Column(Integer, default=0, nullable=False)
    image_size = Column(String(32), default="", nullable=False)
    latency_ms = Column(Integer, default=0, nullable=False)
    is_stream = Column(Boolean, default=False, nullable=False)
    estimated = Column(Boolean, default=False, nullable=False)


class ModelPrice(Base):
    """模型参考单价表（按供应商 + 模型维度维护，供管理中心实时折算参考费用）。"""

    __tablename__ = "model_prices"
    __table_args__ = (
        UniqueConstraint("provider_id", "model", name="uq_model_prices_provider_model"),
    )

    id = Column(String(36), primary_key=True, default=_uuid_default)
    provider_id = Column(String(64), default="", nullable=False)
    model = Column(String(200), nullable=False)
    input_price_per_mtok = Column(Float, nullable=True)   # 元 / 百万输入 Token
    output_price_per_mtok = Column(Float, nullable=True)  # 元 / 百万输出 Token
    image_price = Column(Float, nullable=True)            # 元 / 张（AI 生图）
    currency = Column(String(8), default="CNY", nullable=False)
    updated_by = Column(String(36), nullable=True)
    created_at = Column(DateTime, default=datetime.now, nullable=False)
    updated_at = Column(DateTime, default=datetime.now, onupdate=datetime.now, nullable=False)


class AuditLog(Base):
    """安全与管理操作审计日志（不设外键，保留操作者与目标快照）。"""

    __tablename__ = "audit_logs"
    __table_args__ = (
        Index("ix_audit_logs_category_created", "category", "created_at"),
        Index("ix_audit_logs_actor_created", "actor_id", "created_at"),
        Index("ix_audit_logs_target", "target_type", "target_id"),
        Index("ix_audit_logs_action_created", "action", "created_at"),
    )

    id = Column(String(36), primary_key=True, default=_uuid_default)
    created_at = Column(DateTime, default=datetime.now, nullable=False, index=True)
    actor_id = Column(String(36), nullable=True)
    actor_name = Column(String(100), default="", nullable=False)
    actor_email = Column(String(255), default="", nullable=False)
    category = Column(String(32), nullable=False)
    action = Column(String(64), nullable=False)
    target_type = Column(String(32), default="", nullable=False)
    target_id = Column(String(64), default="", nullable=False)
    target_name = Column(String(200), default="", nullable=False)
    result = Column(String(16), default="success", nullable=False)  # success / failure / denied
    client_ip = Column(String(64), default="", nullable=False)
    user_agent = Column(String(255), default="", nullable=False)
    detail = Column(JSON, default=dict)


class PendingDiskCleanup(Base):
    """项目级联删除后的待清理磁盘队列（事务内落库、提交后执行、失败可重试）。"""

    __tablename__ = "pending_disk_cleanups"
    __table_args__ = (
        Index("ix_pending_disk_cleanups_status_updated", "status", "updated_at"),
    )

    id = Column(String(36), primary_key=True, default=_uuid_default)
    project_id = Column(String(36), nullable=False, index=True)
    targets = Column(JSON, default=list, nullable=False)
    freed_bytes_estimate = Column(BigInteger, default=0, nullable=False)
    status = Column(String(20), default="pending", nullable=False, index=True)  # pending / failed
    attempts = Column(Integer, default=0, nullable=False)
    last_error = Column(Text, default="", nullable=False)
    created_at = Column(DateTime, default=datetime.now, nullable=False)
    updated_at = Column(DateTime, default=datetime.now, onupdate=datetime.now, nullable=False)
