// 插件系统 store：%APPDATA%/WebToExeLhm/plugins/<id>/ 的插件清单数据源。
// 权威契约：docs/plugin-contract.md（命令 get_plugins / install_plugin_zip / toggle_plugin）。
// 命名与既有 store 一致：错误经 errMsg 返回字符串（成功为 null），不在此弹 alert。
import { defineStore } from "pinia";
import { listen } from "@tauri-apps/api/event";
import { useSecurityStore } from "./security";
import { useWebchatStore } from "./webchat";
import {
  api,
  errMsg,
  type CallPluginParams,
  type CallPluginResult,
  type PluginInfo,
  type PluginProbeInfo,
  type PluginStreamEvent,
  type PluginType,
} from "../api/invoke";

/** 内置 provider-web-rpa 插件 id：执行走宿主网页 RPA 通道，不走 JSON-RPC 子进程 */
export const BUILTIN_WEB_RPA_ID = "provider-web-rpa";

export type { PluginInfo, PluginType };

export const usePluginStore = defineStore("plugin", {
  state: () => ({
    plugins: [] as PluginInfo[],
    isLoading: false,
    /** G13 自检结论：id → ok / needs_fix / unknown（已装列表不再有未知状态） */
    probes: {} as Record<string, PluginProbeInfo>,
  }),
  getters: {
    // 按类型分组，方便 UI 渲染
    providers: (state) => state.plugins.filter((p) => p.type === "provider"),
    toolchains: (state) => state.plugins.filter((p) => p.type === "toolchain"),
    skills: (state) => state.plugins.filter((p) => p.type === "skill"),
    linters: (state) => state.plugins.filter((p) => p.type === "linter"),
    /** verify 类型插件：构建成功后由 agent.ts 验证阶段钩子调用（契约 §2.1） */
    verifiers: (state) => state.plugins.filter((p) => p.type === "verify"),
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
    /** G13 已装插件冒烟自检：清单 / 入口 / 运行时 / 方法一致性，结果写回 probes。 */
    async probeInstalled(): Promise<void> {
      try {
        const list = await api.probePlugins();
        if (!Array.isArray(list)) return; // 测试桩 / 旧后端未实现该命令时静默跳过
        const map: Record<string, PluginProbeInfo> = {};
        for (const p of list) map[p.id] = p;
        this.probes = map;
      } catch (e) {
        console.error("插件自检失败:", errMsg(e));
      }
    },    async installPlugin(zipPath: string): Promise<string | null> {
      try {
        const newPlugin = await api.installPluginZip(zipPath);
        this.plugins.push(newPlugin);
        return null;
      } catch (e) {
        return errMsg(e);
      }
    },
    // 2b. 从 URL 下载并安装插件（Gitee 直链等）；返回错误信息（成功为 null）
    async installPluginFromUrl(url: string, fileName?: string): Promise<string | null> {
      try {
        const newPlugin = await api.installPluginFromUrl(url, fileName);
        // 同名覆盖升级：替换旧条目，避免列表重复
        const idx = this.plugins.findIndex((p) => p.id === newPlugin.id);
        if (idx >= 0) this.plugins.splice(idx, 1, newPlugin);
        else this.plugins.push(newPlugin);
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
    //    前端防线②：非官方/未签名插件触发 runExe（拉起本机进程）时，即使主脑自动调用也强确认。
    async callPlugin(params: CallPluginParams): Promise<CallPluginResult | string> {
      const plugin = this.plugins.find((p) => p.id === params.pluginId);
      if (plugin && params.method === "runExe") {
        const security = useSecurityStore();
        const verdict = security.pluginRisk(plugin);
        if (verdict.level !== "ok") {
          const go = await security.request({
            title: `主脑即将${verdict.level === "danger" ? "运行非官方" : "运行未签名"}插件「${plugin.name}」`,
            subtitle: "该插件会拉起本机可执行文件，拥有与你本人同等的文件与网络权限。",
            items: verdict.reasons,
            level: verdict.level === "danger" ? "danger" : "warn",
            confirmText: "我确认来源可信，继续运行",
          });
          if (!go) return "已取消（风险未确认）";
        }
      }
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
    // 6. 试运行插件（UI 冒烟）：监听 plugin://stream 流式增量并聚合，
    //    调用 callPluginMethod，返回 { result, stream }（stream 为增量拼接的全文）。
    //    provider-web-rpa 为内置插件：直接走宿主网页 RPA 通道（webchat.brainAsk）。
    async runPlugin(params: CallPluginParams): Promise<{
      result: CallPluginResult | null;
      stream: string;
      error: string | null;
    }> {
      const plugin = this.plugins.find((p) => p.id === params.pluginId);
      if (plugin) plugin.status = "busy";

      // ---- 内置 provider-web-rpa：宿主网页 RPA 通道（runtime=builtin）----
      if (params.pluginId === BUILTIN_WEB_RPA_ID) {
        try {
          const webchat = useWebchatStore();
          if (!webchat.mounted) {
            // 未挂载时尝试挂载中间网页（白嫖通道的前提）
            await webchat.attach();
          }
          // 从 params.messages[0].content 提取问题文本（透传参数，宿主不解释）
          const raw = params.params as { messages?: Array<{ content?: unknown }> };
          const content = raw?.messages?.[0]?.content;
          const prompt =
            typeof content === "string" && content.trim()
              ? content
              : "请简要介绍你自己。";
          const text = await webchat.brainAsk(prompt, 30000);
          if (plugin) plugin.status = "idle";
          return {
            result: { pluginId: params.pluginId, id: params.id ?? 0, ok: true, result: { fullText: text } },
            stream: text,
            error: null,
          };
        } catch (e) {
          if (plugin) plugin.status = "crashed";
          return { result: null, stream: "", error: errMsg(e) };
        }
      }

      let stream = "";
      const unlisten = await listen<PluginStreamEvent>("plugin://stream", (event) => {
        const ev = event.payload;
        // 只收本插件、本请求的增量
        if (ev.pluginId !== params.pluginId) return;
        if (typeof ev.delta === "string" && ev.delta.length > 0) {
          stream += ev.delta;
        }
      });
      try {
        const result = await api.callPluginMethod(params);
        if (plugin) plugin.status = result.ok ? "idle" : "crashed";
        return { result, stream, error: null };
      } catch (e) {
        if (plugin) plugin.status = "crashed";
        return { result: null, stream, error: errMsg(e) };
      } finally {
        unlisten();
      }
    },
  },
});
