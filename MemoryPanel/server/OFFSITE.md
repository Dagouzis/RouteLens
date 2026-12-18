# 共享记忆库 · Windows 异机加密备份

服务器继续每日生成本机 SQLite 快照。Windows 端通过 SSH 读取最新一对已发布的快照与清单，在内存中核验，再用当前 Windows 用户的 DPAPI 加密。备份覆盖数据库中的当前记录、历史和回收站。旧版本有可能包含已从现有正文移除的敏感信息。

## 首次使用

- 服务器在部署目录（默认为 `/opt/shared-memory`，可通过 `--remote-dir` 或环境变量 `MEM_OFFSITE_REMOTE_DIR` 指定）放置同版本的 `offsite.py` 和 `memory_admin.py`，并具备 `venv/bin/python` 和 `backups/verified`。读取账号需要满足原有备份目录的所有者与权限要求。无须改动记忆服务、数据库或 MCP 凭据。
- 本机使用 Windows 自带的 OpenSSH 客户端、Python 3.13 或以上版本以及支持硬链接的 NTFS 目录。SQLite 模块须提供 `deserialize`。先通过可信渠道核对并登记 SSH 主机密钥，配置已有的非交互 SSH 身份。本工具不接受密码、私钥内容或自定义远程命令（`--remote-dir` 仅允许安全的绝对路径字符，拒绝 `..` 及 Shell 元字符）。
- 下面的 `memory-host` 代表已配置的 SSH 主机别名，也可使用 `用户名@主机名`。在 `server/` 目录执行：

```powershell
py -3 -E -B -s .\offsite.py pull --host memory-host --remote-dir /opt/shared-memory
py -3 -E -B -s .\offsite.py verify
```

只在本机出现 `"ok": true` 且校验通过后，才可确认已有独立副本。默认保存到 `%USERPROFILE%\AppData\Local\SharedMemoryBackups`，使用 `--dir` 可在此路径下指定专用子目录。新建目录采用 Windows 的 `0700` 模式。已有目录应事先核查访问权限。单库上限 64 MiB，清单上限 64 KiB。

拉取会检查 SSH 返回码、清单、快照时间、SHA-256、SQLite 完整性和外键，并核对各表行数与内容摘要。加密文件回读解密一致后才发布。重复拉取同一份数据会返回 `already_saved`。同名内容不一致、快照超过 36 小时、传输截断或校验异常均拒绝保存。命令失败返回非零退出码。工具不会自动创建计划任务或删除已有包。

若需定时运行，在已登记主机密钥的同一 Windows 账号下安排 `pull`，并另行监控 `verify` 的退出码。服务器完成每日备份之后再拉取。每次只获取最新快照，关机错过的旧版本不会自动补拉。

## 验证和隔离恢复

`verify` 默认解密最新的 `.sqlite3.dpapi` 包，在内存中重新核验，不落盘明文。可用 `--package` 选择目录内指定包的文件名。若校验成功但已超过 36 小时，会同时报告 `verified=true`、`fresh=false`，并返回非零退出码。仍可明确选择该历史快照用于恢复。

```powershell
# 仅在确需明文恢复时运行。可追加 --package 和已核对的包文件名。
py -3 -E -B -s .\offsite.py recover
```

只有 `recover` 会在私有备份目录内新建 `recovery-时间戳`，写出通过校验的 SQLite 文件及清单。该命令不会覆盖在线数据库，也不会发起远程写操作。恢复目录含明文，须妥善保管。复核后再由管理员决定如何使用。

**恢复条件**　DPAPI 依赖原 Windows 用户及其密钥。单独复制包到另一台机器并不能保证可解密。重装系统或迁移账号前，须在仍能访问原账户时验证并完成受保护的转存。仅有这份副本无法应对服务器与 Windows 用户密钥同时丢失的情况。

## 传输与离线测试

常规使用选择 `pull`。它固定以 `ssh -T` 非交互方式调用远端 `offsite.py stream --dir ./backups/verified`，严格校验主机密钥。底层 `stream` 输出的是包含完整数据库的二进制明文帧，只能通过受保护的二进制管道传输，不要重定向到文件、文本处理管道或日志。`receive` 仅接收可信管道送入标准输入的单帧，本身无法检查上游 SSH 的退出状态。

在 Windows 本机运行 `py -3 -E -B -s -m unittest -v test_offsite`。测试仅用临时合成库和模拟 SSH，覆盖真实 DPAPI 加解密、损坏包、过期、重复保存、错误路径、非法远端路径拦截和隔离恢复。
