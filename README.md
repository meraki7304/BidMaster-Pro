# BidMaster Pro - 全流程智能招投标平台

<div align="center">

![Version](https://img.shields.io/badge/version-0.1.0-blue.svg)
![Python](https://img.shields.io/badge/python-3.12+-green.svg)
![License](https://img.shields.io/badge/license-AGPL--3.0-orange.svg)

**AI 智能招投标平台 · 3 步标书主流水线（招标解读 → 投标生成 → 标书导出）· 免建项合规审查与 Word 排版**

[3 步极速上手](#3-步极速上手) • [核心功能](#核心功能) • [技术架构](#技术架构) • [部署与启动](#部署与启动) • [配置说明](#配置说明) • [开发与扩展](#开发与扩展)

</div>

> 🚀 **开箱即用的智能招投标平台**：聚焦清晰的 **3 步标书主流水线（① 招标解读 → ② 投标生成 → ③ 标书导出）** 与 **2 个免建项独立工具（标书合规审查 / Word 排版）**，内置企业知识库（参考文档库 + 企业基础档案 + 资质证照库）、全团队共享资讯中心、双角色极简权限体系与全局悬浮 AI 助手。支持 **个人单机桌面版（SQLite 零依赖）** 与 **团队服务端 + Web 端（Docker 一键部署）** 两种形态。

---

## 📋 项目简介

BidMaster Pro 面向招投标一线团队与个人标书编制者，基于 LLM（大语言模型）、RAG（检索增强生成）与可编排 Skill 引擎，打通从发现商机到交付成稿的完整流程：

- **3 步标书主流水线**: ① 招标解读（支持上传一键解析与 AI 解读）→ ② 投标生成（按评分项编排目录与防编造撰写）→ ③ 标书导出（自动贴证照、加防盗水印、支持暗标脱敏与 Word/PDF 导出）
- **2 个免建项独立工具**: 已有线下标书可直接进入「标书合规审查」（21 项审查 + 废标自查）或「Word 排版」（一键美化 / 格式检查 / 双版本修订对比）
- **知识库**: 参考文档库（RAG 语义检索与重排）+ 企业基础档案（结构化占位符，敏感身份严格本地隔离）+ 资质证照库（高清原件自动贴图、有效期预警与投标防盗水印）
- **共享资讯中心**: 全团队共享标讯池与定时监控任务，全局自动去重 + AI 智能挑标 + 一键立项到个人名下
- **多模型灵活切换**: 支持硅基流动、DeepSeek、阿里百炼、火山方舟、OpenAI 及兼容协议供应商，界面热切换
- **双角色极简权限**: 团队服务端模式内置「管理员 + 普通成员」双角色，个人项目独立隔离（管理员可全局查看与治理），全新环境自动初始化默认管理员

---

## ⚡ 3 步极速上手

无需复杂配置，新用户按以下 3 步即可开始使用：

1. **启动平台**
   - **个人单机**：安装桌面端双击打开，或源码执行 `python start.py`（Windows 可双击 `start.bat`，macOS 可在终端执行 `./start.sh` 或 `python3 start.py`），免登录直接进入工作台。
   - **团队服务端**：配置 `.env` 后执行 `docker compose up -d --build`，浏览器打开 `http://<server>:8000` 并使用初始管理员账号登录。
2. **填 1 个对话模型 API Key 即可开写**
   - 进入 **「平台设置 → 模型配置」**，选择任意一家供应商（如 DeepSeek、硅基流动、阿里百炼、火山方舟、OpenAI）填入 API Key，并绑定为默认 **对话模型（LLM）** 即可立即开始招标解读与写标书。
   - 向量模型（Embedding，用于知识库参考文档检索）与 AI 配图模型（文生图，用于章节配图）均可按需后续补充。
3. **开始制作标书（或直接用独立工具）**
   - **从零做标书**：工作台点「新建项目」（或从「资讯中心」一键立项）→ **① 招标解读**（点击「上传并一键 AI 解读」）→ **② 投标生成**（按评分项建目录、写正文）→ **③ 标书导出**（套用模板导出 `.docx` / 投标包）。
   - **手头已有线下标书**：无需新建项目，直接点左侧 **「标书合规审查」** 查废标项，或点 **「Word 排版」** 做一键美化与修订对比。

---

## ✨ 核心功能

### 🎯 标书制作 3 步主流水线

工作台按产出自动解锁步骤（完成招标解读解锁投标生成，写完至少 1 章解锁标书导出），完结项目支持随时归档与恢复，多项目切换不打断后台任务。

#### ① 招标解读 (`/interpret`)
- **上传并一键 AI 解读**: 支持 PDF / DOCX / TXT 招标书及答疑补遗文件，一键串联上传、文本解析与全量 AI 解读（也支持多文件分步上传解析）
- **评分矩阵与红线核验**: 自动提取资质要求、评分细则表（支持单独「重新提取评分表」）、★/▲ 实质性条款与隐蔽废标风险点
- **补遗安全重跑**: 增补上传答疑/更正公告时可勾选「清空上次解读记录并重新分析」，避免沿用旧限价或旧权重
- **扫描件明确引导**: 纯图片扫描 PDF 或老旧 `.doc`/`.wps` 会给出明确转换提示（MinerU OCR 集成为后续规划功能，当前版本未内置）

#### ② 投标生成 (`/generate`)
- **按评分项编排目录**: 自动生成与评分标准一一对应的标书目录，支持拖拽调序、常用分册模板与漏项核对；重命名、调序、补章均保留已写正文
- **防编造写作模式**: 商务、资质、业绩、人员章节可选「严格仅用企业知识库」，缺失事实自动标注 `【待补：...】` 绝不虚构；重点技术章可通过「补充素材」填入型号、工期与承诺指标
- **企业占位符与原件贴图**: 正文支持 `{{company.*}}`、`{{legal_rep.id_no}}`、`{{shareholders.table}}` 精准占位符，以及 `[[证照:business_license]]`、`[[证照:legal_rep_id_card]]` 等原件贴图标签
- **AI 章节配图与批量续写**: 支持正文 `[插图位置]` 一键生图；批量生成遇模型限速中断时已写完章节自动保留，可在运行参数调整并发数后继续

#### ③ 标书导出 (`/export`)
- **交付级装帧组装**: 统一汇总章节进度与封面信息（支持「正本 / 副本」切换制作一正多副），内置 5 套专业模板（通用标准标书、政府采购标书、工程建设标书、信息化现代标书、技术标暗标）并支持复制自定义
- **本地回填与动态防盗水印**: 导出时在本地完成企业占位符替换与证照高清贴图，自动叠加斜向防盗水印（不修改原始证照文件）
- **过期证照拦截与暗标防泄密**: 导出前自动检查过期证照（已过期强制拦截）与 `【待补】` 残留；选择「技术标暗标」自动去封面/页眉/页码/文档元数据、剥离企业标识且 **0 张证照入文档**
- **多格式输出**: 一键导出 `.docx`（Word/WPS 打开后按 `Ctrl+A` → `F9` 更新目录页码）；支持导出 PDF 与完整投标包（PDF 转换需本机或容器内具备 LibreOffice / Microsoft Word）

---

### 🛠️ 2 个免建项独立快用工具

#### 标书合规审查 (`/check`)
- **双模式审查**: 支持「站内项目体检」（自动关联当前项目解读与正文）与「外部标书对比」（免建项目，直接上传本地标书；同时上传招标 + 投标文件即可核查废标红线与评分漏项）
- **21 项专业检查**: 覆盖合规性、废标条款、资格审查、保证金、签字盖章、有效期、前后一致性、重复率、报价逻辑、联合体与电子投标规范等维度
- **废标自查线下核销**: 针对公章、骑缝章、亲笔签字、封装密封、保证金基本户到账等实物要求提供逐条核销清单

#### Word 排版 (`/format`)
- **独立美化不改原件**: 免建项目处理任意未加密标准 `.docx`，输出独立新稿
- **一键排版与深度美化**: 按选定样式模板统一字体、字号、固定磅值行距、页边距与装订线；勾选「深度美化」自动清理手打序号导致的双重编号与多余空行
- **格式检查与双版本修订对比**: 逐项定位格式偏差；「双版本修订对比」支持左旧右新上传两份 `.docx`，自动生成带红蓝增删批注的修订对比稿

---

### 🚀 团队协作与辅助中心

#### 资讯中心（全团队共享，`/news`）
- **全员共享标讯池**: 招投标公告采集与定时监控任务全团队共享、全局自动去重，避免多人重复抓取
- **源头直采与 AI 挑标**: 支持 2～4 字核心短词直采、今日热点聚合、网页公告导入与基于企业主营画像的 AI 智能挑标打分
- **一键立项到个人**: 普通成员与管理员均可浏览、采集、新建/启停监控任务并一键立项到个人名下；删除过期或无效标讯与监控任务仅限管理员操作

#### 知识库（`/knowledge`）
- **参考文档库 (RAG)**: 基于 ChromaDB 的向量语义检索与重排，集中沉淀历史标书、产品白皮书与脱敏业绩/人员台账
- **企业基础档案与资质证照库**: 结构化字段占位符回填、高清证照原件本地存储与到期前 30 天预警；法人/授权代表身份证号、股东信息与敏感证件严格留存本地，**永不入向量库、不发往外部模型**
- **团队共享与只读保护**: 普通成员可随时只读检索与引用（敏感身份证界面脱敏显示 `****`，导出标书时服务端自动完成本地贴图）；知识库维护由管理员统一负责

#### 团队权限与管理中心（`/settings` & `/admin`）
团队服务端模式内置 **「管理员」** 与 **「普通成员」** 双角色极简体系，规则直观、开箱即用：
- **普通成员**: 各自独立创建、编写、审查、导出和归档个人标书项目（个人项目互相隔离，不可删除项目防误删）；共享全团队资讯中心并可一键立项到个人名下（不可删除标讯/任务）；只读检索与引用企业知识库及样式模板
- **管理员**: 工作台默认查看「我的项目」，可一键切换「全部项目」（清晰展示项目归属成员）并查看、修改、转交或删除任意项目；维护知识库、样式模板、删除过期/无效资讯、配置模型与成员账号（可在「平台设置 → 权限管理」按需为普通成员微调细分权限），并在 **「管理中心」** 查看全平台项目总览、Token 用量账单、成员效能画像、在线会话管理与安全审计日志

#### 全局悬浮 AI 助手
- **即时离线问答 + 可选脱敏增强**: 内置全站 9 大模块确定性知识引擎（<5ms 响应）与文件归类安全顾问（严格拦截底价表、透明公章、CA 私钥、全员花名册等红牌禁传资料），开启外部 LLM 增强前自动执行全量 PII 脱敏
- **页面感知与快捷直达**: 结合当前页面与页签上下文给出精简操作指引，并附带严格白名单校验的站内直达按钮

---

## 🏗️ 技术架构

### 系统架构图

```
┌─────────────────────────────────────────────────────────────┐
│          Web Browser / Electron Desktop Client              │
│            React 19 + TypeScript + Vite (+ Electron)        │
└──────────────────────────┬──────────────────────────────────┘
                           │ REST API (/api)
┌──────────────────────────▼──────────────────────────────────┐
│                     FastAPI Server                          │
│         (Python 3.12+ · 同源托管 Web 端静态页面)             │
├─────────────────────────────────────────────────────────────┤
│  Router Layer                                               │
│  ├── Auth       ├── Projects   ├── Interpret  ├── Generate  │
│  ├── Check      ├── Format     ├── Company    ├── Knowledge │
│  ├── News       ├── Assistant  ├── Skills     ├── LLM       │
│  ├── AI-Image   ├── Agent      ├── RBAC       └── Admin     │
├─────────────────────────────────────────────────────────────┤
│  Core Engines                                               │
│  ┌──────────────┐ ┌──────────────┐ ┌──────────────┐         │
│  │ Agent Engine │ │ Skill Engine │ │  RAG Engine  │         │
│  │  LangGraph   │ │  Plugin Sys  │ │  ChromaDB    │         │
│  └──────────────┘ └──────────────┘ └──────────────┘         │
│  ┌──────────────┐ ┌──────────────┐ ┌──────────────┐         │
│  │  LLM Gateway │ │  Doc Engine  │ │ News Monitor │         │
│  │  LiteLLM     │ │  DOCX / PDF  │ │  In-Process  │         │
│  └──────────────┘ └──────────────┘ └──────────────┘         │
├─────────────────────────────────────────────────────────────┤
│  Storage                                                    │
│  ├── SQLite (单机桌面版默认，零外部依赖)                     │
│  └── PostgreSQL 16 (团队服务端 Docker / 1Panel 部署)         │
└─────────────────────────────────────────────────────────────┘
```

### 核心技术栈

#### 后端 (Backend)
| 技术 | 用途 | 版本 |
|------|------|------|
| **FastAPI** | Web / API 框架与 Web 端同源托管 | >=0.115 |
| **Python** | 编程语言 | >=3.12 |
| **SQLAlchemy** | 异步 ORM 框架 | >=2.0 |
| **SQLite / aiosqlite** | 单机版默认数据库 | >=0.20 |
| **PostgreSQL / AsyncPG** | 团队服务端数据库 | 16 / >=0.30 |

#### AI & LLM
| 技术 | 用途 | 版本 |
|------|------|------|
| **LiteLLM / OpenAI SDK** | 多供应商 LLM / Embedding 统一网关 | >=1.0 / >=1.0 |
| **LangGraph** | 多 Agent 工作流编排 | >=0.2 |
| **LangChain-Core** | LLM 基础组件 | >=0.3 |
| **ChromaDB** | 本地向量知识库与语义检索 | >=0.5 |
| **FastMCP** | MCP 工具服务扩展 | >=2.0 |

#### 前端 (Frontend)
| 技术 | 用途 | 版本 |
|------|------|------|
| **React** | UI 框架 | ^19.3 |
| **Electron** | 跨平台桌面应用容器 | ^45.5 |
| **TypeScript** | 类型系统 | ^7.0 |
| **Vite** | 前端构建工具 | ^8.4 |
| **Zustand** | 轻量状态管理 | ^5.1 |
| **React Router** | 路由管理 | ^7.18 |
| **TanStack Query** | 服务端数据请求与缓存 | ^5.108 |
| **shadcn/ui + Radix UI** | 统一组件体系（基础组件源码在 `components/ui`，交互基于 Radix） | radix-ui ^1.8 |
| **TailwindCSS** | 样式框架 | ^4.3 |

#### 文档处理与输出
| 技术 | 用途 | 版本 |
|------|------|------|
| **python-docx** | Word 文档生成、排版美化与修订对比 | >=1.1 |
| **pdfplumber** | PDF 文本与表格提取 | >=0.11 |
| **PyMuPDF** | PDF 渲染与证照页图转换 | >=1.24 |
| **Pillow** | 证照纠偏与动态防盗水印合成 | >=10.0 |
| **openpyxl / BeautifulSoup4** | 表格导出与招采公告解析 | >=3.1 / >=4.12 |
| **LibreOffice (可选/镜像内置)** | `.docx` 转 PDF 输出 | Docker 镜像已预装 |

---

## 🚀 部署与启动

BidMaster Pro 提供 **个人单机桌面版** 与 **团队服务端 + Web 端** 两种部署形态：

| 对比维度 | 形态一：个人单机桌面版 | 形态二：团队服务端 + Web 端 |
| :--- | :--- | :--- |
| **适用场景** | 个人办公、单机离线使用、开箱即用 | 多人团队协作：双角色极简权限、个人项目隔离（管理员全局可看可改）、资讯与知识库全员共享 |
| **使用入口** | 安装桌面客户端双击即用（免登录直进工作台） | 浏览器直接访问 `http://<server>:8000`（桌面端亦可在「平台设置 → 服务连接」切换连接远程服务端） |
| **数据库** | SQLite（WAL 模式，自动建表，默认 `./data/bidmaster.db`） | PostgreSQL 16（AsyncPG，支持高并发读写） |
| **外部中间件** | **无**（零依赖） | 仅 `postgres` + `api` 容器，或直接复用已有 PostgreSQL（内置定时巡检，无需 Redis / MinIO） |
| **构建/启动方式** | `build_standalone.bat` / `python scripts/build_standalone.py` | `docker compose up -d --build` 或 `docker-compose.1panel.yml` |

### 环境要求

- **个人单机（源码运行 / 打包）**：Python 3.12+、Node.js 26+（无需 Docker / PostgreSQL）
- **团队服务端 + Web 端**：Docker & Docker Compose（推荐），或已有 PostgreSQL 16+

---

### 形态一：个人单机桌面版（SQLite 零依赖）

#### 1. 源码一键启动

```bash
# 1. 克隆项目
git clone <repository-url>
cd BidMaster-Pro

# 2. 创建并激活虚拟环境，安装后端依赖
python -m venv .venv
source .venv/bin/activate   # Windows: .venv\Scripts\activate
pip install -e .

# 3. 启动开发全栈（默认同时启动本地 SQLite FastAPI + Vite + Electron）
python start.py
# Windows：可直接双击 start.bat（自动校验 Python 3.12+ 并创建 .venv）
# macOS：  终端执行 ./start.sh（自动校验 Python 3.12+ 并创建 .venv）或 python3 start.py
#          若下载压缩包后无执行权限，可先运行：chmod +x start.sh
# 仅浏览器调试 Web 端：python start.py --web-only  （或 ./start.sh --web-only）
# 仅启动后端服务：      python start.py --backend-only（或 ./start.sh --backend-only）
```

> 个人单机版与源码开发模式均使用内置默认配置，**无需创建 `.env`**；桌面端默认免登录直进工作台，若本机已有单机后端运行会自动复用，未运行则自动拉起本地 SQLite 后端子进程。需要连接团队服务端时，在「平台设置 → 服务连接」切换远程地址即可。

#### 2. 一键构建单机桌面安装包（推荐）

自动构建内置 PyInstaller 后端与 SQLite 驱动的独立桌面安装包（支持 Windows `.exe`、macOS `.dmg`/`.zip` 及免安装绿色目录版）：

```bash
# Windows：直接双击根目录 build_standalone.bat，或在终端执行：
build_standalone.bat

# 跨平台（Windows / macOS / Linux）总控脚本：
python scripts/build_standalone.py
```

常用可选参数（`build_standalone.bat` 与 `scripts/build_standalone.py` 均支持）：
- `--dry-run`：仅预览全流程 5 步命令与配置，不实际执行编译
- `--dir-only`：仅生成免安装绿色目录版（如 `win-unpacked/` / `mac-arm64/`），构建更快且不受 Windows NSIS 2GB 封包上限限制
- `--skip-backend`：跳过后端编译，直接复用已有的 `packages/desktop/backend-dist/`
- `--skip-smoke-test`：跳过内置后端 SQLite 真实启动冒烟测试
- `--clean`：构建前清理历史缓存与产物
- `--no-pause`（仅 `build_standalone.bat`）：构建完成后不等待按键，适合 CI / 脚本调用

> 全流程自动完成：**环境与依赖自检补齐** → **多尺寸图标生成**（`packages/desktop/build/icon.ico` / `icon.png`）→ **内置后端编译** → **临时隔离目录 SQLite 真实启动 `/api/health` 冒烟校验** → **前端编译与 Electron 安装包封包**，最终产物输出在 `packages/desktop/release/`。

如需手动分步构建，也可分别执行：

```bash
# 1. 在仓库根目录构建内置后端（产物输出至 packages/desktop/backend-dist/）
python scripts/build_backend.py

# 2. 编译前端并通过 electron-builder 打包桌面安装包（避免重复触发 vite build）
cd packages/desktop
npm run build
npx electron-builder          # 免安装目录版可加 --dir
```

> 打包态运行期数据（`data/bidmaster.db`、`data/company_assets/`、`chroma_db/`、`projects/`、`uploads/`、`exports/`、`checkpoints/`）通过 `BMP_DATA_DIR` 自动保存在操作系统应用数据目录（Electron `userData`）下，无需 `.env` 且避免写入只读安装目录。

---

### 形态二：团队服务端 + Web 端（Docker / 1Panel 部署）

#### 方式 A：Docker Compose 一体化部署（自带 PostgreSQL，推荐）

`docker-compose.yml` 包含 **`postgres` + `api`** 两个核心服务，构建镜像时自动编译 Web 端并由 FastAPI 同源托管，预装 LibreOffice 与中文字体；容器内固定 `BMP_DB_TYPE=postgresql`（自动开启登录认证与「管理员 + 普通成员」双角色权限）：

```bash
# 1. 克隆项目并准备服务端环境变量
git clone <repository-url>
cd BidMaster-Pro
cp .env.example .env
# 编辑 .env：务必将 POSTGRES_PASSWORD、BMP_ADMIN_EMAIL 与 BMP_ADMIN_PASSWORD 改为生产强配置（保持 BMP_DEBUG=false）

# 2. 构建并启动服务端 + Web 端
docker compose up -d --build
```

部署完成后：
- **Web 端入口**：`http://<server>:8000`
  - 首次使用 `.env` 中配置的初始管理员账号登录；在「平台设置 → 模型配置」配置大模型，在「平台设置 → 用户管理」新增团队成员（「普通成员」或「管理员」二选一），并在「知识库」维护团队共享参考文档、企业档案与资质证照。
- **持久化挂载目录**：已自动挂载 `./data`（含企业证照原件库 `data/company_assets/`）、`./projects`、`./chroma_db`、`./uploads`、`./exports`、`./checkpoints`，重建升级镜像不会丢失数据与证照。
- **数据库端口安全**：PostgreSQL 默认仅映射至宿主机回环地址 `127.0.0.1:15432 → 容器 5432`，避免数据库端口直接暴露到公网。
- **API 文档 / 健康检查**：`http://<server>:8000/docs` / `http://<server>:8000/api/health`
- **桌面端连接团队服务端**：在单机桌面版「平台设置 → 服务连接」切到**远程团队服务器**，填入 `http://<server>:8000` 保存即可。

#### 方式 B：对接已有 PostgreSQL / 1Panel 部署（`docker-compose.1panel.yml`）

适用于已在 1Panel 应用商店、云 RDS 或宿主机部署好 PostgreSQL 16+ 的环境：

```bash
# 1. 在已有 PostgreSQL 中新建空数据库（如 bidmaster）
# 2. 复制并编辑 .env，填写 BMP_DB_TYPE=postgresql、BMP_DATABASE_URL、BMP_ADMIN_EMAIL、BMP_ADMIN_PASSWORD
cp .env.example .env

# 3. 仅启动 API + 同源 Web 容器（监听 127.0.0.1:8000，交由 1Panel OpenResty 反代与 HTTPS 终止）
docker compose -f docker-compose.1panel.yml up -d --build
```

#### 方式 C：服务端源码运行（连接已有 PostgreSQL）

```bash
# 1. （可选）构建 Web 端静态产物，使后端同时同源托管 Web 端
cd packages/desktop && npm install && npm run build && cd ../..

# 2. 配置 .env 中的 BMP_DB_TYPE=postgresql 与 BMP_DATABASE_URL 后启动纯后端：
python start.py --backend-only --db postgresql
```

> **数据库初始化说明**：运行期后端会自动建表、增量补列并同步双角色与权限种子数据，通常无需手动执行 SQL；如需在 PostgreSQL 16+ 提前手动初始化表结构、注释与种子数据，可执行 `psql -U postgres -d bidmaster -f db/init_pg.sql`（支持幂等重复执行）。

---

## ⚙️ 配置说明

> **配置分层说明**：
> - **个人单机桌面版与本地 SQLite 开发**：全程使用内置默认配置，**无需创建 `.env`**。
> - **团队服务端部署（Docker Compose / 1Panel / 宿主机 PG）**：复制 `.env.example` 为 `.env` 配置生产密钥与数据库连接。
> - **模型配置统一入库**：对话大模型（LLM）、向量模型（Embedding）与 AI 配图模型均在界面「平台设置 → 模型配置」中管理并存入数据库，无需在 `.env` 维护 API Key。

### 服务端核心环境变量

完整注释模板见 [.env.example](.env.example)，常用项如下：

| 变量名 | 说明 | 默认值 |
|--------|------|--------|
| `BMP_DEBUG` | 调试模式（生产环境务必设为 `false`） | 代码默认 `true`（`.env.example` / Docker 为 `false`） |
| `POSTGRES_PASSWORD` | `docker-compose.yml` 自带 PostgreSQL 容器密码（必填校验，生产务必改强密码） | 模板示例值 `change_me_pg_password` |
| `BMP_ADMIN_EMAIL` | 团队服务端首次空库启动自动创建的初始管理员登录邮箱 | 服务端模式必填 |
| `BMP_ADMIN_PASSWORD` | 团队服务端首次空库启动自动创建的初始管理员登录密码 | 服务端模式必填 |
| `BMP_ADMIN_NAME` | 初始管理员显示名称 | `系统管理员` |
| `BMP_DB_TYPE` | 数据库类型（`sqlite` / `postgresql`） | `sqlite`（Docker 固定 `postgresql`） |
| `BMP_DATABASE_URL` | PostgreSQL 连接串（对接已有 PG / 1Panel / 源码服务端生效） | `postgresql+asyncpg://postgres:postgres@localhost:5432/bidmaster` |
| `BMP_DATA_DIR` | 统一数据存储根目录（自动解析 `data/`、`projects/`、`chroma_db/`、`uploads/`、`exports/`、`checkpoints/`；打包态自动指向 `userData`） | 仓库根目录 |
| `BMP_COMPANY_ASSETS_DIR` | 企业证照原件库目录（默认随 `BMP_DATA_DIR` 解析） | `./data/company_assets` |
| `BMP_AUTH_ENABLED` | 登录与 RBAC 鉴权开关（`auto` / `true` / `false`；`auto` 下 SQLite 免登录、PostgreSQL 强鉴权） | `auto` |
| `BMP_SESSION_TTL_SECONDS` | 登录会话有效期（秒，范围 300 ~ 2592000） | `86400`（24 小时） |
| `BMP_CORS_ORIGINS` | 允许跨域来源（逗号分隔；外网部署建议收缩为实际域名如 `https://bid.example.com`） | `*` |
| `BMP_PASSWORD_LOGIN_ENABLED` | 是否开放邮箱密码登录（仅当飞书 SSO 已启用时设为 `false` 生效） | `true` |
| `BMP_FEISHU_ENABLED` | 是否启用飞书 OAuth 2.0 单点登录（需配合 `BMP_FEISHU_APP_ID` / `APP_SECRET` / `REDIRECT_URI`） | `false` |
| `BMP_FEISHU_DEFAULT_ROLE` | 飞书首次登录自动建号默认角色（仅限 `member`，出于安全禁止自动赋权 `admin`） | `member` |
| `BMP_WEB_DIST_DIR` | 服务端同源托管的 Web 端静态产物目录 | 自动探测 `web_dist` / `packages/desktop/dist` |
| `BMP_ENV_FILE` | 自定义 `.env` 文件路径 | `.env` |

### 支持的在线模型供应商

内置多协议供应商模板，可在「平台设置 → 模型配置」一键添加与切换：

- **硅基流动 (SiliconFlow)**：OpenAI 兼容协议（对话 / 向量 / AI 配图一站式）
- **DeepSeek**：`deepseek-chat`、`deepseek-reasoner`
- **阿里百炼 (DashScope)**：通义千问 / 文本向量 / 通义万相生图
- **火山方舟 (Volcengine Ark)**：豆包大模型 / 向量 / Ark 视觉生成
- **OpenAI 及任意兼容接口**：支持 OpenAI Chat / Responses / Anthropic 协议与自定义供应商端点

---

## 🔧 开发与扩展

### API 文档

启动服务后可直接访问交互式 OpenAPI 文档与健康检查端点：
- **Swagger UI**：`http://localhost:8000/docs`
- **健康检查**：`http://localhost:8000/api/health`

### Skill (技能扩展)

每个 Skill 代表一个独立的异步业务能力单元（定义见 `core/skill_engine/base.py`）：

```python
from core.skill_engine.base import Skill, SkillContext, SkillResult

class MyCustomSkill(Skill):
    name = "my_custom_skill"
    description = "我的自定义技能"
    category = "generate"
    version = "1.0.0"

    async def execute(self, ctx: SkillContext) -> SkillResult:
        param1 = ctx.parameters.get("param1")
        response = await ctx.llm.chat(messages=[{"role": "user", "content": str(param1)}])
        return SkillResult(success=True, data={"result": response}, tokens_consumed=100)
```

### Gate Keeper (流水线审核闸门)

多阶段自动流水线通过 `GateKeeper`（`core/agent_engine/gate_keeper.py`）控制关键阶段的人工复核放行：

```python
from core.agent_engine.gate_keeper import GateKeeper
from core.exceptions import GateNotPassedException

gate_keeper = GateKeeper()
gate_keeper.mark_passed(project_id, "interpret_review", reviewer="张三")
if not gate_keeper.is_passed(project_id, "interpret_review"):
    raise GateNotPassedException("请先完成招标解读审核")
```

---

## 📄 许可证

本项目采用 **GNU Affero General Public License v3.0 (AGPL-3.0)** 开源许可证，详见 [LICENSE](LICENSE) 文件。

---

<div align="center">

**Made with ❤️ by BidMaster Team**

🚀 3 步标书主流水线 · 2 个免建项快用工具 · 21 项合规检查 · 企业档案与证照本地隔离 · 全团队共享资讯中心

</div>
