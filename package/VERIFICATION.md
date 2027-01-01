# Verification / 验证记录

## 环境与范围

- 基线：安装版 DSH `0.4.0-rc.2`，Electron `44.11.5` / Node `24.22.3`。
- 上游 REA 插件：`dsh-rea-pro@1.0.5`；本地修复版：`1.0.6-session.2`。
- 真实后台测试使用本机已有 `rea-agents@6.10.1`。
- 未安装或部署到当前 desktop profile；未修改生产配置、当前开关或独立 `rea-remote`。

## 本次修复：已结束队员会话不能独立切换

根因是旧版 POST 路径将“可编辑已保存设置”错误地等同于“必须有驻留 Agent”。主代理先用两个回归复现，旧代码均返回 HTTP 409 / `REA_SESSION_NOT_READY`。

本版允许已初始化的冷会话保存开／关，不初始化任意 ID、不创建或恢复 Agent、不仅为冷会话启动／重连后台。响应提供 `resident: false, stage: saved, ready: false`；UI 显示“已保存”，不将其当作连接失败，不轮询到超时，也不将“刷新”重放为 POST。父会话、兄弟队员与 `rea-remote` 不变。

写入期间按 Session ID 屏蔽 REA 能力，覆盖中途恢复的新 Agent；首个步骤等待已在执行的保存结果。恢复初始化及权限刷新均重新读取权威已提交记录，避免旧继承快照覆盖手动选择。写失败的错误围栏跨同一 Host 内的 detach/resume 保留，不被修订冲突清除；成功确认的写入才能清除。已补临时初始化读取失败可恢复、异常出口不会遗留 pending/saving 状态的回归。

**最终本版完整测试连续三轮均为 158 tests / 157 passed / 0 failed / 1 skipped。** 跳过项只是不默认启动的真实 REA smoke，本次随后显式执行 **1/1 passed**。独立审查员另跑真实 DSH 的 Host/runtime/client 子集 **56/56 passed**，最终代码及非视觉 UX 审查通过。

新增测试覆盖真实 Cordis 的 `agent/disposed` + scope.dispose 后通过 owner HTTP 保存两方向、不唤醒/不增后台注册、未知 ID 拒绝、冲突不重放、恢复不重新继承、enable/disable/失败写与恢复交错、跨恢复错误锁存、初始化恢复、准备阶段异常清理，以及冷状态反馈与取消请求。

此次问题已用实际安装版 DSH 的事件、注册表与插件入口精确复现和验证，因此未另行启动生产 Agent Teams，也未安装到当前 profile。真实 Agent Teams 完整排程／GUI 点击验收仍需在用户确认更新候选后进行；不能将夹具测试描述成生产组队端到端通过。

## 保留的上一版自动化覆盖

上一版（`1.0.6-session.1`）交付时完整回归为 138 tests，137 passed，0 failed，1 skipped；真实 REA smoke 另行显式运行 1/1 passed。原有覆盖全部保留在本版完整测试中。全部 JavaScript 语法检查、双语元数据、exports 文件存在性和 Host peers 不自动安装检查通过。

会话恢复后的复核曾发现预热测试的时序不稳定：测试等待 setImmediate 后假设 10ms 空闲窗口尚未结束，机器繁忙时该假设不成立。已仅将两项空闲窗口测试改为注入可控时钟，精确验证截止前仍运行、截止时退出，以及反复零引用不推迟退出；产品运行时代码未因此修改。修复后连续三轮完整回归均为 137 passed / 0 failed / 1 opt-in skipped。恢复后的安装版仍为 DSH `0.4.0-rc.2`。

纯测试覆盖状态初始化／直接父级快照／恢复不覆盖、按会话串行写与修订冲突、畸形与隔离存储错误、HTTP owner 检查和 body／参数边界、前端请求取消与超时、409 反馈、不重放写操作、恢复焦点／可见时的只读刷新，以及后台启动／预热／重连／引用计数／确认清理。

运行时测试使用已安装 DSH 的真实 Cordis、ToolsService、NativeToolRegistry、SystemPrompt；仅会话实体、持久化适配器、部分投影和后台为可控夹具。已覆盖：

- 两主会话的 schema 与真实 dispatch 隔离，独立 `rea-remote` 的 dispatch 不受影响。
- 子级／多级继承快照、恢复保留，以及队员 allow/deny 交集不被重新开启绕过。
- PTC-like 入口下的底层注册仍受屏蔽；此项不是完整生产 PTC 端到端验收。
- 目录变更重入时最终屏蔽完整；存储故障不能被后续 stale-revision 请求解锁。
- 在途调用引用计数，以及**真正 Cordis fiber.dispose** 时守卫直到后台清理完成仍有效。

独立安全审查发现并回归修复了：缓存绕过存储隔离、修订冲突清除错误围栏、tools/change 重入漏更新、body 流式读取后 owner 失效、启动失败清理，以及 Cordis 顶层 effects 并行卸载导致 guard 提前撤销。最终采用 exact-disposer 单一有序 composite effect；审查员独立实证 observer、backend 注入和 resource guard 均延迟到清理完成后释放。

实际 Host 入口也经动态 import／真实 Cordis fiber 加载并验证 domain schema、现存 Agent 初始化、创建事件继承、恢复与普通分支区别、真实 fiber.dispose 收尾、路由冲突时的失败清理。这些测试未使用生产 Agent 会话或生产持久化目录。真实入口检查同时发现并修复了 storage domain 名称必须使用下划线的问题。

## 真实 REA 隔离握手

Opt-in 测试 `test/real-rea.test.js` 默认跳过，只有 `REA_REAL_SMOKE=1` 才执行。它启动独立 REA HTTP 子进程和独立 Cordis／真实 MCP manager/client，不连接当前 GUI 或生产 manager。

已由后台实现者与集成者分别显式执行成功。本次修复末轮独立进程报告：

- 263 个 raw tools = 真实 manager 的 263 个工具 = 私有 NativeToolRegistry 的 263 个 eager 注册。
- 1,639 ms ready；REA server instructions 的 MCP 归属 section 已出现。
- 9 次 HTTP 请求均为 literal loopback；只含 initialize、initialized、tools/list、server-discover，无 `tools/call`，未打开二进制或进行分析。
- 显式 await backend.dispose 后，manager row 与工具全部撤销、pendingTimers 为 0、自有子进程退出，独有临时目录清理完成。
- 子进程环境／缓存／配置／临时目录隔离，并限制其出站网络；测试进程也拒绝非 literal-loopback fetch。

## UI/UX 与尚未覆盖的内容

完成独立 UI/UX 源码审查并修复：稳定状态刷新、409 原因区分、错误优先级、重试期间保留控件、固定 switch accessible name、可键盘展开的说明、精确继承范围文案。前端测试没有渲染 React/DOM，不能作为真实视觉验收。

最终焦点修复让已持焦的重试控件保留到用户主动离焦；pending 使用 aria-disabled 和事件 guard，不通过 native disabled 触发不可预测 blur。成功后保留为“刷新”，不使用 autofocus／强制 focus，不在会话切换后抢焦点。UI/UX 审查员最终源码复核通过，本版前端 helper/static/controller 测试 **31/31** 通过。

**未验证／不宣称通过：**候选在当前 GUI 的真实渲染、明暗主题布局、窄屏与真实辅助技术；生产 Agent Teams 真实排程／恢复端到端链路；多会话并行分析不同目标的 REA 内部状态隔离。候选尚未安装，现有 `rea-toggle` slot occupant 不是本次候选的运行证据。

通用 MCP resource roster 仍可能显示 `rea` 名称，关闭会话的实际资源调用被拒绝。历史工具结果不会被删除。状态存储和 revision 为单 Host，不是多进程协调协议。

## 复现

在源码目录执行：

```sh
ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --import ./test/dsh-loader.js --test test/*.test.js
REA_REAL_SMOKE=1 ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --test test/real-rea.test.js
```

真实 DSH 测试需要 `DSH_INSTALL_DIR` 指向匹配的安装；真实 REA 测试还需要本机已有 REA（具体环境变量见测试文件），不自动下载。测试代码保留在源码目录，不进入发布 bundle 的 runtime 文件列表。
