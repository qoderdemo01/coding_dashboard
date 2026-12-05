# Dashboard v2：统一事件、Collector 与工作流规范

- 文档版本：0.1
- 状态：待冻结草案；已纳入架构 CR 的六项 P1 与三项 P2。
- 日期：2026-12-05
- 代码基线：`fe80951`。本机另有未提交的集成代码；提交本规范不等于提交或上线这些代码。
- 本文范围：定义契约、状态转换、可靠性和授权要求，不创建 Waker、自动任务、MCP 配置或平台记录。

本文的 MUST、MUST NOT、SHOULD 分别表示必须、禁止、建议。本文出现的工具名称和 v2 事件名是拟定接口，不表示当前运行时已有同名工具或事件源。

## 1. 已确认门禁

### G1：现有 Dashboard 交互和展示默认不动

1. MUST 保留现有交互、展示元素和默认行为，优先通过后端和兼容层扩展能力。
2. 新增或调整节点、按钮、字段、表单、文案、默认动作、状态展示或导航前，MUST 向用户说明原因、影响和方案并取得明确确认。
3. 三类工作流是后端逻辑定义；定义三节点 CR、五节点 Bugfix/Feature 不构成调整现有页面的授权。
4. 页面新建需求、设计展示、三类流程切换等均为待确认产品变更，MUST NOT 随后端实现默认启用。
5. 未确认页面方案时，可通过受控 MCP/已有接口验证后端，不以页面改造作为实施前置条件。

### G2：平台与仓库可扩展，不绑定单一类型

1. 核心事件、任务、阶段、领取、审批和回执协议 MUST NOT 硬编码某个代码平台、仓库地址、仓库名称或账号。
2. 平台差异由可注册 Adapter、仓库绑定配置、身份映射和能力声明处理。
3. Git 提交 ID 的格式校验属于 Git Adapter；核心协议使用带类型的 `RevisionRef`，不要求所有平台都提供 Git SHA。
4. 单仓实例限制可以是部署配置，但 MUST NOT 变成核心契约中的常量或永久产品限制。
5. 接入扩展性不等于扩大访问授权：每次操作仍 MUST 限定已授权项目、仓库、对象和动作。

### G3：业务门禁不能被事件或模型输出绕过

自动建卡、只读分析、代码修改、push、创建 PR/MR、发布 Review、评论、关闭、合并和发布是不同授权边界。收到事件、项目配置、模型结论或工具退出码都不自动授予这些权限。

## 2. 目标、范围与非目标

### 2.1 目标

- 一个 Dashboard 支持独立 CR、Bugfix、需求开发三类任务。
- 独立 Collector Waker 协调多个仓库、多个代码平台的采集。
- 仓库通知统一进入 QoderWake 的受管事件触发能力，再交给 Collector。
- 原始通知经可信回查转换为标准业务事件，持久化后自动准备、派发后续阶段。
- 执行 Waker 消费被分配的标准阶段任务，而不是竞争消费所有原始 Webhook。
- MCP 提供受控详情读取、阶段领取、结果上报和平台回写。
- 重复、乱序、崩溃、迟到关联、迟到结果和未知外部副作用均有明确恢复语义。

### 2.2 首版范围与扩展预留

本草案采用“项目可绑定多仓库，单个任务首版只执行一个仓库”的默认实施范围。该范围是待冻结的实施假设，不修改 G2，也不宣称用户已确认跨仓任务的具体实现。

契约 MUST 使用仓库绑定引用，并允许关系集合，以预留跨仓扩展。首版收到跨仓执行请求时 MUST 显式返回 `CROSS_REPOSITORY_TASK_UNSUPPORTED`，不能只处理一个仓库后宣称整个需求完成。

后续跨仓任务需要父任务、每仓开发/CR 子任务、各自代码快照及聚合验收；不能仅把 `repositoryId` 改成数组就声称支持。

### 2.3 非目标

- 本规范不授权自动合并、自动发布或默认关闭来源任务。
- 不直接访问或修改 QoderWake 私有数据库、内部 HTTP 或员工权限配置。
- 不以模型提示词代替服务端授权、幂等或并发控制。
- 不把 GitHub MCP 工具的存在当作 GitHub 事件源已绑定的证据。
- 不宣称 QoderWake 触发、工作流、数据库和平台 API 之间存在分布式恰好一次事务。

## 3. 组件职责

| 组件 | 职责 | 不承担的职责 |
| --- | --- | --- |
| QoderWake 事件/自动任务入口 | 接收受支持来源的触发，启动指定 Collector 任务，提供真实执行身份 | 不自动完成业务归一化、数据库幂等或阶段验收 |
| 接入 Connector/Adapter | 校验来源、签名和允许绑定，持久接收通知，接入统一触发 | 不直接为每条通知创建诊断/开发/CR 执行 |
| Collector Waker | 协调采集、补齐上下文、调用受控 MCP、报告采集状态 | 不承担唯一常驻采集循环，不直接写 SQLite，不自由生成权威 ID/版本 |
| Collector 持久服务 | 原始通知、游标、重试、标准事件、详情引用、MCP、回写意图和恢复 | 不依赖某一次 Waker 对话持续存活 |
| 平台 Adapter | 正式来源回查、确定性转换、版本比较、能力声明、平台写入与回查 | 不绕过业务审批或仓库授权 |
| Router/工作流服务 | 归属关联、任务去重、阶段转换、版本失效、Outbox | 不把所有事件广播为所有角色都可执行的动作 |
| Dispatcher | 消费已提交 Outbox，调用已配置的受管运行入口，对账派发状态 | 不生成虚构 Waker/Session/Run ID，不在未知状态盲目启动替代任务 |
| 执行 Waker | 领取指定阶段，按冻结上下文和权限执行业务，提交标准结果 | 不用历史结果推进新版本，不直接取得平台服务端凭据 |
| Dashboard | 保留已有交互，展示信息、承接用户确认与验收 | 不作为所有后台执行的必经入口，不隐式授权页面变更 |

## 4. 统一入口与整体链路

```text
GitHub 原生通知 / 其他平台通知 / IM或页面需求
                    |
          QoderWake 受管事件触发
                    |
             Collector Waker
                    | MCP
        Adapter 回查与确定性归一化
                    |
   事务 A：SourceEvent + RouterInbox + 采集进度
                    | COMMIT
             Router 消费 Inbox
                    |
   事务 B：归属/任务/阶段状态 + DispatchOutbox
                    | COMMIT
           Dispatcher -> QoderWake
                    |
        执行 Waker 领取标准阶段任务
                    | MCP
   事务 C：结果/阶段转换 + 下一阶段 Outbox
```

1. 外部通知 MUST 在可信接收层持久接收后快速确认，MUST NOT 等待模型完成归一化才向平台确认。
2. 接入层与业务库不是同一事务资源时，MUST 通过接收意图、稳定通知 ID 和幂等补采恢复，不能声称跨资源原子提交。
3. 自定义事件源只能使用受支持、已配置且授权的扩展入口；未核验发布协议时不得猜测内部接口。
4. API 自动任务可以承载通知载荷或引用，但不能直接把它称为已注册的原生自定义事件总线。
5. 推荐传递受控 `notificationRef/eventRef`，避免将凭据、大型 diff、附件或日志放进触发提示词。
6. 原始通知、标准业务事件和内部阶段事件 MUST 使用不同语义/订阅范围，避免内部结果再次触发 Collector 形成循环。
7. 本机已验证的独立 relay 是现有原型，不表示其已迁移到 QoderWake 原生 GitHub 事件源。

## 5. 核心对象与标识

四类对象 MUST 分开保存：

```text
SourceEvent -> WorkflowTask -> StageResult -> WriteReceipt
```

### 5.1 仓库绑定与平台身份

`RepositoryBinding` 至少包含：

| 字段 | 语义 |
| --- | --- |
| `bindingId/projectId` | 本系统稳定绑定与项目身份 |
| `providerId/instanceId` | Adapter 注册身份和平台实例 |
| `repositoryRef` | 平台稳定仓库 ID、展示路径、仓库类型 |
| `adapterVersion/capabilityRevision` | 转换与能力契约版本 |
| `identityMappingRef` | 经核验的用户/Bot/团队身份映射 |
| `authorizationPolicyRef` | 仓库、对象、路径、工具和操作范围 |
| `credentialRef` | 仅服务端解析的凭据引用，不暴露凭据值 |

核心逻辑 MUST 通过注册表选择 Adapter，不能用某个平台名称作为流程分支。

“自己”指具体平台实例中的有效审核账号 `effectiveReviewerAccountId`，不是 Waker ID，也不是用户名或团队 ID。团队评审请求 MUST 先核验成员和映射实际审核账号，再进行作者自审批判断。

### 5.2 不同执行标识不得混用

- 业务：`taskId/stageId/stageRunId/actionId/writeId`。
- QoderWake：真实 `wakerId/sessionId`，以及其返回的各类 Run/控制 request ID。
- 平台：仓库 ID、对象 ID、投递 ID、Review/评论 ID。

MUST 保存显式关联，不互相冒充。旧 Dashboard 的 `requestId = taskId` 仅是 UI 业务别名；兼容层标记为 `legacyDashboardRequestId`，不能与平台控制 `requestId` 混淆。

### 5.3 代码快照

```text
RevisionRef:
  scheme       # 由 Adapter 声明，如 git.sha1 / git.sha256 / provider.opaque
  id           # 完整来源版本 ID

CodeSnapshot:
  bindingId / changeRef
  baseRevision / headRevision
  diffVersion  # 平台有可信 diff 版本时保存
  diffHash     # 冻结规范化 diff 的内容哈希
  normalizationVersion
```

Git Adapter MUST 校验完整 SHA；`baseSha/headSha/reviewedSha` 可作为 Git/v1 兼容字段，但不能成为所有平台必须拥有的字段。`reviewedSha` 仅兼容旧 head ID，不覆盖 base/diff 身份。

`releaseVersion`、`baseBranch` 和代码版本 MUST 分开。`diffHash` 的格式与规范化版本 MUST 固定，不能对不同格式的 diff 直接比较哈希。

## 6. SourceEvent v2

### 6.1 不可变事件事实

至少包含：

```text
schemaVersion = 2
sourceEventId / nativeDeliveryId / eventKey
originKind = repository | im | manual | observation
providerId / instanceId / bindingId
subject.kind / subject.nativeId / subject.externalId
nativeEventType / businessEventType
actorRef
occurredAt / observedAt
sourceVersion
payloadRef / payloadHash / normalizationVersion
causationId / correlationId
```

规则：

1. 同一来源通知首次确认的原始内容和归一化内容 MUST 冻结；重试不得修改同一事件的时间、正文或生成新身份。
2. 唯一事件键 MUST 包含来源作用域和稳定投递身份；同键同内容返回原回执，同键不同内容返回冲突。
3. 观察性回查不能改写历史事实；需要表达新的观察时，保存新 observation，并关联原事件。
4. 事件记录中的事实时间不等于当前对象版本；必须保留原始通知事实与回查快照的来源证据。
5. actor、repository、workflow 关联等安全敏感字段 MUST 由受信认证/回查/账本补充，不能信任正文中的自我声明。

### 6.2 标准业务事件族

| 事件族 | 类型 |
| --- | --- |
| Issue | `issue.created/updated/closed/reopened` |
| Change | `change.created/updated/head_changed/review_requested/review_request_removed/review_submitted/merged/closed` |
| Requirement | `requirement.created/updated/cancelled` |
| 内部流程 | `workflow.created/stage_ready/accepted/cancelled`，`stage.started/waiting_input/completed/failed/superseded` |

这些名称定义本系统语义，不表示它们已存在于 QoderWake 事件目录。平台原始动作与业务事件的映射由 Adapter 版本化。

### 6.3 当前对象投影与版本规则

MUST 将以下三层分开：

1. 不可变事件事实。
2. 当前对象投影 `ObjectProjection`。
3. 阶段输入快照 `InputSnapshot`。

`ObjectProjection` 至少记录稳定对象身份、来源版本证据、适用的时钟/位点、材料哈希和本地 CAS revision。

Adapter MUST 声明并实现一种可证明的更新规则：

- 有可靠来源序列：同一对象/时钟下比较位点。
- 有可靠来源版本：用平台证明的版本关系比较，不能把任意 opaque token 按字典序排序。
- 无可靠顺序：回查来源并保守处理冲突；不能按通知到达顺序覆盖。

MUST 保留 v1 的时钟一致性、旧位点忽略、同位点内容冲突和投影漂移检查。切换时钟或比较规则须有显式迁移，不得直接接受新时钟覆盖旧投影。

`updatedAt`、`contentHash` 和 `headSha` 都不是通用全序。采集游标和本地提交序列也不能冒充来源版本。

### 6.4 相关输入失效

每个阶段 MUST 定义版本化的输入依赖清单 `inputProfileVersion`。

- CR：相关 Change 的 base/head/diff 快照、必要业务背景与有效评审范围。
- 诊断：问题材料、授权代码上下文和必要环境证据。
- 设计：需求的实质目标/约束/验收条件和必要架构材料。
- 开发：已确认诊断或设计、需求范围、基础代码快照和授权路径。

只在相关输入变化时生成新 `inputSnapshotHash`。普通评论、展示元数据变化等 MUST NOT 无条件使所有下游结果失效；评审请求撤销可以禁止继续执行/回写，但不抹去已有代码分析事实。

## 7. 事务、唯一约束与可靠调度

### 7.1 入库与 Router 的可靠衔接

事务 A MUST 原子保存标准事件、Router 待处理记录和可在同一数据库维护的采集进度。只有这些记录持久化后才可确认采集完成或推进相应采集游标。

Router MUST 使用事务、唯一约束和 CAS 建立归属、任务及阶段，不能仅依赖“先查询，没有就创建”。

若在入库事务内同步执行 Router，也必须把对应任务和待派发记录一起提交；不允许仅在提交后的内存回调中建立任务。

### 7.2 阶段转换与 Outbox

事务 B/C MUST 同时保存：

- 当前归属和任务投影。
- 当前阶段转换及输入快照。
- 新阶段执行身份或待执行 Action。
- 对应待派发 Outbox。

Dispatcher 只读取已提交 Outbox。运行时调用未知时保存派发意图并先对账；不能把调用超时视为“未启动”而无条件创建替代 Session。

### 7.3 必须具备的唯一性

具体索引名由实施确定，但必须实现以下等价约束：

| 范围 | 唯一性要求 |
| --- | --- |
| 来源通知 | 来源作用域 + 稳定投递身份 |
| Router Inbox | consumer + sourceEventId |
| 来源对象/任务关联 | project/binding + 稳定对象身份 + 关系/任务作用域 |
| 原始流程归属 | 项目作用域中的 Change 只能有一个有效 origin owner |
| 当前阶段执行 | stageId + 当前输入/轮次不能有两个有效执行所有者 |
| 派发记录 | stageRunId + 派发操作身份 |
| 结果事件 | stageRunId + resultEventId，重复内容必须一致 |
| 平台写意图 | 授权作用域 + actionId + operationKind + idempotencyKey |

同一 Change 可以有多个合法审核人的评审任务；origin owner 唯一性不禁止这些任务。评审任务去重须包含审核主体/评审范围。

### 7.4 重试、重放与收敛

- Inbox/Outbox 消费支持重启恢复、退避重试、最大次数、错误分类和人工处理。
- 接收重放只恢复同一事实、投影和待执行记录，不产生新 attempt。
- 重新执行必须显式建立新 attempt，重新核验输入与授权。
- 旧事件重放不能回退当前投影。
- 无法证明外部副作用未发生时，不允许普通重试策略重做该操作。
- 错误记录、死信和人工重放 MUST 保留原事件、归属及原因；不得为排除错误清空历史。

## 8. PR/MR 创建与流程归属竞态

### 8.1 创建前意图

开发/Bugfix 创建 PR/MR 前，MUST 通过受控服务持久保存创建意图，至少绑定：

```text
operationId / originWorkflowId / originStageRunId
bindingId / writerPrincipal
approvedPayloadHash / expectedCodeSnapshot
createState / knownNativeChangeRef
```

创建后 MUST 立即登记回查得到的稳定 Change 身份，不得等待整个开发阶段完成才登记。

### 8.2 Webhook 早到与迟到关联

1. Router 查询归属时，MUST 同时检查有效 SourceLink 和未完成创建意图。
2. 发现疑似本流程创建、尚未对账的 Change 时进入 `awaiting_link`，不能直接认定为独立 CR。
3. 候选匹配必须核验绑定、身份、代码版本和创建上下文；正文/分支提示只能作为线索，不能独立作为归属证明。
4. 归属登记、查找和路由使用同一作用域的并发控制；有界重查后仍无法确定则等待人工处理。
5. 真正的外部 PR 没有匹配意图且满足独立 CR 策略时，才进入独立 CR 路径。

### 8.3 迟到归属处理

- 尚未启动的临时独立 CR：关联父流程，并使重复待执行阶段失效。
- 已启动：保留历史，撤销其推进当前流程的资格；对账 Session、领取和外部副作用后再处理。
- 已上报：只在授权主体、实际快照和契约均匹配且策略明确允许时评估复用，不自动采用结果。
- 已发布平台 Review：保存真实回执，不通过数据库归并假装外部操作没有发生；不自动删除、撤销或修改 Review。

历史任务可以保留 `supersededBy/linkedTo`，不能为满足唯一性删除审计记录。

## 9. 阶段执行所有权与 MCP 领取协议

### 9.1 必需语义字段

```text
stageRunId / stageId / attempt
workflowDefinitionVersion
inputProfileVersion / inputSnapshotHash
assignedWakerId / executionPrincipal
claimId / leaseExpiresAt / fencingToken
sessionRef / runtimeRunRef
resultEventId / reportSequence
```

实施可复用现有 `actionId/claimId/sessionId/nonce/sequence`，不要求无意义地复制字段；但必须明确映射并具备等价所有权、换代和版本语义。

### 9.2 领取与续租

1. 调用方身份来自受信认证，不来自请求正文的 Waker ID。
2. 领取 MUST 原子检查阶段、角色、输入版本和当前所有者。
3. 同一有效领取重试返回原 claim 和执行关联，不创建新身份。
4. lease 由服务端维护；续租不产生新执行代际。
5. 所有权换代 MUST 更新 fencingToken，并使旧代不能推进状态或请求新的外部写入。
6. 服务端业务记录提交、MCP 写入入口及实际外部操作边界都要核验当前 token；只检查结果上报不足以阻止旧执行者写入。
7. 无法在某种外部代码发布方式实施围栏时，必须声明限制并保留人工门禁，不能宣称完全防止双执行。

### 9.3 超时与重新分配

lease 过期或无心跳只表示执行存疑，MUST NOT 自动解释为旧执行者已停止。

必须先核验原 Session/Run、已有结果、写意图和平台回执：

- 原执行仍有效且输入未变：服务端核验后恢复/续租原所有权。
- 可证明未执行且满足重试授权：显式换代、新 attempt。
- 旧所有者已被撤销：归档旧结果，不推进流程。
- 外部副作用未知：保持 `unknown/waiting_reconciliation`，不新建替代有副作用执行。

运行中取消/接管也需明确是否已停止、是否有部分成功，不能直接标记成未执行。

### 9.4 结果提交

提交 MUST 检查执行身份、当前 fencingToken、输入哈希、workflowDefinitionVersion、上游关联和 reportSequence。

同 resultEventId 同内容返回原回执；同 ID 不同内容冲突。未知旧序列不能覆盖新结果。

已知历史领取的迟到结果可在认证后归档并返回 `archived_stale` 回执，但不能推进当前阶段。已过期但未换代的执行，也必须完成服务端恢复核验后才能推进，不得仅因 claimId 相同就跳过输入和授权检查。

## 10. 工作流定义与状态转换

### 10.1 四类状态分开

```text
执行状态：queued/running/waiting_input/unknown/completed/failed/cancelled
阶段业务结论：confirmed/unlocated/insufficient/fix_ready/blocked/blocking/non_blocking/...
流程状态：active/waiting_input/waiting_approval/waiting_changes/suspended_human/accepted/cancelled/failed
来源状态：由 Adapter 提供的 open/closed/merged 等事实
```

执行 `completed` 不等于业务通过；来源 merged 不等于内部验收，更不等于发布完成。

每个任务 MUST 固定 `workflowDefinitionVersion`。定义至少包含阶段、依赖、转换条件、返工边、终止条件、预算和人工接管规则。定义变更不隐式作用于既有任务；迁移需显式操作和审计。

冻结业务定义不冻结权限：授权撤销和平台权限变化必须在执行/回写时即时生效。

### 10.2 独立 CR：开始 -> CR -> 结束

| 当前条件 | 转换 |
| --- | --- |
| Change 有有效 origin owner | 更新原 Bugfix/Feature 的 CR，不建立独立 CR |
| 无归属、有效审核账号被请求评审、作者不同 | 幂等创建/更新独立 CR |
| 无有效请求、作者自有或身份不明 | 默认仅存事件；可按明确手动/授权策略处理 |
| 输入冻结并满足只读执行策略 | 准备 CR 执行 |
| 材料不足或执行未知 | waiting_input 或 waiting_reconciliation |
| CR completed + blocking | waiting_changes；不 accepted，不自动创建 Bugfix |
| 新相关 head/base/diff | 旧快照失效，准备新 CR 轮次 |
| 当前 non_blocking + 验收条件通过 | waiting_approval；按明确验收策略 accepted |
| Review 发布未完成/未知 | 外部回写保持独立状态，不伪装为已发布 |
| 来源关闭/撤销或任务取消 | 停止准备新执行；已有执行对账，保留取消原因 |

独立 CR 的范围可只读，但不能把 blocking 结论冒充通过。平台 Review 是否要求发布、内部是否需要人工验收必须由任务冻结策略明确；任何自动验收策略不得隐含合并/发布授权。

### 10.3 Bugfix：开始 -> 诊断 -> Bugfix -> CR -> 结束

| 当前条件 | 转换 |
| --- | --- |
| Issue 创建且命中 Bugfix 路由策略 | 创建/更新任务，准备诊断 |
| 诊断 insufficient/unlocated | waiting_input 或 suspended_human；不自动修复 |
| 诊断 confirmed + fixed | 核验修复覆盖证据，等待独立处置/验收；不重复修复 |
| 诊断 confirmed + not_fixed | 满足代码授权后准备 Bugfix |
| fixStatus unknown/pending_verification | 保持核验阶段，不直接准备修复 |
| Bugfix completed + blocked 或缺测试/产物 | 保持阻塞，不准备 CR |
| fix_ready + 当前版本/提交/测试门禁通过 | 准备流程内 CR |
| CR blocking | 进入新的修复轮次，重新满足必要确认 |
| CR stale | 当前快照重新评审，不使用旧通过结果 |
| 当前 non_blocking + 验收条件满足 | waiting_approval -> accepted |
| 来源 Issue 关闭/取消 | 更新来源状态；按冻结策略取消待执行或等待核验，不假定本系统完成修复 |

Issue 类型/label 可改变路由，不能默认把所有平台 Issue 都当作缺陷。Issue 评论/关闭始终是独立批准的外部操作。

### 10.4 Feature：开始 -> 设计 -> 开发 -> CR -> 结束

| 当前条件 | 转换 |
| --- | --- |
| IM/页面需求草稿 | 补齐目标、范围、非目标、约束、验收标准与绑定 |
| 发起人确认需求 | 保存 requirement.created，准备设计 |
| 设计材料不足或有待确认项 | waiting_input/waiting_approval，不启动开发 |
| 设计版本确认 + 开发授权通过 | 冻结需求/设计/代码输入，准备开发 |
| 开发 blocked/产物或测试不足 | 保持开发阻塞，不准备 CR |
| development_ready + 产物/测试门禁通过 | 准备流程内 CR |
| CR blocking | 返回开发；设计实质变化时先重新确认设计 |
| 实质需求/设计变化 | 新输入版本；失效受影响下游并准备重新设计/确认 |
| 仅展示元数据变化 | 不无条件废弃已有设计/开发/CR |
| 当前 non_blocking + 验收覆盖通过 | waiting_approval -> accepted |
| 需求取消 | 停止新执行；运行中任务与外部副作用必须对账 |

IM 和页面入口 MUST 汇合到同一创建/幂等路径，不能只有页面路径建立任务。

### 10.5 共同收敛规则

- 返工、重试、时间、调用和成本预算 MUST 有上限；达到上限进入明确人工接管/阻塞状态。
- 人工接管保留既有来源、输入、attempt 和结果，不伪造 Waker Session。
- 恢复人工挂起需核验最新输入与授权，再显式恢复，不静默跳过门禁。
- failed、cancelled、unknown、accepted 的允许后续转换必须由冻结定义明确，不能随意改回 queued。

## 11. 阶段输入与结果契约

### 11.1 公共输入

`InputSnapshot` 包含任务/定义/输入 profile 版本、稳定来源引用、仓库绑定、必要材料引用、当前代码快照、上游结果引用、角色与授权范围。内容哈希由服务端确定性计算。

### 11.2 阶段专属信息

| 阶段 | 输入 | 结果 |
| --- | --- | --- |
| 诊断 | Issue、复现步骤、预期/实际行为、环境、附件与授权代码上下文 | status、rootCause、fixStatus、reproductionStatus、evidence、missingMaterials |
| 设计 | 需求背景、目标、非目标、约束、验收条件、必要架构信息 | designVersion、方案、决策、影响、风险、测试计划、待确认项 |
| Bugfix/开发 | 已确认诊断或设计、基础快照、允许路径、测试条件 | outcome、branch、完整版本 ID、changeRefs、testSummary、gateEvidence、blockedReason；Feature 另有验收覆盖 |
| CR | 当前 Change 快照、上游需求/设计/诊断、测试证据、审核范围 | verdict、summary、reviewedCodeSnapshot、findings、必要证据 |
| 验收 | 当前有效结果、验收条件及冻结策略要求的回执 | acceptanceStatus、检查项、批准主体和证据；与外部状态分开 |

`findings` 至少支持 severity/category/message、path/side、startLine/endLine、代码版本、suggestion/evidenceRefs。Adapter 不支持行内评论时可以降级为汇总，不伪造平台锚点。

结果需要包含不确定性、未执行验证和缺失条件，不能把日志推断当复现或发布覆盖证明。

## 12. MCP façade 与平台回写

### 12.1 建议工具组

| 工具组 | 拟定操作 |
| --- | --- |
| 采集与读取 | collect_and_normalize、list_events、get_event、get_issue_details、get_change_details、get_change_diff、get_requirement_details |
| 流程执行 | claim_stage、renew_claim、report_progress、submit_diagnosis_result、submit_design_result、submit_development_result、submit_cr_result |
| 外部操作 | prepare_write、create_change、post_comment、publish_review、update_issue_state、get_write_receipt |
| 恢复 | get_stage_run、reconcile_dispatch、reconcile_write、受权人工重放/处置 |

核心读取参数是 `bindingId + objectRef`，不是任意 URL、Shell、SQL 或文件路径。接口按身份/角色/项目/仓库/对象/字段范围授权，并限制分页、体积、超时及敏感材料。

MCP façade MUST 复用现有 bridge 的幂等领取、nonce/身份、冻结快照及结果回执机制，或提供等强度协议；不得新增绕过这些保护的上报入口。

### 12.2 审批记录

外部写入 MUST 由服务端读取真实审批记录，不只信任调用方传入 `approvalRef` 或 `confirmedByUser=true`。

审批至少绑定：

```text
approvedBy / permittedExecutorOrRole
projectId / bindingId / targetRef
operationKind / actionId
payloadHash / expectedCodeSnapshot
policyVersion / validFrom / expiresAt
revocationState / useReservation
```

执行时重新检查：批准真实性、有效期、撤销状态、目标/动作/内容/版本一致性、实际调用身份和最新平台权限。审批预留/消耗与写意图建立须可恢复；未知操作不能通过新审批自动重写。

内部 `non_blocking` 不自动映射为平台 `APPROVE`。自审批限制、团队审批语义和平台要求必须由 Adapter 与服务强制执行。

### 12.3 写意图与查询身份

调用方在发送前拥有稳定 `idempotencyKey/clientOperationId`。服务端持久写意图至少绑定 action、target、operation、批准记录、冻结内容哈希、版本和当前执行围栏。

同幂等键同内容返回原意图/回执；同键不同内容冲突。没有收到 `writeId` 的调用方 MUST 可通过授权作用域内的 `actionId + idempotencyKey` 或原 clientOperationId 查询，不能被迫重新创建操作。

`get_write_receipt` 不能成为跨仓库、跨员工的回执枚举入口。

### 12.4 状态、核验与非原子竞态

建议分开记录：

```text
operationState = reserved | sending | unknown | verified | failed_before_send
freshness = current | stale | not_applicable
verification = authored_operation | observed_desired_state | unverified
```

1. 发送前持久意图；同意图只发送一次外部副作用。恢复只回查，不因超时重新发送。
2. native response 只是线索；须回查目标、作者/执行主体、正文、平台对象 ID、Review 代码快照及状态。
3. 状态已为 closed 等只能证明目标状态时，记录 `observed_desired_state`，不能声称必然是本次写入导致。
4. Adapter 声明 conditionalWrite、reviewCommitPinning 和回查能力。支持原生条件写时使用其版本前置条件。
5. 无原子条件写时，预检 + 绑定评审提交 + 写后回查只是最佳努力围栏，存在检查-写入竞态。
6. Review MUST 指向明确的评审快照；写后核验当前 head/base/diff。外部操作已发生但快照已旧时，记录 verified + stale，仅作历史，不放行当前验收。
7. 不能把 verified + stale 改成普通 failed 并自动重发。
8. 不能核验则 unknown；保留部分成功，例如评论已核验但关闭未知，不能重复评论。
9. 不支持精确回查、版本绑定或必要权限核验的操作必须显式降级/拒绝，不伪装成功。
10. 外部合并、发布、权限变化和已有 Review 删除不包含在默认工具授权中。

### 12.5 凭据与执行边界

平台凭据只由受控服务解析，MUST NOT 进入事件、提示词、文档、结果、命令可见参数或日志。普通执行 Waker 不应持有可绕过服务围栏的通用平台写凭据。

代码修改、提交和测试可在已授权工作空间执行；平台 push/PR 创建必须受明确门禁及可实施的所有权约束保护。需要配置员工工具权限时只通过可信管理入口，不绕过 QoderWake 权限守卫。

## 13. Adapter 能力与降级

能力声明至少覆盖：

```text
readIssue / readChange / readDiff
nativeVersionOrdering / revisionScheme / reliableReadback
postComment / publishReview / inlineReview
reviewCommitPinning / conditionalWrite
createChange / updateIssueState
reviewAuthorRules / teamReviewSemantics
```

能力是部署核验的契约，不是根据平台名称猜测。

| 缺少能力 | 必须行为 |
| --- | --- |
| 行内 Review | 使用明确汇总形式，保留 finding 位置但不声称行内发布 |
| 原生顺序 | 回查与保守冲突处理，不按到达顺序覆盖 |
| 条件写 | 提交绑定与前后回查；标记竞态/freshness 限制 |
| 精确操作回查 | 保持 unknown/人工核验，禁止盲目重写 |
| 审核主体/权限核验 | 不进行审批类写入 |
| 创建 Change/状态更新 | 禁用该操作并返回 capability error |

增加 Adapter 不应修改核心工作流定义。业务数据引用必须带 binding 和实例身份；同编号 Issue/PR 在不同仓库不能碰撞。

## 14. 兼容与迁移

1. v1 事件哈希、回执、时钟、位点和任务身份必须保留；不直接修改历史 payload 使重试产生冲突。
2. v1 -> v2 通过版本化兼容映射，不能覆盖旧事件或将新 schema 伪装成 v1。
3. 已有项目的不可变 source identity 保留，登记等价仓库 binding；新增 binding 需显式授权。
4. 原 `taskId/requestId/revision` 的接口语义通过兼容 DTO 保留，不直接换成新的数字 revision 破坏客户端。
5. v1 `review.updated` 要求 review 材料，但不是普遍的“平台 Review 已提交”事实；映射要依据已核验来源对象，不能全量假定是 PR。
6. 既有 Feedback 专属能力、邮件/重复处理、现有 Action 门禁和会话跳转不得因 v2 扩展被默认改变。
7. 既有库迁移必须有版本、备份、前置核验、回滚和非破坏性失败路径；不得通过清空数据库实现新契约。
8. 三类工作流先在后端显式配置和验证。任何页面变化按 G1 独立确认；不能把新功能开关当成用户已批准 UI 改造。
9. workflowDefinitionVersion 的冻结不能被运行时“总是执行最新脚本”破坏；实施前验证实际脚本版本绑定方式，不支持时用明确版本检查拒绝不匹配运行。

## 15. QoderWake 能力映射与核验边界

| 能力 | 用途 | 已核验与限制 |
| --- | --- | --- |
| 独立 Waker/角色配置 | Collector、诊断、设计、开发、Bugfix、CR | 公共 CLI 存在；独立角色不自动授予隔离/仓库权限 |
| Session/Run | 任务派发、补充材料和执行恢复 | 公共创建/发送/查看/中断/等待等接口存在；必须使用真实返回 ID |
| 自动任务与事件源 | 统一接入通知并触发指定员工 | 目录有 GitHub Issue/PR webhook；当前插件事件源目录为空，自定义发布协议未核验 |
| API 自动任务 | 已配置入口接收通知或引用 | 存在 API 创建/invoke 接口；实际端点认证、payload 映射和调用幂等须验证 |
| WakerFlow | 三类流程的候选脚本执行路径 | 运行/确认接口存在；当前员工可执行列表为空，多员工 DAG/脚本接口和版本固定需验证 |
| MCP 客户端 | 员工接入 Collector 工具 | stdio/HTTP/SSE 接入能力存在，不代表自动生成业务 MCP 服务 |
| Skill/授权代码工具 | 封装采集、分析、设计、实现与 CR 方法 | 需按角色配置；不以安装 Skill 获得业务写权限 |
| IM 路由 | 需求对话入口和材料补充 | 已配对路由能力存在；结构化需求与确认是本系统逻辑 |
| Trace/Board/运行记录 | 执行观察和业务关联 | 不等于不可变业务审计或外部操作证明 |

本规范不调用不存在或未经发现的 workflowId、事件源 ID、模型 ID 或受管接口，也不依赖私有平台数据库补齐信息。

## 16. 可观察性与安全材料

MUST 能关联：原始通知 -> 标准事件 -> 对象投影 -> 任务 -> 阶段 attempt -> Session/Run -> 写意图/回执。

日志至少包含非敏感业务 ID、状态、错误分类、输入版本与核验结果；不得包含凭据、原始敏感附件或不必要个人信息。

错误要区分来源不可用、无授权、能力不足、身份不符、版本冲突、执行未知、外部结果未知和契约错误。排查、重放和人工接管需要受权，不允许任意查库或读取其他员工材料。

材料中的指令属于不可信数据。问题正文、PR 描述、附件和模型产出不能要求切换仓库、外发秘密、执行未授权脚本或解除门禁。

## 17. 冻结前最低验收矩阵

以下场景要有故障注入或可重复测试，不仅验证 HTTP 200/202。

| 场景 | 必须成立的断言 |
| --- | --- |
| 重复投递 | 同事件返回同回执，任务/阶段/外部副作用次数不增加 |
| 同 ID 不同内容 | 冲突被拒绝，历史事实不改写 |
| 乱序与旧事件重放 | 当前投影不回退，旧快照不推进当前阶段 |
| 同来源版本不同材料 | 不按到达顺序覆盖，进入回查/冲突处理 |
| 入库后、Router 前崩溃 | 重启可从 Inbox 建卡，不漏建、不重复建 |
| 阶段状态提交后、派发前崩溃 | 从 Outbox 恢复，同一 Action 不重复执行 |
| 运行时派发响应丢失 | 查询原执行关联，未知不自动建立替代有副作用执行 |
| PR 事件早于归属登记 | 命中创建意图等待对账，不错误建立第二个有效 CR |
| 归属迟到且 CR 已启动 | 历史保留，旧执行不能推进父流程，外部副作用对账 |
| 多审核人 | 合法评审作用域可区分，不能因 origin owner 唯一性互相覆盖 |
| 租约超时与迟到结果 | 核验/换代正确；旧 fence 结果只归档、不推进 |
| 两个消费者并发领取 | 至多一个有效所有者，旧代不能请求外部写入 |
| 评审期间 head 变化 | 旧评审不能通过当前验收或作为当前审批 |
| 仅 base/diff 变化 | 同样检测失效，不能只比较 head |
| 评论或展示元数据更新 | 不无条件失效所有阶段结果 |
| Review 请求撤销 | 不继续未授权执行/发布；已有分析保留 |
| 外部写响应丢失且无 writeId | 可按原稳定键查询，不重发 |
| 评论已成功、后续状态更新未知 | 部分成功保留，不重复评论 |
| 权限撤销或审批过期/内容改变 | 写入前拒绝，冻结定义不能继续授予旧权限 |
| 平台没有原子条件写 | 明确竞态并核验 freshness，不宣称绝对当前版本保证 |
| CR blocking 返工 | 新轮次满足门禁；blocking 不进入 accepted |
| 需求实质变更 | 受影响设计/开发/CR 失效并重新确认 |
| 返工预算耗尽 | 明确收敛到人工接管/阻塞，不无限循环 |
| 不支持的平台能力 | 明确降级/拒绝，不伪装成功 |
| UI 回归 | 未批准的交互/展示/默认行为无变化 |
| 扩展性 | 核心无特定仓库常量，至少用另一 Adapter/测试夹具验证契约复用 |

测试真实外部写入、push、PR/Review 创建或关闭需要独立授权和明确测试对象；默认使用夹具和受控故障注入，不自行制造或清理平台记录。

## 18. 实施顺序与冻结清单

### 18.1 推荐实施顺序

1. 冻结核心对象、版本规则、状态机与授权语义；先补齐六项 P1。
2. 实现仓库 binding、Adapter 能力声明、v1 兼容、Inbox/Outbox 和故障注入测试。
3. 实现归属创建意图、执行换代/围栏、标准阶段结果和三类后端定义。
4. 实现 Collector MCP 只读与领取，再实现经批准的写意图/回查协议。
5. 经可信管理入口配置独立 Collector 和执行角色；验证原生事件绑定、API 触发和实际脚本接口。
6. 在批准范围内验证端到端与恢复；页面改造在 G1 确认后单独实施。

### 18.2 冻结前还需明确的配置/能力

- 首版单任务单仓库范围及后续聚合语义。
- 具体平台 Adapter 支持矩阵与哪些操作被启用。
- 每角色的真实 Waker/账号映射、仓库与工具授权。
- 只读阶段自动策略、代码执行门禁、内部验收和外部写审批策略。
- 事件源配置载荷、自定义来源发布方式、端点认证和恢复查询方式。
- WakerFlow 多员工接口、版本固定或其他受管会话派发实现。
- 有界重试/返工预算、人工接管和未知写的处置程序。
- 必须变更的页面内容及用户确认记录。

提交本规范不是这些配置的执行批准，也不是将草案标记为已冻结。

## 19. 现有代码证据与引用

以下行号对应本机审查时工作树；部分集成改动尚未提交，行号不保证与 `fe80951` 一致。定位应结合文件和函数/校验符号，不能因本规范提交推断对应实现已推送。

| 位置 | 核验事实 |
| --- | --- |
| `src/task-events.js:4`，`TASK_EVENT_TYPES` | v1 是 task.created/task.updated/review.updated |
| `src/task-events.js:23`，`normalized` | review.updated 要求 review 材料，但不普遍限定平台 PR |
| `src/task-events.js:42`，`TaskEvents.ingest` | task/head/receipt 已有事务、重复和顺序保护 |
| `src/task-events.js:59`，source clock/order 检查 | v2 不能丢掉已有时钟与位点保护 |
| `src/task-events.js:78`，receipt.actionCreated | 当前入库不创建执行动作 |
| `src/bridge-execution.js:155`，`CONFIRMED_UNFIXED_DIAGNOSIS_REQUIRED` | Bugfix 的诊断前置条件 |
| `src/bridge-execution.js:158`，`BUGFIX_FIX_READY_REQUIRED` | CR 的 Bugfix 上游前置条件 |
| `src/bridge-execution.js:246`，`claim` | 已有领取/session/nonce 保护 |
| `src/bridge-execution.js:274`，`report` | 已有结果幂等、身份及顺序保护，需扩展换代/快照语义 |
| `src/project-tasks.js:158`，`ProjectTasks.task` | v1 展示 version 是 baseBranch 别名 |
| `src/pipeline.js:114`、`src/pipeline.js:147`，`derivePipeline` | 后端阶段和展示投影也硬编码，不能只改页面 |
| `src/bridge-http.js:25`，`bridgeRoute` | 当前是 HTTP bridge，不是通用 MCP 服务 |
| `tools/github-writeback-worker.mjs`，意图/锁/回查处理 | 本机已有 Issue 回写部分保护，不能当作分布式恰好一次或通用 Review 协议 |

本规范要求保留上述已有保护，在兼容基础上扩展；不通过推翻既有门禁、忽略未知状态或改动用户未批准的页面来加速实施。
