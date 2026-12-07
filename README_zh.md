# `cloud-ide-bridge` (`cide`)

[English](README.md) | 简体中文

基于浏览器桥接与 VS Code Transfer Bridge 扩展的远程云端 IDE（`code-server` / 云端 VS Code）命令行自动化工具，通过本地已授权的 Chrome Profile 以 JSON 协议安全执行命令、读写文件与双向传输。

## 核心特性

- **双通道混合执行架构**
  - **Bridge Webview 高速通道**：通过内置 `cide-transfer-bridge` VS Code 扩展（`dist/cide.cide-transfer-bridge-0.1.0.vsix`）提供原生子进程执行、`workspace.fs` 原子文件读写与分片 SHA-256 校验传输，无需抢占焦点或依赖终端。
  - **xterm 终端兜底通道**：当远端尚未安装 Bridge 扩展时，自动回退至 xterm.js 终端粘贴与 `__CIDE_START_*` / `__CIDE_END_*` 回执协议，保证基础能力可用。
- **可插拔平台适配器（Platform Adapter）**：将入口 URL 校验、任务路由、Workbench Frame 识别、Origin 校验与登录/SSO 页面分类抽离为 7 方法 Adapter 接口（默认 `adapters/generic-codeserver.mjs`，并提供 `adapters/custom-sso-example.mjs` 模板，也支持加载任意本地 `.mjs` 适配器）。
- **硬超时与状态机保护**：所有 CLI 命令均有硬性超时上限（只读诊断 3 秒，常规命令 110 秒，`run`/`transfer` 为 `--timeout-ms + 50 s`），配合任务日志与写入前哈希校验，绝不盲目重试有副作用的操作。

## 快速开始

本地需要 Node.js 22.12 或更新版本，以及 Google Chrome。优先从 npm 官方 registry 安装 CLI。

```bash
export CIDE_INSTALL="$HOME/.local/share/cide-quickstart"
npm install cloud-ide-bridge@0.1.1 --prefix "$CIDE_INSTALL" --registry https://registry.npmjs.org/
export PATH="$CIDE_INSTALL/node_modules/.bin:$PATH"
```

如果无法从 registry 安装，请下载[发布版 tarball](https://github.com/Steooenwolf-666/cloud-ide-bridge/releases/download/v0.1.1/cloud-ide-bridge-0.1.1.tgz)，并用下面的命令替换上面的 `npm install`。如需从源码打包，先安装 `zip`，再在源码目录运行 `npm pack`。

```bash
npm install --prefix "$CIDE_INSTALL" /path/to/cloud-ide-bridge-0.1.1.tgz
```

在 Windows PowerShell 中，从 npm 官方 registry 安装，然后运行 `cide --version` 和 `cide --help`。两条命令都应显示版本 `0.1.1`。

```powershell
$cideInstall = Join-Path $env:LOCALAPPDATA 'cide-quickstart'
npm.cmd install cloud-ide-bridge@0.1.1 --prefix $cideInstall --registry https://registry.npmjs.org/
$cide = Join-Path $cideInstall 'node_modules\.bin\cide.cmd'
& $cide --version
& $cide --help
```

在 `code-server` 主机上安装 npm 包自带的 [Transfer Bridge VSIX](#transfer-bridge-vsix-安装说明)。把示例 URL 和 `/workspace` 替换为你的 IDE 地址和服务器上已有工作区的绝对路径。

```bash
CIDE_ROOT=/workspace
cide setup \
  --entry-url "https://ide.example.com/?folder=%2Fworkspace" \
  --profile "$HOME/.config/cide/profiles/cloud-ide-bridge-default"
cide login
```

如果 `cide login` 返回 `login_required`，在 CIDE 打开的 Chrome 窗口中登录。如果 VS Code 提示信任工作区，只在你信任其内容时确认。再运行一次 `cide login`，确认 `data.status` 为 `ready`。

```bash
printf '%s\n' "printf '%s\\n' 'cide-onboarding-ok'" 'mkdir -p incoming' > cide-command.sh
cide run --root "$CIDE_ROOT" --command-file ./cide-command.sh
```

回执里的 `data.output` 应为 `cide-onboarding-ok\n`，`data.exitCode` 应为 `0`，并包含 `data.bridgeInstanceId`。要检查文件传输，上传一个新文件，再下载到另一个本地目录。

```bash
printf '%s\n' 'cloud-ide-bridge onboarding transfer' > cide-sample.txt
mkdir -p downloaded
cide transfer upload --root "$CIDE_ROOT" --source ./cide-sample.txt --path incoming
cide transfer download --root "$CIDE_ROOT" --file incoming/cide-sample.txt --destination ./downloaded
cmp ./cide-sample.txt ./downloaded/cide-sample.txt
```

## 配置文件（`~/.config/cide/config.json`）

可通过环境变量 `CIDE_CONFIG` 与 `CIDE_STATE_DIR`（默认 `~/.local/state/cide`）覆盖默认路径：

```json
{
  "version": 1,
  "adapter": "generic-codeserver",
  "entryUrl": "https://ide.example.com/?folder=%2Fworkspace",
  "allowedOrigins": ["https://ide.example.com"],
  "defaultRoot": "/workspace",
  "maxActiveTasks": 2,
  "profiles": [
    {
      "id": "default",
      "path": "/Users/you/.config/cide/profiles/cloud-ide-bridge-default"
    }
  ]
}
```

- `adapter`：`"generic-codeserver"`（默认）、`"custom-sso-example"`，或指向自定义 `.mjs` 适配器模块的路径。
- `allowedOrigins`：受信任的 Frame Origin 列表（默认取 `entryUrl` 的 origin）。
- `defaultRoot`：未传 `--root` 时的默认远端工作目录（默认 `"/workspace"`）。

## Transfer Bridge VSIX 安装说明

按上文安装后，VSIX 位于 `$CIDE_INSTALL/node_modules/cloud-ide-bridge/dist/cide.cide-transfer-bridge-0.1.0.vsix`。将它复制到 `code-server` 主机，再在主机上运行 `code-server --install-extension /path/to/cide.cide-transfer-bridge-0.1.0.vsix`。如果使用源码，可运行 `npm run build:bridge` 将 VSIX 生成到 `dist/`。

在托管或容器化 `code-server` 环境中安装 `dist/cide.cide-transfer-bridge-0.1.0.vsix` 时，请先检查正在运行的 `code-server` 进程启动参数（例如 `ps -ef | grep code-server`），确认其是否指定了自定义的 `--extensions-dir` 与 `--user-data-dir`，并在执行 `code-server --install-extension` 时传入相同的目录参数。如果 VSIX 安装到了默认目录而非服务端实际加载的 `--extensions-dir`，`cide` 会回退到 xterm 通道，`status` / `doctor` 会提示 `transfer_bridge_inactive`，文件传输会返回 `transfer_bridge_unavailable`。

## 验证命令

```bash
npm run verify:fast     # 离线语法检查、Skill/Fixture 一致性校验与单元测试
npm run test:browser    # 基于本地 Chrome 与离线 HTML Fixture 的浏览器集成测试
npm run audit:prod      # 生产依赖安全审计
npm pack --dry-run      # 预演打包产物清单
```

更多架构与验证细节请参见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) 和 [docs/AI-BLUEPRINT-SOP.md](docs/AI-BLUEPRINT-SOP.md)。

## 开源协议

MIT
