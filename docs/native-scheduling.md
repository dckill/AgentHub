# Codex 与 Claude 原生调度

运行中的旧 daemon 和客户端需要按版本升级后才能使用新能力。

## 用户操作

- 打开会话状态条或快捷操作里的「运行详情」。在线控制者可执行当前进程支持的操作，观察设备可读快照。停用或离线时以最后更新时间为准。未见入口时检查 runner 版本、控制权和运行方式。Claude 需要远程 stream-json 模式。
- 看到「等待审批」时核查具体权限、范围和会话。看到「等待回答」时填写问题。没有实际请求卡片时不能从状态文字授权。退回本机完成登录和秘密输入。
- 看到「回执不明」时先核对历史和队列。只有确认原操作没有生效时才重新提交。切换设备后应刷新详情，弃用旧确认框。
- Claude 的停止当前轮、撤回尚未交给 CLI 的待发消息、停止单个后台任务、结束会话各有独立作用范围。主轮结束时，后台任务仍可继续。转后台需要当前任务的工具调用标识。
- Codex「复制会话」可选仅保留提问或包含该轮回答。带图、富文本或同轮多次追问请选整轮。原生队列可以在空闲时立即执行，不能用作需要二次确认的草稿箱。
- 在 Codex 的 Git 变更入口或运行详情选择工作区、分支、提交或自定义审查。此操作在当前线程执行。需要用 Codex 复核 Claude 的交付时，使用下文的独立只读流程。
- 后续消息设置支持测试或审查报告。Claude 还可选择目录中的角色、轮数和美元上限。设置在空闲时修改，清除可恢复默认。模型返回的 `passed` 只表示模型判断，合并代码前仍需检查实际测试证据。
- 新面板提供中文、英文文案，未覆盖的语言使用英文回退。部分来自 runner 的故障提示为中文。

## 数据流与状态归属

```text
App / agenthub-agent
  └─ 会话控制权、请求 ID、加密 RPC
       └─ Server 按账号和会话路由
            └─ runner 校验控制版本、代次、能力、对象标识
                 ├─ Codex App Server   thread / turn / item
                 └─ Claude stream-json request / task / run
                     └─ 显式只读复核 → 独立 Codex exec
runner → 加密 AgentState.native / metadata / 会话事件 → Server → 各观察端
```

- [Wire](../packages/agenthub-wire/src/nativeRuntime.ts) 维护可选状态和严格的操作联合类型。[RPC](../packages/agenthub-wire/src/rpc.ts) 将 `native-action` 归入受控会话方法。请求为 `{generation, action}`，应答 `{ok:true}` 表示已处理指令。队列启动、审查和复核的业务结果另看轮次、任务和报告。客户端不能透传任意原生命令、线程、可执行文件或环境。
- [App](../packages/agenthub-app/sources/components/NativeRuntimeSheet.tsx) 展示快照，[控制层](../packages/agenthub-app/sources/sync/nativeControl.ts) 检查账号、控制权与运行代次。服务端沿用授权与中继，runner 在解密后复核。相同 RPC ID 沿用现有重放保护。分叉、队列和复核另有业务 ID，缓存有范围和容量限制。跨进程、过期或换 ID 的请求不能假设全局恰好一次执行。
- [Runtime](../packages/agenthub-cli/src/native/runtime.ts) 在会话范围注册处理器，写操作串行，刷新独立限制为一个在途请求。高频输出按 250 ms 合并，重要切换立即提交。网络慢时只保留一份在途和一份最新的待发原生快照，审批和正式消息走各自的可靠写入路径。草稿最多 4096 字符，任务最多 128 项，队列最多 200 项，终端最多 100 项。正式内容沿用会话事件与原有持久化链路。快照不能恢复完整历史，持久化事件仍在提交后广播。
- 断开运行代次后禁止继续下令。正常关闭撤销处理器、清空能力和临时输出，仍在运行的任务标为失联。归档和 runner 退出沿用原有轮次收口和 thinking 清理。硬退出时可能只留下最后快照，必须结合在线状态判断。
- [加密边界](encryption.md) 保持不变。只从初始化回执提取展示字段。禁止记录完整回执、会话密钥、账号对象或环境。新增快照仍走整份状态的端侧加密与同步，灰度时观察大队列下的载荷、写入频率和重试次数。

## 24 项实现对照

“按能力”表示协议、版本、运行模式或账号可能关闭该功能。“实验”表示在受支持的机器上使用前应完成灰度核验。

| 编号 | 入口与行为 | 边界及故障处理 |
| --- | --- | --- |
| 01 | [Codex 分叉](../packages/agenthub-cli/src/codex/codexThreadFork.ts) 先解析源轮。整轮用 lastTurnId。仅提问从上一轮分叉后注入文本，首轮从空线程开始。 | 只有已完成的单次纯文本提问可以无损截取。仅已识别的旧协议允许在副本上 rollback。源历史不截断。带操作 ID 的请求，在同一机器身份和密钥下可复用约 24 小时内保留的加密副本结果。副本创建与启动分开判定。 |
| 02 | [Claude Query](../packages/agenthub-cli/src/claude/sdk/query.ts) 异步登记请求，持续读 stdout，取消会终止对应回调。 | 迟到、重复请求受限去重。退出拒绝未决控制调用。中断回执超时 3 秒，其他出站控制 15 秒。 |
| 03 | Codex 追问记录插入、排队、失败或回执不明。按轮和消息 ID 查历史。 | 只有明确无对应活跃轮等可安全转交的情况才入下一轮。超时或断线不会自动再发。 |
| 04 | Codex 按进程、线程和轮次过滤通知。匹配的 completed 或原生历史终态驱动结算。 | 自动轮缺少终态时主动查历史。快速三次后按 5、10、20、30 秒退避，之后每 30 秒核对。等待期间暂缓下条输入，保留人工中止。 |
| 05 | Codex 保留数字及字符串请求 ID，resolved 精确撤卡。网络和文件系统授权按类确认，可以拒绝其一。 | 只回授请求中的已选子集，默认仅本轮，混合范围取较窄者。不会由这类授权切换全局免审批。 |
| 06 | Claude 关联本地消息和原生 UUID，interrupt 核对 still_queued 与 cancelled。 | 当前轮仍未结束时才升级为进程停止。撤回只处理已确认的本地待发 ID，保留新消息和隔离命令。 |
| 07 | [Codex 历史](../packages/agenthub-cli/src/codex/nativeHistory.ts) 读取元数据，按历史模式分页读取轮和长轮内的项。 | 游标循环保护、重叠去重、锚点回填，断线优先查未决轮。旧协议保留完整读取路径。 |
| 08 | 运行详情区分审批、输入、重试、执行、空闲、离线。Claude 写入失败会提示历史可能缺失。 | 重置废弃旧关联。单独的等待标识不创建请求。 |
| 09 | Claude 初始化读取回执外层及内层的未决许可、表单与对话，和实时请求共用 ID 去重。 | 手机重连依靠已有快照，避免重复初始化影响 hooks。旧进程的请求不能迁到新进程。 |
| 10 | [Claude 任务](../packages/agenthub-cli/src/native/claudeRuntime.ts) 按 task_id、run_id 和父任务合并，后台快照替换集合。 | 按 tool_use_id 转后台，按 task_id 单停，校验当前 run。禁用时撤下转后台操作。旧 CLI 缺 run_id 时识别能力有限。 |
| 11 | [Codex 任务](../packages/agenthub-cli/src/native/codexRuntime.ts) 处理协作调用和子 Agent 活动，映射父子线程、角色、状态和摘要。 | 只读跟踪，父轮中断不会伪装成单个子任务停止。 |
| 12 | Claude 读取模型、角色、命令目录，空闲边界尝试 setModel。展示请求值、确认值与实际值。Codex 处理模型重路由。 | 不支持动态切换、指定模型不在目录或其他配置同时变化时保留重启恢复路径。 |
| 13 | Codex 主动读取 Goal，合并变更事件，支持用户来源、暂停、继续和 token 预算。 | 忽略过期读取和旧版本。Claude 仅消费实际收到的 active_goal，保留旧附件映射。 |
| 14 | 计划按轮更新，差异走原有变更处理，按项合并文本和 MCP 进度。Claude 读取部分流。 | 草稿节流，在完成时校准，子任务文本不混入主回复。 |
| 15 | [表单](../packages/agenthub-cli/src/native/interaction.ts) 支持受限标量、必填、枚举与范围校验。工具许可和明确回答各自处理。 | URL、疑似秘密、无法验证的结构及未支持的用户对话类型拒绝或取消。OAuth 留在本机。 |
| 16 | Claude 可按需读上下文摘要和用量。Codex 读取账号限额并接收变化。 | 区分窗口、恢复时间、目标预算和费用上限。读不到限额时不能推算可用额度或切换账号。 |
| 17 | Codex 读取技能、MCP 状态和变更通知。Claude 消费命令变动，可按能力重载技能与插件。 | 只读探测独立失败，重载需控制者发起。插件局部失败显示提示。 |
| 18 | 实验。Codex 原生队列支持添加、查询、编辑、删除、改序、启动，变化后重拉。 | 需要稳定 clientUserMessageId。复杂输入禁止文本覆盖。按 ID 防止重复消费，不在本地消息队列再排一份。 |
| 19 | 实验。后台终端列出命令和归属，核对 processId 与 itemId 后逐个停止。 | 目标过期拒绝执行，不调用批量清理。 |
| 20 | [目录对照](../packages/agenthub-cli/src/native/catalog.ts) 可选读取 Codex thread/list 与 Claude 官方 SDK 的会话、消息和子 Agent。 | 有界采样，仅标注已知本地记录。内存加载状态不代表写锁。官方 Claude fork 只在隔离验收中启用，线上保留既有历史分叉。 |
| 21 | Codex review/start 以 inline 模式走现有轮次串行调度。 | 用户需要独立上下文时先复制会话。分叉共享文件，不提供工作区隔离。 |
| 22 | Codex outputSchema 与 Claude 结构化输出共用 summary、passed、findings 校验。 | 格式错误提示并停止自动处理，保留已有会话输出。独立复核的无效结果只保留有限摘要。 |
| 23 | Claude 可选已声明的 Agent、maxTurns（1–500）、maxBudgetUsd（大于 0，最多 10000）。 | 按 CLI 支持执行。Codex Goal tokenBudget 另计。未开放任意角色定义或 alpha taskBudget。 |
| 24 | 实验。[同机只读复核](../packages/agenthub-cli/src/native/delegation.ts) 由控制者指定 Claude 成功轮次，交给 Codex 独立进程。 | 单层，同一 AgentHub 数据目录仅一项并发，每来源轮一次。可停止。无自动递归、跨机复制和并行写入。 |

## Claude 交付后使用 Codex 复核

1. 确认当前 Claude 会话最近一轮成功且空闲，机器有 Git 仓库、可用的 Codex 本机登录和隔离选项。先在会话目录检查 `git diff --no-ext-diff --no-textconv <基准提交> -- .`。快照含该目录内所有已跟踪变更，可能混入他人改动。未跟踪文件不在范围内。
2. 在「运行详情」选择「交给 Codex 只读复核」，填写 7–64 位十六进制提交 ID 和交付摘要。先核对预览，再确认允许把差异及摘要发给本机 Codex 账号。终端控制端也可使用以下命令，示例里的变量需替换为实际值。

```bash
agenthub-agent status "$SESSION_ID" --json
agenthub-agent review "$SESSION_ID" --base "$BASE_SHA" --summary '检查队列重复消费及取消处理'
# 核对目录、基准、文件列表和字节数，将返回的 digest 赋给 DIGEST 后再提交
agenthub-agent review "$SESSION_ID" --base "$BASE_SHA" --summary '检查队列重复消费及取消处理' --digest "$DIGEST" --confirm
agenthub-agent status "$SESSION_ID" --json
```

3. 预览和提交均会申请会话控制权，可能影响其他设备。只有同时给出 `--digest` 与 `--confirm` 才会提交。RPC 结束后释放这次申请的控制。收到接受回执后查看任务状态和会话报告。摘要可能出现在本机命令历史中，禁止写入凭据。
4. 预览最多 128 个文件，拒绝空差异和超过 128 KiB 的补丁。摘要哈希同时绑定父会话、来源轮、目录、完整提交 ID、交付摘要和补丁。执行前重读并核对哈希，发生变化须重新核对。通过 stdin 交给临时目录中的 `codex exec`，限时 180 秒，禁用 shell、子 Agent、hooks 和网页搜索，忽略用户规则和配置。复核没有 Claude 的进程凭据，但会使用当前机器 Codex 的身份及相应额度。
5. 结果关联父会话、机器、来源轮、任务 ID、完整基准和快照 SHA-256。状态 completed 表示产出了合法报告，结论可能为未通过。相同请求重试复用该来源轮，同轮改参数会被拒绝。失败或停止也占用该轮的一次机会。没有自动重试、自动采纳或自动提交。模型消耗的费用以实际账号为准。

## 诊断与兼容

- 默认保持本地历史发现。要做只读对照，由机器运营者设置 `AGENTHUB_NATIVE_CATALOG_COMPARE=1`。同时设置 `AGENTHUB_CLAUDE_SDK_DIR` 为可信绝对目录，下面应有 `node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs`。该模块会被执行，只用机器方审核过的 SDK。缺包或查询失败退回本地。关闭对照可移除上述变量。不要从会话或项目配置加载 SDK。
- CLI 版本只提供线索。Codex 按线程读取结果开放队列、终端、Goal 和技能。Claude 使用初始化目录和二进制版本探测，2.1.x 从实测 206 补丁起开放更多操作。同版本在 bare、未登录或禁用后台任务的模式下也可能不支持。遇到未知能力优先保留现有对话能力。
- 机器侧可分别设置 `AGENTHUB_NATIVE_QUEUE=0`、`AGENTHUB_NATIVE_TERMINALS=0`、`AGENTHUB_NATIVE_REVIEW=0` 后启动新 runner，以停用 Codex 原生队列控制、后台终端控制、Claude 交付后的独立复核。这些开关不会撤回已经提交的工作。
- 先应用 [runnerEpoch 迁移](../packages/agenthub-server/prisma/migrations/20261214080000_session_runner_epoch/migration.sql)，用相同版本的 Wire 更新所有服务副本，再按[机器操作说明](daemon-and-machines.md)挑选一台空闲机器，最后升级 App 与 Agent。先核对只读状态和控制权，再用测试仓库执行写操作。跨版本不能只靠客户端隐藏按钮授权。观察权限撤卡、断线恢复、旧代拒绝、重复执行、失联任务和归档后 thinking。
- 回滚前停止发送新动作，先核对原生队列、终端、主轮和复核进程。已交给原生队列的消息可能继续执行。按客户端、runner、服务端顺序回退，保留加密会话及重放记录。保留新增列。旧副本无法执行运行代次校验，回退前先停止恢复和写入，排空仍在运行的进程。缺少代次时新版 runner 拒绝恢复。新版读取端遇到未知原生扩展保留基础状态。

## 可复现验收

在仓库根运行。Redis 使用隔离的本机临时实例，生产连接不能用作测试。仅在准备好测试连接时运行严格模式的 Server 命令。

```bash
pnpm --filter @artsum/agenthub-wire build
pnpm check
pnpm --filter @artsum/agenthub-wire exec vitest run
pnpm --filter @artsum/agenthub exec vitest run --project unit --maxWorkers 6 --minWorkers 1
pnpm --filter agenthub-app exec vitest run --maxWorkers 6 --minWorkers 1
pnpm --filter agenthub-agent exec vitest run --maxWorkers 4 --minWorkers 1
AGENTHUB_REQUIRE_REDIS_INTEGRATION=true AGENTHUB_TEST_REDIS_URL="$ISOLATED_REDIS_URL" pnpm --filter agenthub-server exec vitest run --maxWorkers 5 --minWorkers 1
pnpm web:contract:test && pnpm contracts:test
pnpm documentation:status:test && pnpm documentation:status
pnpm --filter @artsum/agenthub exec tsx scripts/nativeSchedulingSmoke.ts "$BIN_DIR" "$SDK_DIR"
```

[协议脚本](../packages/agenthub-cli/scripts/nativeSchedulingSmoke.ts) 的第一个参数是包含 codex 与 claude 两个原生二进制的绝对目录。不要放入依赖 HOME 或搜索 PATH 的包装脚本，版本探测超时为 10 秒。第二个参数可省略，传入上文 SDK 根目录时增加官方历史与分叉对照。脚本生成隔离 HOME 与测试历史，使用回环 Responses 服务。它可以验证真实 CLI 的协议行为和模型输入，无法证明线上模型效果或计费正确。

| 联合改造前的验证基线 | 结果 |
| --- | --- |
| Wire / CLI unit / App / Agent / Server | 79 / 1232 / 2392 / 310 / 350，合计 4363 项。含共享工作区原有测试，合同与专项复跑不重复计数。 |
| Redis 7.0.15 | 350 项 Server 测试包含 4 项真实 Redis 集成。覆盖跨副本 Socket、文件路由和分布式限流。 |
| 构建 | Wire、隔离目录 CLI 和 Agent 构建通过。Expo 生产 Web 导出及预算通过，入口 gzip 1,162,550 字节。 |
| Codex 0.144.1 + Claude Code 2.1.207 | 实际进程验证首轮及后续提问分叉、源历史、重启后输入、Goal、inline 审查、Claude 目录、上下文、MCP 和中断回执。旧 Codex 无原生队列。 |
| Codex 0.177.3 + Claude Code 2.1.206 | 本机二进制通过上述用例及队列同 ID 自动消费一次。 |
| Codex 0.177.4 + Claude Code 2.1.346 | 上述用例及 Codex 原生队列同 ID 自动消费一次。Claude bare 模式可拒绝转后台。 |
| Claude Agent SDK 0.3.346 | 隔离历史列表、消息读取、按末条消息分叉和 UUID 重映射。 |
| 故障注入 | 交错与撤销审批、初始化重放、进程退出、丢失 ACK、历史分页、异线程通知、陈旧 Goal、任务 ID 复用、无效报告、复核重发、停止及迟到结果。 |

### 上线前仍需真实环境验收

| 条件 | 操作与通过证据 |
| --- | --- |
| 两台真实设备，同一测试账号 | 交替接管、断网恢复，同时响应同一张卡。只允许当前控制者生效，旧端撤卡，历史无重复。再退出并归档，所有端停止 thinking。 |
| 付费模型、带图长任务 | 连续 A→B→C，核对实际模型、图片及轮次归属。模拟限流，比较真实重试窗口、费用与 token 预算。核对真实任务转后台、单停及终端退出。 |
| 独立测试仓库和授权的两个模型账号 | 完成一次 Claude 交付，核对基准、实际发送范围、只读报告摘要与差异哈希。复核期间停止，确认不再写回迟到结果。 |
| 真实 MCP / OAuth 及商店包 | 测试授权、表单、撤销和回到前台。秘密只在本机处理。检查不同语言和手机尺寸。当前只做组件、无障碍及构建检查。 |
| 目标生产拓扑 | 验证真实数据库、Redis 故障切换和多节点长时间重连。测试环境的临时 Redis 不代表生产拓扑。 |
