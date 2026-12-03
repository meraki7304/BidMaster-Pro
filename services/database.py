from __future__ import annotations

import logging

from fastapi import HTTPException
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy import event, inspect, text
from core.settings import get_settings

logger = logging.getLogger(__name__)

_engine = None
_async_session_factory = None
_db_ready = False


def get_engine():
    global _engine
    if _engine is None:
        settings = get_settings()
        db_type = settings.effective_db_type()
        database_url = settings.get_database_url()
        logger.info(
            f"数据库类型: {db_type}, 连接串: {database_url.split('@')[-1] if '@' in database_url else database_url}"
        )
        if db_type == "sqlite":
            engine_kwargs = {
                "echo": settings.debug,
                "connect_args": {"timeout": 30},
            }
            _engine = create_async_engine(database_url, **engine_kwargs)
            lower_url = database_url.lower()
            is_memory = (
                ":memory:" in lower_url
                or "mode=memory" in lower_url
                or lower_url.rstrip("/") in ("sqlite:", "sqlite+aiosqlite:")
            )

            @event.listens_for(_engine.sync_engine, "connect")
            def _set_sqlite_pragma(dbapi_connection, _connection_record):
                cursor = dbapi_connection.cursor()
                try:
                    cursor.execute("PRAGMA busy_timeout=30000")
                    cursor.execute("PRAGMA foreign_keys=ON")
                    cursor.execute("PRAGMA synchronous=NORMAL")
                    if not is_memory:
                        cursor.execute("PRAGMA journal_mode=WAL")
                finally:
                    cursor.close()
        else:
            engine_kwargs = {
                "echo": settings.debug,
                "pool_size": 20,
                "max_overflow": 10,
                "pool_pre_ping": True,
                "pool_recycle": 1800,
            }
            _engine = create_async_engine(database_url, **engine_kwargs)
    return _engine


def async_session() -> async_sessionmaker[AsyncSession]:
    global _async_session_factory
    if _async_session_factory is None:
        _async_session_factory = async_sessionmaker(
            get_engine(),
            class_=AsyncSession,
            expire_on_commit=False,
        )
    return _async_session_factory


async def get_db() -> AsyncSession:
    if not _db_ready:
        raise HTTPException(status_code=503, detail="数据库暂不可用，请检查数据库服务是否已启动")
    session_factory = async_session()
    async with session_factory() as session:
        try:
            yield session
            await session.commit()
        except Exception:
            await session.rollback()
            raise
        finally:
            await session.close()


def is_db_ready() -> bool:
    return _db_ready


# 既有库平滑增量补列清单：(列名, SQLite定义, PostgreSQL定义, MySQL定义, 是否创建索引)
_SCHEMA_COLUMN_SPECS: dict[str, tuple[tuple[str, str, str, str, bool], ...]] = {
    "users": (
        ("is_active", "BOOLEAN NOT NULL DEFAULT 1", "BOOLEAN NOT NULL DEFAULT TRUE", "TINYINT(1) NOT NULL DEFAULT 1", False),
    ),
    "monitoring_tasks": (
        ("biz_nets", "JSON DEFAULT '[]'", "JSON DEFAULT '[]'", "JSON NULL", False),
        ("lookback_hours", "INTEGER DEFAULT 72", "INTEGER DEFAULT 72", "INT DEFAULT 72", False),
        ("max_pages", "INTEGER DEFAULT 2", "INTEGER DEFAULT 2", "INT DEFAULT 2", False),
        ("webhook_url", "VARCHAR(500) DEFAULT ''", "VARCHAR(500) DEFAULT ''", "VARCHAR(500) DEFAULT ''", False),
        ("last_attempt_at", "DATETIME", "TIMESTAMP", "DATETIME NULL", False),
        ("next_retry_at", "DATETIME", "TIMESTAMP", "DATETIME NULL", False),
        ("consecutive_failures", "INTEGER NOT NULL DEFAULT 0", "INTEGER NOT NULL DEFAULT 0", "INT NOT NULL DEFAULT 0", False),
        ("last_error", "VARCHAR(500) DEFAULT ''", "VARCHAR(500) DEFAULT ''", "VARCHAR(500) DEFAULT ''", False),
    ),
    "crawl_results": (
        ("content_id", "VARCHAR(64) DEFAULT ''", "VARCHAR(64) DEFAULT ''", "VARCHAR(64) DEFAULT ''", True),
        ("source_id", "VARCHAR(64) DEFAULT 'custom'", "VARCHAR(64) DEFAULT 'custom'", "VARCHAR(64) DEFAULT 'custom'", True),
        ("biz_net", "VARCHAR(64) DEFAULT ''", "VARCHAR(64) DEFAULT ''", "VARCHAR(64) DEFAULT ''", True),
        ("industry", "VARCHAR(64) DEFAULT ''", "VARCHAR(64) DEFAULT ''", "VARCHAR(64) DEFAULT ''", False),
        ("notice_type", "VARCHAR(64) DEFAULT '招标公告'", "VARCHAR(64) DEFAULT '招标公告'", "VARCHAR(64) DEFAULT '招标公告'", True),
        ("area", "VARCHAR(64) DEFAULT '全国'", "VARCHAR(64) DEFAULT '全国'", "VARCHAR(64) DEFAULT '全国'", True),
        ("project_code", "VARCHAR(120)", "VARCHAR(120)", "VARCHAR(120) NULL", False),
        ("budget", "VARCHAR(200)", "VARCHAR(200)", "VARCHAR(200) NULL", False),
        ("budget_label", "VARCHAR(64)", "VARCHAR(64)", "VARCHAR(64) NULL", False),
        ("tender_end_time", "VARCHAR(100)", "VARCHAR(100)", "VARCHAR(100) NULL", False),
        ("purchaser", "VARCHAR(300)", "VARCHAR(300)", "VARCHAR(300) NULL", False),
        ("agency", "VARCHAR(300)", "VARCHAR(300)", "VARCHAR(300) NULL", False),
        ("purchase_method", "VARCHAR(100)", "VARCHAR(100)", "VARCHAR(100) NULL", False),
        ("winning_bidder", "VARCHAR(300)", "VARCHAR(300)", "VARCHAR(300) NULL", False),
        ("winning_amount", "VARCHAR(200)", "VARCHAR(200)", "VARCHAR(200) NULL", False),
        ("contacts", "JSON DEFAULT '[]'", "JSON DEFAULT '[]'", "JSON NULL", False),
        ("file_urls", "JSON DEFAULT '[]'", "JSON DEFAULT '[]'", "JSON NULL", False),
        ("extra_meta", "JSON DEFAULT '{}'", "JSON DEFAULT '{}'", "JSON NULL", False),
    ),
    "company_profiles": (
        ("short_name", "VARCHAR(100) DEFAULT ''", "VARCHAR(100) DEFAULT ''", "VARCHAR(100) DEFAULT ''", False),
        ("credit_code", "VARCHAR(64) DEFAULT ''", "VARCHAR(64) DEFAULT ''", "VARCHAR(64) DEFAULT ''", False),
        ("registered_capital", "VARCHAR(100) DEFAULT ''", "VARCHAR(100) DEFAULT ''", "VARCHAR(100) DEFAULT ''", False),
        ("established_date", "VARCHAR(50) DEFAULT ''", "VARCHAR(50) DEFAULT ''", "VARCHAR(50) DEFAULT ''", False),
        ("company_type", "VARCHAR(100) DEFAULT ''", "VARCHAR(100) DEFAULT ''", "VARCHAR(100) DEFAULT ''", False),
        ("registered_address", "VARCHAR(500) DEFAULT ''", "VARCHAR(500) DEFAULT ''", "VARCHAR(500) DEFAULT ''", False),
        ("business_scope", "TEXT DEFAULT ''", "TEXT DEFAULT ''", "TEXT NULL", False),
        ("phone", "VARCHAR(64) DEFAULT ''", "VARCHAR(64) DEFAULT ''", "VARCHAR(64) DEFAULT ''", False),
        ("email", "VARCHAR(120) DEFAULT ''", "VARCHAR(120) DEFAULT ''", "VARCHAR(120) DEFAULT ''", False),
        ("website", "VARCHAR(255) DEFAULT ''", "VARCHAR(255) DEFAULT ''", "VARCHAR(255) DEFAULT ''", False),
        ("postal_code", "VARCHAR(20) DEFAULT ''", "VARCHAR(20) DEFAULT ''", "VARCHAR(20) DEFAULT ''", False),
        ("bank_name", "VARCHAR(200) DEFAULT ''", "VARCHAR(200) DEFAULT ''", "VARCHAR(200) DEFAULT ''", False),
        ("bank_account", "VARCHAR(100) DEFAULT ''", "VARCHAR(100) DEFAULT ''", "VARCHAR(100) DEFAULT ''", False),
        ("legal_rep_name", "VARCHAR(100) DEFAULT ''", "VARCHAR(100) DEFAULT ''", "VARCHAR(100) DEFAULT ''", False),
        ("legal_rep_title", "VARCHAR(100) DEFAULT '法定代表人'", "VARCHAR(100) DEFAULT '法定代表人'", "VARCHAR(100) DEFAULT '法定代表人'", False),
        ("legal_rep_phone", "VARCHAR(64) DEFAULT ''", "VARCHAR(64) DEFAULT ''", "VARCHAR(64) DEFAULT ''", False),
        ("authorized_rep_name", "VARCHAR(100) DEFAULT ''", "VARCHAR(100) DEFAULT ''", "VARCHAR(100) DEFAULT ''", False),
        ("authorized_rep_title", "VARCHAR(100) DEFAULT ''", "VARCHAR(100) DEFAULT ''", "VARCHAR(100) DEFAULT ''", False),
        ("authorized_rep_phone", "VARCHAR(64) DEFAULT ''", "VARCHAR(64) DEFAULT ''", "VARCHAR(64) DEFAULT ''", False),
        ("extra_fields", "JSON DEFAULT '{}'", "JSON DEFAULT '{}'", "JSON NULL", False),
        ("legal_rep_id_no", "VARCHAR(64) DEFAULT ''", "VARCHAR(64) DEFAULT ''", "VARCHAR(64) DEFAULT ''", False),
        ("authorized_rep_id_no", "VARCHAR(64) DEFAULT ''", "VARCHAR(64) DEFAULT ''", "VARCHAR(64) DEFAULT ''", False),
        ("shareholders", "JSON DEFAULT '[]'", "JSON DEFAULT '[]'", "JSON NULL", False),
        ("is_default", "BOOLEAN DEFAULT 0", "BOOLEAN DEFAULT FALSE", "TINYINT(1) DEFAULT 0", True),
        ("created_by", "VARCHAR(36)", "VARCHAR(36)", "VARCHAR(36) NULL", True),
    ),
    "company_assets": (
        ("cert_no", "VARCHAR(120) DEFAULT ''", "VARCHAR(120) DEFAULT ''", "VARCHAR(120) DEFAULT ''", False),
        ("issued_by", "VARCHAR(200) DEFAULT ''", "VARCHAR(200) DEFAULT ''", "VARCHAR(200) DEFAULT ''", False),
        ("issue_date", "VARCHAR(32) DEFAULT ''", "VARCHAR(32) DEFAULT ''", "VARCHAR(32) DEFAULT ''", False),
        ("expires_at", "VARCHAR(32)", "VARCHAR(32)", "VARCHAR(32) NULL", True),
        ("is_sensitive", "BOOLEAN DEFAULT 0", "BOOLEAN DEFAULT FALSE", "TINYINT(1) DEFAULT 0", False),
        ("notes", "TEXT DEFAULT ''", "TEXT DEFAULT ''", "TEXT NULL", False),
        ("original_filename", "VARCHAR(255) DEFAULT ''", "VARCHAR(255) DEFAULT ''", "VARCHAR(255) DEFAULT ''", False),
        ("mime_type", "VARCHAR(80) DEFAULT ''", "VARCHAR(80) DEFAULT ''", "VARCHAR(80) DEFAULT ''", False),
        ("file_size", "INTEGER DEFAULT 0", "INTEGER DEFAULT 0", "INT DEFAULT 0", False),
        ("original_file", "VARCHAR(500) DEFAULT ''", "VARCHAR(500) DEFAULT ''", "VARCHAR(500) DEFAULT ''", False),
        ("page_images", "JSON DEFAULT '[]'", "JSON DEFAULT '[]'", "JSON NULL", False),
        ("page_count", "INTEGER DEFAULT 1", "INTEGER DEFAULT 1", "INT DEFAULT 1", False),
        ("width", "INTEGER DEFAULT 0", "INTEGER DEFAULT 0", "INT DEFAULT 0", False),
        ("height", "INTEGER DEFAULT 0", "INTEGER DEFAULT 0", "INT DEFAULT 0", False),
        ("sort_order", "INTEGER DEFAULT 0", "INTEGER DEFAULT 0", "INT DEFAULT 0", False),
    ),
}


def _ensure_schema_columns(sync_conn) -> None:
    """幂等补齐既有历史数据库中缺失的新增列与索引，兼容 SQLite / PostgreSQL / MySQL。"""
    inspector = inspect(sync_conn)
    existing_tables = set(inspector.get_table_names())
    dialect_name = (sync_conn.dialect.name or "").lower()

    for table_name, col_specs in _SCHEMA_COLUMN_SPECS.items():
        if table_name not in existing_tables:
            continue

        existing_cols = {col["name"] for col in inspector.get_columns(table_name)}
        existing_indexes = inspector.get_indexes(table_name)
        indexed_names = {idx.get("name") for idx in existing_indexes if idx.get("name")}
        indexed_single_cols = {
            tuple(idx.get("column_names") or ())
            for idx in existing_indexes
            if idx.get("column_names")
        }

        for col_name, sqlite_def, pg_def, mysql_def, need_index in col_specs:
            if col_name not in existing_cols:
                if "postgresql" in dialect_name or "postgres" in dialect_name:
                    ddl = f"ALTER TABLE {table_name} ADD COLUMN IF NOT EXISTS {col_name} {pg_def}"
                elif "mysql" in dialect_name or "mariadb" in dialect_name:
                    ddl = f"ALTER TABLE {table_name} ADD COLUMN {col_name} {mysql_def}"
                else:
                    ddl = f"ALTER TABLE {table_name} ADD COLUMN {col_name} {sqlite_def}"
                sync_conn.execute(text(ddl))
                logger.info(f"数据库增量补列: {table_name}.{col_name}")

            if need_index:
                idx_name = f"ix_{table_name}_{col_name}"
                if idx_name not in indexed_names and (col_name,) not in indexed_single_cols:
                    if "mysql" in dialect_name or "mariadb" in dialect_name:
                        idx_ddl = f"CREATE INDEX {idx_name} ON {table_name} ({col_name})"
                    else:
                        idx_ddl = f"CREATE INDEX IF NOT EXISTS {idx_name} ON {table_name} ({col_name})"
                    sync_conn.execute(text(idx_ddl))
                    indexed_names.add(idx_name)
                    indexed_single_cols.add((col_name,))


async def init_db():
    global _db_ready
    from services.models import Base
    try:
        engine = get_engine()
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
            await conn.run_sync(_ensure_schema_columns)
        _db_ready = True
        logger.info("数据库初始化成功")
    except Exception as e:
        logger.warning(f"数据库不可用，应用将以降级模式启动: {e}")
        _db_ready = False


async def close_db():
    global _engine, _async_session_factory, _db_ready
    if _engine is not None:
        await _engine.dispose()
        _engine = None
    _async_session_factory = None
    _db_ready = False
