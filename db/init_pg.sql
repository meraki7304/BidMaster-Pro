-- ============================================================
-- BidMaster Pro 数据库初始化脚本
-- 适配 PostgreSQL 16+
-- ============================================================
--
-- 使用说明:
--   1. 创建数据库: CREATE DATABASE bidmaster;
--   2. 执行初始化: psql -U postgres -d bidmaster -f init_pg.sql
--
-- 注意：
--   1. 单机版（SQLite）与团队版（PostgreSQL）运行期均由后端启动自动建表（Base.metadata.create_all）、
--      增量补列及写入种子数据，无需手动执行 SQL 脚本。
--   2. 此脚本用于需要提前在 PostgreSQL 16+ 手动初始化表结构、注释与基础数据的场景，支持幂等重复执行。
-- ============================================================

-- 启用 UUID 扩展
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- ============================================================
-- 一、用户与权限体系
-- ============================================================

-- 1.1 用户表 - 系统用户，关联 RBAC 角色
CREATE TABLE IF NOT EXISTS users (
    id VARCHAR(36) PRIMARY KEY,                        -- 用户唯一标识，UUID 字符串格式
    email VARCHAR(255) UNIQUE NOT NULL,                -- 登录邮箱，唯一标识用户
    name VARCHAR(100) NOT NULL,                        -- 用户姓名，显示名称
    role VARCHAR(20) DEFAULT 'writer',                 -- 内置角色标识：admin(管理员)/project_manager(项目经理)/writer(撰写员)/reviewer(审核员)
    avatar VARCHAR(500),                               -- 用户头像 URL 地址
    password_hash VARCHAR(255),                        -- 密码哈希值，使用加盐 PBKDF2-HMAC-SHA256 加密（兼容历史 SHA-256）
    is_active BOOLEAN NOT NULL DEFAULT TRUE,           -- 账号是否启用（停用后拒绝登录与业务访问并吊销会话）
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,    -- 用户创建时间
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP     -- 用户信息最后更新时间
);
COMMENT ON TABLE users IS '系统用户表 - 存储平台注册用户信息';
COMMENT ON COLUMN users.id IS '用户唯一标识，UUID 字符串格式';
COMMENT ON COLUMN users.email IS '登录邮箱，唯一标识用户';
COMMENT ON COLUMN users.name IS '用户姓名，显示名称';
COMMENT ON COLUMN users.role IS '内置角色标识：admin/project_manager/writer/reviewer';
COMMENT ON COLUMN users.avatar IS '用户头像 URL 地址';
COMMENT ON COLUMN users.password_hash IS '密码哈希值，使用加盐 PBKDF2-HMAC-SHA256 加密（兼容历史 SHA-256）';
COMMENT ON COLUMN users.is_active IS '账号是否启用（FALSE 表示已停用）';
COMMENT ON COLUMN users.created_at IS '用户创建时间';
COMMENT ON COLUMN users.updated_at IS '用户信息最后更新时间';

-- 1.1.1 外部身份绑定表 - 关联飞书等第三方 OAuth2 身份
CREATE TABLE IF NOT EXISTS user_identities (
    id VARCHAR(36) PRIMARY KEY,
    user_id VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    provider VARCHAR(32) NOT NULL,                     -- 身份提供商标识：feishu
    tenant_key VARCHAR(128) NOT NULL DEFAULT '',       -- 飞书企业 tenant_key
    external_open_id VARCHAR(128) NOT NULL,            -- 飞书应用内用户 open_id
    external_union_id VARCHAR(128) NOT NULL DEFAULT '', -- 飞书跨应用用户 union_id
    external_name VARCHAR(100) DEFAULT '',
    external_email VARCHAR(255) DEFAULT '',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_user_identities_provider_open_id UNIQUE (provider, external_open_id)
);
COMMENT ON TABLE user_identities IS '外部身份绑定表 - 关联第三方 SSO/OAuth 身份与本地用户';

-- 1.1.2 持久化会话表 - 存储会话令牌 SHA-256 哈希，支持重启保活与强制下线
CREATE TABLE IF NOT EXISTS user_sessions (
    token_hash VARCHAR(64) PRIMARY KEY,
    user_id VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    auth_method VARCHAR(32) NOT NULL DEFAULT 'password',
    expires_at TIMESTAMP NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_seen_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    client_ip VARCHAR(64) DEFAULT '',
    user_agent VARCHAR(255) DEFAULT ''
);
COMMENT ON TABLE user_sessions IS '用户会话表 - 仅存储令牌 SHA-256 摘要，支持吊销与多实例共享';

-- 1.1.3 OAuth 授权状态表 - 存储一次性 state、PKCE 校验码与回调兑换 ticket
CREATE TABLE IF NOT EXISTS oauth_states (
    state VARCHAR(64) PRIMARY KEY,
    provider VARCHAR(32) NOT NULL DEFAULT 'feishu',
    client_type VARCHAR(20) NOT NULL DEFAULT 'web',
    code_verifier VARCHAR(128) NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'pending',
    ticket_hash VARCHAR(64),
    poll_secret_hash VARCHAR(64),
    user_id VARCHAR(36),
    error_message VARCHAR(500) DEFAULT '',
    expires_at TIMESTAMP NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
COMMENT ON TABLE oauth_states IS 'OAuth 授权临时状态表 - 防 CSRF/重放并承接 Web 票据兑换与桌面端轮询';

-- 1.2 RBAC 角色表 - 权限角色定义
CREATE TABLE IF NOT EXISTS rbac_roles (
    id VARCHAR(36) PRIMARY KEY,
    name VARCHAR(100) UNIQUE NOT NULL,                 -- 角色标识（英文）：admin/project_manager/writer/reviewer
    display_name VARCHAR(200) NOT NULL,                -- 角色显示名称（中文）
    description TEXT DEFAULT '',                       -- 角色详细描述说明
    is_system BOOLEAN DEFAULT FALSE,                   -- 是否为系统内置角色，内置角色不可删除
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
COMMENT ON TABLE rbac_roles IS 'RBAC角色表 - 定义系统角色及其权限范围';
COMMENT ON COLUMN rbac_roles.id IS '角色唯一标识，UUID 字符串格式';
COMMENT ON COLUMN rbac_roles.name IS '角色标识（英文）：admin/project_manager/writer/reviewer';
COMMENT ON COLUMN rbac_roles.display_name IS '角色显示名称（中文）';
COMMENT ON COLUMN rbac_roles.description IS '角色详细描述说明';
COMMENT ON COLUMN rbac_roles.is_system IS '是否为系统内置角色，内置角色不可删除';
COMMENT ON COLUMN rbac_roles.created_at IS '角色创建时间';

-- 1.3 RBAC 权限表 - 细粒度权限码
CREATE TABLE IF NOT EXISTS rbac_permissions (
    id VARCHAR(36) PRIMARY KEY,
    code VARCHAR(200) UNIQUE NOT NULL,                 -- 权限码（英文）：project.create / interpret.upload 等
    name VARCHAR(200) NOT NULL,                        -- 权限名称（中文）
    category VARCHAR(100) NOT NULL,                    -- 权限分类：project/interpret/generate/check/format/knowledge/news/settings
    description TEXT DEFAULT '',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
COMMENT ON TABLE rbac_permissions IS 'RBAC权限表 - 定义系统细粒度权限';
COMMENT ON COLUMN rbac_permissions.id IS '权限唯一标识，UUID 字符串格式';
COMMENT ON COLUMN rbac_permissions.code IS '权限码（英文）：project.create / interpret.upload 等';
COMMENT ON COLUMN rbac_permissions.name IS '权限名称（中文）';
COMMENT ON COLUMN rbac_permissions.category IS '权限分类：project/interpret/generate/check/format/knowledge/news/settings';
COMMENT ON COLUMN rbac_permissions.description IS '权限功能描述';
COMMENT ON COLUMN rbac_permissions.created_at IS '权限创建时间';

-- 1.4 用户-角色关联表
CREATE TABLE IF NOT EXISTS rbac_user_roles (
    id VARCHAR(36) PRIMARY KEY,
    user_id VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role_id VARCHAR(36) NOT NULL REFERENCES rbac_roles(id) ON DELETE CASCADE,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(user_id, role_id)                           -- 同一用户不可重复绑定同一角色
);
COMMENT ON TABLE rbac_user_roles IS '用户角色关联表 - 记录用户与角色的多对多关系';
COMMENT ON COLUMN rbac_user_roles.id IS '关联记录唯一标识，UUID 字符串格式';
COMMENT ON COLUMN rbac_user_roles.user_id IS '关联的用户ID';
COMMENT ON COLUMN rbac_user_roles.role_id IS '关联的角色ID';
COMMENT ON COLUMN rbac_user_roles.created_at IS '关联创建时间';

-- 1.5 角色-权限关联表
CREATE TABLE IF NOT EXISTS rbac_role_permissions (
    id VARCHAR(36) PRIMARY KEY,
    role_id VARCHAR(36) NOT NULL REFERENCES rbac_roles(id) ON DELETE CASCADE,
    permission_id VARCHAR(36) NOT NULL REFERENCES rbac_permissions(id) ON DELETE CASCADE,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(role_id, permission_id)
);
COMMENT ON TABLE rbac_role_permissions IS '角色权限关联表 - 记录角色与权限的多对多关系';
COMMENT ON COLUMN rbac_role_permissions.id IS '关联记录唯一标识，UUID 字符串格式';
COMMENT ON COLUMN rbac_role_permissions.role_id IS '关联的角色ID';
COMMENT ON COLUMN rbac_role_permissions.permission_id IS '关联的权限ID';
COMMENT ON COLUMN rbac_role_permissions.created_at IS '关联创建时间';

-- ============================================================
-- 二、项目管理核心
-- ============================================================

-- 2.1 项目表 - 投标项目主表
CREATE TABLE IF NOT EXISTS projects (
    id VARCHAR(36) PRIMARY KEY,
    user_id VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,  -- 项目创建者用户ID
    name VARCHAR(200) NOT NULL,                        -- 项目名称
    status VARCHAR(50) DEFAULT 'created',              -- 项目状态：created(创建)/interpreting(解读中)/analyzing(分析中)/outlining(大纲)/generating(生成中)/checking(检查中)/formatting(格式化)/completed(完成)/archived(归档)
    tender_doc_id VARCHAR(36),                         -- 关联的招标文件文档ID（在 documents 表创建后补充外键约束）
    config JSON,                                       -- 项目配置信息（模板选择、参数设置等）
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
COMMENT ON TABLE projects IS '项目表 - 投标项目主表，存储项目基本信息';
COMMENT ON COLUMN projects.id IS '项目唯一标识，UUID 字符串格式';
COMMENT ON COLUMN projects.user_id IS '项目创建者用户ID';
COMMENT ON COLUMN projects.name IS '项目名称';
COMMENT ON COLUMN projects.status IS '项目状态：created/interpreting/analyzing/outlining/generating/checking/formatting/completed/archived';
COMMENT ON COLUMN projects.tender_doc_id IS '关联的招标文件文档ID';
COMMENT ON COLUMN projects.config IS '项目配置信息（模板选择、参数设置等）';
COMMENT ON COLUMN projects.created_at IS '项目创建时间';
COMMENT ON COLUMN projects.updated_at IS '项目最后更新时间';

-- 2.2 文档表 - 招标文件/投标文件/模板/参考资料
CREATE TABLE IF NOT EXISTS documents (
    id VARCHAR(36) PRIMARY KEY,
    project_id VARCHAR(36) REFERENCES projects(id) ON DELETE CASCADE,  -- 所属项目ID，可为空（模板文档）
    type VARCHAR(20) DEFAULT 'tender',                 -- 文档类型：tender(招标文件)/bid(投标文件)/template(模板)/reference(参考资料)
    file_path VARCHAR(500) NOT NULL,                   -- 文件存储路径
    original_name VARCHAR(255),                        -- 上传时的原始文件名
    file_size INTEGER,                                 -- 文件大小（字节）
    parsed_content TEXT,                               -- 解析后的文本内容
    doc_metadata JSON,                                 -- 文档元数据（页数、表格数、章节结构等）
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
COMMENT ON TABLE documents IS '文档表 - 存储各类文档信息';
COMMENT ON COLUMN documents.id IS '文档唯一标识，UUID 字符串格式';
COMMENT ON COLUMN documents.project_id IS '所属项目ID，可为空（模板文档）';
COMMENT ON COLUMN documents.type IS '文档类型：tender/bid/template/reference';
COMMENT ON COLUMN documents.file_path IS '文件存储路径';
COMMENT ON COLUMN documents.original_name IS '上传时的原始文件名';
COMMENT ON COLUMN documents.file_size IS '文件大小（字节）';
COMMENT ON COLUMN documents.parsed_content IS '解析后的文本内容';
COMMENT ON COLUMN documents.doc_metadata IS '文档元数据（页数、表格数、章节结构等）';
COMMENT ON COLUMN documents.created_at IS '文档上传时间';

-- 补充 projects.tender_doc_id -> documents(id) 双向外键约束（避免建表顺序循环依赖且保持幂等）
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint c
        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
        WHERE c.conrelid = 'projects'::regclass
          AND c.contype = 'f'
          AND a.attname = 'tender_doc_id'
    ) THEN
        ALTER TABLE projects
            ADD CONSTRAINT fk_projects_tender_doc_id
            FOREIGN KEY (tender_doc_id) REFERENCES documents(id) ON DELETE SET NULL;
    END IF;
END $$;

-- ============================================================
-- 三、招标解读模块
-- ============================================================

-- 3.1 分析表 - 招标文件解读结果
CREATE TABLE IF NOT EXISTS analyses (
    id VARCHAR(36) PRIMARY KEY,
    project_id VARCHAR(36) UNIQUE NOT NULL REFERENCES projects(id) ON DELETE CASCADE, -- 一对一关联项目
    dimensions JSON,                                   -- 解读维度（资质要求、评分标准、关键条款、废标条款等）
    scoring_matrix JSON,                               -- 评分矩阵（评分项、分值、权重、是否强制等）
    risk_flags JSON,                                   -- 风险标记（高风险条款、陷阱条款、需重点关注项等）
    sections JSON,                                     -- 章节结构（检测到的文档章节列表）
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
COMMENT ON TABLE analyses IS '分析表 - 存储招标文件智能解读结果';
COMMENT ON COLUMN analyses.id IS '分析记录唯一标识，UUID 字符串格式';
COMMENT ON COLUMN analyses.project_id IS '关联项目ID，一对一关系';
COMMENT ON COLUMN analyses.dimensions IS '解读维度（资质要求、评分标准、关键条款、废标条款等）';
COMMENT ON COLUMN analyses.scoring_matrix IS '评分矩阵（评分项、分值、权重、是否强制等）';
COMMENT ON COLUMN analyses.risk_flags IS '风险标记（高风险条款、陷阱条款、需重点关注项等）';
COMMENT ON COLUMN analyses.sections IS '章节结构（检测到的文档章节列表）';
COMMENT ON COLUMN analyses.created_at IS '分析创建时间';
COMMENT ON COLUMN analyses.updated_at IS '分析更新时间';

-- ============================================================
-- 四、投标生成模块
-- ============================================================

-- 4.1 大纲表 - 投标文件大纲
CREATE TABLE IF NOT EXISTS outlines (
    id VARCHAR(36) PRIMARY KEY,
    project_id VARCHAR(36) UNIQUE NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    mode VARCHAR(20) DEFAULT 'aligned',                -- 大纲模式：aligned(对齐评分标准)/free(自由模式)
    tree JSON,                                         -- 大纲树结构（层级章节数据）
    score_mapping JSON,                                -- 评分项映射（章节与评分项的对应关系）
    reviewed BOOLEAN DEFAULT FALSE,                    -- 大纲是否已审核确认
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
COMMENT ON TABLE outlines IS '大纲表 - 存储投标文件大纲结构';
COMMENT ON COLUMN outlines.id IS '大纲唯一标识，UUID 字符串格式';
COMMENT ON COLUMN outlines.project_id IS '关联项目ID，一对一关系';
COMMENT ON COLUMN outlines.mode IS '大纲模式：aligned(对齐评分标准)/free(自由模式)';
COMMENT ON COLUMN outlines.tree IS '大纲树结构（层级章节数据）';
COMMENT ON COLUMN outlines.score_mapping IS '评分项映射（章节与评分项的对应关系）';
COMMENT ON COLUMN outlines.reviewed IS '大纲是否已审核确认';
COMMENT ON COLUMN outlines.created_at IS '大纲创建时间';
COMMENT ON COLUMN outlines.updated_at IS '大纲更新时间';

-- 4.2 章节表 - 投标文件各章节内容
CREATE TABLE IF NOT EXISTS chapters (
    id VARCHAR(36) PRIMARY KEY,
    project_id VARCHAR(36) NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    outline_id VARCHAR(36) REFERENCES outlines(id) ON DELETE CASCADE,  -- 所属大纲ID
    title VARCHAR(500) NOT NULL,                       -- 章节标题
    content TEXT,                                      -- 章节正文内容
    mode VARCHAR(10) DEFAULT 'A',                      -- 生成模式：A(自动生成)/M(手动编辑)
    status VARCHAR(20) DEFAULT 'pending',              -- 章节状态：pending(待生成)/generating(生成中)/generated(已生成)/reviewed(已审核)
    word_count INTEGER DEFAULT 0,                      -- 字数统计
    sort_order INTEGER DEFAULT 0,                      -- 排序序号
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
COMMENT ON TABLE chapters IS '章节表 - 存储投标文件各章节内容';
COMMENT ON COLUMN chapters.id IS '章节唯一标识，UUID 字符串格式';
COMMENT ON COLUMN chapters.project_id IS '所属项目ID';
COMMENT ON COLUMN chapters.outline_id IS '所属大纲ID';
COMMENT ON COLUMN chapters.title IS '章节标题';
COMMENT ON COLUMN chapters.content IS '章节正文内容';
COMMENT ON COLUMN chapters.mode IS '生成模式：A(自动生成)/M(手动编辑)';
COMMENT ON COLUMN chapters.status IS '章节状态：pending/generating/generated/reviewed';
COMMENT ON COLUMN chapters.word_count IS '章节字数统计';
COMMENT ON COLUMN chapters.sort_order IS '章节排序序号';
COMMENT ON COLUMN chapters.created_at IS '章节创建时间';
COMMENT ON COLUMN chapters.updated_at IS '章节更新时间';

-- ============================================================
-- 五、投标检查模块
-- ============================================================

-- 5.1 检查报告表 - 各类检查结果
CREATE TABLE IF NOT EXISTS check_reports (
    id VARCHAR(36) PRIMARY KEY,
    project_id VARCHAR(36) NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    type VARCHAR(30) NOT NULL,                         -- 检查类型：compliance(合规性)/disqualification(废标项)/duplicate(重复检查)/consistency(一致性)/format(格式)/qualification(资质)/deposit(保证金)/signature(签章)/pricing(报价)/mandatory(必填项)/validity(有效期)/selfcheck(自检)/fit_score(匹配度)/ai_text(AI文本)/cross_check(交叉检查)/sample_report(样例报告)/joint_bid(联合体)/ebid_submit(电子投标)/pricing_logic(报价逻辑)/doc_integrity(文档完整性)/risk_score(风险评分)
    results JSON,                                      -- 检查结果详情（各检查项的具体结果）
    risk_level VARCHAR(20) DEFAULT 'low',              -- 风险等级：low(低)/medium(中)/high(高)/critical(严重)
    summary JSON,                                      -- 检查摘要（总数、合规数、不合规数、建议等）
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
COMMENT ON TABLE check_reports IS '检查报告表 - 存储各类投标检查结果';
COMMENT ON COLUMN check_reports.id IS '检查报告唯一标识，UUID 字符串格式';
COMMENT ON COLUMN check_reports.project_id IS '关联项目ID';
COMMENT ON COLUMN check_reports.type IS '检查类型：compliance/disqualification/duplicate/consistency/format/qualification/deposit/signature/pricing/mandatory/validity/selfcheck/fit_score/ai_text/cross_check/sample_report/joint_bid/ebid_submit/pricing_logic/doc_integrity/risk_score';
COMMENT ON COLUMN check_reports.results IS '检查结果详情（各检查项的具体结果）';
COMMENT ON COLUMN check_reports.risk_level IS '风险等级：low/medium/high/critical';
COMMENT ON COLUMN check_reports.summary IS '检查摘要（总数、合规数、不合规数、建议等）';
COMMENT ON COLUMN check_reports.created_at IS '检查时间';

-- ============================================================
-- 六、系统配置
-- ============================================================

-- 6.1 Skill 配置表 - 技能引擎配置
CREATE TABLE IF NOT EXISTS skill_configs (
    id VARCHAR(36) PRIMARY KEY,
    name VARCHAR(100) UNIQUE NOT NULL,                 -- 技能名称（唯一）
    category VARCHAR(50) NOT NULL,                     -- 技能分类：interpret(解读)/generate(生成)/check(检查)/output(输出)
    version VARCHAR(20) DEFAULT '1.0.0',               -- 技能版本号
    config JSON,                                       -- 技能配置参数
    enabled BOOLEAN DEFAULT TRUE,                      -- 技能是否启用
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
COMMENT ON TABLE skill_configs IS '技能配置表 - 存储技能引擎的配置信息';
COMMENT ON COLUMN skill_configs.id IS '技能配置唯一标识，UUID 字符串格式';
COMMENT ON COLUMN skill_configs.name IS '技能名称（唯一）';
COMMENT ON COLUMN skill_configs.category IS '技能分类：interpret/generate/check/output';
COMMENT ON COLUMN skill_configs.version IS '技能版本号';
COMMENT ON COLUMN skill_configs.config IS '技能配置参数';
COMMENT ON COLUMN skill_configs.enabled IS '技能是否启用';
COMMENT ON COLUMN skill_configs.created_at IS '配置创建时间';

-- 6.2 Agent 配置表 - Agent 工作流配置
CREATE TABLE IF NOT EXISTS agent_configs (
    id VARCHAR(36) PRIMARY KEY,
    name VARCHAR(100) UNIQUE NOT NULL,                 -- Agent名称：interpret/outline/content/check/format/final_check/export
    workflow_dsl JSON,                                 -- 工作流DSL定义
    skills JSON,                                       -- 绑定的技能列表
    config JSON,                                       -- Agent配置（model、temperature、max_tokens等）
    enabled BOOLEAN DEFAULT TRUE,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
COMMENT ON TABLE agent_configs IS 'Agent配置表 - 存储AI Agent的工作流配置';
COMMENT ON COLUMN agent_configs.id IS 'Agent配置唯一标识，UUID 字符串格式';
COMMENT ON COLUMN agent_configs.name IS 'Agent名称：interpret/outline/content/check/format/final_check/export';
COMMENT ON COLUMN agent_configs.workflow_dsl IS '工作流DSL定义';
COMMENT ON COLUMN agent_configs.skills IS '绑定的技能列表';
COMMENT ON COLUMN agent_configs.config IS 'Agent配置（model、temperature、max_tokens等）';
COMMENT ON COLUMN agent_configs.enabled IS 'Agent是否启用';
COMMENT ON COLUMN agent_configs.created_at IS '配置创建时间';

-- 6.3 通知表 - 系统通知
CREATE TABLE IF NOT EXISTS notifications (
    id VARCHAR(36) PRIMARY KEY,
    user_id VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    channel VARCHAR(50) NOT NULL,                      -- 通知渠道：email(邮件)/webhook(Web钩子)/dingtalk(钉钉)/wechat(微信)
    content TEXT NOT NULL,                             -- 通知内容
    status VARCHAR(20) DEFAULT 'pending',              -- 通知状态：pending(待发送)/sent(已发送)/failed(发送失败)
    sent_at TIMESTAMP,                                 -- 发送时间
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
COMMENT ON TABLE notifications IS '通知表 - 存储系统通知消息';
COMMENT ON COLUMN notifications.id IS '通知唯一标识，UUID 字符串格式';
COMMENT ON COLUMN notifications.user_id IS '接收通知的用户ID';
COMMENT ON COLUMN notifications.channel IS '通知渠道：email/webhook/dingtalk/wechat';
COMMENT ON COLUMN notifications.content IS '通知内容';
COMMENT ON COLUMN notifications.status IS '通知状态：pending/sent/failed';
COMMENT ON COLUMN notifications.sent_at IS '实际发送时间';
COMMENT ON COLUMN notifications.created_at IS '通知创建时间';

-- 6.4 模型供应商池表 - 统一管理大模型/向量/AI配图供应商凭证与协议
CREATE TABLE IF NOT EXISTS model_providers (
    id VARCHAR(64) PRIMARY KEY,                        -- 供应商唯一标识（如 siliconflow/deepseek/dashscope/volcengine/openai/custom-xxxx）
    name VARCHAR(120) NOT NULL,                        -- 供应商显示名称
    api_base VARCHAR(500) DEFAULT '',                  -- API 基础地址
    api_key TEXT DEFAULT '',                           -- API 密钥（服务端存储，对外接口脱敏返回）
    llm_protocol VARCHAR(40) DEFAULT 'openai',         -- 对话协议：openai / openai_responses / anthropic
    image_protocol VARCHAR(40) DEFAULT '',             -- 配图协议：openai_image / siliconflow_image / dashscope_image / volcengine_ark / ''
    capabilities JSON DEFAULT '[]',                    -- 支持的能力列表：["llm", "embedding", "image"] 的子集
    models JSON DEFAULT '{}',                          -- 已拉取/配置的模型分类：{"llm": [], "embedding": [], "image": []}
    is_builtin BOOLEAN DEFAULT FALSE,                  -- 是否为内置预设供应商
    enabled BOOLEAN DEFAULT TRUE,                      -- 是否启用
    sort_order INTEGER DEFAULT 100,                    -- 排序权重（升序）
    extra JSON DEFAULT '{}',                           -- 扩展元数据（如描述说明等）
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
COMMENT ON TABLE model_providers IS '模型供应商池表 - 统一存储各模型供应商端点、密钥、协议与可用模型';
COMMENT ON COLUMN model_providers.id IS '供应商唯一标识';
COMMENT ON COLUMN model_providers.name IS '供应商显示名称';
COMMENT ON COLUMN model_providers.api_base IS 'API 基础地址';
COMMENT ON COLUMN model_providers.api_key IS 'API 密钥';
COMMENT ON COLUMN model_providers.llm_protocol IS 'LLM 协议类型：openai/openai_responses/anthropic';
COMMENT ON COLUMN model_providers.image_protocol IS 'AI 配图协议类型';
COMMENT ON COLUMN model_providers.capabilities IS '支持的能力子集：llm/embedding/image';
COMMENT ON COLUMN model_providers.models IS '按能力分类的可用模型列表';
COMMENT ON COLUMN model_providers.is_builtin IS '是否为系统内置预设供应商';
COMMENT ON COLUMN model_providers.enabled IS '供应商是否启用';
COMMENT ON COLUMN model_providers.sort_order IS '展示排序权重';
COMMENT ON COLUMN model_providers.extra IS '扩展元数据';
COMMENT ON COLUMN model_providers.created_at IS '创建时间';
COMMENT ON COLUMN model_providers.updated_at IS '更新时间';

-- 6.5 模型能力默认绑定表 - 为 llm/embedding/image 绑定默认供应商与模型
CREATE TABLE IF NOT EXISTS model_bindings (
    capability VARCHAR(32) PRIMARY KEY,                -- 能力标识：llm / embedding / image
    provider_id VARCHAR(64) DEFAULT '',                -- 绑定的供应商 ID
    model VARCHAR(200) DEFAULT '',                     -- 默认模型名称
    config JSON DEFAULT '{}',                          -- 能力级默认参数（如 image 的 default_size、remove_watermark）
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
COMMENT ON TABLE model_bindings IS '模型能力默认绑定表 - 管理对话/向量/配图三类能力的默认路由';
COMMENT ON COLUMN model_bindings.capability IS '能力类型：llm/embedding/image';
COMMENT ON COLUMN model_bindings.provider_id IS '绑定的模型供应商 ID';
COMMENT ON COLUMN model_bindings.model IS '默认模型名称';
COMMENT ON COLUMN model_bindings.config IS '能力级附加配置';
COMMENT ON COLUMN model_bindings.updated_at IS '更新时间';

-- ============================================================
-- 七、知识库与资讯
-- ============================================================

-- 7.1 知识库表 - 企业知识库
CREATE TABLE IF NOT EXISTS knowledge_bases (
    id VARCHAR(36) PRIMARY KEY,
    name VARCHAR(200) NOT NULL,                        -- 知识库名称
    doc_count INTEGER DEFAULT 0,                       -- 知识库中文档数量
    embedding_model VARCHAR(100) DEFAULT 'text-embedding-v3', -- 嵌入模型名称
    collection_name VARCHAR(200),                      -- ChromaDB 集合名称
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
COMMENT ON TABLE knowledge_bases IS '知识库表 - 存储企业知识库信息';
COMMENT ON COLUMN knowledge_bases.id IS '知识库唯一标识，UUID 字符串格式';
COMMENT ON COLUMN knowledge_bases.name IS '知识库名称';
COMMENT ON COLUMN knowledge_bases.doc_count IS '知识库中文档数量';
COMMENT ON COLUMN knowledge_bases.embedding_model IS '使用的嵌入模型名称';
COMMENT ON COLUMN knowledge_bases.collection_name IS 'ChromaDB 集合名称';
COMMENT ON COLUMN knowledge_bases.created_at IS '知识库创建时间';

-- 7.1.1 企业档案表 - 结构化企业基础资料与本地专用敏感身份信息（永不入 ChromaDB/Embedding，敏感字段永不外发 LLM）
CREATE TABLE IF NOT EXISTS company_profiles (
    id VARCHAR(36) PRIMARY KEY,                        -- 企业档案唯一标识，UUID 字符串格式
    name VARCHAR(200) NOT NULL,                        -- 企业全称
    short_name VARCHAR(100) DEFAULT '',                -- 企业简称
    credit_code VARCHAR(64) DEFAULT '',                -- 统一社会信用代码
    registered_capital VARCHAR(100) DEFAULT '',        -- 注册资本
    established_date VARCHAR(50) DEFAULT '',           -- 成立日期
    company_type VARCHAR(100) DEFAULT '',              -- 企业类型（有限责任公司/股份有限公司等）
    registered_address VARCHAR(500) DEFAULT '',        -- 注册地址
    business_scope TEXT DEFAULT '',                    -- 经营范围
    phone VARCHAR(64) DEFAULT '',                      -- 企业联系电话
    email VARCHAR(120) DEFAULT '',                     -- 企业电子邮箱
    website VARCHAR(255) DEFAULT '',                   -- 企业官网
    postal_code VARCHAR(20) DEFAULT '',                -- 邮政编码
    bank_name VARCHAR(200) DEFAULT '',                 -- 开户银行名称
    bank_account VARCHAR(100) DEFAULT '',              -- 基本户银行账号（本地装配使用，不外发 LLM）
    legal_rep_name VARCHAR(100) DEFAULT '',            -- 法定代表人姓名
    legal_rep_title VARCHAR(100) DEFAULT '法定代表人', -- 法定代表人职务
    legal_rep_phone VARCHAR(64) DEFAULT '',            -- 法定代表人联系电话
    authorized_rep_name VARCHAR(100) DEFAULT '',       -- 常用授权代表姓名
    authorized_rep_title VARCHAR(100) DEFAULT '',      -- 常用授权代表职务
    authorized_rep_phone VARCHAR(64) DEFAULT '',       -- 常用授权代表联系电话
    extra_fields JSON DEFAULT '{}',                    -- 扩展自定义字段
    legal_rep_id_no VARCHAR(64) DEFAULT '',            -- [本地敏感] 法定代表人身份证号（永不入向量库/LLM）
    authorized_rep_id_no VARCHAR(64) DEFAULT '',       -- [本地敏感] 授权代表身份证号（永不入向量库/LLM）
    shareholders JSON DEFAULT '[]',                    -- [本地敏感] 股东名单及持股结构 JSON 数组
    is_default BOOLEAN DEFAULT FALSE,                  -- 是否为默认企业档案
    created_by VARCHAR(36),                            -- 创建人用户ID（不设硬外键，便于删除用户）
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
COMMENT ON TABLE company_profiles IS '企业档案表 - 存储结构化企业基础资料及本地敏感身份字段';
COMMENT ON COLUMN company_profiles.id IS '企业档案唯一标识，UUID 字符串格式';
COMMENT ON COLUMN company_profiles.name IS '企业全称';
COMMENT ON COLUMN company_profiles.credit_code IS '统一社会信用代码';
COMMENT ON COLUMN company_profiles.legal_rep_id_no IS '法定代表人身份证号（严格本地存储，不入向量库/LLM）';
COMMENT ON COLUMN company_profiles.authorized_rep_id_no IS '授权代表身份证号（严格本地存储，不入向量库/LLM）';
COMMENT ON COLUMN company_profiles.shareholders IS '股东名单及出资结构 JSON 列表（严格本地存储）';
COMMENT ON COLUMN company_profiles.is_default IS '是否为默认企业档案';
COMMENT ON COLUMN company_profiles.created_by IS '创建者用户ID（弱引用，无外键约束）';

-- 7.1.2 企业证照原件库表 - 存储营业执照/身份证/体系认证/资质证书等原件与渲染页面（永不入向量库）
CREATE TABLE IF NOT EXISTS company_assets (
    id VARCHAR(36) PRIMARY KEY,                        -- 证照记录唯一标识，UUID 字符串格式
    profile_id VARCHAR(36) NOT NULL REFERENCES company_profiles(id) ON DELETE CASCADE,
    slot_key VARCHAR(80) NOT NULL,                     -- 证照槽位标识（如 business_license/legal_rep_id_front/iso_9001）
    title VARCHAR(200) NOT NULL,                       -- 证照显示名称
    cert_no VARCHAR(120) DEFAULT '',                   -- 证书/证件编号
    issued_by VARCHAR(200) DEFAULT '',                 -- 发证机关/认证机构
    issue_date VARCHAR(32) DEFAULT '',                 -- 发证日期
    expires_at VARCHAR(32),                            -- 有效期截止日（YYYY-MM-DD 或空/长期）
    is_sensitive BOOLEAN DEFAULT FALSE,                -- 是否敏感证件（如身份证件）
    notes TEXT DEFAULT '',                             -- 备注说明
    original_filename VARCHAR(255) DEFAULT '',         -- 原始上传文件名
    mime_type VARCHAR(80) DEFAULT '',                  -- 原始文件 MIME 类型
    file_size INTEGER DEFAULT 0,                       -- 原始文件字节数
    original_file VARCHAR(500) DEFAULT '',             -- 原件相对路径（相对 company_assets_dir）
    page_images JSON DEFAULT '[]',                     -- 渲染页面 PNG 相对路径列表
    page_count INTEGER DEFAULT 1,                      -- 页面总数
    width INTEGER DEFAULT 0,                           -- 首页图片像素宽度
    height INTEGER DEFAULT 0,                          -- 首页图片像素高度
    sort_order INTEGER DEFAULT 0,                      -- 展示与贴图顺序
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
COMMENT ON TABLE company_assets IS '企业证照原件库表 - 存储本地原件与高清页面图元数据，导出时按占位符自动贴图';
COMMENT ON COLUMN company_assets.profile_id IS '所属企业档案ID（级联删除）';
COMMENT ON COLUMN company_assets.slot_key IS '标准或自定义证照槽位键';
COMMENT ON COLUMN company_assets.expires_at IS '有效期截止日（YYYY-MM-DD，空或长期表示永久有效）';
COMMENT ON COLUMN company_assets.is_sensitive IS '是否敏感个人证件原件';
COMMENT ON COLUMN company_assets.page_images IS '渲染后的各页 PNG 相对路径列表';

-- 7.2 监控任务表 - 招投标资讯监控
CREATE TABLE IF NOT EXISTS monitoring_tasks (
    id VARCHAR(36) PRIMARY KEY,
    user_id VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name VARCHAR(200) NOT NULL,                        -- 任务名称
    keywords TEXT NOT NULL,                            -- 监控关键词（逗号分隔）
    exclude_keywords TEXT DEFAULT '',                  -- 排除关键词
    must_contain_keywords TEXT DEFAULT '',             -- 必须包含关键词
    sites JSON DEFAULT '[]',                           -- 监控站点列表（源头ID或URL列表）
    biz_nets JSON DEFAULT '[]',                        -- 监控业务网列表（六张网ID列表）
    lookback_hours INTEGER DEFAULT 72,                 -- 采集回溯时间窗口（小时）
    max_pages INTEGER DEFAULT 2,                       -- 单栏目最大翻页数
    interval_minutes INTEGER DEFAULT 60,               -- 监控间隔（分钟）
    webhook_url VARCHAR(500) DEFAULT '',               -- 群机器人 Webhook 推送地址（飞书/钉钉/企微/通用）
    enabled BOOLEAN DEFAULT TRUE,                      -- 任务是否启用
    last_run_at TIMESTAMP,                             -- 上次执行时间
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
COMMENT ON TABLE monitoring_tasks IS '监控任务表 - 存储招投标资讯监控任务配置';
COMMENT ON COLUMN monitoring_tasks.id IS '监控任务唯一标识，UUID 字符串格式';
COMMENT ON COLUMN monitoring_tasks.user_id IS '创建任务的用户ID';
COMMENT ON COLUMN monitoring_tasks.name IS '任务名称';
COMMENT ON COLUMN monitoring_tasks.keywords IS '监控关键词（逗号分隔）';
COMMENT ON COLUMN monitoring_tasks.exclude_keywords IS '排除关键词（逗号分隔）';
COMMENT ON COLUMN monitoring_tasks.must_contain_keywords IS '必须包含的关键词（逗号分隔）';
COMMENT ON COLUMN monitoring_tasks.sites IS '监控站点列表（源头ID或URL列表）';
COMMENT ON COLUMN monitoring_tasks.biz_nets IS '监控业务网列表（六张网ID列表）';
COMMENT ON COLUMN monitoring_tasks.lookback_hours IS '采集回溯时间窗口（小时）';
COMMENT ON COLUMN monitoring_tasks.max_pages IS '单栏目最大翻页数';
COMMENT ON COLUMN monitoring_tasks.interval_minutes IS '监控间隔（分钟）';
COMMENT ON COLUMN monitoring_tasks.webhook_url IS '群机器人 Webhook 推送地址（飞书/钉钉/企微/通用）';
COMMENT ON COLUMN monitoring_tasks.enabled IS '任务是否启用';
COMMENT ON COLUMN monitoring_tasks.last_run_at IS '上次执行时间';
COMMENT ON COLUMN monitoring_tasks.created_at IS '任务创建时间';

-- 7.3 爬取结果表 - 资讯爬取结果
CREATE TABLE IF NOT EXISTS crawl_results (
    id VARCHAR(36) PRIMARY KEY,
    task_id VARCHAR(36) NOT NULL REFERENCES monitoring_tasks(id) ON DELETE CASCADE,
    content_id VARCHAR(64) DEFAULT '',                 -- 清洗后标题 MD5 跨平台去重指纹
    title VARCHAR(500) NOT NULL,                       -- 资讯标题
    url VARCHAR(1000) NOT NULL,                        -- 资讯链接地址
    source VARCHAR(500) DEFAULT '',                    -- 来源网站名称
    source_id VARCHAR(64) DEFAULT 'custom',            -- 内置采集源头ID（custom表示自定义或补录）
    biz_net VARCHAR(64) DEFAULT '',                    -- 所属业务网名称（六张网）
    industry VARCHAR(64) DEFAULT '',                   -- 所属行业
    notice_type VARCHAR(64) DEFAULT '招标公告',        -- 公告类型（招标公告/采购公告/中标公告等）
    area VARCHAR(64) DEFAULT '全国',                   -- 所属省市地区
    pub_date VARCHAR(50),                              -- 发布日期
    project_code VARCHAR(120),                         -- 项目/招标编号
    budget VARCHAR(200),                               -- 预算/控制价/最高限价
    budget_label VARCHAR(64),                          -- 预算命中级别标签
    tender_end_time VARCHAR(100),                      -- 投标/响应/开标截止时间
    purchaser VARCHAR(300),                            -- 采购人/招标人
    agency VARCHAR(300),                               -- 代理机构
    purchase_method VARCHAR(100),                      -- 采购/招标方式
    winning_bidder VARCHAR(300),                       -- 中标/成交人
    winning_amount VARCHAR(200),                       -- 中标/成交金额
    contacts JSON DEFAULT '[]',                        -- 结构化联系人列表
    file_urls JSON DEFAULT '[]',                       -- 公开附件下载链接列表
    extra_meta JSON DEFAULT '{}',                      -- 扩展结构化元数据
    content TEXT,                                      -- 资讯正文内容
    keyword_score FLOAT DEFAULT 0.0,                   -- 关键词匹配分数（0-1）
    relevance_score FLOAT DEFAULT 0.0,                 -- 语义相关分数（0-1）
    category VARCHAR(50) DEFAULT 'general',            -- 资讯分类：general(普通)/hot(热点)/business(商业)
    is_hot BOOLEAN DEFAULT FALSE,                      -- 是否为热门资讯
    hot_score FLOAT DEFAULT 0.0,                       -- 热度分数（keyword*0.4 + relevance*0.6）
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
COMMENT ON TABLE crawl_results IS '爬取结果表 - 存储资讯爬取结果与结构化招投标要素';
COMMENT ON COLUMN crawl_results.id IS '爬取结果唯一标识，UUID 字符串格式';
COMMENT ON COLUMN crawl_results.task_id IS '关联的监控任务ID';
COMMENT ON COLUMN crawl_results.content_id IS '清洗后标题 MD5 跨平台去重指纹';
COMMENT ON COLUMN crawl_results.title IS '资讯标题';
COMMENT ON COLUMN crawl_results.url IS '资讯链接地址';
COMMENT ON COLUMN crawl_results.source IS '来源网站名称';
COMMENT ON COLUMN crawl_results.source_id IS '内置采集源头ID';
COMMENT ON COLUMN crawl_results.biz_net IS '所属业务网名称（六张网）';
COMMENT ON COLUMN crawl_results.industry IS '所属行业';
COMMENT ON COLUMN crawl_results.notice_type IS '公告类型';
COMMENT ON COLUMN crawl_results.area IS '所属省市地区';
COMMENT ON COLUMN crawl_results.pub_date IS '发布日期';
COMMENT ON COLUMN crawl_results.project_code IS '项目/招标编号';
COMMENT ON COLUMN crawl_results.budget IS '预算/控制价/最高限价';
COMMENT ON COLUMN crawl_results.budget_label IS '预算命中级别标签';
COMMENT ON COLUMN crawl_results.tender_end_time IS '投标/响应/开标截止时间';
COMMENT ON COLUMN crawl_results.purchaser IS '采购人/招标人';
COMMENT ON COLUMN crawl_results.agency IS '代理机构';
COMMENT ON COLUMN crawl_results.purchase_method IS '采购/招标方式';
COMMENT ON COLUMN crawl_results.winning_bidder IS '中标/成交人';
COMMENT ON COLUMN crawl_results.winning_amount IS '中标/成交金额';
COMMENT ON COLUMN crawl_results.contacts IS '结构化联系人列表';
COMMENT ON COLUMN crawl_results.file_urls IS '公开附件下载链接列表';
COMMENT ON COLUMN crawl_results.extra_meta IS '扩展结构化元数据';
COMMENT ON COLUMN crawl_results.content IS '资讯正文内容';
COMMENT ON COLUMN crawl_results.keyword_score IS '关键词匹配分数（0-1）';
COMMENT ON COLUMN crawl_results.relevance_score IS '语义相关分数（0-1）';
COMMENT ON COLUMN crawl_results.category IS '资讯分类：general/hot/business';
COMMENT ON COLUMN crawl_results.is_hot IS '是否为热门资讯';
COMMENT ON COLUMN crawl_results.hot_score IS '热度分数（keyword*0.4 + relevance*0.6）';
COMMENT ON COLUMN crawl_results.created_at IS '爬取时间';

-- 7.4 全链路模型/向量/生图调用流水表（不设 users/projects 外键，保留历史账单与名称快照）
CREATE TABLE IF NOT EXISTS usage_logs (
    id VARCHAR(36) PRIMARY KEY,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    user_id VARCHAR(36),
    user_name VARCHAR(100) NOT NULL DEFAULT '',
    project_id VARCHAR(36),
    project_name VARCHAR(200) NOT NULL DEFAULT '',
    scene VARCHAR(40) NOT NULL DEFAULT 'other',
    action VARCHAR(80) NOT NULL DEFAULT '',
    source VARCHAR(16) NOT NULL DEFAULT 'api',
    task_id VARCHAR(36) NOT NULL DEFAULT '',
    capability VARCHAR(16) NOT NULL,
    provider_id VARCHAR(64) NOT NULL DEFAULT '',
    provider_name VARCHAR(120) NOT NULL DEFAULT '',
    model VARCHAR(200) NOT NULL DEFAULT '',
    protocol VARCHAR(40) NOT NULL DEFAULT '',
    prompt_tokens INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    total_tokens INTEGER NOT NULL DEFAULT 0,
    input_texts INTEGER NOT NULL DEFAULT 0,
    images_count INTEGER NOT NULL DEFAULT 0,
    image_size VARCHAR(32) NOT NULL DEFAULT '',
    latency_ms INTEGER NOT NULL DEFAULT 0,
    is_stream BOOLEAN NOT NULL DEFAULT FALSE,
    estimated BOOLEAN NOT NULL DEFAULT FALSE
);
COMMENT ON TABLE usage_logs IS '全链路模型/向量/生图调用流水表 - 保留离职/删除后的历史账单';

-- 7.5 模型参考单价表（按供应商 + 模型维度维护，供管理中心实时折算参考费用）
CREATE TABLE IF NOT EXISTS model_prices (
    id VARCHAR(36) PRIMARY KEY,
    provider_id VARCHAR(64) NOT NULL DEFAULT '',
    model VARCHAR(200) NOT NULL,
    input_price_per_mtok FLOAT,
    output_price_per_mtok FLOAT,
    image_price FLOAT,
    currency VARCHAR(8) NOT NULL DEFAULT 'CNY',
    updated_by VARCHAR(36),
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_model_prices_provider_model UNIQUE (provider_id, model)
);
COMMENT ON TABLE model_prices IS '模型参考单价表 - 维护每百万输入/输出 Token 及单张生图参考单价';

-- 7.6 安全与管理操作审计日志表（不设外键，保留操作者与目标快照）
CREATE TABLE IF NOT EXISTS audit_logs (
    id VARCHAR(36) PRIMARY KEY,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    actor_id VARCHAR(36),
    actor_name VARCHAR(100) NOT NULL DEFAULT '',
    actor_email VARCHAR(255) NOT NULL DEFAULT '',
    category VARCHAR(32) NOT NULL,
    action VARCHAR(64) NOT NULL,
    target_type VARCHAR(32) NOT NULL DEFAULT '',
    target_id VARCHAR(64) NOT NULL DEFAULT '',
    target_name VARCHAR(200) NOT NULL DEFAULT '',
    result VARCHAR(16) NOT NULL DEFAULT 'success',
    client_ip VARCHAR(64) NOT NULL DEFAULT '',
    user_agent VARCHAR(255) NOT NULL DEFAULT '',
    detail JSON DEFAULT '{}'
);
COMMENT ON TABLE audit_logs IS '安全与管理操作审计日志表 - 记录认证、权限、项目、配额、配置等关键操作';

-- ============================================================
-- 八、索引
-- ============================================================

-- 项目表索引
CREATE INDEX IF NOT EXISTS idx_projects_user ON projects(user_id);
CREATE INDEX IF NOT EXISTS idx_projects_status ON projects(status);

-- 文档表索引
CREATE INDEX IF NOT EXISTS idx_documents_project ON documents(project_id);

-- 章节表索引
CREATE INDEX IF NOT EXISTS idx_chapters_project ON chapters(project_id);
CREATE INDEX IF NOT EXISTS idx_chapters_outline ON chapters(outline_id);

-- 检查报告索引
CREATE INDEX IF NOT EXISTS idx_check_reports_project ON check_reports(project_id);
CREATE INDEX IF NOT EXISTS idx_check_reports_type ON check_reports(type);

-- 通知索引
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id);

-- RBAC 索引
CREATE INDEX IF NOT EXISTS idx_rbac_user_roles_user ON rbac_user_roles(user_id);
CREATE INDEX IF NOT EXISTS idx_rbac_user_roles_role ON rbac_user_roles(role_id);
CREATE INDEX IF NOT EXISTS idx_rbac_role_permissions_role ON rbac_role_permissions(role_id);
CREATE INDEX IF NOT EXISTS idx_rbac_role_permissions_perm ON rbac_role_permissions(permission_id);

-- 身份与会话索引
CREATE INDEX IF NOT EXISTS idx_user_identities_user ON user_identities(user_id);
CREATE INDEX IF NOT EXISTS ix_user_identities_provider_union_id ON user_identities(provider, external_union_id);
CREATE INDEX IF NOT EXISTS idx_user_sessions_user ON user_sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_user_sessions_expires ON user_sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_oauth_states_status ON oauth_states(status);
CREATE INDEX IF NOT EXISTS idx_oauth_states_ticket_hash ON oauth_states(ticket_hash);
CREATE INDEX IF NOT EXISTS idx_oauth_states_expires ON oauth_states(expires_at);

-- 监控任务索引
CREATE INDEX IF NOT EXISTS idx_monitoring_tasks_user ON monitoring_tasks(user_id);

-- 爬取结果索引
CREATE INDEX IF NOT EXISTS idx_crawl_results_task ON crawl_results(task_id);
CREATE INDEX IF NOT EXISTS idx_crawl_results_content_id ON crawl_results(content_id);
CREATE INDEX IF NOT EXISTS idx_crawl_results_source_id ON crawl_results(source_id);
CREATE INDEX IF NOT EXISTS idx_crawl_results_biz_net ON crawl_results(biz_net);
CREATE INDEX IF NOT EXISTS idx_crawl_results_notice_type ON crawl_results(notice_type);
CREATE INDEX IF NOT EXISTS idx_crawl_results_area ON crawl_results(area);
CREATE INDEX IF NOT EXISTS idx_crawl_results_category ON crawl_results(category);
CREATE INDEX IF NOT EXISTS idx_crawl_results_hot ON crawl_results(is_hot) WHERE is_hot = TRUE;

-- 企业档案与证照索引
CREATE INDEX IF NOT EXISTS idx_company_profiles_default ON company_profiles(is_default);
CREATE INDEX IF NOT EXISTS idx_company_profiles_created_by ON company_profiles(created_by);
CREATE INDEX IF NOT EXISTS idx_company_assets_profile ON company_assets(profile_id);
CREATE INDEX IF NOT EXISTS idx_company_assets_slot ON company_assets(slot_key);
CREATE INDEX IF NOT EXISTS idx_company_assets_expires ON company_assets(expires_at);

-- 用量流水与审计日志索引（与 services/models.py 保持一致）
CREATE INDEX IF NOT EXISTS ix_usage_logs_created_at ON usage_logs(created_at);
CREATE INDEX IF NOT EXISTS ix_usage_logs_user_created ON usage_logs(user_id, created_at);
CREATE INDEX IF NOT EXISTS ix_usage_logs_project_created ON usage_logs(project_id, created_at);
CREATE INDEX IF NOT EXISTS ix_usage_logs_scene_created ON usage_logs(scene, created_at);
CREATE INDEX IF NOT EXISTS ix_usage_logs_cap_created ON usage_logs(capability, created_at);
CREATE INDEX IF NOT EXISTS ix_usage_logs_provider_model ON usage_logs(provider_id, model);

CREATE INDEX IF NOT EXISTS ix_audit_logs_created_at ON audit_logs(created_at);
CREATE INDEX IF NOT EXISTS ix_audit_logs_category_created ON audit_logs(category, created_at);
CREATE INDEX IF NOT EXISTS ix_audit_logs_actor_created ON audit_logs(actor_id, created_at);
CREATE INDEX IF NOT EXISTS ix_audit_logs_target ON audit_logs(target_type, target_id);
CREATE INDEX IF NOT EXISTS ix_audit_logs_action_created ON audit_logs(action, created_at);

-- ============================================================
-- 九、初始数据 - 角色
-- ============================================================

INSERT INTO rbac_roles (id, name, display_name, description, is_system) VALUES
    ('00000000-0000-0000-0000-role00001', 'admin', '管理员', '系统管理员，拥有所有系统权限', TRUE),
    ('00000000-0000-0000-0000-role00002', 'project_manager', '项目经理', '管理项目和团队成员，可分配任务', FALSE),
    ('00000000-0000-0000-0000-role00003', 'writer', '撰写员', '编写和编辑投标文件内容', FALSE),
    ('00000000-0000-0000-0000-role00004', 'reviewer', '审核员', '审核投标文件内容和检查报告', FALSE)
ON CONFLICT (name) DO NOTHING;

-- ============================================================
-- 十、初始数据 - 权限 (与 rbac.py DEFAULT_PERMISSIONS 对齐)
-- ============================================================

INSERT INTO rbac_permissions (id, code, name, category, description) VALUES
    -- 项目管理权限
    ('00000000-0000-0000-0000-perm00001', 'project.create', '创建项目', 'project', '创建新的投标项目'),
    ('00000000-0000-0000-0000-perm00002', 'project.read', '查看项目', 'project', '查看项目详情信息'),
    ('00000000-0000-0000-0000-perm00003', 'project.update', '更新项目', 'project', '修改项目基本信息'),
    ('00000000-0000-0000-0000-perm00004', 'project.delete', '删除项目', 'project', '删除投标项目'),
    -- 招标解读权限
    ('00000000-0000-0000-0000-perm00005', 'interpret.upload', '上传招标文件', 'interpret', '上传招标文件进行智能解读'),
    ('00000000-0000-0000-0000-perm00006', 'interpret.parse', '解析招标文件', 'interpret', '执行智能解读分析'),
    ('00000000-0000-0000-0000-perm00007', 'interpret.view', '查看解读结果', 'interpret', '查看解读结果和评分矩阵'),
    -- 投标生成权限
    ('00000000-0000-0000-0000-perm00008', 'generate.outline', '生成大纲', 'generate', '根据解读结果生成投标大纲'),
    ('00000000-0000-0000-0000-perm00009', 'generate.content', '生成正文', 'generate', '根据大纲生成章节内容'),
    ('00000000-0000-0000-0000-perm00010', 'generate.review', '审核内容', 'generate', '审核生成的内容'),
    -- 投标检查权限
    ('00000000-0000-0000-0000-perm00011', 'check.run', '执行检查', 'check', '执行各项投标检查'),
    ('00000000-0000-0000-0000-perm00012', 'check.export', '导出检查结果', 'check', '导出检查报告'),
    ('00000000-0000-0000-0000-perm00013', 'check.report', '生成检查报告', 'check', '生成综合检查报告'),
    -- 文档格式化权限
    ('00000000-0000-0000-0000-perm00014', 'format.run', '执行格式化', 'format', '应用文档格式化'),
    ('00000000-0000-0000-0000-perm00015', 'format.template', '管理模板', 'format', '管理格式化模板'),
    ('00000000-0000-0000-0000-perm00016', 'format.config', '配置格式化', 'format', '配置格式化参数'),
    -- 资讯中心权限
    ('00000000-0000-0000-0000-perm00017', 'news.monitor', '监控资讯', 'news', '创建资讯监控任务'),
    ('00000000-0000-0000-0000-perm00018', 'news.view', '查看资讯', 'news', '查看招投标资讯'),
    ('00000000-0000-0000-0000-perm00019', 'news.manage', '管理资讯', 'news', '管理资讯监控任务'),
    -- 知识库权限
    ('00000000-0000-0000-0000-perm00020', 'knowledge.create', '创建知识库', 'knowledge', '创建企业知识库'),
    ('00000000-0000-0000-0000-perm00021', 'knowledge.upload', '上传知识文档', 'knowledge', '上传知识文档'),
    ('00000000-0000-0000-0000-perm00022', 'knowledge.search', '搜索知识库', 'knowledge', '搜索知识库内容'),
    ('00000000-0000-0000-0000-perm00023', 'knowledge.delete', '删除知识库', 'knowledge', '删除知识库'),
    -- 企业档案与证照权限
    ('00000000-0000-0000-0000-perm00028', 'company.read', '查看企业档案与证照', 'company', '查看企业档案、证照原件列表与占位符'),
    ('00000000-0000-0000-0000-perm00029', 'company.write', '维护企业档案与证照', 'company', '新建/修改/删除企业档案及上传证照原件'),
    ('00000000-0000-0000-0000-perm00030', 'company.sensitive', '查看与维护敏感身份信息', 'company', '查看及维护法人/授权代表/股东身份证号及敏感证照原件'),
    -- 系统设置权限
    ('00000000-0000-0000-0000-perm00024', 'settings.view', '查看设置', 'settings', '查看系统设置'),
    ('00000000-0000-0000-0000-perm00025', 'settings.llm', '配置LLM', 'settings', '配置大语言模型参数'),
    ('00000000-0000-0000-0000-perm00026', 'settings.agent', '配置Agent', 'settings', '配置Agent工作流'),
    ('00000000-0000-0000-0000-perm00027', 'settings.rbac', '管理权限', 'settings', '管理角色和权限'),
    -- 管理中心权限（v2 精简为 7 项核心治理权限）
    ('00000000-0000-0000-0000-perm00031', 'admin.console.view', '进入管理中心与数据总览', 'admin', '访问管理中心与全平台数据总览'),
    ('00000000-0000-0000-0000-perm00032', 'admin.projects.read', '跨用户项目只读审阅', 'admin', '查看与审阅所有成员的投标项目'),
    ('00000000-0000-0000-0000-perm00033', 'admin.projects.manage', '跨用户项目治理', 'admin', '编辑、变更负责人、归档、恢复与安全删除他人项目'),
    ('00000000-0000-0000-0000-perm00034', 'admin.usage.read', '全平台 Token 用量与账单', 'admin', '查看全平台 Token、模型与生图用量账单与明细'),
    ('00000000-0000-0000-0000-perm00036', 'admin.members.read', '团队成员效能画像', 'admin', '查看团队成员产出统计与用量画像'),
    ('00000000-0000-0000-0000-perm00037', 'admin.sessions.manage', '在线会话查看与强制下线', 'admin', '查看成员在线会话并执行强制下线'),
    ('00000000-0000-0000-0000-perm00040', 'admin.audit.read', '安全操作审计日志', 'admin', '检索与查看系统安全与管理操作审计日志')
ON CONFLICT (code) DO NOTHING;

-- ============================================================
-- 十一、初始数据 - 角色权限分配 (与 rbac.py DEFAULT_ROLES 对齐)
-- ============================================================

-- 管理员: 拥有所有权限
INSERT INTO rbac_role_permissions (id, role_id, permission_id)
SELECT md5('rp:' || r.name || ':' || p.code)::uuid::varchar(36), r.id, p.id
FROM rbac_roles r, rbac_permissions p
WHERE r.name = 'admin'
  AND NOT EXISTS (
      SELECT 1 FROM rbac_role_permissions rp
      WHERE rp.role_id = r.id AND rp.permission_id = p.id
  )
ON CONFLICT (id) DO NOTHING;

-- 项目经理: 除高阶系统/管理中心写与账单审计权限外所有权限（默认含 3 个管理中心只读码）
INSERT INTO rbac_role_permissions (id, role_id, permission_id)
SELECT md5('rp:' || r.name || ':' || p.code)::uuid::varchar(36), r.id, p.id
FROM rbac_roles r, rbac_permissions p
WHERE r.name = 'project_manager'
  AND p.code NOT IN (
      'settings.rbac', 'settings.agent',
      'admin.projects.manage', 'admin.usage.read',
      'admin.sessions.manage', 'admin.audit.read'
  )
  AND NOT EXISTS (
      SELECT 1 FROM rbac_role_permissions rp
      WHERE rp.role_id = r.id AND rp.permission_id = p.id
  )
ON CONFLICT (id) DO NOTHING;

-- 撰写员: 项目读写 + 解读 + 生成 + 检查执行/导出 + 格式化执行 + 知识搜索 + 企业档案查看
INSERT INTO rbac_role_permissions (id, role_id, permission_id)
SELECT md5('rp:' || r.name || ':' || p.code)::uuid::varchar(36), r.id, p.id
FROM rbac_roles r, rbac_permissions p
WHERE r.name = 'writer'
  AND p.code IN (
      'project.create', 'project.read', 'project.update',
      'interpret.upload', 'interpret.parse', 'interpret.view',
      'generate.outline', 'generate.content', 'generate.review',
      'check.run', 'check.export',
      'format.run',
      'knowledge.search',
      'company.read'
  )
  AND NOT EXISTS (
      SELECT 1 FROM rbac_role_permissions rp
      WHERE rp.role_id = r.id AND rp.permission_id = p.id
  )
ON CONFLICT (id) DO NOTHING;

-- 审核员: 项目查看 + 解读查看 + 内容审核 + 检查 + 格式化 + 企业档案查看
INSERT INTO rbac_role_permissions (id, role_id, permission_id)
SELECT md5('rp:' || r.name || ':' || p.code)::uuid::varchar(36), r.id, p.id
FROM rbac_roles r, rbac_permissions p
WHERE r.name = 'reviewer'
  AND p.code IN (
      'project.read',
      'interpret.view',
      'generate.review',
      'check.run', 'check.export', 'check.report',
      'format.run',
      'company.read'
  )
  AND NOT EXISTS (
      SELECT 1 FROM rbac_role_permissions rp
      WHERE rp.role_id = r.id AND rp.permission_id = p.id
  )
ON CONFLICT (id) DO NOTHING;

-- ============================================================
-- 十二、初始数据 - 默认管理员
-- 默认密码: admin123（PBKDF2-HMAC-SHA256，与 core/security.py 一致，生产环境请立即修改）
-- ============================================================

INSERT INTO users (id, email, name, role, password_hash)
VALUES (
    '00000000-0000-0000-0000-user00001',
    'admin@bidmaster.pro',
    '系统管理员',
    'admin',
    'pbkdf2$120000$42445ee2301a80a91af83e4ce91d72cd$2441ec5c8fc410d98bb6ce647fcbe11ddd2bb90361465c5110a6569e5a08dda0'
)
ON CONFLICT (email) DO NOTHING;

-- 绑定管理员角色
INSERT INTO rbac_user_roles (id, user_id, role_id)
SELECT md5('ur:' || u.email || ':' || r.name)::uuid::varchar(36), u.id, r.id
FROM users u, rbac_roles r
WHERE u.email = 'admin@bidmaster.pro'
  AND r.name = 'admin'
  AND NOT EXISTS (
      SELECT 1 FROM rbac_user_roles ur
      WHERE ur.user_id = u.id AND ur.role_id = r.id
  )
ON CONFLICT (id) DO NOTHING;

-- ============================================================
-- 十三、初始数据 - 默认 Agent 配置 (与 services/llm_factory.py DEFAULT_AGENT_SPECS 对齐)
-- ============================================================

INSERT INTO agent_configs (id, name, workflow_dsl, skills, config, enabled) VALUES
    ('00000000-0000-0000-agent-0001', 'interpret', '{}', '[]',
     '{"display_name": "招标解读Agent", "description": "解读招标文件，提取关键信息、评分标准、资质要求", "provider_id": "", "model": "", "temperature": 0.3, "max_tokens": 8192}', TRUE),
    ('00000000-0000-0000-agent-0002', 'outline', '{}', '[]',
     '{"display_name": "大纲生成Agent", "description": "根据解读结果生成投标大纲，对齐评分项", "provider_id": "", "model": "", "temperature": 0.2, "max_tokens": 8192}', TRUE),
    ('00000000-0000-0000-agent-0003', 'content', '{}', '[]',
     '{"display_name": "内容生成Agent", "description": "根据大纲逐章节生成标书内容", "provider_id": "", "model": "", "temperature": 0.7, "max_tokens": 8192}', TRUE),
    ('00000000-0000-0000-agent-0004', 'check', '{}', '[]',
     '{"display_name": "质量检查Agent", "description": "对生成内容进行合规性、一致性、完整性检查", "provider_id": "", "model": "", "temperature": 0.2, "max_tokens": 8192}', TRUE),
    ('00000000-0000-0000-agent-0005', 'format', '{}', '[]',
     '{"display_name": "格式排版Agent", "description": "对文档进行格式排版和美化", "provider_id": "", "model": "", "temperature": 0.1, "max_tokens": 4096}', TRUE),
    ('00000000-0000-0000-agent-0006', 'final_check', '{}', '[]',
     '{"display_name": "终审Agent", "description": "最终全面检查，确保无遗漏", "provider_id": "", "model": "", "temperature": 0.1, "max_tokens": 8192}', TRUE),
    ('00000000-0000-0000-agent-0007', 'export', '{}', '[]',
     '{"display_name": "导出Agent", "description": "导出最终投标文件", "provider_id": "", "model": "", "temperature": 0.0, "max_tokens": 4096}', TRUE)
ON CONFLICT (name) DO NOTHING;

-- ============================================================
-- 十四、初始数据 - 内置模型供应商与默认能力绑定 (与 services/model_hub.py 对齐)
-- ============================================================

INSERT INTO model_providers (id, name, api_base, api_key, llm_protocol, image_protocol, capabilities, models, is_builtin, enabled, sort_order, extra) VALUES
    ('siliconflow', '硅基流动', 'https://api.siliconflow.cn/v1', '', 'openai', 'siliconflow_image',
     '["llm", "embedding", "image"]', '{"llm": [], "embedding": [], "image": []}', TRUE, TRUE, 10,
     '{"description": "硅基流动一站式模型平台，配置一次 Key 即可同时用于对话、向量化与 AI 配图"}'),
    ('deepseek', 'DeepSeek', 'https://api.deepseek.com', '', 'openai', '',
     '["llm"]', '{"llm": [], "embedding": [], "image": []}', TRUE, TRUE, 20,
     '{"description": "DeepSeek 官方推理与对话大模型"}'),
    ('dashscope', '阿里百炼', 'https://dashscope.aliyuncs.com/compatible-mode/v1', '', 'openai', 'dashscope_image',
     '["llm", "embedding", "image"]', '{"llm": [], "embedding": [], "image": []}', TRUE, TRUE, 30,
     '{"description": "阿里云百炼平台（通义千问、文本向量与通义万相生图）"}'),
    ('volcengine', '火山方舟', 'https://ark.cn-beijing.volces.com/api/v3', '', 'openai', 'volcengine_ark',
     '["llm", "embedding", "image"]', '{"llm": [], "embedding": [], "image": []}', TRUE, TRUE, 40,
     '{"description": "字节火山方舟平台（豆包大模型、向量与视觉生成）"}'),
    ('openai', 'OpenAI', 'https://api.openai.com/v1', '', 'openai_responses', 'openai_image',
     '["llm", "embedding", "image"]', '{"llm": [], "embedding": [], "image": []}', TRUE, TRUE, 50,
     '{"description": "OpenAI 官方接口（Responses / Embedding / GPT Image）"}')
ON CONFLICT (id) DO NOTHING;

INSERT INTO model_bindings (capability, provider_id, model, config) VALUES
    ('llm', '', '', '{}'),
    ('embedding', '', '', '{"protocol": "openai"}'),
    ('image', '', '', '{"default_size": "landscape_16_9", "remove_watermark": true}')
ON CONFLICT (capability) DO NOTHING;

-- 完成
SELECT 'BidMaster Pro database initialized successfully!' AS message;
