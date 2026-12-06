# `cloud-ide-bridge` (`cide`)

基于浏览器桥接与 VS Code Transfer Bridge 扩展的远程云端 IDE（`code-server` / 云端 VS Code）命令行自动化工具，通过本地已授权的 Chrome Profile 以 JSON 协议安全执行命令、读写文件与双向传输。

## 核心特性

- **双通道混合执行架构**
  - **Bridge Webview 高速通道**：通过内置 `cide-transfer-bridge` VS Code 扩展（`dist/cide.cide-transfer-bridge-0.1.0.vsix`）提供原生子进程执行、`workspace.fs` 原子文件读写与分片 SHA-256 校验传输，无需抢占焦点或依赖终端。
  - **xterm 终端兜底通道**：当远端尚未安装 Bridge 扩展时，自动回退至 xterm.js 终端粘贴与 `__CIDE_START_*` / `__CIDE_END_*` 回执协议，保证基础能力可用。
- **可插拔平台适配器（Platform Adapter）**：将入口 URL 校验、任务路由、Workbench Frame 识别、Origin 校验与登录/SSO 页面分类抽离为 7 方法 Adapter 接口（默认 `adapters/generic-codeserver.mjs`，并提供 `adapters/custom-sso-example.mjs` 模板，也支持加载任意本地 `.mjs` 适配器）。
- **硬超时与状态机保护**：所有 CLI 命令均有硬性超时上限（只读诊断 3 秒，常规命令 110 秒，`run`/`transfer` 为 `--timeout-ms + 50 s`），配合任务日志与写入前哈希校验，绝不盲目重试有副作用的操作。

## 快速开始

```bash
# 1. 安装依赖（需 Node >= 22.12）
npm install

# 2. 初始化配置（指定云端 IDE 入口与专用 Chrome Profile 目录）
node bin/cide.mjs setup \
  --entry-url "https://ide.example.com/?folder=%2Fworkspace" \
  --profile "$HOME/.config/cide/profiles/cloud-ide-bridge-default"

# 3. 检查登录状态（未登录时会自动截取登录页截图并返回路径）
node bin/cide.mjs login

# 4. 在云端工作区执行命令
node bin/cide.mjs run --root /workspace --command "uname -a"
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

从源码检出时，运行 `npm run build:bridge` 生成 VSIX。构建需要 `zip`。npm 包已经包含 VSIX。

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
