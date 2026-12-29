# Windows x64 分发

在仓库根目录使用 Node.js 22.16+，执行 `npm ci` 和 `npm run build:desktop`。仅需便携版时，执行 `npm run build` 后再运行 `npm -w @harness/desktop run package:zip`。首次打包需要下载 Electron 与 NSIS 工具，后续可复用已校验的 Electron 缓存。

- release/desktop/O-Agent-Windows-x64.zip 可解压运行。构建阶段将它解压到全新的临时目录，用独立用户配置静默启动，验证 SQLite 文件、渲染、IPC、鉴权与事件链。通过 `npm -w @harness/desktop run smoke` 可重复测试。
- release/desktop/O-Agent-Setup-x64.exe 是当前用户安装包。CI 在临时目录安装，再执行同一启动验证并卸载。构建同时输出 SHA-256 文件和 windows-update.json。
- 两种运行方式共用 Electron 的用户数据目录，均不要求系统 Node。可从托盘打开数据目录、设置登录静默启动、检查更新和退出后台。关闭窗口保留托盘，使用 --silent 可直接启动到托盘。启动失败可在诊断页重试或打开数据目录。
- 托盘从当前项目 GitHub Releases 的 latest/download 读取更新清单。仅比较稳定三段版本，升级前需要确认；校验下载的 SHA-256，检测到运行中任务则取消切换。便携版升级将安装当前用户版本，原便携文件保留。安装版保留数据。更新清单和安装包来自同一发布源，校验不提供独立的发布者身份证明。
- 当前产物未签名。发布时同步更新桌面版本号和 vX.Y.Z 标签，确保版本与清单一致。release 工作流在发布前核对归档、清单与源提交。本地未提交的工作树在 BUILD-INFO 中附带 -dirty，不能作为已验证标签发布。
