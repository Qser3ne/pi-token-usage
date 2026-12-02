# Multi-machine Token Usage Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 为接入同一统计服务的机器汇总接入后的 Pi 用量，并使 `/token` 和 today 查询同一全局账本。

**Architecture:** pi-token-usage 保留本地模式，增加匿名观测采集、SQLite 持久队列、认证上传和独立统计服务；服务端先协调子代理与全局去重，再过滤模型和时间。pi-qser3ne-patch 只引入无副作用的配置/查询模块供 today 使用，不启动第二个上传器。

**Tech Stack:** TypeScript、Node.js >=22.19.0、node:sqlite、node:http、内置 fetch/crypto、node:test；不引入第三方运行时依赖。

**Spec:** `../specs/2026-11-30-multi-machine-token-usage-design.md`（用户已确认）。

## 执行状态（2026-11-30）

任务 1—10 及任务 11 的实现/端到端/自测已通过。授权的独立审查发现 P1（父来源缺失堵队列），续审确认其关闭并指出 P2（软链接重定向改写旧父关系）；两者均已有实际 RED/GREEN 修复。P2 最终采用显式匿名父代际证据及服务端首次绑定，不按别名年龄猜关系；服务端 schema 2 拒绝未部署原型 schema 1，不迁移/重置，客户端状态仍为 schema 1。T 160/160、P 273/273 + 4/4、类型/打包/diff 与实际 Pi 1.7 验证通过；早期 P 测试屏障竞态及最终正常 npm test 成功的证据均保留。用户已授权无人值守决策/审查至完成当前待办，最后聚焦复核已返回 OK，确认 P1/P2 关闭且无新发现；验收及当前差异已交付，任务完成，保留未提交工作区等待另行发布授权。不把作者执行称为审查者独立执行；所有变更仍未提交、未推送、未部署。

执行细化：来源采用 session 代际 ref + 匿名 pathRef 时间别名；SQLite 绑定事务同时发布无凭据 identity.json，供纯只读查询 pin 使用。退出/目标切换时采取取消网络及流式扫描，不追加退出网络 flush；已经捕获的 pending 保留在 SQLite，以避免关闭时挂起或把新配置工作发往旧目标。细化与 RED/GREEN 证据见任务 progress.md。

## Global Constraints

- 服务只接收统计数据，不代理模型请求。
- 本阶段先开发，不部署服务，不填写或修改实际服务器 IP、全局设置、安装副本。
- 查询沿用发起查询机器当前的 `/model` 默认名单；不是所有模型无限制相加。
- 查询命令与 today 两处都接入。
- 只统计接入后的用量，不补传接入前历史。
- today 统一使用 Asia/Shanghai（UTC+8）的自然日；`/token 24h` 等仍是滚动窗口。
- 远端查询失败直接显示不可用；不展示缓存旧值，不自动回退本机统计。
- 不上传对话、思考、工具参数/输出、API Key、OAuth 凭据、绝对文件路径或原始错误正文。
- 无远端配置时保持现有本地行为，包括本地模式 today 的本地零点；统一 UTC+8 是新全局模式的口径。
- 直接使用现有开发检出目录；不自动创建/切换分支或 worktree，不改用户安装副本。未经新授权不得 git commit、git push、部署或更新父仓库引用。
- 开发根：`/home/qser3ne-cr/application/pi-extensions`；T = `pi-token-usage`，P = `pi-qser3ne-patch`。Windows 通过现有 UNC 路径读写，执行验证通过 SSH。
- 保留父仓库未跟踪的 `AGENTS.md` 和安装副本已有修改。报告/临时产物放 `C:/Users/Vexor/Documents/Tmp/multi-machine-token-usage-task`，不得写入 `C:/VMs`。

## Review Focus

1. 注册回复丢失、重启及设备时钟偏差不能重设接入时间或引入旧消费：任务 3、4、7 的边界和重试测试。
2. Windows/POSIX 路径、复制会话、缺失子来源稍后出现：任务 1、3、5 的匿名关系和跨设备去重测试。
3. 累计汇总的接入边界、窗口前覆盖及截止点后的更大汇总：任务 3、5 必须先协调再过滤，不能多计或静默猜测。
4. 并发 Pi、确认丢失、目标 URL/服务器身份变化：任务 7—10 的持久状态和过期异步结果测试。
5. 超大/恶意请求、重定向、旧报告与实际 bundled loader：任务 2、6、9—11 的资源、隐私和兼容性测试。

## 模块与协议决定

这些是实施提案的具体落点，不再为同一能力发明第二套接口。

- `T/src/scanner.ts` 提取复用扫描能力；`collector.ts` 仍提供原签名的本地 `collectUsage`。
- `T/src/remote/{protocol,settings,time,projection,query-client,transport,client-state,uploader}.ts` 各负责一类边界；仅 uploader 有后台任务。
- `T/src/server/{store,accounting,http,main}.ts` 分开持久化、全局口径、HTTP 和进程入口；导入模块不监听端口。
- 扩展入口仍只有 `src/index.ts`。服务器为显式 `npm run server -- ...`，不是 Pi extension entry。
- 扩展向 `UsageReport` 增加可选 `remote` 元数据；原 `scope:'current-models'` 及旧报告兼容不变。
- 配置：`{ remote?: { url:string; token:string; deviceName?:string; allowInsecureHttp?:boolean } }`。配置不存在为本地；格式损坏、remote 字段残缺为错误，不能悄悄回退本地。token 是统计服务密钥，不是模型凭据。
- 客户端状态：`<agentDir>/pi-token-usage/remote-v1/`。SQLite 以规范化目标 URL 的 SHA-256 分区；保存随机 deviceId、serverId、activationAt、设备凭据、待发送/已确认记录和来源关系。读取方不得看到半次配置切换。
- 服务端数据库路径必须显式配置；默认监听 `127.0.0.1:43187`。Node 22 SQLite 的 ExperimentalWarning 按实际运行时说明，不用全局 warning hook 掩盖。
- 服务单统计域。配置密钥有注册/读取全局数据权限，属于受信任成员；注册后使用绑定设备的独立凭据写入，不以请求体设备 ID 授权。服务密钥持有者不是相互隔离的租户。
- HTTP v1：`GET /v1/identity`（认证，serverId/version）、`POST /v1/register`（注册密钥，deviceId/name）、`POST /v1/sync`（设备凭据，原子批次）、`POST /v1/query`（认证，全局查询）。无匿名健康/查询端点。
- register 同一 deviceId 幂等，返回原 activationAt。设备凭据用服务端密钥与持久 serverId/deviceId 派生并恒定时间校验，使注册确认丢失可重试；不将客户端指定 deviceId 当作写入权限。更换主密钥需要更新客户端注册密钥，原设备 activationAt 不变。
- 观测保留原始事件哈希作为跨设备 identity；本地路径用设备作用域哈希 ref 匿名化，并提供从有效会话头 ID 派生的 sessionKey 与父/子 ref 关系。同一事件在多个来源的继承/覆盖证据不能被过早丢弃。
- `WireSource` = `{ref, sessionKey, parentRef?, startedAt?}`；`WireObservation` = `{eventKey, sourceRef, timestamp, usage, kind, provider?, model?, toolName?, childRefs?, runKey?, inherited?, boundary}`。所有标识是有界哈希/UUID，不允许传原始路径；boundary 为 `direct` 或 `proven-summary`，不确定跨界汇总不上报为消费。
- `SyncBatch` = `{version:1, serverId, batchId, sources, observations, diagnostics}`；diagnostics 仅允许枚举码，不传本地错误字符串。摘要按归一化内容计算，事务回执包含 batchId/digest；同 batchId 不同摘要为冲突。
- `RemoteQuery` = `{version:1, range:TimeRange, allowedModels:ModelIdentity[]}`；空名单返回零，不等价于未过滤。报告包含 serverId、generatedAt、设备 lastSeen/lastUploaded 和覆盖诊断。
- 上限初值：请求体/响应体各 2 MiB，单上传批次最多 1000 个观测和 2000 个来源、模型名单最多 2048 对、单字符串 256 字符（opaque ref 最大 128）、HTTP 查询 5 秒、上传 15 秒；拒绝控制字符/非法整数。查询最多 4 个工作线程、16 个待执行请求，超额返回安全的 503 busy；不无界创建 worker。未来记录超过服务时钟 5 分钟拒绝并诊断，绝不改写原时间。
- 客户端刷新：250ms 合并，60s 增量刷新；一次采集/上传 single-flight，重试指数退避 1s 至 60s，401 不密集重试。不在 render 或模型 hook 中 await 扫描/网络。
- 查询是服务端已确认记录，不偷偷混入本地 pending；状态/报告明确是“全局已上报用量”，不承诺所有设备零延迟。

## Task 1: 分离可复用的原始扫描与本地汇总

**Files:** 修改 `T/src/{reader,cache,collector,types}.ts`；新增 `T/src/scanner.ts`、`T/test/scanner.test.ts`；扩展 `T/test/{reader,cache,model-filter,subagents}.test.ts`。

**Interfaces:** 产出 `scanUsage(options:{roots:string[];cacheDir:string;memoryCache?:SnapshotCache}):Promise<UsageScan>`；`UsageScan` 含规范化记录、来源描述、可用来源集合和本地 warnings。来源描述包含本地 path/parentSource 以及有效头的 sessionKey，供任务 3 匿名化；不直接发网络。

- [x] 写失败测试：重叠 roots/别名只扫描一次；不同文件同一事件仍保留来源证据；头 ID 与 parent 关系可用；损坏末行仍延后；没有模型过滤或 reconcile。原 collectUsage 的历史、模型、fork 和子代理断言保持不变。
- [x] 运行 `node --experimental-strip-types --test test/scanner.test.ts test/reader.test.ts test/cache.test.ts test/model-filter.test.ts test/subagents.test.ts`，确认新接口缺失导致失败。
- [x] 提取现有扫描/缓存/继承归一化逻辑；collectUsage 委托 scanner，再保持既有截止点→reconcile→模型→aggregate 顺序。FileSnapshot 升级 version 5，旧 v4 自动源扫描重建，不删 sessions，不改变 cache-v1 目录。
- [x] 运行上述测试及 `npm test && npm run typecheck`，要求现有本地报告数值不变，v4 内存/磁盘缓存不会被错误当作 v5。
- [x] 记录验证检查点，不提交。后续任务只能复用 scanner，不复制 reader。

## Task 2: 定义协议、配置、远端报告与北京时间范围

**Files:** 新增 `T/src/remote/{protocol,settings,time}.ts`、`T/test/remote-protocol.test.ts`、`T/test/remote-settings.test.ts`、`T/test/remote-time.test.ts`；修改 `T/src/types.ts`。

**Interfaces:** `loadUsageSettings(agentDir:string):Promise<UsageSettings>`；`parseSyncBatch(value:unknown):SyncBatch`、`parseRemoteQuery(value:unknown):RemoteQuery`、`parseRemoteReport(value:unknown,query:RemoteQuery):UsageReport`；`shanghaiTodayRange(now:number):TimeRange`。未知/非法值抛只带本地安全消息的错误。所有 wire 类型定义于 protocol.ts。

- [x] 写失败测试：缺失配置本地、损坏配置失败；拒绝 URL 用户名/密码、片段、非 http(s)、未显式允许的 HTTP；URL 固定为 origin 加可选基路径且拒绝查询串。不同 token 不进日志；未知协议、浮点 token、溢出、控制字符、超额数组均拒绝。
- [x] 写时间断言：`2026-11-30T15:59:59Z` 的 start 是 `2026-11-29T16:00:00Z`；`2026-11-30T16:00:00Z` 的 start 是该时刻。UTC、Asia/Shanghai、America/New_York 下结果一致；原 parseRange('24h') 始终减 86400000ms。
- [x] 运行这三个测试看到预期失败，再实现接口及可选 `UsageReport.remote`。查询响应必须匹配请求 range、current-models scope、合法模型明细和安全整数，不能无验证信任 JSON。
- [x] 运行三个新测试和旧 query/format 测试；支持本地/全局同一 UsageReport 基础格式，历史已保存报告不因新增字段失效。
- [x] 记录检查点，不提交。

## Task 3: 接入截止点、隐私投影和累计边界

**Files:** 新增 `T/src/remote/projection.ts`、`T/test/remote-projection.test.ts`；复用 `T/src/{query,subagents}.ts`，仅在需要共享纯协调 helper 时作定点提取。

**Interfaces:** `projectForSync(scan:UsageScan, device:{deviceId:string;activationAt:number}):{sources:WireSource[];observations:WireObservation[];diagnostics:DiagnosticCode[]}`。

- [x] 写失败测试：T-1 的 99 token 不上报，恰好 T 的 10 token 上报；所有 provider/model 都保留；正文、路径、warning 字符串、凭据哨兵均不出现在序列化结果中。
- [x] 写关系断言：同源 ref 在重启后稳定，设备作用域路径哈希不跨设备碰撞；同会话复制到 Windows/POSIX 路径得到相同 sessionKey；child 缺失时保留匿名 ref，后续源映射可补全；run 身份仅传哈希。
- [x] 写跨界断言：已证明旧 30 + 新 20 的累计 50 只投影新 20；重复旧累计不可再次产生 20；没有可证明基线/调用边界则跳过不确定汇总并返回枚举诊断。设备接入时间不同的派生汇总不是普通事件数值冲突，服务端须按同一 child/run 的累计观测协调，不能直接相加。
- [x] 运行 projection 测试观察失败，再实现本地完整历史作为去重/基线证据、只发送接入后消费的投影。普通事件保留既有 eventKey；汇总 observation identity 包括其有效接入边界，summary grouping 仍按归一化 child/run。
- [x] 运行 projection、scanner、subagents 测试。明确此能力不提供模型/费用估算，也不向服务发送旧 usage 基线。

## Task 4: 服务端 SQLite 事务、设备与批次幂等

**Files:** 新增 `T/src/server/store.ts`、`T/test/server-store.test.ts`。

**Interfaces:** `openUsageStore(path:string):UsageStore`；store 暴露只读 `path:string`，以及 `identity():{serverId:string;version:1}`、`register(deviceId:string,name:string|undefined,now:number):Registration`、`ingest(deviceId:string,batch:SyncBatch,now:number):SyncAck`、`close():void`。Registration 含 deviceId/serverId/activationAt；凭据派生在任务 6。

- [x] 写失败测试：重复注册及丢失注册回执后 activationAt 不变；SQLite 重启 identity/用量/批次仍在；重复批次只确认一次；同 ID 不同 digest、普通事件同 key 不同不可变数值均冲突且整个事务回滚。
- [x] 写测试：来源级观测并存、不把跨来源证据折叠为一行；验证每个观测的 activationAt 下界；本机源删除无自动远端删除；不支持的 schema、损坏数据库显式失败，不自动覆盖/清空。
- [x] 运行新测试观察失败，再建立 schema v1：metadata、devices、sources/source aliases、事件事实/来源观测、派生汇总与 batches。使用 WAL、busy_timeout、外键、事务、参数化 SQL；普通重复事件不重复计数，数值冲突与迟到映射更新分别处理。
- [x] 运行 store 测试及协议测试，包含并发连接写入和进程重新打开。所有测试数据库位于临时任务目录或测试 temporary root。
- [x] 记录检查点，不提交，不运行真实地址的服务。

## Task 5: 服务端全局去重、协调与查询

**Files:** 新增 `T/src/server/{accounting,accounting-worker}.ts`、`T/test/server-accounting.test.ts`；扩展 store 的只读查询接口，复用 query/subagents 的纯口径。

**Interfaces:** `queryGlobalUsage(store:UsageStore,query:RemoteQuery,options:{now:number;signal?:AbortSignal}):Promise<UsageReport>`。先截止点、来源关系及子代理协调，再全局事件去重、模型名单与时间过滤；不得把各机器 aggregate 结果相加。

- [x] 写失败测试：A 的 input10/cacheRead90/output10 + B 的 input900/output90 得 total1100、CH9.0%、两条记录；复制 A 到第二设备后结果仍为 1100。空名单为零，同名模型跨 provider 分开，缺失归属不进入 current-models。
- [x] 写协调测试：父汇总先到，子明细后到，结果不会两次相加；窗口前明细仍覆盖窗口内汇总；截止点后更大汇总不替代已有汇总；继承/预热/compaction 不是 assistant 覆盖；两设备不同 activationAt 的已证明 50/20 累计与新旧明细合并后只计真实 50，不是 70。
- [x] 运行新测试看到预期失败，再实现匿名 ref→全局来源归一化与既有协调规则。缺失关系/跨界不确定/源扫描不完整必须进入报告覆盖诊断。
- [x] 以 source/child/run 关联组件为单位读取截止点前必要证据；工作线程使用 store.path 打开独立只读连接并在一个读事务内固定快照，SQLite 临时去重表保存最终事件身份，避免一次把全部设备一生的历史搬进事件循环。服务与此处的集成测试使用真实临时 DB 文件，不用跨线程不可共享的 `:memory:`。单关联组件超过 100000 观测、查询超过 5 秒或安全整数溢出时显式失败，不返回半份“完整”结果；range 大小时需要的旧证据不可裁掉；取消时关闭 worker/连接，不遗留后台查询。
- [x] 跑 accounting/store/subagents/model-filter 测试，增加独立无关旧会话不会拖入同一协调组件、超额与取消不返回部分成功、4 个运行加 16 个排队之外返回 busy、取消排队/运行请求释放配额的断言。

## Task 6: 认证 HTTP 服务与显式启动入口

**Files:** 新增 `T/src/server/{http,main}.ts`、`T/test/server-http.test.ts`、`T/test/server-cli.test.ts`；修改 `T/package.json`；新增 `T/docs/remote-server.md`。

**Interfaces:** `createUsageServer(options:{store:UsageStore;registrationToken:string;now?:()=>number}):Server`；`startUsageServer(args:string[],env:NodeJS.ProcessEnv):Promise<{close():Promise<void>}>`。main.ts 仅作为显式执行入口启动。

- [x] 写失败测试：未授权 401、设备 A 凭据不能冒充 B、bootstrap 不能绕过 sync 的设备绑定、register 幂等。每个路由均认证；未知方法/路径拒绝，异常不返回 SQL/密钥/请求正文。
- [x] 写测试：超 2MiB 包括 chunked 请求、超批次/模型数、错误 content-type、无效 JSON、控制字符、慢请求、未来超过 5min 的记录、旧 serverId、重复 batch 摘要冲突和事务失败分别有稳定安全错误；健康/身份响应也不开放匿名读取。
- [x] 运行测试看到失败，再实现既定 v1 路由、设备凭据 HMAC 派生/恒定时间比较、限定 JSON 响应和不含敏感信息的日志。register/read 允许受信任域密钥，sync 只允许绑定的设备凭据。
- [x] CLI 增加 `npm run server -- --host 127.0.0.1 --port 43187 --db <path>`，密钥仅从环境/受保护配置读取而不放命令行；测试导入无监听、缺少 db/token 拒绝、SIGTERM 关闭 worker/HTTP/DB。验证只在 127.0.0.1:0 的测试端口监听。
- [x] 文档写 HTTPS 反向代理建议、显式 HTTP 许可和 SQLite ExperimentalWarning，所有地址使用占位；不安装系统服务、不改防火墙。

## Task 7: 客户端持久队列、注册与有界上传

**Files:** 新增 `T/src/remote/{transport,client-state,uploader}.ts`、`T/test/remote-transport.test.ts`、`T/test/remote-state.test.ts`、`T/test/remote-uploader.test.ts`。

**Interfaces:** `createTransport(settings:RemoteSettings,fetchImpl?:typeof fetch):RemoteTransport` 提供 identity/register/sync/query；`openClientState(agentDir:string,target:RemoteSettings):ClientState` 提供绑定身份、幂等 enqueue、读取 batch、匹配回执 ack、close；`createUploader(options:{agentDir:string;state:ClientState;transport:RemoteTransport;now?:()=>number;timers?:TimerDeps}):{refresh(roots:string[]):void;flush():Promise<void>;dispose():Promise<void>}`。TimerDeps 为注入的 setTimeout/clearTimeout/setInterval/clearInterval 四个函数，默认使用全局实现。uploader 消费 scanner/projectForSync，不能过滤模型。

- [x] 写失败测试：先落盘后网络；服务提交后回执丢失再传只计一次；进程重开 pending 保留；并发两个 ClientState 不丢记录/不提前 ack；成功确认按 batchId/digest，部分失败不推进。
- [x] 写目标切换测试：同 URL 返回不同 serverId 报错且隔离旧队列；URL/token 改变取消旧请求，旧回执不能写新绑定；注册回复丢失重试使用同 deviceId/activationAt；首次注册失败没有伪造 activationAt。401、断网、超时均保留队列。注册/身份回复附服务时间，设备与服务相差超过 5min 时保留 clock-skew 诊断，不通过改写消费时间掩盖偏差。磁盘满/写队列失败不得发送后即当作已可靠入账。
- [x] 运行三个新测试观察失败，再实现 transport（`redirect:'error'`、总超时覆盖读 body、响应字节上限/验证）；client-state 使用事务、busy_timeout 和目标分区，避免原子 JSON 的跨进程覆盖；设备凭据不写日志。
- [x] 实现 single-flight、250ms 合并、60s 刷新和 1—60s 退避；释放网络时不持 SQLite 写事务。出队确认之前不把记录标作成功，shutdown 仅有限 flush，未确认仍落盘。无密集 401 重试。
- [x] 运行真实临时 HTTP 服务的断网/恢复/重启测试，再跑 privacy 哨兵测试，确认任何外发字节均不包含正文、原路径或 provider 凭据。

## Task 8: pi-token-usage 上传生命周期

**Files:** 新增 `T/src/remote/runtime.ts`、`T/test/remote-runtime.test.ts`；修改 `T/src/index.ts`、`T/test/extension.test.ts`。

**Interfaces:** `createRemoteUsageRuntime(options:{agentDir:string;now?:()=>number;fetchImpl?:typeof fetch;timers?:TimerDeps}):{start(ctx:ExtensionContext):void;refresh(ctx:ExtensionContext):void;dispose():Promise<void>}`，内部管理配置代次和唯一 uploader；index 注册事件但不 await 后台扫描/上传。TimerDeps 沿用任务 7。

- [x] 写失败测试：有远端配置时 session_start、turn_end、agent_end 触发且合并，60s 刷新能读到其他会话追加；同一 extension instance 只一个 uploader。print/json/rpc 中仍可采集，不限 TUI。
- [x] 写测试：本地无配置不打开 remote DB、不启动定时器、不联网；损坏 remote 配置不当作本地；切换 session/自定义根、/reload、配置目标变化取消旧发布但不删除已持久 pending。
- [x] 运行 runtime/extension 测试观察失败，再接入生命周期。client-state/node:sqlite 只在有效远端配置后动态加载，默认本地模式不能因为静态导入远端运行时而产生 SQLite 警告或初始化副作用。只保留现有 `/token`、`/token-usage` 两个命令；不发送模型消息、不调用 provider 认证或刷新模型目录。
- [x] 测试慢扫描/慢网络不拖延模型事件回调、timer unref/关闭、进程正常退出，多个 Pi 进程上传相同记录最终一次计数。
- [x] 跑 T 完整测试和 typecheck；记录检查点，不提交。

## Task 9: 全局查询与报告兼容

**Files:** 新增 `T/src/remote/query-client.ts`、`T/test/remote-query.test.ts`；修改 `T/src/{index,format}.ts`、`T/test/{extension,format}.test.ts`。

**Interfaces:** `queryRemoteUsage(settings:RemoteSettings,query:RemoteQuery,options?:{signal?:AbortSignal;fetchImpl?:typeof fetch}):Promise<UsageReport>`；独立无后台、无 SQLite、无自动注册的读取模块，便于任务 10 vendor。bootstrap 域密钥可以用于查询，查询方不自动变成上报设备。

- [x] 写失败测试：无效命令不读 config/名单/网络；有效命令冻结时间与名单，选择 remote 或原 collectUsage；空名单不扩大范围。两台查询端名单不同得到不同结果，不刷新目录、不请求服务商。
- [x] 写失败→恢复断言：第一次成功后服务器离线，第二次不追加旧报告、不显示本机值/假零；给安全错误通知；恢复再成功。model scope、session、配置代次变化时晚到 success/error 都不能发布。
- [x] 运行 query/extension/format 测试观察失败，再实现 remote query 和报告可选元数据展示。“全局已上报用量”、设备最后同步和覆盖诊断只在 remote 报告显示；现有历史报告和本地警告隐藏口径不变。
- [x] 对远端成功结果重新校验 schema/范围/模型名单；TUI renderer 与 RPC 文本一致，控制字符不进入终端，不向模型上下文发送报告。
- [x] 跑 T 完整测试/typecheck，包括 `/token-usage` 与同一时钟 `/token 24h` 的全局等价测试。

## Task 10: 纯查询快照与 today 全局模式

**Files:** 修改 `P/scripts/vendor-token-usage.mjs`、`P/vendor/pi-token-usage/{*.ts,remote/*.ts,upstream.json,README.md}`、`P/src/rolling-token-usage.ts`；扩展 `P/test/{rolling-vendor,rolling-token-usage,today-token-status,bundled-loader}.test.ts`。

**Interfaces:** 将 T 的基础纯采集模块、remote/protocol.ts、settings.ts、time.ts、query-client.ts 及其无副作用 transport 依赖列入显式清单。禁止 vendor index.ts、server、SQLite client-state、runtime 或 uploader。rolling controller 继续提供既有 start/refresh/getText/dispose。

- [x] 写失败测试：remote today 使用 queryRemoteUsage 和 shanghaiTodayRange，不 collect、不注册设备、不上传；三个系统时区下同一 UTC 时刻查询范围一致；无 remote 保持旧 local-midnight 测试。
- [x] 写失败测试：成功后远端失败变 unavailable 而不是保留旧数值；没有本机回退；模型名单活 getter、服务配置切换、旧 session 成功/失败都不能污染当前值；UI render 不执行磁盘/网络。
- [x] 开发阶段不为了 vendor 强行提交 T：生成器增加显式 `--working-tree` 模式，只按固定文件清单拷贝并记录 SHA-256、`commit:null`/`snapshot:'development'`，测试可重现生成结果；默认 pinned 模式保持 git show 且拒绝 source drift。开发快照不冒充某个已提交版本。
- [x] 实现双模式 controller 和显式纯模块清单；provenance 测试验证文件集合、hash 及没有运行时 sibling 依赖。最终发布前须在获授权提交 T 后改为新完整 SHA 的 pinned snapshot；未获授权不更新父仓库引用。
- [x] 运行 P 的完整 `npm test && npm run typecheck`，以及实际 Pi 1.7 bundled loader 测试，确认包仅一个入口、不重复注册命令/上传器；保留薄 footer、隐藏的会话统计/费用、额度、Fast、🚀 速度和独立 `/token`。

## Task 11: 跨仓库端到端、文档与交付门槛

**Files:** 新增 `T/test/remote-e2e.test.ts`、`T/docs/remote-client.md`；更新 `T/README.md`、`T/docs/verification.md`、四个 `T/docs/archive/*/archive.md` 的当前行为；更新 `P/README.md`、`P/docs/rolling-token-status.md`、P 的 CHANGELOG。

- [x] 写真实临时服务 + 两个隔离 agentDir 的 e2e：注册前各有 99 旧 token；注册后 A=110、B=990，加重复复制仍 total1100/CH9%；停止服务时查询和 today 不可用，恢复后补传只出现一次，跨北京时间零点切日。
- [x] 运行 e2e 观察其依赖/边界失败，再补接集成缺口，不能为通过测试删除错误诊断或把本机值当远端值。
- [x] 测试服务器/上传器分别重启、未知 DB schema、未确认批次、父子延迟到达、多进程、Windows 路径、损坏末行、provider 未保存 usage。文档明确源数据缺失、Pi 不运行、上传延迟和跨界累计不可证明的覆盖限制。
- [x] 文档提供占位 URL、密钥配置、服务启动、客户端启用、默认安全设置、SQLite DB/WAL 一致备份与恢复、迁移拒绝策略、故障定位和重新注册/切换服务的显式步骤。文档只描述操作，不替用户修改实际机器。
- [x] 从 T 跑 `npm test && npm run typecheck && npm pack --dry-run`；从 P 跑 `npm test && npm run typecheck`、Pi 1.7 integration/bundled-loader、两仓库 `git diff --check`。更新 T 的 package.json files 白名单以包含 `docs/remote-server.md` 和 `docs/remote-client.md`；校验打包包含 server/remote 源码与运维文档，不包含数据库、密钥、测试产物。
- [x] 逐条对照已确认 spec 与本计划，记录测试命令/数量和未覆盖限制；需要独立审查时取得用户授权后才调用只读 reviewer。交付当前 diff 和验证结果，停止等待提交/推送/部署授权。

## 发布步骤（不是当前执行授权）

只有用户明确请求提交推送后：先提交/推送 T → 用其完整 SHA 再生 P 的 pinned vendor 并重跑验证 → 提交/推送 P → 更新父仓库两个子模块指针并推送 → 核对三处远端 SHA。未实现/未验证、development snapshot、工作区新混入无关改动时不得直接发布。

## 计划自检

- 需求映射：服务/认证任务 4—6，接入时间与不回填任务 3/4/7，持久上传任务 7/8，全局口径任务 5，查询任务 9，today/北京时间任务 2/10，失败不可用任务 9/10，隐私/资源任务 2/3/6/7，交付与版本任务 10/11。
- 所有生产改动有先失败再实现的测试入口；新结构接口在上述唯一位置命名，后续任务只消费既定接口。
- 不把设计确认解释为实现计划确认、子代理授权、提交推送或部署授权。
