// stores/softwareOperate.ts —— 已装软件可操作集（V9.2）
//
// 定位：技能库「一键列出本机已装软件 + 勾选」。用户勾选哪些软件，桌面链 agent
// 就允许操作哪些（软件仓 agent 通用操作勾选的软件）。勾选状态 localStorage 持久化，
// 桌面操作闭环（DESKTOP_OPERATE_SYSTEM / operate()）读取本 store 生成允许操作清单。
//
// 只做勾选集合管理 + 一次性枚举（software_list），不含安装/卸载/写注册表。

import { defineStore } from "pinia";
import { api } from "../api/invoke";
import { useLogStore } from "./log";
import { useToastStore } from "./toast";

/** 已装软件条目（与 software_list 返回值对齐，camelCase） */
export interface InstalledSoftware {
  displayName: string;
  displayVersion: string;
  installLocation: string;
  publisher: string;
  uninstallKey: string;
}

const SELECTED_KEY = "wte.softwareOperate.selected.v1";
const MAX_SELECTED = 200;

function loadSelected(): Set<string> {
  try {
    const raw = localStorage.getItem(SELECTED_KEY);
    if (!raw) return new Set();
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return new Set();
    // 用 uninstallKey 作为稳定主键（displayName 可能同名/空）；空则退回 displayName
    const s = new Set<string>();
    for (const x of arr) {
      const k = typeof x === "string" ? x : "";
      if (k && k.length <= 256) s.add(k);
    }
    return s;
  } catch {
    return new Set();
  }
}

function saveSelected(s: Set<string>): void {
  try {
    localStorage.setItem(SELECTED_KEY, JSON.stringify([...s]));
  } catch {
    /* 忽略 */
  }
}

export const useSoftwareOperateStore = defineStore("softwareOperate", {
  state: () => ({
    /** 最近一次枚举结果（已装软件列表，已按 displayName 排序） */
    installed: [] as InstalledSoftware[],
    /** 枚举是否进行中 */
    loading: false,
    /** 枚举错误（空=无） */
    error: "",
    /** 已勾选（允许操作）的软件主键集合：uninstallKey，空则 displayName */
    selected: loadSelected(),
    /** 是否已完成一次枚举（面板首开触发） */
    loadedOnce: false,
  }),
  getters: {
    /** 已勾选软件的 displayName 列表（给提示词 / UI 用） */
    selectedNames(state): string[] {
      const names: string[] = [];
      const seen = new Set<string>();
      for (const s of state.installed) {
        const key = s.uninstallKey || s.displayName;
        if (state.selected.has(key) && !seen.has(s.displayName)) {
          seen.add(s.displayName);
          names.push(s.displayName);
        }
      }
      return names;
    },
    /** 是否有勾选（空=全部可操作，未勾选时桌面链仍按通用规则） */
    hasSelection(state): boolean {
      return state.selected.size > 0;
    },
  },
  actions: {
    /** 一键列出本机已装软件（query 空=全部；非空=模糊匹配） */
    async list(query?: string, limit?: number): Promise<void> {
      this.loading = true;
      this.error = "";
      try {
        const r = await api.softwareList(query, limit);
        this.installed = r.matches.map((m) => ({
          displayName: m.displayName,
          displayVersion: m.displayVersion,
          installLocation: m.installLocation,
          publisher: m.publisher,
          uninstallKey: m.uninstallKey,
        }));
        this.loadedOnce = true;
      } catch (e) {
        this.error = e instanceof Error ? e.message : String(e);
        useLogStore().push("SYS", `软件列表枚举失败：${this.error}`, "err");
      } finally {
        this.loading = false;
      }
    },

    /** 勾选一个软件（持久化） */
    select(key: string): void {
      if (!key) return;
      this.selected.add(key);
      if (this.selected.size > MAX_SELECTED) {
        // 超限丢弃最早添加（Set 迭代序 = 插入序）
        const first = this.selected.values().next().value;
        if (first) this.selected.delete(first);
        useToastStore().push(`已选软件超过 ${MAX_SELECTED} 个，自动保留最近 ${MAX_SELECTED} 个`, 4000);
      }
      saveSelected(this.selected);
    },

    /** 取消勾选一个软件（持久化） */
    deselect(key: string): void {
      this.selected.delete(key);
      saveSelected(this.selected);
    },

    /** 切换勾选状态 */
    toggle(key: string): void {
      if (this.selected.has(key)) this.deselect(key);
      else this.select(key);
    },

    /** 全选当前列表（持久化） */
    selectAll(): void {
      for (const s of this.installed) {
        const key = s.uninstallKey || s.displayName;
        if (key) this.selected.add(key);
      }
      saveSelected(this.selected);
    },

    /** 清空勾选（持久化） */
    clearAll(): void {
      this.selected.clear();
      saveSelected(this.selected);
    },

    /** 主键提取（与勾选一致） */
    keyOf(s: InstalledSoftware): string {
      return s.uninstallKey || s.displayName;
    },
  },
});
