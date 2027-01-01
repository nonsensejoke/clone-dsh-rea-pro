# REA 会话开关（本地改造版）

这是基于 `dsh-rea-pro@1.0.5` 的本地替换包，包名仍为 `dsh-rea-pro`，版本为 `1.0.6-session.2`。不是上游正式发布版本；保留原许可证，新增代码与原创图标同为 MIT。

## 行为

- 输入框左侧的「REA 本会话开／关」只控制当前会话使用本插件的 `rea` 接入。
- 新主会话默认关闭。新委派子 Agent 首次创建初始化时，在首个模型请求前复制**直接父会话**已提交的开关；此后双方独立。
- 普通 `subagent`、委派式 fork 和通过标准 DSH 委派路径创建的 Agent Teams 队员适用同一规则。规划中的队员以实际创建会话时为准，而不是登记 roster 时。
- 恢复会话、继续旧队员、重派任务不会重新继承。新建的普通侧聊／回退分支不是委派子 Agent，默认关闭。外部进程型代理不在继承保证范围内。
- 队员已结束执行、当前只是在查看其会话时，仍可单独开／关已经初始化的 REA 设置。界面显示「已保存」，下次继续队员时应用自己的新设置；修改不会唤醒队员，也不会仅为冷会话启动或重连 REA。
- 若保存设置时队员恰好恢复，持久化完成前会屏蔽其 REA 工具和资源入口，首个步骤等待该次保存结果；恢复不会覆盖手动设置。
- 开关意愿与后台就绪状态分开：开启不代表已经连接成功；失败有重试入口，连接中仍可关闭。
- 队员已有的工具 allow/deny、沙箱与审批限制不变。开启 REA **不授予被其他策略禁止的工具**，也没有供模型自行开启的工具。
- 关闭立即阻止尚未开始的 REA 调用；已经发出的调用允许完成并保留正常记录，不强杀共享进程。
- 两个浏览器页面写同一会话时使用 revision 检查。冲突只刷新，不自动重放写请求。
- 「?」可用键盘展开作用范围、初始化来源和错误详情。切换会话会中止旧的查询与轮询；窗口恢复焦点／可见时刷新稳定状态。

## 必须了解的边界

1. **`rea-remote` 不受此按钮控制。** 它的工具、加载入口、说明和资源连接保持原状。因此按钮关闭不等于“禁用所有 REA 接入”。
2. **这是会话可用性隔离，不是分析环境隔离。** 所有开启的会话仍共享一个 REA 后台和 MCP 连接。当前目标、证据、分析引擎等状态可能共享，不能据此假定多个会话可安全并行分析不同目标。
3. 通用 MCP 资源服务器提示仍可能列出 `rea`，但关闭的会话尝试列出／读取该服务器资源会被 guard 拒绝。为了不重写其他 MCP 插件的全局提示，本版不隐藏这条通用名称提示。
4. 关闭不会擦除历史工具结果、已经发送的 schema 或既有对话。后续步骤按当前策略更新，旧内容不能被“收回”。
5. 本版继续使用 eager 工具注册，不改变 `rea-remote` 的按需加载方式。
6. HTTP 开关为已认证 owner 专用；非 owner（即使可观看某个会话）也不能通过这两条路由切换。GET 与 POST 都不激活冷会话。已有初始化记录即可查询、修改；完全没有记录的会话仍需先经正常创建／打开流程初始化，不接受任意 ID 自动建记录。

## 持久化与升级

状态由 DSH `storageDomain` 保存，domain 为 `rea_session_switch`，`sessions` 表按 Session ID 记录：

```json
{
  "schemaVersion": 1,
  "enabled": false,
  "origin": "default",
  "revision": 1,
  "initializedAt": 0
}
```

继承记录附带 `parentSessionId`，`origin` 为 `inherited`；用户写入后为 `user`，保留原始父级与初始化时间。每次写入成功后才发布新状态。未知持久化结果、畸形记录或存储不可读时不回退为开启；修复存储并重新加载插件前可能需要保持停用。

旧版的全局状态文件**不读取、不覆盖、不自动迁移成所有会话开启**。升级后没有新记录的旧会话也默认关闭，需要按需重新开启；已有的会话级记录优先。不要用另一个 DSH 进程同时写同一 profile 状态，本版 revision 不是跨进程 CAS。

## 连接与资源占用

保留常驻预热，首次有人开启时才向共享管理器注册工具。关闭一个会话不会注销其他会话仍在使用的连接；无活跃开启会话、无在途调用后等待空闲窗口退出。已保存但没有活跃 Agent 的“开”状态不会让进程永久驻留。

配置保留：`serverName`（默认 `rea`）、`agentsPath`、`nodePath`、`tools: core|all`、`toolFamilies`、`outputSchemas: off|compact`、`prewarm`、`idleExitMs`、`warmTimeoutMs`、`primeTimeoutMs`、`startupTimeoutMs`、`closeTimeoutMs`、`stopGraceMs`、`toolCallTimeoutMs`。同时可设置 `cleanupTimeoutMs`、`killTimeoutMs`、`managerTimeoutMs`。本版拒绝将 `serverName` 设置为 `rea-remote`。

仅选择本机已安装且符合 REA engines 的 Node，不下载解释器或分析引擎。预热、重连与卸载均有预算；无法确认连接清理／进程退出时拒绝再次挂载并提示重启 Host。

## HTTP 接口（不兼容旧的全局请求）

- `GET /dsh-rea/status?sessionId=<id>`
- `POST /dsh-rea/toggle`，`Content-Type: application/json`，body：`{ "sessionId": "...", "enabled": true, "expectedRevision": 1 }`

响应包括 `ok, sessionId, scope, enabled, resident, ready, stage, revision, origin, parentSessionId?, error?, backend, independentServers`。POST 成功意味着意愿已经持久化，不代表连接已完成；就绪以随后 GET 的 `ready` 为准。`resident: false` 表示没有运行中的 Agent，通常为 `stage: saved, ready: false`；此时 `enabled` 仅为保存的意愿，不应轮询等待连接或自动重连，也不将其他活跃会话的后台错误当作该冷会话错误。旧响应缺少 `resident` 时前端保留原行为。

缺少会话 ID、错误类型／超大 body 均拒绝。修订冲突为 HTTP 409 / `REA_STATE_CONFLICT`；没有初始化记录的会话为 409 / `REA_SESSION_NOT_READY`，不再仅因 Agent 未驻留而拒绝。请求 body 读取后、串行写入获得执行权时都会复核 owner 的有效性。成功持久化的操作不会因浏览器随后断开而回滚。

## 安装与回滚

**本次交付没有安装到运行中的 desktop profile，也没有改生产开关。**

本包与原插件同名、Host row 仍为 `rea-host-control`、UI cell 仍为 `rea-toggle`，应通过 DSH Plugin Manager **替换原包**，而不是再插入第二个 Host row。安装到当前 profile 前应另行确认；不要手工改 profile 的 manifest 或 patch，不要在 profile 内运行包管理器。

兼容基线：DSH `0.4.0-rc.2`，声明范围 `>=0.4.0-rc.2 <0.5.0`；其他版本未逐一验证。DSH 提供的 peer 标记为 optional，避免包管理器另装一套 Harness；运行时仍必须能由 Host 解析它们。运行依赖 `rea-agents ^6.8.0` 沿用上游；若安装提示 Frida 等 build scripts，需要用户单独批准，不能自动执行。

将来安装确认后，应在现有 GUI 刷新并实测两个主会话及真实 Agent Teams 队员，不启动替代 Web 服务。卸载／回滚也通过 Plugin Manager，可选择已保留的 `1.0.6-session.1` 包，或原版 `dsh-rea-pro@1.0.5`。本次不修改持久化 schema，已有会话状态可继续使用；回滚到上游原版也无需删除 domain，但原版不会读取它。注意原版仍使用旧全局开关状态，回滚后应核对它的全局开关。

## 开发验证

纯状态、HTTP、后台与前端逻辑测试不需要启动真实 REA：

```sh
node --test test/session-state.test.js test/http.test.js test/backend.test.js test/client.test.js
```

要针对已安装的 DSH 运行真实 Cordis／工具注册表／提示装配测试，请提供 `DSH_INSTALL_DIR` 并使用匹配的运行时；Desktop ASAR 必须使用 Electron：

```sh
ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --import ./test/dsh-loader.js --test test/*.test.js
```

测试 resolver 只影响测试进程，不安装依赖或修改宿主模块。常规测试不启动 GUI、REA 分析、任务或 Agent Teams。真实 REA 测试为显式 opt-in，覆盖范围以交付的验证报告为准。

## English summary

This local replacement adds a per-session, revision-safe REA switch. Newly delegated in-process children copy the direct parent's committed switch once during first creation; later parent changes and child continuation do not change that snapshot. Existing tool restrictions remain authoritative. The independent `rea-remote` connection is untouched. A shared daemon and connection are retained: this is availability gating, not isolation of analysis targets or evidence. Installation into the running profile requires a separate confirmation.

Version `1.0.6-session.2` also permits editing an initialized child's saved setting after its Agent has stopped. This does not wake the child or start REA. The UI reports “Saved” until continuation; a concurrent resume uses the acknowledged setting, never a stale inherited snapshot.
