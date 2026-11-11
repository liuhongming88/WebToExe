// 插件系统 store：%APPDATA%/WebToExe/plugins/<id>/ 的插件清单数据源。
// 权威契约：docs/plugin-contract.md（命令 get_plugins / install_plugin_zip / toggle_plugin）。
// 命名与既有 store 一致：错误经 errMsg 返回字符串（成功为 null），不在此弹 alert。
import { defineStore } from "pinia";
import {
  api,
  errMsg,
  type CallPluginParams,
  type CallPluginResult,
  type PluginInfo,
  type PluginType,
} from "../api/invoke";

export type { PluginInfo, PluginType };

export const usePluginStore = defineStore("plugin", {
  state: () => ({
    plugins: [] as PluginInfo[],
    isLoading: false,
  }),
  getters: {
    // 按类型分组，方便 UI 渲染
    providers: (state) => state.plugins.filter((p) => p.type === "provider"),
    toolchains: (state) => state.plugins.filter((p) => p.type === "toolchain"),
    skills: (state) => state.plugins.filter((p) => p.type === "skill"),
    linters: (state) => state.plugins.filter((p) => p.type === "linter"),
  },
  actions: {
    // 1. 从 Rust 后端获取已安装插件列表
    async fetchPlugins() {
      this.isLoading = true;
      try {
        this.plugins = await api.getPlugins();
      } catch (e) {
        console.error("获取插件列表失败:", errMsg(e));
      } finally {
        this.isLoading = false;
      }
    },
    // 2. 导入新插件（ZIP 格式）；返回错误信息（成功/用户取消为 null）
    async installPlugin(zipPath: string): Promise<string | null> {
      try {
        const newPlugin = await api.installPluginZip(zipPath);
        this.plugins.push(newPlugin);
        return null;
      } catch (e) {
        return errMsg(e);
      }
    },
    // 3. 切换插件启用/禁用状态；返回错误信息（成功为 null）
    async togglePlugin(id: string, enable: boolean): Promise<string | null> {
      try {
        await api.togglePlugin(id, enable);
        const plugin = this.plugins.find((p) => p.id === id);
        if (plugin) plugin.enabled = enable;
        return null;
      } catch (e) {
        return errMsg(e);
      }
    },
    // 4. 调用插件方法（JSON-RPC over stdio，契约 §3.1）
    //    成功返回 CallPluginResult；抛错返回错误信息字符串；调用前 busy、结束后恢复。
    async callPlugin(params: CallPluginParams): Promise<CallPluginResult | string> {
      const plugin = this.plugins.find((p) => p.id === params.pluginId);
      if (plugin) plugin.status = "busy";
      try {
        const result = await api.callPluginMethod(params);
        if (plugin) plugin.status = result.ok ? "idle" : "crashed";
        return result;
      } catch (e) {
        if (plugin) plugin.status = "crashed";
        return errMsg(e);
      }
    },
    // 5. 卸载插件；purgeData=true 整目录删除（含 data/），false 保留 data/；返回错误信息（成功为 null）
    async uninstallPlugin(id: string, purgeData = false): Promise<string | null> {
      try {
        await api.uninstallPlugin(id, purgeData);
        this.plugins = this.plugins.filter((p) => p.id !== id);
        return null;
      } catch (e) {
        return errMsg(e);
      }
    },
  },
});
