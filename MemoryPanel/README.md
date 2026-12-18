# MemoryPanel · 多客户端 MCP 共享记忆库与本地管理面板

**A self-hosted SQLite MCP shared-memory server (`server/`) paired with a zero-dependency local visual management dashboard (`panel/`).** Designed for sharing structured facts, preferences, and verified lessons across multiple AI coding clients (such as Codex, Claude Code, Antigravity, Cursor, etc.) with strict role isolation, optimistic concurrency, credential guarding, and verified backups.

界面与文档以简体中文为主，服务端与面板均注重低上下文占用与本机安全边界。

![MemoryPanel 目录树与提醒概览](docs/overview.png)

*上图使用模拟数据，展示默认 L0 三级目录树与 7 天到期/复查提醒概览。*

## 目录结构

```text
MemoryPanel/
├── server/          # SharedMemoryServer v2.3：Streamable HTTP MCP 服务、SQLite 存储、备份与异机加密工具
│   ├── server.py
│   ├── memory_admin.py
│   ├── offsite.py
│   ├── backup.sh
│   ├── requirements.txt
│   └── test_*.py
└── panel/           # MemoryPanel v2.6：纯 Python 标准库本地 Web 面板 + 原生前端 + 可选 Windows 托盘启动器
    ├── server.py
    ├── mcp_client.py
    ├── reflection.py
    ├── start_panel.cmd
    ├── launcher/    # Windows .NET Framework 4.8 托盘启动器源码
    ├── web/         # 零第三方构建依赖的 HTML/CSS/JS 前端
    ├── test_panel.py
    └── tests/ui.cjs
```

## 核心特性

- **三级懒加载目录树（L0 → L1 → L2）**：打开面板仅拉取类目与计数（`classes`），展开再拉取目录元数据（`index`），点击单条才按需读取正文（`get`），避免全量拉取污染 AI 上下文或暴露无关内容。
- **角色隔离与乐观并发控制**：每个 AI 客户端使用独立 `writer` 凭据，仅专用面板配置且服务端认证为 `memorypanel (admin)` 才开放改键、回收站、历史版本还原与体检清理；写入通过 `expected_version` 防止并发覆盖。
- **内置凭据防护与前端打码**：编辑器与 MCP 服务端独立拦截常见密码、Bearer Token、API Key、私钥与代理连接串；界面提供标准打码、严格打码与明文三档切换。
- **生命周期与复查提醒**：支持 `index / core / warm / temp` 分层、`expires_at` 到期日、`last_verified_at` 核验日、`review_after` 复查日与 7 天提醒聚合，以及 14 天软删除回收站。
- **本地经验复盘收件箱**：AI 可通过 `panel/reflection.py stage` 将复盘候选暂存在本机 SQLite 草稿箱，由用户在面板逐条核对实践依据和版本后再确认写入共享库。
- **可校验的 SQLite 备份体系**：`server/memory_admin.py` 使用 SQLite 在线备份 API 与隔离恢复演练（SHA-256 + 完整性 + 外键 + 全表内容摘要）；另提供可选的 `server/offsite.py`（通过 SSH 拉取并在 Windows 用 DPAPI 加密存档）。

## 快速开始

### 1. 启动共享记忆 MCP 服务端（`server/`）

需要 Python 3.10+：

```bash
cd server
python3 -m venv venv
# Linux / macOS:
source venv/bin/activate
# Windows PowerShell:
# .\venv\Scripts\Activate.ps1

pip install -r requirements.txt

# 初始化各客户端独立令牌（默认包含 codex, antigravity, claude, memorypanel）
python memory_admin.py init-clients --out ./private/clients.json --clients codex,claude,antigravity

# 启动服务（默认监听 127.0.0.1:8080，路径 /mcp，数据库默认保存在 server/data/memory.db）
# Linux / macOS:
MEM_CLIENTS_FILE=./private/clients.json python server.py
# Windows PowerShell:
# $env:MEM_CLIENTS_FILE=".\private\clients.json"; python server.py
```

> 生产部署请将 `server/` 置于反向代理（HTTPS）之后，并将数据库、凭据与备份目录放在仓库之外。完整运维流程见 [server/OPERATIONS.md](server/OPERATIONS.md)。

### 2. 配置并启动本地管理面板（`panel/`）

`panel/` 仅依赖 Python 3.10+ 标准库，无需 `pip install` 或 Node.js：

1. 将 [panel/.env.example](panel/.env.example) 复制为 `panel/.env.local`（已被 `.gitignore` 忽略）。
2. 从 `clients.json` 中取出 `memorypanel` 对应的令牌，填入 `panel/.env.local`：

```dotenv
MEM_PANEL_MCP_URL=http://127.0.0.1:8080/mcp
MEM_PANEL_MCP_AUTH=你的_memorypanel_令牌
```

3. 启动本地面板：

```bash
cd panel
python server.py
```

默认打开 `http://127.0.0.1:18765/`。

- **Windows 便捷启动**：可直接双击 `panel/start_panel.cmd`，或运行 `panel/launcher/build_exe.cmd` 使用系统自带 `.NET Framework 4.8` 编译出单文件托盘启动器 `panel/MemoryPanel.exe`（无需安装 .NET SDK）。

### 3. 连接 AI 客户端

为每个 AI 客户端分配 `clients.json` 中各自独立的 `writer` 令牌，通过 Streamable HTTP 接入 `http://<你的服务地址>/mcp`（附带 `Authorization: Bearer <client_token>`），详见 [server/README.md](server/README.md)。

## 环境变量与自定义配置

### 服务端（`server/`）

| 环境变量 | 说明 | 默认值 |
| --- | --- | --- |
| `MEM_CLIENTS_FILE` | 客户端角色与令牌 JSON 文件路径（必填） | 无 |
| `MEM_DB` | SQLite 数据库文件路径 | `server/data/memory.db` |
| `MEM_PORT` | 本地监听端口（固定绑定 `127.0.0.1`） | `8080` |
| `MEM_ALLOWED_HOSTS` | DNS 重绑定保护允许的 Host 列表（逗号分隔） | `127.0.0.1:<port>,localhost:<port>` |
| `MEM_INIT_CLIENTS` | `init-clients` 默认生成的客户端列表 | `codex,antigravity,claude,memorypanel` |
| `MEM_OFFSITE_REMOTE_DIR` | `offsite.py pull` 远端服务目录 | `/opt/shared-memory` |

### 面板（`panel/`，支持环境变量或 `panel/.env.local`）

| 配置项 | 说明 | 默认值 |
| --- | --- | --- |
| `MEM_PANEL_MCP_URL` / `MEM_PANEL_MCP_AUTH` | 面板专用连接与管理员令牌（成对配置） | 无 |
| `MEM_MCP_URL` / `MEM_MCP_AUTH` | 普通连接地址与令牌（不开放管理员权限） | 无 |
| `MEM_MCP_CONFIG_PATH` / `MEM_MCP_SERVER_KEY` | 从外部 MCP JSON 配置文件读取连接 | `shared-memory` |
| `MEM_PANEL_CLIENT_RULES` | 多端类目自检规则路径（相对 `$HOME`，格式 `名称=相对路径,...`） | `Codex=.codex/AGENTS.md,...` |
| `MEM_PANEL_REQUIRED_CLASSES` | 类目自检要求共同声明的类目（逗号分隔） | `meta,infra,project,lesson,pref,todo,study,note` |
| `MEM_PANEL_INBOX_DIR` | 本地复盘候选 SQLite 目录 | `panel/.local/reflection-inbox` |

## 离线测试

所有测试均使用临时合成数据库和模拟凭据，不连接真实网络或读取本机配置：

```bash
# 服务端测试（storage / admin / offsite / transport）
cd server
python3 -B -m unittest -v test_admin test_storage test_offsite test_transport

# 面板后端与契约测试（自动加载同级 server/server.py）
cd ../panel
python3 -B -m unittest -v test_panel

# 前端无头 DOM 行为测试（需要 Node.js 18+）
node tests/ui.cjs
```

## 详细文档

- [面板使用手册（panel/README.md）](panel/README.md)
- [经验复盘与本地审核协议（panel/REFLECTION.md）](panel/REFLECTION.md)
- [服务端 MCP 工具与协议说明（server/README.md）](server/README.md)
- [服务端部署、迁移与备份运维（server/OPERATIONS.md）](server/OPERATIONS.md)
- [可选 Windows DPAPI 异机加密备份（server/OFFSITE.md）](server/OFFSITE.md)

## 许可协议

本项目采用 [MIT 许可证](../LICENSE)。
