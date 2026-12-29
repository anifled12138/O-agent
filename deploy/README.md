# Linux 常驻运行

选择一种部署方式。两种方式均默认仅在主机回环地址的 8787 端口提供 HTTP。对外只开放 HTTPS 反代。首次启动生成不同的访问令牌与加密主密钥，需单独保管。切勿把环境文件、备份库或带令牌的请求日志提交到 Git。

## Docker Compose

使用 Linux x64 主机、Docker Engine、Compose v2、Bash、OpenSSL 和可用的非特权用户命名空间。启用 AppArmor 的 Ubuntu 24.04+ 主机需有 apparmor_parser 及 sudo。仓库根目录执行以下命令。

```sh
bash deploy/compose.sh
bash deploy/compose.sh exec -T runtime node deploy/probe.mjs smoke
bash deploy/compose.sh exec -T backup node deploy/backup.mjs
bash deploy/compose.sh ps
```

首次启动在 deploy/.env 生成凭据。命名卷 data 和 backups 分别保存服务数据与在线备份。备份服务的健康检查要求最近 26 小时内有至少一个通过完整性校验的非空快照，为每日备份留出 2 小时余量。重新部署沿用原凭据和卷。遗失环境文件时从密钥备份恢复，脚本检测到已有卷会停止重新生成密钥。正常停机用 `bash deploy/compose.sh down`，保留数据卷。

Docker 镜像设置 `HARNESS_BWRAP_EMPTY_PROC=1`。Bubblewrap 命令在独立 PID 命名空间中使用空的 `/proc` 目录，避免嵌套挂载被 Docker 的路径屏蔽策略拒绝。依赖 `/proc` 的命令（如 `ps`）在此模式下受限。直接部署到 Ubuntu 时默认挂载私有 procfs。

主进程以 node 用户运行，根文件系统只读，丢弃容器能力。sandbox.json 是为 Chromium 与 Bubblewrap 配置的 Linux 系统调用允许列表，允许它们建立嵌套命名空间与挂载。启用 AppArmor 时启动脚本安装本项目容器策略。部署前应在目标内核验证隔离策略。参考 [Playwright 容器说明](https://playwright.dev/docs/docker) 和 [Docker seccomp 说明](https://docs.docker.com/engine/security/seccomp/)。

## Ubuntu systemd

在独立检出目录或发布包解压目录执行，使用具有 sudo 权限的普通用户。需要 systemd、Node.js 22.16+、系统版 Google Chrome 或 Chromium。非默认路径请先设置 HARNESS_BROWSER_PATH 指向服务用户可执行的系统浏览器。安装脚本通过 apt 获取 bubblewrap 等依赖。

```sh
# 源码部署
bash deploy/ubuntu/deploy.sh
# 已构建的 Linux 发布包使用这一条
bash deploy/ubuntu/deploy.sh --prebuilt
```

服务账号为 o-agent。程序安装到 /opt/agent-harness-v2，数据位于 /var/lib/agent-harness-v2，配置文件为 /etc/agent-harness-v2.env，权限为 0600。已有部署需先核对旧文件中的监听地址、授权令牌、浏览器路径、数据目录和文件归属。保留原 HARNESS_MASTER_SECRET。服务的预检和启动后探针均成功才算启动完成。升级失败时脚本尝试恢复上一个程序目录，数据库和系统配置的恢复需另行操作。

```sh
sudo systemctl status agent-harness-v2 agent-harness-v2-backup.timer
sudo journalctl -u agent-harness-v2 -n 100
sudo systemctl start agent-harness-v2-backup.service
curl -fsS http://127.0.0.1:8787/api/v2/health
```

## 反代与验收

使用 Caddyfile 时为 Caddy 服务配置 O_AGENT_DOMAIN 并将域名解析到主机。使用 nginx.conf 时替换域名和证书路径，在 http 上下文加载配置，先运行 nginx -t。两份模板均支持 WebSocket 与 SSE，修改服务端口时同步调整反代。非默认跨域前端需设置 HARNESS_CORS_ORIGINS。为云端浏览器单独配置 HARNESS_BROWSER_ORIGINS，逐个允许完整来源。

- health 模式校验 /api/v2/health 的 JSON、云端类型和匿名鉴权要求。
- preflight 模式以服务用户执行内核实际使用的 bwrap 挂载和网络隔离参数，验证工作区写入与敏感环境变量清除，并通过 chrome://sandbox 检查 Seccomp-BPF。
- smoke 模式检查未携带令牌时受保护接口返回 401，再检查鉴权、事件链、bwrap 和无头浏览器页面渲染。隔离预检失败时检查内核用户命名空间、AppArmor 日志、浏览器路径及 seccomp 配置。保留沙箱和非 root 运行方式。

## 备份与恢复

Compose 启动后立即备份并每 24 小时再执行。systemd 首次部署后备份一次，每天 03:15 后随机延迟最多 15 分钟再次备份。默认保留最近 14 份完整 SQLite 快照。脚本使用 node:sqlite 在线备份，完成 integrity_check 并查询 sessions 表后才改名发布。systemd 输出目录为 /var/backups/o-agent，Compose 使用 backups 卷。需把备份安全复制到独立主机。

恢复时停止服务及备份任务，先另存原数据目录和环境文件，将选定快照校验后放入空目录作为 harness.db，避免与旧的 -wal、-shm 混用。恢复同一时点的工作区、CAS、插件及原主密钥，核对服务账号读写权限后重启并执行 smoke。SQLite 快照只覆盖数据库，无法单独恢复工作区文件或密钥。
