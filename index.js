// DeepSeek Harness 插件：阿里云 RAM 连接器（宿主侧）
// MCP 工具由同包 server.mjs（stdio MCP 服务）提供；
// 本文件加载设置页后端接口：设置 → 阿里云连接器（AccessKey / 地域 / 只读 / 调试日志）。
import { attachSettingsApi } from './lib/settings-api.js'

export const name = 'aliyun-ram-connector'
export const inject = []

export function apply(ctx) {
  attachSettingsApi(ctx)
}