// 记忆管理 Agent（Memory Manager）：第三个守护 Agent，负责长期记忆的沉淀 / 唤醒 / 修剪。
//
//   环境经验 env_memory.json  —— 哪个库部署在哪个目录（dep_fetch / 环境部署产物）
//   用户偏好 user_prefs.json  —— UI 风格、语言、常用参数
//   踩坑修复 error_fixes.json —— 「报错 → 解决方案」映射
//
// 落盘与去重都在 Rust 端（memory.rs）完成；这里只维护前端快照，
// 并在组装 System Prompt 时把相关记忆拼到最顶部（避免 AI 失忆重复踩坑）。
import { defineStore } from "pinia";
import {
  api,
  type EnvMemory,
  type FixMemory,
  type MemoryBundle,
  type PrefMemory,
} from "../api/invoke";
import { useLogStore } from "./log";

/** Prompt 里最多携带的环境经验 / 踩坑条数（防止记忆库变大后撑爆 Token） */
const PROMPT_ENV_LIMIT = 12;
const PROMPT_FIX_LIMIT = 5;
const PROMPT_PREF_LIMIT = 20;

export const useMemoryStore = defineStore("memory", {
  state: () => ({
    env: [] as EnvMemory[],
    prefs: [] as PrefMemory[],
    fixes: [] as FixMemory[],
    /** 是否已从磁盘加载过（重复调用 load 不重复打日志） */
    loaded: false,
    loading: false,
  }),
  getters: {
    /** 用户偏好快查：key → value */
    prefMap: (s): Record<string, string> => {
      const out: Record<string, string> = {};
      for (const p of s.prefs) out[p.key] = p.value;
      return out;
    },
    /**
     * 注入 System Prompt 顶部的长期记忆块。
     * 只挑「当前还用得上」的：环境经验（库→路径）、UI 偏好、最近踩过的坑。
     */
    promptBlock: (s): string => {
      if (!s.env.length && !s.prefs.length && !s.fixes.length) return "";
      const lines = ["【长期记忆 · 平台已沉淀的经验（优先复用，禁止重复踩坑）】"];
      if (s.env.length) {
        lines.push("已部署可用库（编译时可直接引用，无需重新下载）：");
        for (const e of s.env.slice(0, PROMPT_ENV_LIMIT)) {
          lines.push(`- ${e.lib}：${e.path}`);
        }
      }
      if (s.prefs.length) {
        lines.push("用户偏好（除非本次需求明确要求改变，否则默认沿用）：");
        for (const p of s.prefs.slice(0, PROMPT_PREF_LIMIT)) {
          lines.push(`- ${p.key}：${p.value}`);
        }
      }
      if (s.fixes.length) {
        lines.push("历史踩坑与修复（遇到相同报错直接照此修复）：");
        for (const f of s.fixes.slice(0, PROMPT_FIX_LIMIT)) {
          lines.push(`- 报错「${f.error}」→ 修复：${f.fix}`);
        }
      }
      return lines.join("\n");
    },
  },
  actions: {
    /** 应用启动时唤醒长期记忆：磁盘 → 内存快照（失败按空库，绝不阻断启动） */
    async load() {
      if (this.loading) return;
      this.loading = true;
      const log = useLogStore();
      try {
        const bundle: MemoryBundle = await api.memoryLoad();
        this.env = bundle.env ?? [];
        this.prefs = bundle.prefs ?? [];
        this.fixes = bundle.fixes ?? [];
        if (!this.loaded) {
          const prefCount = this.prefs.filter((p) => p.key.startsWith("ui.")).length;
          log.push(
            "MEMORY",
            `🧠 已唤醒长期记忆：发现 ${this.env.length} 条环境经验，${prefCount} 条 UI 偏好。`,
            "ok",
          );
        }
        this.loaded = true;
      } catch (e) {
        if (!this.loaded) {
          log.push("MEMORY", `长期记忆加载失败，本次按空记忆运行：${String(e)}`, "warn");
        }
      } finally {
        this.loading = false;
      }
    },
    /**
     * 场景 A（环境）：编译成功后扫描项目内已部署的库目录，沉淀「库 → 路径」。
     * 返回新增条数；没有新增不打日志。
     */
    async captureEnv(root: string | null | undefined) {
      if (!root) return 0;
      try {
        const added = await api.memoryCaptureEnv(root);
        if (added > 0) {
          useLogStore().push(
            "MEMORY",
            `💾 已沉淀 ${added} 条环境经验（已部署库路径），重启后仍可复用。`,
            "info",
          );
          await this.load();
        }
        return added;
      } catch {
        return 0;
      }
    },
    /** 场景 B（偏好）：记录一条用户偏好（如 ui.theme = dark） */
    async rememberPref(key: string, value: string) {
      const k = key.trim();
      const v = value.trim();
      if (!k || !v) return;
      const old = this.prefs.find((p) => p.key === k);
      if (old && old.value === v) return; // 无变化不重复落盘
      try {
        await api.memoryRememberPref(k, v);
        await this.load();
      } catch {
        // 偏好落盘失败不影响主流程
      }
    },
    /** 场景 C（踩坑）：编译报错被某次修复解决后，记录「报错 → 解决方案」。
     *  req 为 Self-Improving 级别一补充的触发需求（可选，旧路径不传）。 */
    async rememberFix(error: string, fix: string, req?: string) {
      const e = error.trim();
      const f = fix.trim();
      if (!e || !f) return;
      try {
        await api.memoryRememberFix(e, f, req);
        await this.load();
      } catch {
        // 踩坑记录失败不影响主流程
      }
    },

    // ---------- 第二战 dsh-mnemon：记忆管理面板（删除 / 编辑 / 清空） ----------

    /** 删除一条用户偏好；返回错误信息（成功为 null） */
    async removePref(key: string): Promise<string | null> {
      try {
        await api.memoryRemovePref(key);
        await this.load();
        return null;
      } catch (e) {
        return String(e);
      }
    },

    /** 编辑一条用户偏好（同 key 更新 value）；返回错误信息（成功为 null） */
    async updatePref(key: string, value: string): Promise<string | null> {
      const v = value.trim();
      if (!v) return "偏好值不能为空";
      try {
        await api.memoryRememberPref(key, v);
        await this.load();
        return null;
      } catch (e) {
        return String(e);
      }
    },

    /** 删除一条踩坑修复；返回错误信息（成功为 null） */
    async removeFix(error: string): Promise<string | null> {
      try {
        await api.memoryRemoveFix(error);
        await this.load();
        return null;
      } catch (e) {
        return String(e);
      }
    },

    /** 删除一条环境经验（按库名）；返回错误信息（成功为 null） */
    async removeEnv(lib: string): Promise<string | null> {
      try {
        await api.memoryRemoveEnv(lib);
        await this.load();
        return null;
      } catch (e) {
        return String(e);
      }
    },

    /** 一键清空记忆库（kind = env | prefs | fixes | all）；返回错误信息（成功为 null） */
    async clearAll(kind: "env" | "prefs" | "fixes" | "all"): Promise<string | null> {
      try {
        await api.memoryClear(kind);
        await this.load();
        return null;
      } catch (e) {
        return String(e);
      }
    },
  },
});
