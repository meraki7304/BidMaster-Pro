# BidMaster Pro - 全流程智能招投标平台

<div align="center">

![Version](https://img.shields.io/badge/version-0.1.0-blue.svg)
![Python](https://img.shields.io/badge/python-3.12+-green.svg)
![License](https://img.shields.io/badge/license-MIT-orange.svg)

**AI 智能招投标助手 · 标书生成 · 投标生成 · 投标检查 · 文档排版 全流程自动化**

[功能特性](#功能特性) • [界面预览](#界面预览) • [技术架构](#技术架构) • [快速开始](#快速开始) • [项目结构](#项目结构) • [API文档](#api文档)

</div>

> 🚀 **全流程智能招投标 Agent**：4 阶段流水线（**招标解读 / 投标生成 / 投标检查 / 文档排版**），多 Agent 协同 + 可编排工作流，**21 项专业合规检查规则**、**多 LLM 供应商灵活切换**（DeepSeek / 硅基流动 / OpenAI / 通义等），轻量级 Skill 引擎 + 可插拔能力，RAG 知识库（支持**语义重排**与公司画像过滤），商机监控 + 今日热点聚合，桌面客户端 / 服务端 / Docker 一键部署。喜欢给个 ⭐ Star！

---

## 📋 项目简介

BidMaster Pro 是基于 AI Agent 架构的全流程智能招投标平台。通过 LLM（大语言模型）、RAG（检索增强生成）和 Skill Engine（技能引擎）三大核心引擎，实现从**招标文件解读**、**投标书自动生成**、**合规性检查**到**文档排版输出**的完整工作流自动化。

- **智能标书生成**: 自动理解招标文件，一键生成高质量投标书
- **投标流程自动化**: 大纲生成、内容填充、格式排版一键完成
- **21 项合规检查**: 保证金 / 签字盖章 / 有效期 / 一致性 / 重复率 / 价格合理性等全方位审核
- **多 LLM 灵活切换**: DeepSeek / 硅基流动 / OpenAI / 通义千问 / Ollama 本地模型，可热切换
- **RAG 知识库**: 企业资料 / 历史标书向量化存储 + 语义重排 + 公司画像过滤
- **商机监控**: 招投标公告自动抓取 + 今日热点聚合 + 关键词精准匹配
- **权限与安全**: 登录认证 + RBAC 角色权限，4 阶段业务路由统一鉴权，全新环境自动初始化默认管理员

---

## 📸 界面预览


| 页面 | 预览 |
| :--- | :---: |
| **工作台** | ![工作台](packages/desktop/images/工作台.png) |
| **招标解读** | ![招标解读](packages/desktop/images/招标解读.png) |
| **投标生成 - 结构模板** | ![投标生成-结构模板](packages/desktop/images/投标生成-结构模板.png) |
| **投标生成 - 正文生成** | ![投标生成-正文生成](packages/desktop/images/投标生成-正文生成.png) |
| **投标检查 - 项目模式** | ![投标检查-项目](packages/desktop/images/投标检查-项目.png) |
| **投标检查 - 上传文件模式** | ![投标检查-上传](packages/desktop/images/投标检查-上传.png) |
| **文档输出** | ![文档排版](packages/desktop/images/文档排版.png) |
| **文档输出（无正文）** | ![文档排版-无](packages/desktop/images/文档排版-无.png) |
| **咨询中心** | ![咨询中心](packages/desktop/images/咨询中心.png) |

---

## ✨ 功能特性

### 🎯 核心工作流

#### 1. 招标解读 (Interpret)
- **智能文档解析**: 支持 PDF/DOCX/TXT 等多格式招标文件解析
- **关键信息提取**: 自动识别评分标准、资质要求、技术参数等核心要素
- **风险预警**: 多维度风险评估，标记潜在废标风险点
- **评分矩阵**: 自动生成评分细则对照表

#### 2. 投标生成 (Generate)
- **大纲生成**: 基于招标文件智能生成投标文件大纲
- **内容创作**: AI 辅助撰写各章节内容，支持扩写和优化
- **知识检索**: RAG 引擎提供企业知识库和历史案例参考
- **AI 配图**: 智能生成配套图表和示意图

#### 3. 投标检查 (Check)
- **合规性检查**: 检查是否符合招标文件强制性要求
- **资格审查**: 验证企业资质、业绩、人员等资格条件
- **一致性校验**: 确保前后文数据、金额、日期等信息一致
- **重复率检测**: 避免内容过度重复或抄袭
- **价格合理性**: 分析报价逻辑和竞争性
- **21 项专业检查**: 涵盖保证金、签字盖章、有效期等全方位审核

#### 4. 文档输出 (Format)
- **智能排版**: 自动调整格式、字体、段落样式
- **模板配置**: 支持自定义投标文件模板
- **多格式导出**: docx 一键导出（排版模板可选）；PDF 在打包导出（zip）内可选附带（需 LibreOffice/docx2pdf），`.doc` 暂不支持
- **格式检查 / 差异对比**: 与期望模板逐项对比，可自动修正
- **修订模式**: 支持多人协作审阅和批注

#### 5. 扫描件处理（现状）
- **明确报错引导**: 扫描件 / 图片版 PDF 解析不到文本时会明确提示，引导用户转换为文字版 PDF 或 Word 后重新上传（`.doc` / `.wps` 老格式同样给出另存为 `.docx` 的提示）
- **规划中**: MinerU OCR 集成（云端 SaaS / 自部署），用于扫描件结构化抽取，当前版本未实现

### 🚀 辅助功能

#### 咨询中心
- **AI 智能问答**: 基于知识库与招标文件，提供项目相关的政策、流程、规则问答
- **多轮对话**: 支持上下文记忆，可逐步细化问题
- **资料引用**: 回答中自动附带来源片段，便于追溯
- **角色化回复**: 根据当前用户的角色给出不同视角的建议

#### 资讯中心
- **商机监控**: 定时抓取招投标网站最新公告
- **关键词过滤**: 精准匹配关注的行业和地区
- **热度分析**: AI 评估项目价值和竞争程度

#### 知识库管理
- **向量检索**: 基于 ChromaDB 的语义搜索
- **文档管理**: 企业资料、历史标书、产品手册集中管理
- **智能问答**: 基于知识库的 Q&A 助手

#### 权限管理 (RBAC)
- **角色定义**: 管理员、项目经理、编写员、审核员
- **细粒度权限**: 菜单级和操作级权限控制
- **团队协作**: 多用户协同编辑和审核

---

## 🏗️ 技术架构

### 系统架构图

```
┌─────────────────────────────────────────────────────┐
│                  Desktop Client                      │
│         React + Electron + TypeScript                │
└──────────────────┬──────────────────────────────────┘
                   │ REST API
┌──────────────────▼──────────────────────────────────┐
│                 FastAPI Server                       │
│              (Python 3.12+)                          │
├─────────────────────────────────────────────────────┤
│  Router Layer                                        │
│  ├── Projects  ├── Interpret  ├── Generate          │
│  ├── Check     ├── Format     ├── Skills            │
│  ├── News      ├── Knowledge  ├── RBAC              │
│  └── AI-Image                                       │
├─────────────────────────────────────────────────────┤
│  Core Engines                                        │
│  ┌──────────────┐ ┌──────────────┐ ┌──────────────┐│
│  │ Agent Engine │ │ Skill Engine │ │  RAG Engine  ││
│  │  LangGraph   │ │  Plugin Sys  │ │  ChromaDB    ││
│  └──────────────┘ └──────────────┘ └──────────────┘│
│  ┌──────────────┐ ┌──────────────┐                  │
│  │  LLM Gateway │ │ Doc Engine   │                  │
│  │  LiteLLM     │ │ Multi-Parser │                  │
│  └──────────────┘ └──────────────┘                  │
├─────────────────────────────────────────────────────┤
│  Infrastructure                                      │
│  ├── PostgreSQL (AsyncPG)                           │
│  ├── Redis (Celery Broker)                          │
│  ├── MinIO (Object Storage)                         │
│  └── Celery Worker (Async Tasks)                    │
└─────────────────────────────────────────────────────┘
```

### 核心技术栈

#### 后端 (Backend)
| 技术 | 用途 | 版本 |
|------|------|------|
| **FastAPI** | Web 框架 | >=0.115 |
| **Python** | 编程语言 | >=3.12 |
| **SQLAlchemy** | ORM 框架 | >=2.0 |
| **PostgreSQL** | 关系数据库 | 16 |
| **AsyncPG** | 异步数据库驱动 | >=0.30 |
| **Redis** | 缓存/消息队列 | 7 |
| **Celery** | 异步任务队列 | >=5.3 |
| **MinIO** | 对象存储 | Latest |

#### AI & LLM
| 技术 | 用途 | 版本 |
|------|------|------|
| **LiteLLM** | LLM 统一接口 | >=1.0 |
| **LangGraph** | Agent 工作流编排 | >=0.2 |
| **LangChain-Core** | LLM 基础组件 | >=0.3 |
| **ChromaDB** | 向量数据库 | >=0.5 |
| **ONNX Runtime** | 文档分类模型 | >=1.17 |

#### 前端 (Frontend)
| 技术 | 用途 | 版本 |
|------|------|------|
| **React** | UI 框架 | ^19.0.0 |
| **Electron** | 桌面应用容器 | ^41.0.0 |
| **TypeScript** | 类型系统 | ^5.5.0 |
| **Vite** | 构建工具 | ^7.0.0 |
| **Zustand** | 状态管理 | ^5.0.0 |
| **React Router** | 路由管理 | ^7.0.0 |
| **TanStack Query** | 数据请求 | ^5.0.0 |
| **Radix UI** | 无头组件库 | ^1.1.0 |
| **TailwindCSS** | 样式框架 | ^4.0.0 |

#### 文档处理
| 技术 | 用途 | 版本 |
|------|------|------|
| **python-docx** | Word 文档处理 | >=1.1 |
| **pdfplumber** | PDF 文本提取 | >=0.11 |
| **PyMuPDF** | PDF 高级处理 | >=1.24 |
| **Mammoth** | DOCX 转 HTML | >=1.8 |
| **WeasyPrint** | HTML 转 PDF | >=61 |
| **BeautifulSoup4** | HTML 解析 | >=4.12 |

---

## 🚀 快速开始

BidMaster Pro 支持 **个人/单机桌面模式（SQLite，零外部依赖）** 与 **团队集中服务端部署（PostgreSQL + Docker 分层编排 + Electron 远程连接）** 两种部署架构，且可在 Electron 登录页随时切换连接模式：

| 对比维度 | 模式一：个人 / 单机桌面模式 | 模式二：团队集中服务端部署 |
| :--- | :--- | :--- |
| **适用场景** | 个人试用、单机离线办公、轻量快速评估 | 多人协作、权限隔离、团队共享知识库与项目 |
| **数据库** | SQLite（WAL 模式，自动建表，默认 `./data/bidmaster.db`） | PostgreSQL 16（AsyncPG，支持高并发读写） |
| **外部中间件** | **无需** PostgreSQL / Redis / MinIO / Docker | Docker Compose 分层按需启动（核心仅需 `postgres` + `api`） |
| **桌面端连接** | 默认本地单机模式（自动复用或拉起本地后端） | 登录页切换为远程服务器模式，或通过 `BMP_API_URL` 注入 |
| **安装包构建** | 一键全内置单机安装包（`build_standalone.bat` / `scripts/build_standalone.py`） | 轻量客户端壳（`electron:build`，不含 Python 运行时） |

### 环境要求

- **模式一（个人/单机）**：Python 3.12+；源码运行或打包桌面端另需 Node.js 18+（无需 Docker / PostgreSQL / Redis）
- **模式二（团队服务端）**：Docker & Docker Compose（推荐），或手动部署 PostgreSQL 16+（可选 Redis 7+ / MinIO）

---

### 模式一：个人 / 单机桌面模式（SQLite 免 Docker）

#### 1. 源码一键启动（开箱即用）

```bash
# 1. 克隆项目
git clone <repository-url>
cd BidMaster-Pro

# 2. 创建并激活虚拟环境，安装后端依赖
python -m venv venv
source venv/bin/activate   # Windows: venv\Scripts\activate
pip install -e .

# 3. 生成配置文件（默认已启用 BMP_DB_TYPE=sqlite，免装 PG/Docker）
cp .env.example .env
# 编辑 .env，填写 BMP_LLM_API_KEY（也可启动后在界面设置中配置）

# 4. 启动本地后端（自动创建 ./data 目录并初始化 SQLite 库与默认管理员）
python start.py
# Windows 也可直接双击 start.bat，或显式传参：start.bat --db sqlite --port 8000
```

另开终端启动桌面端（开发模式）：

```bash
cd packages/desktop
npm install
npm run electron:dev
```

> 桌面端默认处于 **本地单机模式**：若本机已有 `start.py` / Docker 后端运行，将自动复用而不重复拉起；若未运行，会自动启动本地 SQLite 后端子进程。

#### 2. 一键构建全内置单机桌面安装包（推荐）

如需打包给非技术用户双击安装、开箱即用的完整单机安装包（内置 PyInstaller 后端与 SQLite 驱动，安装向导支持自定义安装目录并自动创建桌面/开始菜单快捷方式），只需运行一条命令：

```bash
# Windows：直接双击根目录 build_standalone.bat，或在终端执行：
build_standalone.bat

# 跨平台 / 命令行直接调用总控脚本：
python scripts/build_standalone.py
```

常用可选参数（`build_standalone.bat` 与 `scripts/build_standalone.py` 均支持）：
- `--dry-run`：仅预览全流程 5 步命令与配置，不实际执行编译
- `--dir-only`：仅生成免安装绿色目录版（`packages/desktop/release/win-unpacked/`），速度更快且不受 Windows NSIS 2GB 封包上限限制
- `--skip-backend`：跳过后端编译，直接复用已有的 `packages/desktop/backend-dist/`
- `--skip-smoke-test`：跳过内置后端 SQLite 启动冒烟测试
- `--clean`：构建前清理历史缓存与产物
- `--no-pause`（仅 `build_standalone.bat`）：构建完成后不等待按键，适合 CI / 脚本调用

> 全流程自动完成：**环境与依赖自检补齐** → **多尺寸图标生成**（`packages/desktop/build/icon.ico` / `icon.png`） → **内置后端编译** → **临时隔离目录 SQLite 真实启动 `/api/health` 冒烟校验** → **前端编译与 Electron 安装包封包**，最终产物输出在 `packages/desktop/release/`。

如需手动分步构建，也可分别执行：

```bash
# 1. 在仓库根目录构建内置后端（产物输出至 packages/desktop/backend-dist/）
python scripts/build_backend.py

# 2. 打包全内置单机桌面安装包（或使用 electron:build:standalone:dir 生成免安装目录版）
cd packages/desktop
npm run build
npm run electron:build:standalone
```

> 打包态运行期数据（`data/bidmaster.db`、`.env`、`chroma_db/`、`projects/`）会自动保存在操作系统应用数据目录（Electron `userData`）下，避免写入只读安装目录。

---

### 模式二：团队集中服务端部署（PostgreSQL + Docker 分层部署 + Electron 远程连接）

#### 1. 服务端 Docker 分层部署（推荐）

`docker-compose.yml` 采用按需分层编排，且容器内已显式固定 `BMP_DB_TYPE=postgresql`（即使宿主机本地 `.env` 配了 `BMP_DB_TYPE=sqlite` 用于本地开发，也不会互相干扰）：

```bash
# 1. 克隆项目并准备环境变量
git clone <repository-url>
cd BidMaster-Pro
cp .env.example .env
# 编辑 .env，填写 BMP_LLM_API_KEY、BMP_ADMIN_PASSWORD 等配置

# 2. 按需选择启动档位：
# (A) 核心模式（默认，最低资源开销，仅启动 postgres + api）
docker compose up -d

# (B) 含商机监控 / 异步队列模式（追加启动 redis + celery-worker + celery-beat）
docker compose --profile monitor up -d

# (C) 全量模式（启动全部服务，追加对象存储 minio）
docker compose --profile full up -d
```

服务端口与地址：
- FastAPI 服务 / 文档：`http://<server>:8000` / `http://<server>:8000/docs`
- PostgreSQL：宿主 `15432` → 容器 `5432`
- Redis（`--profile monitor` / `full`）：宿主 `16379` → 容器 `6379`
- MinIO（`--profile storage` / `full`）：API `9000` / 控制台 `http://<server>:9001`

#### 2. 服务端源码运行（连接已有 PostgreSQL）

如需在宿主机直接以源码方式连接 PostgreSQL（例如连接 Docker 映射的 `15432` 端口或外部 PG 实例）：

```bash
# 编辑 .env 启用 PostgreSQL 配置（注释 BMP_DB_TYPE=sqlite，取消 PostgreSQL 段注释）：
#   BMP_DB_TYPE=postgresql
#   BMP_DATABASE_URL=postgresql+asyncpg://postgres:postgres@localhost:15432/bidmaster

# 启动后端（自动解析 BMP_DATABASE_URL 检查并创建数据库；Redis 未启动不阻塞核心 API）
python start.py --db postgresql

# （可选）需要商机定时监控/异步任务时另开终端启动 Celery：
celery -A services.celery_app worker --loglevel=info
celery -A services.celery_app beat --loglevel=info
```

#### 3. Electron 桌面端远程连接与轻量客户端打包

团队成员只需安装轻量桌面客户端，连接到集中服务端即可协作：

- **可视化切换（推荐）**：打开桌面端，在登录页点击 **「服务连接模式」**，切换为 **远程服务器模式**，输入服务端地址（如 `http://<server>:8000` 或 `http://<server>:8000/api`），点击 **测试连接** 确认健康状态与数据库类型后保存即可生效。
- **环境变量注入**：启动桌面端前设置 `BMP_API_URL=http://<server>:8000/api`（须含 `/api` 前缀），应用将自动以远程模式连接该地址。
- **构建轻量远程客户端安装包**（不内置后端，体积极小）：

```bash
cd packages/desktop
npm install
npm run electron:build
```

---

## ⚙️ 配置说明

### 核心环境变量

| 变量名 | 说明 | 默认值 |
|--------|------|--------|
| `BMP_DEBUG` | 调试模式 | `true` |
| `BMP_HOST` | 服务监听地址 | `0.0.0.0` |
| `BMP_PORT` | 服务端口 | `8000` |
| `BMP_DB_TYPE` | 数据库类型（`sqlite` / `postgresql` / `mysql`） | `.env.example` 默认 `sqlite`（Docker 固定 `postgresql`） |
| `BMP_SQLITE_PATH` | SQLite 数据库文件路径（`BMP_DB_TYPE=sqlite` 时生效） | `./data/bidmaster.db` |
| `BMP_DATABASE_URL` | PostgreSQL 连接串（`BMP_DB_TYPE=postgresql` 时生效） | `postgresql+asyncpg://postgres:postgres@localhost:5432/bidmaster` |
| `BMP_ENV_FILE` | 可选：自定义运行期 `.env` 文件路径（供单机打包态写入 `userData/.env`） | `.env` |
| `BMP_API_URL` | 可选：Electron 客户端连接的后端 API 地址（须含 `/api`） | `http://127.0.0.1:8000/api` |
| `BMP_REDIS_URL` | Redis 连接串（可选，仅监控/Celery 队列需要） | `redis://localhost:6379/0` |
| `BMP_CHROMA_DIR` | ChromaDB 存储路径 | `./chroma_db` |
| `BMP_PROJECTS_ROOT` | 项目文件存储根目录 | `./projects` |
| `BMP_LLM_DEFAULT_MODEL` | 默认 LLM 模型 | `deepseek/deepseek-chat` |
| `BMP_LLM_API_KEY` | LLM API Key | - |
| `BMP_LLM_API_BASE` | LLM API 地址 | `https://api.deepseek.com` |
| `BMP_LLM_FALLBACK_MODES` | 降级模型列表 | `ollama/qwen2.5` |
| `BMP_EMBEDDING_MODE` | 嵌入模式（固定 `api`，支持云端 OpenAI 兼容 API 与本机 Ollama） | `api` |
| `BMP_EMBEDDING_MODEL` | 嵌入模型 | `text-embedding-v3` |

### 本地 Ollama 降级

主模型连续失败时自动降级到本地 Ollama（默认模型 `ollama/qwen2.5`），降级时会同步切换到 Ollama 端点：

| 变量 | 说明 | 默认值 |
|------|------|--------|
| `BMP_LLM_FALLBACK_MODES` | 降级模型列表（逗号分隔） | `ollama/qwen2.5` |
| `BMP_OLLAMA_BASE_URL` | 本地 Ollama 服务地址 | `http://localhost:11434/v1` |
| `BMP_ADMIN_PASSWORD` | 首次启动自动创建的管理员密码（账号 `admin@bidmaster.pro`） | `admin123` |

> MinerU OCR 集成（`BMP_MINERU_*` 配置）为规划功能，当前版本未实现。

### LLM 提供商支持

通过 LiteLLM 支持多种 LLM 提供商，可在平台设置中灵活切换：

- **DeepSeek**: `deepseek/deepseek-chat`
- **硅基流动**: `siliconflow/*`
- **OpenAI**: `gpt-4`, `gpt-3.5-turbo`
- **阿里云通义千问**: `qwen-max`, `qwen-plus`
- **Ollama (本地)**: `ollama/qwen2.5`, `ollama/llama3`

---

## 🔧 核心概念

### Skill (技能)

Skill 是核心扩展机制，每个 Skill 代表一个独立的业务能力单元：

```python
from core.skill_engine.base import Skill, SkillContext, SkillResult

class MyCustomSkill(Skill):
    name = "my_custom_skill"
    description = "我的自定义技能"
    category = "generate"
    version = "1.0.0"

    async def execute(self, ctx: SkillContext) -> SkillResult:
        param1 = ctx.parameters.get("param1")
        response = await ctx.llm.chat(messages=[...])
        return SkillResult(success=True, data={"result": response}, tokens_consumed=100)
```

### Agent Pipeline (Agent 流水线)

使用 LangGraph 编排多个 Skill 的执行流程：

```python
pipeline_dsl = {
    "entry": "parse_tender",
    "nodes": [
        {"id": "parse_tender", "skill": "tender_parser", "require_gate": True},
        {"id": "extract_requirements", "skill": "requirement_extractor"},
        {"id": "generate_outline", "skill": "outline_generator"},
    ],
    "edges": [
        {"from": "parse_tender", "to": "extract_requirements"},
        {"from": "extract_requirements", "to": "generate_outline"},
    ]
}
```

### Gate Keeper (闸门控制器)

确保工作流按顺序执行，前一阶段未完成则不能进入下一阶段：

```python
gate_keeper.mark_passed(project_id, "interpret")
if not gate_keeper.is_passed(project_id, "interpret"):
    raise GateNotPassedException("请先完成招标解读")
```

---

## 📄 许可证

本项目采用 MIT 许可证 - 详见 [LICENSE](LICENSE) 文件

---

<div align="center">

**Made with ❤️ by BidMaster Team**

🚀 全流程智能招投标 Agent · 4 阶段流水线 · 21 项合规检查 · 多 LLM 切换 · Skill 引擎 · RAG 知识库 · 商机监控

⭐ 如果这个项目对你有帮助，**请给我们一个 Star！** ✨

</div>
