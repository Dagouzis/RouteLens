# 共享记忆库 v2.3 运维指南

`memory_admin.py` 只依赖 Python 3.10+ 标准库，不启动 MCP 服务。预检和备份用只读事务访问源库，不合并、不清理、不还原到原库。下面的命令以 Linux 为例，工作目录为 `server/` 目录。请按实际部署路径核对环境变量。备份目录、凭据目录和服务代码目录要分开，备份与凭据均应放在 Git 仓库之外。

## 先备份，再核对旧数据

```sh
DB=/var/lib/shared-memory/memory.db
BACKUPS=/var/backups/shared-memory/verified
python3 memory_admin.py backup --db "$DB" --dir "$BACKUPS" --keep-days 14
python3 memory_admin.py preflight --db "$DB" --server ./server.py
```

预检通过 AST 读取目标版本的 `CLASS_ALIASES`、`KEY_RE` 和 `VALID_TIERS`，不执行服务端代码。只检查当前的 `memories` 表，包含过期行，排除回收站中已释放键名的行，结果不包含正文。它仅报告问题，需按行 ID 核对后决定如何处理。

| 报告字段 | 如何处理 |
| --- | --- |
| `alias_collisions` | 同一规范键对应多行。先保留备份，对照每行的来源、有效期和内容，决定合并或另起键。切勿按更新时间直接覆盖。 |
| `noncanonical` | 列出行 ID 和建议规范键。即使只有一条旧别名，也建议在切换读写逻辑前确认。 |
| `missing_keys`、`invalid_keys` | 核对旧客户端生成的无键或格式异常记录。 |
| `invalid_tiers`、`temp_without_expiry`、`invalid_dates` | 补正层级或到期日期。预检不会替历史记录猜测期限。 |
| `expired_ids`、`expired_only_in_utc8_ids` | 前者列出全部已过期行，后者列出此刻仅按 UTC+8 时区才算过期的行。执行实际清理前先核对。 |

v2.3 按 UTC+8 自然日计算，到期当天仍有效。仅检测到已过期的行不会令预检失败，其余上述问题会使预检返回非零退出码。

## 日常备份和独立恢复演练

备份使用 SQLite 在线备份 API，读取同一事务中的数据库状态，包括已提交到 WAL 的数据。它在专用临时目录重新建立数据库，核对结构、各表行数及全表内容摘要，并检查 SQLite 完整性和外键。通过后发布同名的 `.sqlite3` 和 `.sqlite3.json` 文件。每次运行只保存一次快照，不自动安装定时任务。

```sh
python3 memory_admin.py status --dir "$BACKUPS" --max-age-hours 36
python3 memory_admin.py verify --dir "$BACKUPS"
```

- `status` 校验最新已发布快照的 SHA-256，报告 `last_success_utc` 与 `age_hours`。快照缺失、校验失败或超时都会返回非零退出码。建议在每日备份之外独立检查，防止备份任务本身停止后无人发现。
- `verify` 默认演练最新快照。可用 `--snapshot` 指定报告中 `snapshot` 的文件名。演练会新建隔离目录，核对完成即清除测试副本。它不改变备份成功时间，不写入生产库。
- 仅在新快照通过验证后，才轮转超过保留期且清单、文件摘要均匹配的本工具快照。报告中 `retention.skipped` 表示待人工检查的文件。异常退出可能留下未配对的文件，需另行核对。可结合 `backup.sh` 和 `cron` / `systemd timer` 配置每日备份。
- 目录需支持硬链接。在 Linux 下使用当前执行账号所有的专用目录，权限设为 `0700`。工具新建的快照、清单、凭据文件为 `0600`。Windows 下需另外核对 NTFS 访问控制。
- 快照包含全部记忆和历史表，按原始数据库同等保护。可将快照和清单成对保存到独立的加密存储，再对独立副本运行 `verify`。本工具不上传、不加密、不代替异地备份。SHA-256 只能检测内容与清单的不一致。

## 可选的 Windows 异机备份

参见 [异机备份与独立验证](OFFSITE.md)。项目中的 `offsite.py` 按需读取已验证的快照，`memory_admin.py` 仍单独负责服务器本地备份。部署脚本本身不改变每日调度，也不代表已有异机副本。恢复依赖原 Windows 用户密钥。更新或更换账号前，应确认可用的恢复途径。

## 独立客户端凭据

仅在准备初始化客户端凭据时运行一次。请在受限目录操作，不复制到代码目录、仓库、聊天或运行日志。

```sh
# 默认生成 codex、antigravity、claude (writer) 与 memorypanel (admin)
python3 memory_admin.py init-clients --out /etc/shared-memory/clients.json

# 或自定义需要接入的客户端名称（memorypanel 会自动作为 admin 加入）
python3 memory_admin.py init-clients --out /etc/shared-memory/clients.json --clients codex,claude,cursor
```

每个令牌采用 32 字节随机输入。输出只含客户端名称，不输出令牌，不覆盖已有文件，不改服务配置。服务账号需能读取此文件且权限不宽于 `0600`。各客户端只接收自己的令牌。

启动或切换时，将服务的 `MEM_CLIENTS_FILE` 指向这个 JSON 文件，核对文件所有者和读取权限。迁移期间若仍需兼容旧单令牌客户端，可用 `MEM_LEGACY_UNTIL` 明确指定带时区的 UTC 截止时间，旧 `MEM_TOKEN` 在过渡期仅有 `reader` 权限，不能继续代替各端写入。全部客户端更新并逐端验证后，移除旧令牌和过渡配置。此脚本不会修改系统服务或客户端。

## 本地测试

```sh
python3 -B -m unittest -v test_admin test_storage test_offsite test_transport
```

测试使用临时合成库和模拟令牌，覆盖并发 WAL 写入、恢复校验、失败保留、别名碰撞和跨时区到期边界。不会读取运行环境中的数据库或凭据。
