// 主脑自主吞噬（V6.3 Auto-Scavenge）统一数据源。
//
// 同一个「一句话搜索+封装」流程有三个触发入口，全部汇聚到这里，避免逻辑漂移：
//   1. 扩展中心输入框（ExtensionCenter.vue）—— 用户手动输入「把 Trae 装进来」；
//   2. Rust 主脑移交（brain.rs AutoInstallExe → plugin://auto-install 事件）；
//   3. 网页 RPA 文本标记拦截（web-ai-reply 回复流里的 {"action":"auto_install_exe",...}，
//      用「Prompt 协议约定 + 前端正则拦截」实现伪工具调用，绕开网页 AI 不吃 Function Calling 的限制）。
//
// 安全红线三件套在 Rust 侧双保险（EXE_BLACKLIST 黑名单 + 目录白名单 + --help 探测），
// 前端只负责：搜索 → 唯一候选直接封装 / 多候选弹窗确认 / 零命中报错。
import { defineStore } from "pinia";
import { api, errMsg } from "../api/invoke";
import { usePluginStore } from "./pluginStore";

/** 网页 RPA 回复流里的吞噬标记：`{"action":"auto_install_exe","keyword":"软件名"}` */
export const AUTO_INSTALL_ACTION = "auto_install_exe";

/**
 * 从网页主脑完整回复文本里提取吞噬标记。
 * 返回 { found, keyword, stripped }：found=命中；keyword=软件名；stripped=剔除标记后的剩余文本。
 * 容错：允许 JSON 键值之间出现任意空白，关键字带引号（AI 可能输出中文引号或转义）。
 */
export function scanAutoInstallMarker(text: string): {
  found: boolean;
  keyword: string;
  stripped: string;
} {
  if (!text) return { found: false, keyword: "", stripped: text || "" };
  const re = /\{\s*"action"\s*:\s*"auto_install_exe"\s*,\s*"keyword"\s*:\s*"([^"]+)"\s*\}/;
  const m = text.match(re);
  if (!m) return { found: false, keyword: "", stripped: text };
  return { found: true, keyword: m[1].trim(), stripped: text.replace(re, "").trim() };
}

/** 从自然语言里提取搜索关键字：「把X装进来/安装X/搜索X」，否则整句当作关键字 */
export function extractAutoKeyword(text: string): string {
  const t = (text || "").trim();
  const m = t.match(/(?:把|将)\s*([^\s，。！？,\.!\?]+?)\s*(?:装进来|安装|加入|导入|吞噬|封装)/i);
  if (m?.[1]) return m[1].trim();
  const m2 = t.match(/(?:安装|搜索|找|定位|装)\s*([^\s，。！？,\.!\?]+)/i);
  if (m2?.[1]) return m2[1].trim();
  return t;
}

/** 气泡/弹窗的阶段：idle=无 / confirm=等用户允许 / picking=候选确认 / done=结果（成功或失败） */
export type AutoStage = "idle" | "confirm" | "picking" | "done";

export const useAutoScavengeStore = defineStore("autoScavenge", {
  state: () => ({
    /** 扩展中心输入框绑定值（v-model） */
    keyword: "",
    /** 当前流程阶段（驱动全局气泡 + 扩展中心内联提示） */
    stage: "idle" as AutoStage,
    /** confirm 阶段：等待用户确认的关键字 */
    pendingKeyword: "",
    /** picking 阶段：候选列表 */
    candidates: [] as Array<{ path: string; name: string }>,
    /** picking 阶段：正在确认的候选路径（防连点） */
    picking: "",
    /** 触发来源：ext=扩展中心 / brain=Rust 主脑 / rpa=网页 RPA 标记 */
    source: "ext" as "ext" | "brain" | "rpa",
    /** 执行中（搜索/封装） */
    loading: false,
    /** done 阶段结果 */
    result: null as { ok: boolean; text: string } | null,
  }),
  actions: {
    /**
     * 网页 RPA 回复流拦截入口：检测吞噬标记。
     * 命中 → 隐藏标记文本（返回 stripped 供聊天层渲染）+ 进入 confirm 阶段（全局气泡）。
     * 返回 { found, keyword, stripped }，调用方用 stripped 作为「隐藏后」的展示文本。
     */
    scanWebReply(text: string): { found: boolean; keyword: string; stripped: string } {
      const r = scanAutoInstallMarker(text);
      if (r.found && r.keyword) {
        this.pendingKeyword = r.keyword;
        this.source = "rpa";
        this.stage = "confirm";
      }
      return r;
    },

    /** 用户点「允许」：进入执行，跑完整搜索+封装编排 */
    async allowConfirm() {
      const kw = this.pendingKeyword;
      const src = this.source;
      this.stage = "idle";
      this.pendingKeyword = "";
      if (kw) await this.runFlow(kw, src);
    },

    /** 用户点「拒绝」：丢弃，什么都不做 */
    rejectConfirm() {
      this.stage = "idle";
      this.pendingKeyword = "";
    },

    /**
     * 自动吞噬编排：搜索 → 唯一直接封装 / 多候选弹窗 / 零命中报错。
     * @param rawKeyword 原始关键字（自然语言或直接软件名）
     * @param src 触发来源（默认 ext）
     */
    async runFlow(rawKeyword: string, src: "ext" | "brain" | "rpa" = "ext"): Promise<void> {
      const keyword = extractAutoKeyword(rawKeyword);
      if (!keyword) {
        this.stage = "done";
        this.result = { ok: false, text: "请输入要搜索/封装的软件名（如 Trae / ffmpeg）" };
        return;
      }
      this.source = src;
      this.loading = true;
      this.stage = "done";
      this.result = null;
      try {
        const r = await api.autoInstallExe(keyword);
        if (r.status === "installed") {
          this.stage = "done";
          this.result = {
            ok: true,
            text: `✓ 主脑已吞噬「${r.info.name}」（${r.info.id} · ${r.info.type}）· 方法 ${r.info.methods.join("/")}`,
          };
          void usePluginStore().fetchPlugins();
        } else {
          // 多候选：进入候选确认（全局气泡弹候选列表）
          this.candidates = r.candidates;
          this.pendingKeyword = r.keyword;
          this.picking = "";
          this.stage = "picking";
        }
      } catch (e) {
        this.stage = "done";
        this.result = { ok: false, text: `自动吞噬失败：${errMsg(e)}` };
      } finally {
        this.loading = false;
      }
    },

    /** 候选弹窗确认：点选某路径 → confirm_auto_install（Rust 复验黑名单）恢复封装 */
    async confirmChoice(path: string): Promise<void> {
      this.picking = path;
      try {
        const info = await api.confirmAutoInstall(path);
        this.stage = "done";
        this.result = {
          ok: true,
          text: `✓ 主脑已吞噬「${info.name}」（${info.id} · ${info.type}）· 方法 ${info.methods.join("/")}`,
        };
        void usePluginStore().fetchPlugins();
      } catch (e) {
        this.stage = "done";
        this.result = { ok: false, text: `确认封装失败：${errMsg(e)}` };
      } finally {
        this.picking = "";
      }
    },

    /** 候选弹窗取消 */
    cancelPicking() {
      this.stage = "done";
      this.result = { ok: false, text: "已取消吞噬" };
      this.candidates = [];
    },

    /** 关闭结果气泡 */
    dismiss() {
      this.stage = "idle";
      this.result = null;
      this.candidates = [];
      this.pendingKeyword = "";
    },
  },
});
