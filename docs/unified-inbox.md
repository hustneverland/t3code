# 统一收件箱：存储契约

这份文档写给读本机库的程序（本机通知程序）和维护星野这条个人分支的人。它只讲三件事：举手记录存在哪、"本人这串事的最近完成时间 T" 存在哪和怎么算、怎么判断会话停下了。字段名改动必须同步改这里。

本机库是 `~/.t3/userdata/statev2.sqlite`。外部程序只读打开（`readOnly` + `PRAGMA query_only=ON`），不要写。

## 这两张表不走编号迁移

`xingye_decision_requests` 和 `xingye_user_chain_runs` 是这条分支自己的表，名字带 `xingye_` 前缀。它们不在 `Migrations.ts` 的编号清单里：迁移器会跳过"小于等于已记录最大编号"的所有迁移，分支自占一个编号会在下次合并上游时撞号，库就起不来。所以建表放在每次启动迁移之后的一步幂等操作里（`CREATE TABLE IF NOT EXISTS`，见 `apps/server/src/persistence/XingyeSchema.ts`）。

读之前先确认表在：

```sql
SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'xingye_decision_requests';
```

表不存在说明服务端还是旧版本，按"没有举手、没有 T"处理。

所有时间列都是 UTC 的 ISO-8601 字符串，固定 24 个字符，带毫秒和 `Z`，例如 `2026-12-12T01:21:19.228Z`。同格式的字符串可以直接按字典序比大小。

## 1. 举手记录：`xingye_decision_requests`

一行是一条"请本人拍板"的请求。同一会话可以有多条，互相独立。

| 列                       | 类型      | 说明                                                                                                                   |
| ------------------------ | --------- | ---------------------------------------------------------------------------------------------------------------------- |
| `id`                     | TEXT 主键 | `dr-` 加一个 UUID。撤回时用它。                                                                                        |
| `thread_id`              | TEXT 非空 | 卡片挂在哪个会话上。子代理发起的，挂到它最上层的那个列表里看得见的会话。                                               |
| `raised_by_thread_id`    | TEXT 非空 | 实际发起的会话。不是子代理时等于 `thread_id`。                                                                         |
| `title`                  | TEXT 非空 | 要定什么。                                                                                                             |
| `reason`                 | TEXT 非空 | 为什么只能本人定。                                                                                                     |
| `category`               | TEXT 非空 | 类别，取值见下。                                                                                                       |
| `recommendation`         | TEXT 非空 | 发起方的建议。                                                                                                         |
| `options_json`           | TEXT 非空 | JSON 字符串数组，2 到 3 个选项，例如 `["等改完再补发","现在就补发"]`。                                                 |
| `external_ref`           | TEXT 可空 | 外部单号，例如 `center:inbox:3868`。和中心审批卡按它去重；没有就是 NULL。                                              |
| `deadline_at`            | TEXT 可空 | 截止时间。                                                                                                             |
| `created_at`             | TEXT 非空 | 创建时间。                                                                                                             |
| `resolved_at`            | TEXT 可空 | 解决时间。**NULL 就是未解决。**                                                                                        |
| `resolution`             | TEXT 可空 | 解决方式，取值见下。未解决时是 NULL。                                                                                  |
| `resolved_by_message_id` | TEXT 可空 | 让它解决的那条本人消息的编号。撤回、归档这类没有消息的解决方式是 NULL；服务端停机期间发生、启动时补记的解决也是 NULL。 |

`category` 取值（前六个是红线，排在红档；`other` 排蓝档）：

| 值                    | 意思                 |
| --------------------- | -------------------- |
| `money`               | 钱出账               |
| `external_send`       | 对客户或外部发送     |
| `irreversible_delete` | 不可逆删除           |
| `security_relax`      | 放宽安全或权限       |
| `global_rule`         | 改全局规则或公共技能 |
| `owner_statement`     | 要本人表态           |
| `other`               | 其他决定             |

`resolution` 取值：

| 值                | 什么时候写                                                                                |
| ----------------- | ----------------------------------------------------------------------------------------- |
| `accepted`        | 本人点了卡片上的"按建议办"。只解决这一条。                                                |
| `replied`         | 本人在卡片上"回一句"。只解决这一条。                                                      |
| `user_message`    | 本人在 `thread_id` 那个会话里发了任何消息。解决该会话里在这条消息之前举的全部未解决请求。 |
| `withdrawn`       | 发起方撤回。                                                                              |
| `thread_archived` | 会话被归档。                                                                              |
| `thread_settled`  | 会话被结束。                                                                              |
| `thread_deleted`  | 会话被删除。                                                                              |

读未解决的举手：

```sql
SELECT d.*
FROM xingye_decision_requests d
JOIN orchestration_v2_projection_threads t ON t.thread_id = d.thread_id
WHERE d.resolved_at IS NULL
  AND t.archived_at IS NULL
  AND t.deleted_at IS NULL
ORDER BY d.created_at;
```

归档和删除的连表条件是保险：服务端收到归档事件后会马上写 `resolved_at`，中间差的那几毫秒里按会话状态过滤。

解决只前进不回退：`resolved_at` 一旦写上就不会再清空。会话取消归档不会让旧举手复活，要再问就重新举手。

卡片按钮是往会话里发一句本人的话，消息编号有固定前缀，服务端靠它知道解决的是哪一条：`decision-accept:<id>:<随机串>` 记成 `accepted`，`decision-reply:<id>:<随机串>` 记成 `replied`。其他本人消息一律按 `user_message` 解决该会话里 `created_at` 不晚于这条消息的全部未解决请求；本人在举手之前就排着队的消息不算回答。带这两种前缀的消息只解决它点名的那一条，点名的那条已经解决了也不会顺带解决别的。

### 怎么举手、怎么撤回

举手不卡住会话，发起方照常干别的。两个入口写的是同一张表。

**MCP 工具**（星野自带的 `t3-code` 工具集，Claude 里要先用工具搜索按 `request_decision` 加载）：

| 工具                        | 参数                                                                                                                                                    | 返回                       |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| `request_decision`          | `title`、`reason`、`category`、`recommendation`、`options`（2 到 3 个）；可选 `externalRef`、`deadline`（ISO 时间）、`threadId`（默认调用方自己的会话） | `{ requestId, threadId }`  |
| `withdraw_decision_request` | `requestId`；可选 `threadId`                                                                                                                            | `{ requestId, withdrawn }` |

**命令行**（给没接 MCP 的脚本，或在会话的终端里用）：

```sh
t3 thread request-decision \
  --title "12 单更正版报告要不要补发给客户" \
  --why "对客户发送要本人点头" \
  --category external_send \
  --recommendation "等王婷改完代码、看过之后再补发" \
  --option "等改完再补发" --option "现在就补发" \
  --ref center:inbox:3868 \
  --deadline 2026-12-12T12:00:00+08:00

t3 thread withdraw-decision dr-0b6f...
```

命令行没有“自己的会话”，会话号取 `--thread`，没给就取环境变量 `T3CODE_THREAD_ID`（星野给智能体开的终端里自带），两个都没有就报错。加 `--json` 打印 JSON。

几条限制：

- 同一会话同时最多 10 条未解决的举手，再举会被拒绝，先撤回不要紧的。
- 同一会话里标题、类别、外部单号都相同的未解决举手，再举一次返回已有的那条，不新建。重试不会刷出重复卡片。
- 只读权限的外部 MCP 客户端不能举手。
- 撤回只认发起的会话或卡片挂着的会话。

## 2. 本人这串事的最近完成时间 T：`xingye_user_chain_runs`

### 存的是什么

一行表示"这一轮属于本人的一串事"。属于 AI 自己另起的一串（群消息叫醒、定时任务、负责人之间互传）的轮，在这张表里没有行。

| 列              | 类型      | 说明                                                                                                   |
| --------------- | --------- | ------------------------------------------------------------------------------------------------------ |
| `run_id`        | TEXT 主键 | 对应 `orchestration_v2_projection_runs.run_id`。                                                       |
| `thread_id`     | TEXT 非空 | 所在会话。有索引。                                                                                     |
| `asked_at`      | TEXT 非空 | 这串事里本人那句话的时间。续跑的轮继承源头那一轮的值。                                                 |
| `origin`        | TEXT 非空 | `direct`：本人在这一轮里发了消息（发起，或在自动轮里中途追问）。`continuation`：从本人那一轮续跑来的。 |
| `root_run_id`   | TEXT 非空 | 本人发消息的那一轮。`direct` 时等于 `run_id`。                                                         |
| `parent_run_id` | TEXT 可空 | `continuation` 时是它直接接的上一轮；`direct` 时是 NULL。                                              |

### T 怎么算

T 是这个会话里**属于本人这串事、并且正常跑完的轮**里最晚的完成时间：

```sql
SELECT MAX(r.completed_at) AS user_chain_completed_at
FROM xingye_user_chain_runs u
JOIN orchestration_v2_projection_runs r ON r.run_id = u.run_id
WHERE u.thread_id = :thread_id
  AND r.status = 'completed';
```

查不到行，T 就是空，这个会话没有"答完了"。

三点说明：

- 只算 `status = 'completed'`。跑挂（`failed`）走"出问题"，本人按了停（`interrupted`、`cancelled`）和回退掉的轮（`rolled_back`）不算答完。
- T 取的是轮的完成时间，不是"后台任务结束的时刻"。本人问的事转给子代理或后台后，它们干完会叫醒会话再跑一轮收尾，收尾轮也在这张表里，T 自然后移到收尾轮的完成时间。后台任务悄悄结束、没有再跑一轮的，没有新内容，T 不动。
- AI 另起的一串跑完不改 T。所以本人的回答还没看、后面又来了一轮自动任务，T 仍然指着那次回答，不会被挤掉。

服务端把同一个值放进会话摘要的 `userChainCompletedAt` 字段推给网页和手机，同时给一个 `latestRunInUserChain`（最近执行的那一轮是否属于本人这串事，"出问题"靠它只收本人发起的跑挂）。这两个字段不落库，外部程序按上面的 SQL 算。

### "答完了"的判定

三个条件同时成立：

1. T 不为空。
2. 会话现在停下了（见第 3 节）。
3. `lastVisitedAt < T`，或者 `lastVisitedAt` 为空。`lastVisitedAt` 在 `orchestration_v2_projection_threads.payload_json` 的 `$.lastVisitedAt`。

`lastVisitedAt >= T` 就不算。不要用"本人最后发言时间"比：本人在会话页里发问后，客户端几乎立刻上报一次访问，访问时间会晚于发言时间。

另外两种情况不算“答完了”：会话卡在等本人（有待批命令、待答提问、子代理冒上来的请求、待确认计划）时算“等你处理”；本人这串事最近执行的那一轮跑挂了且还没看时算“出问题”。

### 一轮怎么判定属于本人这串事

服务端在写入投影的同一个事务里判定并落表，规则按顺序：

1. **本人在这一轮里发了消息**：`orchestration_v2_projection_messages` 里有 `run_id` 等于这一轮、`role = 'user'`、`payload_json` 的 `$.createdBy = 'user'` 的消息。写 `origin = 'direct'`，`asked_at` 取这些消息里最晚的 `created_at`。网页、手机发的消息，以及本人回答提问、批准时附的话，都是 `createdBy = 'user'`。其他会话的 AI 发来的、定时任务发的、命令行发的，都是 `createdBy = 'agent'`，不算。有一个例外：`$.idleCompaction` 不为空的消息是本人回来时系统替本人发的 `/compact`，虽然 `createdBy = 'user'`，也不算。
2. 否则找它接的上一轮，上一轮在这张表里就继承（`origin = 'continuation'`，`asked_at` 和 `root_run_id` 照抄上一轮）。上一轮按下面的顺序找，找到第一个就停：
   1. 这一轮自己的 `payload_json` 里的 `$.restartContinuationOfRunId`、`$.usageLimitContinuationOfRunId`、`$.manualContinuationOfRunId`（重启、额度恢复、手动继续后接着跑）。
   2. 触发消息（`$.userMessageId` 指向的那条消息）的 `$.delegatedCompletion.parentRunId`（委托出去的任务交回结果）。
   3. 触发消息的 `$.notification.source.childThreadId` 有值：在 `orchestration_v2_projection_subagents` 里找 `thread_id` 是本会话、`child_thread_id` 是它、`run_id` 不为空的最新一行（按 `started_at`），取它的 `run_id`（子代理干完叫醒上级）。
   4. 触发消息的 `$.notification.source.kind` 是 `command`、`background_command`、`background_task`、`monitor` 之一：取同一会话里 `ordinal` 更小、状态不是 `queued` 和 `rolled_back`、`provider_thread_id` 相同的最近一轮（后台命令或监视器叫醒；这类叫醒不带来源编号，只能接紧挨着的上一轮；找上一轮时跳过触发消息带 `$.idleCompaction` 的压缩轮）。
3. 以上都不成立，这一轮是 AI 自己另起的，不写行。它不继承这个会话里更早的本人提问。

一轮先被判成 AI 另起、之后本人中途追问的，追问那条消息落库时会补写成 `direct`。已经是 `continuation` 的轮里本人又追问，改成 `direct`，`asked_at` 更新成追问时间。

历史数据在第一次建表时按同样的规则回填一遍。

## 3. 会话是否停下了

没有单独一个落库字段。服务端每次读会话摘要时现算，规则在 `packages/shared/src/orchestrationV2PendingBackgroundWork.ts` 的 `derivePendingBackgroundWork` 和 `backgroundWorkHoldsCompletion`。客户端直接用会话摘要里的 `status` 和 `pendingBackgroundTasks`（共享判断是 `packages/client-runtime` 的 `isThreadWorking`）。

读库的程序按下面的口径算，三条都不成立才算停下：

1. **有在跑或排队的轮**：`orchestration_v2_projection_runs` 里该会话有 `status` 是 `queued`、`preparing`、`starting`、`running`、`waiting` 的行。
2. **有挂着的子代理**：`orchestration_v2_projection_subagents` 里 `thread_id` 是该会话、`status` 是 `pending`、`running`、`waiting`，并且它的 `run_id` 没有被回退（对应的轮 `status` 不是 `rolled_back`）。
3. **有等着结果的后台任务**，把下面三个来源按任务编号去重后，只要有一个"会拖住完成"就算：
   - `orchestration_v2_projection_provider_threads.payload_json` 的 `$.pendingBackgroundTasks[]`。会话的 `$.activeProviderThreadId` 有值时只看那一个 provider thread，否则看 `$.appThreadId` 等于该会话的全部。
   - `orchestration_v2_projection_turn_items` 里该会话 `type` 是 `subagent`、`dynamic_tool`、`command_execution`，`status` 是 `pending`、`running`、`waiting` 的行；去掉 `dynamic_tool` 且 `$.input.persistent = true` 的，去掉所在轮已回退的。任务编号取 `$.nativeItemRef.nativeId`，没有就用行自己的编号。种类：`subagent` 是子代理，`dynamic_tool` 是 `background_task`，`command_execution` 看 `$.monitor` 是 `monitor` 还是 `command`。
   - 会话 `$.pullRequests[]` 里带 `watch`、`source` 不是 `stack-dismissed` 的拉取请求监视。

   "会拖住完成"的规则：任务的 `awaited = true`，或者种类是 `subagent`、`background_task`。普通的 `command` 和 `monitor` 多半是开发服务器或看门狗，没标 `awaited` 就不拖住。拉取请求监视在"检查都跑完了（`watch.checksPending = false`）、`watch.until` 不是 `merged`、快照状态也不是 `merged`"时不拖住，其余情况拖住。

通知程序 12-11 版的 `backgroundBlocks` 读的是同样的来源。有两处比上面严：收件箱模式下把所有未结束的 `command` 都当成拖住，把所有没合并的拉取请求监视都当成拖住。偏严只会让"答完了"晚一点推，不会漏推，可以保留；要和界面完全一致就按上面的规则改。

## 4. 不落库的部分

- **中心待批审批卡**：服务端每 15 秒只读拉一次中心，结果只放内存，经会话同步通道推给网页和手机。本机库里没有。通知程序要审批卡继续读中心。
- **去重**：举手的 `external_ref` 等于审批卡的中心单号（`center:inbox:<单号>`）时，界面合并成一条。没有单号不合并，不按标题猜。这个合并只发生在界面，库里仍然是各自一条。
