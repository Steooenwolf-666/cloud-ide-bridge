# AI 交互云端 IDE 架构蓝图与标准操作流程（SOP）

本文档面向需要在任意云端 `code-server` / 云端 VS Code 环境中复现或接入 `cloud-ide-bridge`（`cide`）的开发者与 AI Agent，说明其核心设计原则、适配器扩展方式与四层验证标准。

## 1. 架构设计原则

1. **只暴露语义工具，不暴露底层浏览器操作**
   上层 AI Agent 通过 `cide run`、`cide job`、`cide file`、`cide transfer`、`cide login`、`cide doctor` 等确定性 JSON 接口与远端交互，不直接操作页面 DOM 或坐标点击。
2. **双通道执行与无感降级**
   - **优先走 Bridge Webview 通道**：通过 `cide-transfer-bridge` 扩展在远端 Node 侧执行命令、原子读写文件与分片校验传输。
   - **缺失时降级 xterm 通道**：通过终端粘贴与 `__CIDE_START_*` / `__CIDE_END_*` 回执边界解析执行结果，保证零扩展依赖下仍可工作。
3. **写操作前校验与未知状态拒绝盲重试**
   - `file update` / `file delete` 必须携带 `file read` 返回的 `--expected-hash`。
   - 结果未知时，先用 `cide status` 定位原操作，再按类型用 `file check`、`transfer check` 或 `job status` 核对。`doctor` 只诊断工具状态。缺少原操作证据时，停止并报告，避免重放写操作。

## 2. 接入自定义云端 IDE / SSO 门户（Adapter 模式）

对于带有自研 SSO 登录页、Shadow DOM 弹窗或特殊 URL 路由的云端 IDE，无需修改 `cide` 核心代码，只需在仓库外（例如 `~/.config/cide/company-adapter.mjs`）实现以下 7 个接口并在 `config.json` 中配置 `"adapter"`：

- `validateEntryUrl(url, config)`：校验入口 URL 合法性并规范化返回。
- `buildTaskUrl(entryUrl, root, ownerToken)`：生成带工作目录与 `cide_owner` 归属标记的任务 URL。
- `verifyTargetUrl(targetUrl, root, ownerToken)`：校验当前标签页 URL 是否仍归属于该任务。
- `isWorkbenchFrame(frame)`：判定某个 Frame 是否已进入 VS Code / code-server 工作台。
- `verifyFrameOrigin(frameUrl, config)`：校验工作台 Frame 的 Origin 是否在 `allowedOrigins` 白名单内。
- `classifyPortalState(frames, entryUrl)`：将非工作台页面分类为 `login_required`、`sso_expired`、`sso_page`、`portal_error`、`blank` 或 `unknown`。
- `advanceLoginSurface(frame, helpers)`：在需要人工登录前，自动完成前置确认弹窗点击或切换至二维码登录页等幂等动作。

## 3. 四层验证闭环

1. **L1（去敏与静态门禁）**：全仓关键字扫描确认无私有域名/路径泄漏；执行 `npm run check && npm run check:skill && npm run check:fixture && npm run audit:prod && npm pack --dry-run`。
2. **L2（离线单元测试）**：执行 `npm run test:fast`，覆盖 Adapter 契约、配置解析、回执协议、文件与传输逻辑、CLI 参数与退出码。
3. **L3（浏览器与离线 Fixture 集成测试）**：执行 `npm run test:browser`，在本地 Chrome 上验证多 Frame 探测、登录截图、Bridge 与 xterm 通道行为。
4. **L4（环境隔离检查）**：确认 `cide` 的配置（`~/.config/cide/`）与状态（`~/.local/state/cide/`）与其它本地工具完全隔离，互不干扰。
