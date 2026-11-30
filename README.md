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
- **多 LLM 灵活切换**: DeepSeek / 硅基流动 / 阿里百炼 / 火山方舟 / OpenAI，可热切换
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
│        Web Browser / Electron Desktop Client         │
│         React + TypeScript (+ Electron)              │
└──────────────────┬──────────────────────────────────┘
                   │ REST API (/api)
┌──────────────────▼──────────────────────────────────┐
│                 FastAPI Server                       │
│     (Python 3.12+ · 同源托管 Web 端静态页面)         │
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
│  ┌──────────────┐ ┌──────────────┐ ┌──────────────┐│
│  │  LLM Gateway │ │ Doc Engine   │ │ News Monitor ││
│  │  LiteLLM     │ │ Multi-Parser │ │ In-Process   ││
│  └──────────────┘ └──────────────┘ └──────────────┘│
├─────────────────────────────────────────────────────┤
│  Storage                                             │
│  ├── SQLite (单机桌面版默认，零外部依赖)             │
│  └── PostgreSQL 16 (团队服务端 Docker 部署)          │
└─────────────────────────────────────────────────────┘
```

### 核心技术栈

#### 后端 (Backend)
| 技术 | 用途 | 版本 |
|------|------|------|
| **FastAPI** | Web / API 框架与 Web 端静态托管 | >=0.115 |
| **Python** | 编程语言 | >=3.12 |
| **SQLAlchemy** | ORM 框架 | >=2.0 |
| **SQLite / aiosqlite** | 单机版默认数据库 | >=0.20 |
| **PostgreSQL / AsyncPG** | 团队服务端数据库 | 16 / >=0.30 |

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

BidMaster Pro 提供 **个人单机桌面版** 与 **团队服务端 + Web 端（Docker 一键部署）** 两种形态：

| 对比维度 | 形态一：个人单机桌面版 | 形态二：团队服务端 + Web 端 |
| :--- | :--- | :--- |
| **适用场景** | 个人办公、单机离线使用、开箱即用 | 多人协作、RBAC 权限隔离、团队共享知识库与项目 |
| **使用入口** | 安装桌面客户端双击即用（免登录直进工作台） | 浏览器直接访问 `http://<server>:8000`（桌面版也可在「平台设置 → 服务连接」切过去） |
| **数据库** | SQLite（WAL 模式，自动建表，默认 `./data/bidmaster.db`） | PostgreSQL 16（AsyncPG，支持高并发读写） |
| **外部中间件** | **无**（零依赖） | 仅 `postgres` + `api` 两个 Docker 容器（内置定时巡检，无需 Redis / MinIO） |
| **构建方式** | `build_standalone.bat` / `scripts/build_standalone.py` | `docker compose up -d --build`（自动构建后端与 Web 端静态页面） |

### 环境要求

- **个人单机（源码运行/打包）**：Python 3.12+、Node.js 26+（无需 Docker / PostgreSQL）
- **团队服务端 + Web 端**：Docker & Docker Compose（推荐），或手动部署 PostgreSQL 16+

---

### 形态一：个人单机桌面版（SQLite 零依赖）

#### 1. 源码一键启动

```bash
# 1. 克隆项目
git clone <repository-url>
cd BidMaster-Pro

# 2. 创建并激活虚拟环境，安装后端依赖
python -m venv venv
source venv/bin/activate   # Windows: venv\Scripts\activate
pip install -e .

# 3. 启动开发全栈（默认同时启动本地 SQLite FastAPI + Vite + Electron）
python start.py
# Windows：可直接双击 start.bat
# macOS：  终端执行 ./start.sh，或在访达中直接双击 start.command（自动创建 venv 并安装依赖）
#          若下载压缩包后无执行权限，可先运行：chmod +x start.sh start.command
# 仅浏览器调试 Web 端：python start.py --web-only  （或 ./start.sh --web-only）
# 仅启动后端服务：      python start.py --backend-only（或 ./start.sh --backend-only）
```

> 个人单机版与源码开发模式均使用内置默认配置，**无需创建 `.env`**；桌面端默认处于 **本地单机模式**（免登录直进工作台），若本机已有后端运行会自动复用，未运行则自动拉起本地 SQLite 后端子进程。对话大模型、向量模型与 AI 配图均在启动后通过界面「平台设置 → 模型配置」统一管理并持久化到数据库。需要连接团队服务端时，可在「平台设置 → 服务连接」切换，切过去后会自动停掉本地后端。

#### 2. 一键构建单机桌面安装包（推荐）

双击安装包即可开箱使用（内置 PyInstaller 后端与 SQLite 驱动，支持安装向导与桌面/开始菜单快捷方式）：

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

# 2. 打包桌面安装包（或使用 electron:build:dir 生成免安装目录版）
cd packages/desktop
npm run build
npm run electron:build
```

> 打包态运行期数据（`data/bidmaster.db`、`chroma_db/`、`projects/`、`uploads/`、`exports/`、`checkpoints/`）通过 `BMP_DATA_DIR` 自动保存在操作系统应用数据目录（Electron `userData`）下，无需 `.env` 且避免写入只读安装目录。

---

### 形态二：团队服务端 + Web 端（Docker 一键部署）

#### 1. Docker 一体化部署（推荐）

`docker-compose.yml` 仅包含 **`postgres` + `api`** 两个核心服务，构建镜像时会自动编译 Web 端并由 FastAPI 同源托管；容器内固定 `BMP_DB_TYPE=postgresql`（自动开启团队账号登录与 RBAC 权限）：

```bash
# 1. 克隆项目并准备服务端环境变量（仅团队服务端部署需要）
git clone <repository-url>
cd BidMaster-Pro
cp .env.example .env
# 编辑 .env，配置生产环境 POSTGRES_PASSWORD、BMP_ADMIN_EMAIL 与 BMP_ADMIN_PASSWORD（保持 BMP_DEBUG=false）

# 2. 构建并启动服务端 + Web 端
docker compose up -d --build
```

部署完成后：
- **Web 端界面（团队成员直接浏览器打开）**：`http://<server>:8000`（首次登录后在「平台设置 → 模型配置」配置对话大模型、向量模型与 AI 配图，统一保存在 PostgreSQL 数据库中）
- **API 文档 / 健康检查**：`http://<server>:8000/docs` / `http://<server>:8000/api/health`
- **桌面端连接团队服务端**：打开单机桌面版，在「平台设置 → 服务连接」切到**远程团队服务器**，填入 `http://<server>:8000` 保存即可（本地 FastAPI 会自动停止，后续启动直接连远程服务端）。
- **PostgreSQL 映射端口**：宿主 `15432` → 容器 `5432`

#### 2. 服务端源码运行（连接已有 PostgreSQL）

```bash
# 1. （可选）构建 Web 端静态产物，使后端同时托管 Web 端
cd packages/desktop && npm install && npm run build && cd ../..

# 2. 复制 .env.example 为 .env，取消注释并配置 BMP_DB_TYPE=postgresql 与 BMP_DATABASE_URL 后启动纯后端服务：
python start.py --backend-only --db postgresql
```

---

## ⚙️ 配置说明

> **配置分层说明**：
> - **个人单机桌面版与本地源码开发（SQLite）**：全程使用内置默认配置，**无需创建 `.env`**。
> - **团队服务端部署（Docker Compose / 宿主机 PostgreSQL）**：仅服务端部署需要复制 `.env.example` 为 `.env` 并设置生产密钥与数据库连接。
> - **模型配置统一入库**：对话大模型（LLM）、知识库向量模型（Embedding）与 AI 配图模型均在启动后通过界面「平台设置 → 模型配置」统一管理并持久化在数据库中，不再通过环境变量配置。

### 服务端核心环境变量

| 变量名 | 说明 | 默认值 |
|--------|------|--------|
| `BMP_DEBUG` | 调试模式（生产环境务必设为 `false`） | 代码默认 `true`（`.env.example` / Docker 默认 `false`） |
| `POSTGRES_PASSWORD` | Docker Compose PostgreSQL 数据库密码（生产环境务必修改） | 无内置生产默认值（请在 `.env` 配置） |
| `BMP_ADMIN_EMAIL` | 团队服务端首次空库启动自动创建的初始管理员登录邮箱 | 无默认值（服务端模式必须在 `.env` 配置） |
| `BMP_ADMIN_PASSWORD` | 团队服务端首次空库启动自动创建的初始管理员登录密码 | 无默认值（服务端模式必须在 `.env` 配置） |
| `BMP_ADMIN_NAME` | 可选：团队服务端初始管理员显示名称 | `系统管理员` |
| `BMP_DB_TYPE` | 数据库类型（`sqlite` / `postgresql`） | `sqlite`（Docker 固定 `postgresql`） |
| `BMP_DATABASE_URL` | PostgreSQL 连接串（宿主机直接连接 PostgreSQL 时生效） | `postgresql+asyncpg://postgres:postgres@localhost:5432/bidmaster` |
| `BMP_DATA_DIR` | 可选：统一数据存储根目录（自动解析其下 `data/bidmaster.db`、`chroma_db`、`projects`、`uploads`、`exports`、`checkpoints`；桌面打包态自动指向 `userData`） | 仓库根目录 |
| `BMP_AUTH_ENABLED` | 可选：登录与 RBAC 鉴权开关（`auto` / `true` / `false`；`auto` 下 SQLite 免登录、PostgreSQL 强鉴权） | `auto` |
| `BMP_WEB_DIST_DIR` | 可选：服务端托管的 Web 端静态产物目录 | 自动探测 `web_dist` / `packages/desktop/dist` |
| `BMP_ENV_FILE` | 可选：服务端自定义 `.env` 文件路径 | `.env` |

> MinerU OCR 集成（`BMP_MINERU_*` 配置）为规划功能，当前版本未实现。

### LLM 提供商支持

支持多协议在线模型提供商，可在平台设置中统一管理与切换：

- **硅基流动**: OpenAI 兼容接口（对话 / 向量 / 配图）
- **DeepSeek**: `deepseek-chat`, `deepseek-reasoner`
- **阿里百炼**: 通义千问 / 文本向量 / 通义万相
- **火山方舟**: 豆包大模型 / 向量 / Ark 视觉生成
- **OpenAI**: OpenAI Responses / Embedding / GPT Image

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
