// 平台自举修复闭环 store：捕获报错 → 提示 AI 修复 → 自动备份 → 编译 → 失败回滚。
// 骨架流程：只在「开发者自举模式」开启且已绑定源码根时可用。
import { defineStore } from "pinia";
import {
  api,
  errMsg,
  type BootstrapConfig,
  type BootstrapPatch,
} from "../api/invoke";
import { onPackageLog, type PackageLog } from "../api/events";
import { useLogStore } from "./log";
import { useToastStore } from "./toast";
import { parseFixBlocks, normalizePatchPath, type FixBlock } from "../utils/fixBlocks";

/** 从报错文本里猜测相关源码相对路径（src-tauri/... 或 src/... 的 .rs/.ts/.vue） */
export function guessSourcePaths(errorText: string): string[] {
  const normalized = errorText.replace(/\\/g, "/");
  const re = /((?:src-tauri|src)\/[A-Za-z0-9_./\-]+\.(?:rs|ts|vue))/g;
  const set = new Set<string>();
  let m: RegExpExecArray | null;
  while ((m = re.exec(normalized)) !== null) {
    let p = normalizePatchPath(m[1]);
    if (!p) continue;
    // Rust 编译报错的路径相对 src-tauri 工作目录（如 src/commands/project.rs），
    // 真实文件在源码根下的 src-tauri/src/...；裸 src/*.rs 补前缀才能读到源码。
    if (p.endsWith(".rs") && p.startsWith("src/")) p = "src-tauri/" + p;
    set.add(p);
  }
  return [...set];
}

export type BootstrapStage =
  | "idle"
  | "capturing"
  | "asking"
  | "patching"
  | "building"
  | "rollback"
  | "done";

export const useBootstrapStore = defineStore("bootstrap", {
  state: () => ({
    config: { enabled: false, sourceRoot: "" } as BootstrapConfig,
    running: false,
    stage: "idle" as BootstrapStage,
    /** 最近一次 AI 原始回复（含代码块），供日志折叠查看 */
    lastAiText: "",
    /** 最近一次解析出的补丁 */
    patches: [] as FixBlock[],
    /** 本次已写入的相对路径（回滚用） */
    appliedPaths: [] as string[],
    /** 最近一次自举打包产出的安装包路径（供「一键重启并应用更新」使用） */
    lastInstaller: "",
  }),
  getters: {
    /** 是否满足启动条件：开关开启 + 已绑定源码根 */
    ready: (s) => s.config.enabled && s.config.sourceRoot.trim() !== "",
  },
  actions: {
    async loadConfig() {
      try {
        this.config = await api.getBootstrapConfig();
      } catch {
        // 读取失败保持默认（未开启），由 UI 提示
      }
    },
    async saveConfig(next: BootstrapConfig) {
      const saved = await api.saveBootstrapConfig(next);
      this.config = saved;
      return saved;
    },
    /** 设置页「绑定当前源码目录」：弹目录选择器，选中后落盘 */
    async bindSourceDir() {
      const r = await api.pickProjectDir();
      if (!r.path) return null;
      const saved = await this.saveConfig({ ...this.config, sourceRoot: r.path });
      return saved.sourceRoot;
    },

    /**
     * 骨架闭环：捕获最近 20 条报错 → 读相关源码 → 问 AI → 备份打补丁 → 重新打包 → 失败回滚。
     * 全程写执行日志；成功/失败都弹 Toast。任一前置条件不满足则温和退出。
     */
    async captureAndFix() {
      const log = useLogStore();
      const toast = useToastStore();
      if (this.running) return;
      if (!this.config.enabled) {
        toast.push("请先在设置页开启「开发者自举模式」。");
        return;
      }
      const root = this.config.sourceRoot.trim();
      if (!root) {
        toast.push("请先在设置页绑定平台源码目录。");
        return;
      }

      this.running = true;
      this.appliedPaths = [];
      this.patches = [];
      let unlisten: (() => void) | null = null;
      try {
        // 1) 捕获最近 20 条 error/warn 日志；若为空则自动探针打包制造报错
        this.stage = "capturing";
        let recent = log.entries
          .filter((e) => e.level === "err" || e.level === "warn")
          .slice(-20);
        if (recent.length === 0) {
          log.push("SYS", "🔍 日志暂无报错，自动运行一次自检打包（npx tauri build）探针…");
          this.stage = "building";
          let probeUnlisten: (() => void) | null = null;
          try {
            probeUnlisten = await onPackageLog((p: PackageLog) => {
              log.push("BUILD", p.line, p.stream === "stderr" ? "err" : "info");
            });
          } catch {
            // 订阅失败不阻断探针
          }
          let probeOk = false;
          try {
            const probe = await api.packageSelf(root);
            probeOk = probe.ok;
            if (!probe.ok) {
              log.push("BUILD", `自检打包失败，已捕获编译器报错：\n${probe.tail}`, "err");
            }
          } catch (e) {
            // 探针被拦截（如 dev 模式 PACKAGE_SELF_LOCKED）：无法制造报错，温和退出
            probeUnlisten?.();
            log.push("SYS", `自检打包无法运行：${errMsg(e)}`, "err");
            toast.push(`自检打包无法运行：${errMsg(e)}`, 6000);
            return;
          }
          probeUnlisten?.();
          if (probeOk) {
            log.push("SYS", "✨ 自检通过，当前源码无报错。", "ok");
            toast.push("✨ 自检通过，当前源码无报错。", 6000);
            return;
          }
          // 探针失败：stderr 已推入日志，重新捕获报错继续修复闭环
          this.stage = "capturing";
          recent = log.entries
            .filter((e) => e.level === "err" || e.level === "warn")
            .slice(-20);
          if (recent.length === 0) {
            log.push("SYS", "自检打包失败但未捕获到 err 级日志，无法定位报错。", "warn");
            toast.push("自检打包失败但未捕获到报错详情，请查看日志。");
            return;
          }
        }
        const errorText = recent
          .map((e) => `[${e.time}] [${e.tag}] ${e.text}${e.detail ? "\n" + e.detail : ""}`)
          .join("\n");
        log.push("SYS", `🐛 已捕获 ${recent.length} 条报错，开始分析…`);

        // 2) 猜测并读取相关源码作为上下文
        const guessed = guessSourcePaths(errorText);
        let sourceSection = "";
        if (guessed.length > 0) {
          try {
            const files = await api.bootstrapReadFiles(root, guessed);
            sourceSection = files
              .map((f) => `### ${f.path}\n\`\`\`\n${f.content}\n\`\`\``)
              .join("\n\n");
            log.push("SYS", `已读取 ${files.length} 个相关源码文件作为上下文。`);
          } catch (e) {
            log.push("SYS", `读取源码上下文失败（继续仅凭日志分析）：${errMsg(e)}`, "warn");
          }
        }

        // 3) 组装 Prompt 并问 AI
        this.stage = "asking";
        const prompt = [
          "这是 WebToExeLhm 平台自身的报错日志和相关源码，请分析根因并输出完整修复代码块。",
          "",
          "## 报错日志",
          errorText,
          sourceSection ? "\n## 相关源码\n" + sourceSection : "",
        ].join("\n");
        log.push("BRAIN", "🧠 正在请求副大脑生成修复补丁…");
        const aiText = await api.bootstrapAskAi(prompt);
        this.lastAiText = aiText;
        log.push("BRAIN", "🧠 副大脑已返回修复建议", "info", aiText);

        // 4) 解析补丁
        const patches = parseFixBlocks(aiText);
        this.patches = patches;
        if (patches.length === 0) {
          log.push("SYS", "AI 未返回可应用的修复代码块（需 ```rust/ts 且注明 filename）。", "warn");
          toast.push("AI 未给出可应用的补丁，请查看日志中的原始回复。");
          return;
        }
        log.push("SYS", `解析到 ${patches.length} 个补丁：${patches.map((p) => p.path).join("、")}`);

        // 5) 备份 + 写入
        this.stage = "patching";
        log.push("SYS", "已自动备份原文件，准备写入修复代码...");
        const payload: BootstrapPatch[] = patches.map((p) => ({ path: p.path, content: p.content }));
        const applied = await api.bootstrapApplyPatches(root, payload);
        this.appliedPaths = applied.applied;
        log.push(
          "SYS",
          `✅ 已写入 ${applied.applied.length} 个文件，备份 ${applied.backups.length} 个 .bak。`,
          "ok",
        );

        // 6) 重新打包（实时日志）
        this.stage = "building";
        log.push("BUILD", "开始自举重新编译（npx tauri build）…");
        try {
          unlisten = await onPackageLog((p: PackageLog) => {
            log.push("BUILD", p.line, p.stream === "stderr" ? "err" : "info");
          });
        } catch {
          // 订阅失败不阻断打包
        }
        const result = await api.packageSelf(root);
        if (result.ok) {
          this.stage = "done";
          this.lastInstaller = result.installer || "";
          log.push("BUILD", `🎉 自举编译成功${result.installer ? `：${result.installer}` : ""}`, "ok");
          toast.push(
            "🎉 自举修复成功！新版本已生成，可在设置页点「🚀 一键重启并应用更新」自动覆盖安装。",
            8000,
          );
        } else {
          // 7) 失败回滚
          this.stage = "rollback";
          log.push("BUILD", `❌ 编译失败，准备回滚补丁…\n${result.tail}`, "err");
          await this.rollback(root, log, toast, "❌ 修复代码导致编译失败，已回滚。");
        }
      } catch (e) {
        // 流程异常：若已写入补丁则尝试回滚
        log.push("SYS", `自举修复异常：${errMsg(e)}`, "err");
        if (this.appliedPaths.length > 0) {
          this.stage = "rollback";
          await this.rollback(root, log, toast, `❌ 自举中断：${errMsg(e)} 已回滚补丁。`);
        } else {
          toast.push(`自举修复失败：${errMsg(e)}`);
        }
      } finally {
        unlisten?.();
        this.running = false;
        if (this.stage !== "done") this.stage = "idle";
      }
    },

    /** 用 .bak 还原本次写入的文件；reason 为回滚成功后弹给用户的提示文案 */
    async rollback(
      root: string,
      log: ReturnType<typeof useLogStore>,
      toast: ReturnType<typeof useToastStore>,
      reason: string,
    ) {
      try {
        const restored = await api.bootstrapRollback(root, this.appliedPaths);
        log.push("SYS", `↩️ 已回滚 ${restored.length} 个文件到 .bak 备份。`, "warn");
        toast.push(reason, 6000);
      } catch (e) {
        log.push("SYS", `回滚失败：${errMsg(e)}（请手动检查 .bak）`, "err");
        toast.push("❌ 自举中断且回滚异常，请手动检查源码 .bak 备份。", 6000);
      }
      this.appliedPaths = [];
    },
  },
});