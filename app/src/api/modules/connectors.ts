// V9.1 内置连接器 IPC（GitHub / S3 兼容对象存储）。
// 凭据只走后端 DPAPI 保险箱：前端只提交表单，后端不回传任何凭据明文。
import { invoke } from "@tauri-apps/api/core";
import type { ConnectorPreset, ConnectorStatus, PluginInfo } from "../types";

export const connectorApi = {
  /** 内置连接器预设清单（编译期常量，离线可用） */
  connectorPresets: () => invoke<ConnectorPreset[]>("connector_presets"),
  /** 连接器接入状态：是否已生成插件、凭据是否已保存 */
  connectorStatus: () => invoke<ConnectorStatus[]>("connector_status"),
  /** 保存凭据并生成/更新固定 id 的连接器插件（留空字段沿用已保存值） */
  connectorSave: (presetId: string, config: Record<string, string>) =>
    invoke<PluginInfo>("connector_save", { presetId, config }),
};
