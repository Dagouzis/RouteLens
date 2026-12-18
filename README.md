# AI 工作流本地工具集：RouteLens & MemoryPanel

本仓库收录两套面向 AI 编程工作流的**本地优先（Local-First）、零重型框架依赖**开源工具，分别解决多 AI 客户端的**代理分流可视化诊断**与**跨客户端共享记忆管理**：

| 项目目录 | 核心定位 | 技术栈 | 详细文档 |
| --- | --- | --- | --- |
| [**`RouteLens/`**](RouteLens/) | Windows 本机 AI 客户端（Codex / Antigravity）经过 v2rayN / Xray 的**只读分流监控面板** | C# (.NET Framework 4.8) 单文件 EXE + 原生 HTML/CSS/JS | [RouteLens/README.md](RouteLens/README.md) |
| [**`MemoryPanel/`**](MemoryPanel/) | 多 AI 客户端共用的 **SQLite MCP 共享记忆服务端** + **本地可视化管理面板** | Python 3.10+（服务端 MCP Streamable HTTP + 面板纯标准库）+ 原生前端 + 可选 Windows 托盘 | [MemoryPanel/README.md](MemoryPanel/README.md) |

---

## 一、RouteLens · 本机分流监控面板

> **A local, read-only Windows dashboard for Codex and Antigravity connections through v2rayN and Xray.**

### 主要功能

- **分流拓扑与规则诊断**：区分展示「按规则预计的出口」与「本机实测观测到的已建立 TCP 连接」，直观判断两个 AI 客户端是否按预期分流到不同出站节点，或共享了同一出口。
- **实时并发与 15 分钟回放**：按约 1 秒间隔采样，在内存中保留最近 15 分钟（900 帧）历史；支持暂停冻结、逐帧回看、查看 1/5/15 分钟平均并发连接与峰值定位，以及本机网卡实时上传/下载速率。
- **事件记录与离线导出**：支持按应用、系统、关键词或时间点筛选事件，并导出独立的离线交互回放 HTML、CSV 与 JSON（支持一键隐藏节点别名脱敏）。
- **兼容 v2rayN TUN 模式**：v1.0.1 使用 Windows 受限进程查询接口读取路径，v2rayN 开启 TUN 后仍可识别生成的 Xray 配置，无需关闭 TUN。
- **本机只读与安全边界**：仅监听 `127.0.0.1` 随机端口 + 随机访问路径；不上传任何数据、不探测远端节点、不改写系统代理或 v2rayN 配置；页面和导出不包含配置原文、订阅链接、凭据或节点真实地址。

### 快速开始

在 Windows 10/11（启用 .NET Framework 4.8）上进入 [`RouteLens/`](RouteLens/) 编译成单个 `RouteLens.exe` 即可运行，无需安装 Node.js 或 .NET SDK：

```powershell
Set-Location RouteLens
powershell -ExecutionPolicy Bypass -File .\build.ps1
.\RouteLens.exe
```

更多说明与测试命令见 [RouteLens/README.md](RouteLens/README.md)。

---

## 二、MemoryPanel · 多端 MCP 共享记忆库与本地管理面板

> **A self-hosted SQLite MCP shared-memory server (`server/`) paired with a zero-dependency local visual management dashboard (`panel/`).**

![MemoryPanel 目录树与提醒概览](MemoryPanel/docs/overview.png)

*上图使用模拟数据，展示默认 L0 三级目录树与 7 天到期/复查提醒概览。*

面向同时使用多个 AI 编程工具（如 Codex、Claude Code、Antigravity、Cursor 等）的开发者，让各端通过统一 MCP 接口共享结构化事实、偏好与项目复盘经验，并通过本地面板进行安全审计、编辑与版本管理。

### 主要功能

- **三级懒加载目录树（L0 → L1 → L2）**：
  - **L0**：打开面板仅拉取类目、条目计数与提醒聚合（`classes`），不加载正文；
  - **L1**：展开指定类目才拉取目录元数据（`index`）；
  - **L2**：点选单条记录才按需读取正文（`get`）。有效避免全量拉取污染 AI 上下文或暴露无关内容。
  - 同时支持按需切换到**卡片网格**与**时间轴**视图做全量筛选、来源统计与导出。
- **多端角色隔离与乐观并发**：
  - 服务端为每个 AI 客户端签发独立 `writer` 令牌；仅面板专用配置且服务端认证为 `memorypanel (admin)` 才开放改键（`rename`）、回收站（`forget`）、历史版本还原（`restore`）与体检清理（`compact`）。
  - 所有写入通过 `expected_version` 做原子版本校验，并发冲突时保留表单草稿并提供差异合并。
- **凭据防护与隐私打码**：
  - 面板编辑器与 MCP 服务端双端独立拦截常见密码、Bearer Token、API Key、私钥与代理连接串，拒绝落库且不在错误里回显命中值。
  - 界面内置「标准打码 / 严格打码 / 明文」三档切换（快捷键 `M`），导出默认开启脱敏。
- **生命周期、复查提醒与 14 天回收站**：
  - 支持 `index / core / warm / temp` 分层管理、`expires_at` 到期日、`last_verified_at` 核验日、`review_after` 复查日与 7 天提醒聚合（待复查 / 7 天内到期 / 7 天内复查）。
  - 修改自动保留最近 5 个历史版本；软删除进入 14 天回收站，清理前可随时按原键或新键恢复。
- **本地经验复盘收件箱**：
  - AI 复盘项目后可通过 `panel/reflection.py stage` 将 1–3 条有独立实践依据的候选经验暂存在本机 SQLite 草稿箱，由用户在面板「经验复盘」窗口逐条核对后再确认写入共享库；并支持多端规则文件的类目一致性自检。
- **可校验的 SQLite 备份与可选 Windows 异机加密**：
  - `server/memory_admin.py` 使用 SQLite 在线备份 API 与隔离恢复演练（校验 SHA-256、完整性、外键与全表内容摘要）。
  - `server/offsite.py` 可选通过 SSH 拉取已验证快照并在 Windows 端用当前用户 DPAPI 加密保存。

### 快速开始

1. **启动 MCP 共享记忆服务端（[`MemoryPanel/server/`](MemoryPanel/server/)）**：

```bash
cd MemoryPanel/server
python3 -m venv venv
# Linux / macOS: source venv/bin/activate
# Windows PowerShell: .\venv\Scripts\Activate.ps1
pip install -r requirements.txt

# 初始化客户端令牌（支持 --clients 自定义客户端名，memorypanel 自动作为 admin 加入）
python memory_admin.py init-clients --out ./private/clients.json --clients codex,claude,antigravity

# 启动服务（默认监听 127.0.0.1:8080，路径 /mcp，数据库默认保存在 server/data/memory.db）
# Linux / macOS:
MEM_CLIENTS_FILE=./private/clients.json python server.py
# Windows PowerShell:
# $env:MEM_CLIENTS_FILE=".\private\clients.json"; python server.py
```

2. **配置并启动本地管理面板（[`MemoryPanel/panel/`](MemoryPanel/panel/)）**：

面板仅依赖 Python 3.10+ 标准库，无需安装第三方包。复制 [panel/.env.example](MemoryPanel/panel/.env.example) 为 `panel/.env.local` 并填入 `memorypanel` 令牌后启动：

```bash
cd MemoryPanel/panel
python server.py
```

默认打开 `http://127.0.0.1:18765/`。Windows 用户也可双击 `start_panel.cmd`，或运行 `launcher/build_exe.cmd` 编译系统托盘启动器 `MemoryPanel.exe`。

更多配置项（环境变量、多端规则自检、运维与备份）请查阅：
- [MemoryPanel/README.md](MemoryPanel/README.md)（完整总览与环境变量表）
- [MemoryPanel/panel/README.md](MemoryPanel/panel/README.md)（面板使用手册与本地 API）
- [MemoryPanel/panel/REFLECTION.md](MemoryPanel/panel/REFLECTION.md)（经验复盘与本地审核协议）
- [MemoryPanel/server/README.md](MemoryPanel/server/README.md)（MCP 工具与协议说明）
- [MemoryPanel/server/OPERATIONS.md](MemoryPanel/server/OPERATIONS.md)（部署、迁移与备份运维）
- [MemoryPanel/server/OFFSITE.md](MemoryPanel/server/OFFSITE.md)（Windows DPAPI 异机加密备份）

---

## 仓库目录结构

```text
.
├── README.md                     # 本总览说明
├── LICENSE                       # MIT 许可证
├── RouteLens/                    # Windows 本机分流监控面板（C# + 原生前端）
│   ├── README.md
│   ├── THIRD-PARTY-NOTICES.txt
│   ├── Collector.cs
│   ├── Host.cs
│   ├── build.ps1
│   ├── index.html / style.css / app.js
│   └── tests/
└── MemoryPanel/                  # 多端 MCP 共享记忆库与本地管理面板
    ├── README.md
    ├── docs/overview.png
    ├── panel/                    # 纯 Python 标准库本地面板 + 原生前端 + Windows 托盘源码
    └── server/                   # Streamable HTTP MCP 服务端 + SQLite 运维与备份工具
```

## 离线测试

仓库内全部测试均使用临时合成数据与模拟凭据，不连接外部网络，也不读取真实本机配置：

```powershell
# 1. RouteLens 构建、采集器 36 项单测与 Host 集成测试（Windows）
Set-Location RouteLens
powershell -ExecutionPolicy Bypass -File .\build.ps1
powershell -ExecutionPolicy Bypass -File .\tests\test.ps1
powershell -ExecutionPolicy Bypass -File .\tests\HostTest.ps1 .\RouteLens.exe

# 2. MemoryPanel 服务端单测
Set-Location ..\MemoryPanel\server
py -3 -B -m unittest -v test_admin test_storage test_offsite test_transport

# 3. MemoryPanel 面板后端契约单测与前端无头 DOM 测试
Set-Location ..\panel
py -3 -B -m unittest -v test_panel
node tests\ui.cjs
```

## 许可协议

本项目代码采用 [MIT 许可证](LICENSE)。`RouteLens` 界面所用 Lucide / Feather 图标的第三方许可声明见 [RouteLens/THIRD-PARTY-NOTICES.txt](RouteLens/THIRD-PARTY-NOTICES.txt)。
