# 阿里云 RAM 连接器（aliyun-ram）

给 DeepSeek Harness / DS Bot 用的「阿里云 RAM 登录连接器」：用 RAM 用户的 AccessKey 登录阿里云，
**按这个 RAM 身份实际被授予的权限**操作服务器（轻量应用服务器 SWAS / ECS）、域名（云解析 DNS）等资源。
v1.1.0 起支持**设置页选项卡手动配置 + 调试模式**，无需手改 YAML。

- 形态：DSH 插件包 `aliyun-ram-connector`
  - 宿主侧 `index.js`：注册设置页后端接口 `/aliyun-ram-connector/api`
  - 前端 `client.js`：在 DS Bot「设置」里注册「阿里云连接器」选项卡
  - 后端 `server.mjs`：本地 stdio MCP 服务器（Node，无第三方依赖，直接 HTTP 调阿里云 OpenAPI），
    由 profile 的 `@deepseek-ai/dsh-mcp-manager/server` 行（`id: mcp-server-aliyun-ram`，`serverName: aliyun-ram`）拉起
- 工具名：`mcp__aliyun-ram__<name>`（27 个）
- 配置优先级：**设置页保存的 `%DSH_HOME%\aliyun-ram-connector\config.json` > 环境变量 / `${credential:...}`**
  （老安装继续可用，不填设置页就沿用 credential 注入）

## 设置页（手动修改 + 调试）

安装并重启/重载后，打开 **DS Bot 设置 → 阿里云连接器**（设置左侧导航里的独立选项卡）：

1. **当前状态**：是否已配置、配置来源（设置页 / 环境变量）、AccessKey 掩码、生效地域、只读/调试开关、
   MCP 进程 PID 与最近一次工具调用（成功/失败、耗时）。
2. **手动修改连接配置**：
   - `AccessKey ID` / `AccessKey Secret`（已配置时留空 = 不修改；换 Key 时两项都填）
   - 默认地域（北京 / 杭州 / 上海 / 深圳 / 成都 / 香港）
   - **只读模式**：拒绝全部写操作（等价 `ALIYUN_CONNECTOR_READONLY=1`）
   - **调试日志**：等价 `ALIYUN_CONNECTOR_DEBUG=1`
   - 按钮：`保存并测试连接`（保存后立刻用 STS GetCallerIdentity 验证并显示 RAM 身份）、`测试连接`、`清除设置页密钥`
3. **调试日志**：`刷新日志` / `清空日志`，显示最近 200 行脱敏 JSONL（时间、工具名、耗时、HTTP 状态、错误码；不记录 Secret / 签名 / 请求原文）。

保存后，`server.mjs` 在下一次工具调用前按 `config.json` 的 mtime 自动重读配置，**无需重启 DS Bot**。
Secret 在 Windows 下用当前用户 DPAPI 加密后存储（失败退化为 base64）；配置文件只对当前系统用户可读。

调试相关文件（`%DSH_HOME%` 默认 `C:\Users\<你>\.dsh`）：

| 文件 | 用途 |
| --- | --- |
| `aliyun-ram-connector\config.json` | 设置页保存的配置（AccessKey、Secret 加密体、地域、只读、调试） |
| `aliyun-ram-connector\debug.log` | 调试模式下的 JSONL 请求/响应日志（>2MB 自动轮转为 `debug.log.1`） |
| `aliyun-ram-connector\runtime.json` | 连接器进程心跳：PID、启动时间、工具数、最近一次工具调用 |

## 它怎么做到「根据账号权限」

连接器**不做自己的权限判断**：每个工具就是一次阿里云 OpenAPI 调用，能不能做由阿里云的 RAM 策略决定。
- 有权限 → 返回数据 / 执行成功
- 没权限 → 阿里云返回 `Forbidden / NoPermission`，连接器把错误原文带上「⛔ 权限不足」提示返回（MCP `isError`）
- `permissions` 工具会列出该 RAM 用户直挂的策略 + 所属用户组的策略（含是否 AdministratorAccess）

> 实测（2026-12-28）：当前凭据是 RAM 用户 `yzy`（账号 1452526133287994）。
> 它有 8 条直挂策略（ECS/RDS/VPC/OSS/BSS/CMS/OOS 只读 + 自定义 `YzyAcmeDns01Min`），
> **但它还在 `doubao` / `doubao1` 两个用户组里，组上有 AdministratorAccess** ——
> 所以这个“只读身份”实际是管理员权限。`permissions` 会显示 `isAdministrator: true`。

## 工具清单（27）

| 分组 | 工具（`mcp__aliyun-ram__` 前缀省略） |
| --- | --- |
| 调试/诊断 | `debug_status`（连接器版本、配置来源、掩码、地域、只读/调试开关、路径、最近调用、日志尾部；不访问阿里云） |
| 身份/权限/账单 | `whoami`、`permissions`、`balance`、`regions` |
| 轻量应用服务器 SWAS | `swas_list`、`swas_firewall_list`、`swas_start`、`swas_stop`✋、`swas_reboot`✋、`swas_run_command`✋、`swas_firewall_add`✋、`swas_firewall_delete`✋ |
| ECS | `ecs_list`、`ecs_start`、`ecs_stop`✋、`ecs_reboot`✋、`ecs_run_command`✋ |
| 域名 / 云解析 DNS | `dns_list_domains`、`dns_list_records`、`dns_add_record`✋、`dns_update_record`✋、`dns_delete_record`✋ |
| 其他只读 | `rds_list`、`vpc_list`、`oss_list_buckets`、`cms_cpu` |

✋ = 写操作：必须显式传 `confirm: true` 才执行（不传会拒绝并提示）；`destructiveHint: true` 的还会在 MCP 注释里标明。
只读工具 `annotations.readOnlyHint: true`。设置页「只读模式」或环境变量 `ALIYUN_CONNECTOR_READONLY=1` 可把整个连接器切成只读
（所有写工具直接拒绝）。

`swas_run_command` / `ecs_run_command` 都有可选 `type`（`RunShellScript` | `RunPowerShellScript` | `RunBatScript`，
默认 `RunShellScript`）。SWAS 的 RunCommand 必须带 `Type`（不传会报 `MissingType`）—— 已默认填好。
返回 `InvokeId`；读结果可用阿里云控制台命令助手，或用 `swas` / `ecs` 的 DescribeInvocationResult（当前未包装成工具）。

## 安装

### 在 DS Bot 里安装

```powershell
$env:DSH_HOME="$env:USERPROFILE\.dsh"
dsh plugin --profile desktop add github:b6vbtckmz8-afk/aliyun-ram-mcp#main
```

安装后重启 DS Bot：设置页出现「阿里云连接器」；MCP 连接器行 `mcp-server-aliyun-ram` 由 bundle patch 自动挂载。
若 MCP 启动失败，检查 `%DSH_HOME%\profiles\desktop\cordis.patch.yml` 里 `mcp-server-aliyun-ram` 的 `args` / `cwd`
是否指向 `node_modules\aliyun-ram-connector\server.mjs`（profile 用户层同名行会覆盖 bundle 行）。

### 手工/旧安装

- 旧版 `.credentials.yaml` 的 `MCP_ALIYUN_RAM_ENV_ACCESS_KEY_ID` / `..._SECRET` 注入继续有效；
  设置页一旦保存了新 AccessKey，就以 `config.json` 为准。
- `cordis.patch.yml` 的 bundle 补丁现在插入两行：`aliyun-ram-connector`（设置页宿主）和 `mcp-server-aliyun-ram`（MCP 服务）。

## 自检

```powershell
# 离线握手（不调阿里云，只验证 initialize / tools/list / debug_status）
node <此目录>\test\smoke.mjs

# 直接带凭据跑
$env:ALIYUN_ACCESS_KEY_ID='...'; $env:ALIYUN_ACCESS_KEY_SECRET='...'
node <此目录>\test\smoke.mjs
```

## 安全说明

- 设置页 Secret 只存在本机 `%DSH_HOME%\aliyun-ram-connector\config.json`（Windows DPAPI 加密），接口仅回环可访问且校验 Host/Origin；
  状态接口只返回掩码，不返回明文。
- 调试日志会脱敏：只记动作、工具名、地域、耗时、HTTP 状态/错误码与参数名，不记 Secret/签名/请求 URL 原文。
- 该 AccessKey 属 RAM 用户 `yzy`，且通过用户组拥有 AdministratorAccess（管理员）—— 效果等同全权。
  如只想「只读」：在设置页打开「只读模式」，并把该用户从 `doubao`/`doubao1` 组移出或收窄 RAM 策略。