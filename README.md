# 阿里云 RAM 连接器（aliyun-ram）

给 DeepSeek Harness / DS Bot 用的「阿里云 RAM 登录连接器」：用 RAM 用户的 AccessKey 登录阿里云，
**按这个 RAM 身份实际被授予的权限**操作服务器（轻量应用服务器 SWAS / ECS）、域名（云解析 DNS）等资源。

- 形态：DSH **连接器** —— profile `cordis.patch.yml` 里的一条 `@deepseek-ai/dsh-mcp-manager/server` 行
  （`id: mcp-server-aliyun-ram`，`serverName: aliyun-ram`）
- 后端：本地 stdio MCP 服务器 `server.mjs`（Node，无第三方依赖，直接 HTTP 调阿里云 OpenAPI）
- 工具名：`mcp__aliyun-ram__<name>`（26 个）
- 凭据：`${credential:MCP_ALIYUN_RAM_ENV_ACCESS_KEY_ID}` / `..._ACCESS_KEY_SECRET`（在 `~/.dsh/.credentials.yaml`
  的 `refs` 里），**不在 cordis.patch.yml / 日志里出现明文**

## 它怎么做到「根据账号权限」

连接器**不做自己的权限判断**：每个工具就是一次阿里云 OpenAPI 调用，能不能做由阿里云的 RAM 策略决定。
- 有权限 → 返回数据 / 执行成功
- 没权限 → 阿里云返回 `Forbidden / NoPermission`，连接器把错误原文带上「⛔ 权限不足」提示返回（MCP `isError`）
- `permissions` 工具会列出该 RAM 用户直挂的策略 + 所属用户组的策略（含是否 AdministratorAccess）

> 实测（2026-12-28）：当前凭据是 RAM 用户 `yzy`（账号 1452526133287994）。
> 它有 8 条直挂策略（ECS/RDS/VPC/OSS/BSS/CMS/OOS 只读 + 自定义 `YzyAcmeDns01Min`），
> **但它还在 `doubao` / `doubao1` 两个用户组里，组上有 AdministratorAccess** ——
> 所以这个"只读身份"实际是管理员权限。`permissions` 会显示 `isAdministrator: true`。

## 工具清单（26）

| 分组 | 工具（`mcp__aliyun-ram__` 前缀省略） |
| --- | --- |
| 身份/权限/账单 | `whoami`、`permissions`、`balance`、`regions` |
| 轻量应用服务器 SWAS | `swas_list`、`swas_firewall_list`、`swas_start`、`swas_stop`✋、`swas_reboot`✋、`swas_run_command`✋、`swas_firewall_add`✋、`swas_firewall_delete`✋ |
| ECS | `ecs_list`、`ecs_start`、`ecs_stop`✋、`ecs_reboot`✋、`ecs_run_command`✋ |
| 域名 / 云解析 DNS | `dns_list_domains`、`dns_list_records`、`dns_add_record`✋、`dns_update_record`✋、`dns_delete_record`✋ |
| 其他只读 | `rds_list`、`vpc_list`、`oss_list_buckets`、`cms_cpu` |

✋ = 写操作：必须显式传 `confirm: true` 才执行（不传会拒绝并提示）；`destructiveHint: true` 的还会在 MCP 注释里标明。
只读工具 `annotations.readOnlyHint: true`。环境变量 `ALIYUN_CONNECTOR_READONLY=1` 可把整个连接器切成只读
（所有写工具直接拒绝）。

`swas_run_command` / `ecs_run_command` 都有可选 `type`（`RunShellScript` | `RunPowerShellScript` | `RunBatScript`，
默认 `RunShellScript`）。SWAS 的 RunCommand 必须带 `Type`（不传会报 `MissingType`）—— 已默认填好。
返回 `InvokeId`；读结果可用阿里云控制台命令助手，或用 `swas` / `ecs` 的 DescribeInvocationResult（当前未包装成工具）。

## 安装 / 已做的接线

1. 代码：`%DSH_HOME%\bot\workspace\plugins\aliyun-ram-connector\`（`server.mjs`、`package.json`、`test/smoke.mjs`）
2. `%DSH_HOME%\profiles\desktop\cordis.patch.yml` 末尾已加：
   ```yaml
   - insert:
       - id: mcp-server-aliyun-ram
         name: '@deepseek-ai/dsh-mcp-manager/server'
         config:
           serverName: aliyun-ram
           transport: stdio
           command: 'E:\deppseek\resources\runtime\primary-runtime\dependencies\node\bin\node.exe'
           args: ['C:\Users\42002\.dsh\bot\workspace\plugins\aliyun-ram-connector\server.mjs']
           cwd: 'C:\Users\42002\.dsh\bot\workspace\plugins\aliyun-ram-connector'
           env:
             ALIYUN_ACCESS_KEY_ID: '${credential:MCP_ALIYUN_RAM_ENV_ACCESS_KEY_ID}'
             ALIYUN_ACCESS_KEY_SECRET: '${credential:MCP_ALIYUN_RAM_ENV_ACCESS_KEY_SECRET}'
             ALIYUN_REGION_ID: cn-beijing
           startupTimeoutMs: 60000
           toolCallTimeoutMs: 60000
   ```
3. `%DSH_HOME%\.credentials.yaml` 的 `refs:` 已加 `MCP_ALIYUN_RAM_ENV_ACCESS_KEY_ID` / `..._ACCESS_KEY_SECRET`
4. DSH 的 HMR 自动重载 → `mcp__aliyun-ram__*` 26 个工具已出现在工具清单（无需重启）

备份：`cordis.patch.yml.bak-before-aliyun-ram-connector-20261228`、
`.credentials.yaml.bak-before-aliyun-ram-connector-20261228`。

## 以后换 RAM 身份 / 换 AccessKey

- **换 Secret**：改 `.credentials.yaml` 里 `MCP_ALIYUN_RAM_ENV_ACCESS_KEY_SECRET` → 保存后 DSH 自动重载，连接器
  自动用新值重连。
- **换人**：把两条 ref 换成该 RAM 用户的 AccessKey 即可（`mcp-manager` 会把 `ALIYUN_ACCESS_KEY_ID` 当身份）。
  想在 UI 里看/改：**DSH 设置 → 插件 → 连接器 → 自定义 MCP 服务器 → aliyun-ram**。

## 在「连接器」页看到它

DSH 的 设置 → 插件 → **连接器** 分组里，自定义 MCP 服务器会列出 profile 补丁里 `@deepseek-ai/dsh-mcp-manager/server`
的行 —— 找 **aliyun-ram** 这一行（`id: mcp-server-aliyun-ram`）。它会显示开关、编辑表单、测试连接。

## 自检

```powershell
# 离线握手（不调阿里云，只验证 initialize / tools/list）
node <此目录>\test\smoke.mjs

# 直接带凭据跑（读 `_tmp\aliyun_ram_creds.env` 的同名环境变量）
$env:ALIYUN_ACCESS_KEY_ID='...'; $env:ALIYUN_ACCESS_KEY_SECRET='...'
node <此目录>\test\smoke.mjs
```

## 安全说明

- 连接器进程用 `%DSH_HOME%\.credentials.yaml` 的 refs，**不在 cordis.patch.yml 写明文**；DSH 会在诊断里把
  解析后的值替换成 `[redacted]`。
- 该 AccessKey 属 RAM 用户 `yzy`，且通过用户组拥有 AdministratorAccess（管理员）—— 效果等同全权。
  如只想「只读」：把该用户从 `doubao`/`doubao1` 组移出，或给连接器设 `ALIYUN_CONNECTOR_READONLY=1` 并把
  该 RAM 用户的策略收窄。
