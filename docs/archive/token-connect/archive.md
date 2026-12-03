# token-connect

## Purpose

定义 /token-connect 一键接入统计服务的交互向导：地址解析、遮蔽密钥输入、保存前只读验证、受保护配置写入与原生重载；不代理模型请求，不新增服务端接口，不改变[统计口径](../token-accounting/archive.md)。

## Requirements

### Requirement: 仅限 TUI 的命令入口

/token-connect SHALL 只在交互式 TUI 中运行，MUST 不接受命令行参数，非交互模式 MUST 不回退到明文密钥输入；同一实例 SHALL 只允许一个向导运行，宿主缺少所需交互组件或原生重载能力时 SHALL 拒绝运行且不做任何修改。

#### Scenario: 非交互模式或携带参数

- **WHEN** 在 RPC/print 模式调用 /token-connect，或在 TUI 中携带非空白参数
- **THEN** SHALL 仅提示不可用或不接受参数，MUST 不回显参数内容、不读取或写入配置
- **AND** 向导运行期间的重复调用 SHALL 被拒绝，提示先完成或取消当前向导

### Requirement: 地址解析与 HTTPS 边界

纯 IP、主机名或 IP:端口（含括号形式 IPv6）SHALL 展开为 `https://<地址>/pi-token-usage`；完整 `https://…` URL SHALL 保留其显式基路径。向导 SHALL 只接受 HTTPS，MUST 不跟随重定向、不自动降级 HTTP、不在多个猜测路径间轮流发送密钥；含凭据、查询、片段、反斜杠或非 HTTPS 协议的输入 SHALL 判为无效，不修改原配置。已有手工 HTTP 开发配置能力不由此向导新增。

#### Scenario: 自定义基路径

- **WHEN** 用户输入带自定义根路径的完整 HTTPS URL
- **THEN** SHALL 按该 URL 原样验证和保存，不追加 /pi-token-usage
- **AND** 纯地址输入 SHALL 只展开一次，无效或不安全地址 MUST 不成为密钥发送目标

### Requirement: 遮蔽密钥输入

密钥 SHALL 通过定制遮蔽组件输入，支持粘贴、删除、Ctrl-U 清空与 Esc 取消；MUST 不回显、不写入会话条目、日志或命令参数，向导 MUST 不读取模型 API key/OAuth。界面 SHALL 在发送密钥前展示解析后的完整目标；空密钥、超长（超过 4096）或含控制字符的输入 SHALL 被拒绝，非法粘贴 MUST 不提交部分或损坏的密钥。

#### Scenario: 分块粘贴与取消

- **WHEN** 粘贴标记被分成任意多段到达，或用户在输入中按 Esc
- **THEN** SHALL 恰好还原一份完整密钥或取消向导，任何渲染帧 MUST 不出现密钥明文
- **AND** 取消或宿主销毁组件后 SHALL 只结算一次，迟到输入或结果不得再提交

### Requirement: 保存前只读验证

保存前 SHALL 以 5 秒总期限（含停滞响应体）验证目标的认证 identity 响应；同 URL MUST 匹配既有无凭据 identity pin 的 serverId。验证 SHALL 只读：MUST 不登记设备、不打开统计数据库、不发布 pin、不保存密钥；认证失败、TLS/网络错误、超时、取消或身份不匹配 SHALL 保持原配置与状态不变，错误提示 MUST 不泄露密钥或原始响应正文。

#### Scenario: 身份不匹配

- **WHEN** 同 URL 目标返回的 serverId 与既有 identity.json 不一致
- **THEN** SHALL 提示身份不匹配且原配置未修改，MUST 不自动重置身份或转发旧队列
- **AND** 既有 pin 的字节 SHALL 保持不变

### Requirement: 目标切换与身份复用

更换服务 URL SHALL 先经明确确认；旧目标的已确认历史与未上传队列 SHALL 留在原服务，新目标独立登记且 MUST 不回填历史。相同 URL 重配 SHALL 复用既有设备名与 activationAt，MUST 不提供重置身份捷径；首次接入 SHALL 使用平台友好名（Windows/Linux/macOS），MUST 不自动上传主机名。接入边界语义见[统计口径](../token-accounting/archive.md)。

#### Scenario: 取消更换目标

- **WHEN** 用户在更换 URL 的确认中拒绝
- **THEN** SHALL 结束向导，原配置、设备身份与队列均不变

### Requirement: 受保护原子配置写入

验证通过后 SHALL 以受保护临时文件原子替换写入 `<agentDir>/pi-token-usage.json` 的 remote 字段，其余既有设置 SHALL 逐字节保留。POSIX SHALL 使用 0600 文件与 0700 状态目录；Windows SHALL 先整体替换 DACL 为仅当前用户、SYSTEM、Administrators 可访问，再写入密钥。配置在连接期间被其他进程修改 SHALL 拒绝覆盖；写入锁被占用 SHALL 提示稍后重试，MUST 不强删他人锁；权限或写入失败 SHALL 不提交新配置并清理敏感临时文件；符号链接或畸形既有配置 MUST 不被静默替换。

#### Scenario: 并发修改与提交点

- **WHEN** 原子替换前配置文件内容与向导开始时读取的快照不一致
- **THEN** SHALL 拒绝写入并提示原配置保持不变，MUST 不静默覆盖
- **AND** 已完成原子替换的提交 MUST 不被报告为取消或伪装回滚

### Requirement: 原生重载与生命周期边界

保存成功后 SHALL 通知「认证验证通过，配置已保存，将重载启用」并恰好一次调用命令上下文原生重载；MUST 不引入第二个上传器、不操作原生 footer。真实设备登记与首轮上传 SHALL 仍由 session_start 后的既有单上传器完成，成功提示 MUST 不冒充后台登记或同步已完成。重载失败 SHALL 提示配置已保存并请手动 /reload；保存提交后会话关闭或向导取消 SHALL 提示已保存但未自动重载，MUST 不在过期上下文上发布重载。session_shutdown SHALL 取消进行中的向导。

#### Scenario: 保存成功但重载失败

- **WHEN** 配置已原子提交但原生重载抛出错误
- **THEN** SHALL 提示配置已保存并请手动执行 /reload，保留身份与队列，MUST 不回滚或清空设备状态
- **AND** 保存后到达的关闭 SHALL 只报告保存状态，不触发旧上下文重载
