// stores/multiEnd.ts — 多端协同：平台=总控，把本机同类型 AI 编译软件接成「多端」。
//
// 核心（V9.1）：
// - discover()：api.multiendApi.detectEnds()（Rust 进程快照 + 安装路径 + CLI 探活）→ 多端清单；
// - launchEnd()：按端适配器命令一键启动（detached spawn）；
// - minimizeOthers() / focusEnd()：协作开始自动最小化其他端窗口 / 结束恢复焦点（Win32）；
// - inject()：Agent 端任务注入（spawn CLI，在 <root>/_multi/<endId>/ 工作，收集输出）；
// - addCustom() / removeCustom()：自定义端（本地持久化）；
// - assignBySpecialty()：按侧重自动派活（subtask → 端）。
//
// 派发闭环：一句话 → 主脑拆并行子任务 → 自动最小化其他端 + 弹总控面板 →
// 派到选中端（model→网关 API / agent→CLI / ide→落盘+唤起）→ 各端 _multi/<endId>/ 干活 →
// 逐端验收 → mergeOutputs 合并 → 统一编译 → 恢复端窗口。
import { defineStore } from "pinia";
import { api, type MultiEndInfo } from "../api/invoke";
import { useLogStore } from "./log";
import { useProjectStore } from "./project";

export type EndRuntimeStatus = "offline" | "idle" | "busy" | "queue";

export interface EndRuntime {
  /** offline（未发现进程）/ idle / busy（有子任务在跑）/ queue（排队） */
  status: EndRuntimeStatus;
  /** 启动后记录的进程 pid（供窗口最小化/聚焦） */
  pid: number | null;
  /** 正在跑的子任务 id（busy 时） */
  taskId: string | null;
  startedAt: number | null;
  finishedAt: number | null;
  lastOutput: string;
  exitCode: number | null;
}

export interface SubTask {
  id: string;
  title: string;
  /** 派给哪个端 id */
  endId: string | null;
  /** 子任务工作目录 <root>/_multi/<endId>/<id>/ */
  workdir: string;
  status: "pending" | "running" | "done" | "failed";
  output: string;
}

/** 总控大屏事件流（结构化，供实时监控看板渲染） */
export interface MultiEndEvent {
  ts: number;
  level: "info" | "ok" | "warn" | "err";
  msg: string;
}

/** 每个端适配器：一键启动命令 + Agent 注入命令（按 id 维护，与 Rust CATALOG 对应） */
interface EndAdapterCmd {
  /** 启动端：可执行 + 参数（detached spawn）。为空则用 detect 的 exePath。 */
  launch: { cmd: string; args: string[] } | null;
  /** Agent 端任务注入：命令行模板（{task} 为任务文本占位）。model/ide 端为 null。 */
  inject: { cmd: string; argsTemplate: string[] } | null;
}

const ADAPTERS: Record<string, EndAdapterCmd> = {
  opencode: {
    launch: { cmd: "%LOCALAPPDATA%\\Programs\\ai.opencode.desktop\\OpenCode.exe", args: [] },
    inject: { cmd: "opencode-cli", argsTemplate: ["run", "{task}"] },
  },
  workbuddy: {
    launch: { cmd: "%LOCALAPPDATA%\\Programs\\WorkBuddy\\WorkBuddy.exe", args: [] },
    inject: null,
  },
  doubao: {
    launch: { cmd: "%LOCALAPPDATA%\\Doubao\\Application\\Doubao.exe", args: [] },
    inject: null,
  },
  trae: {
    launch: { cmd: "%LOCALAPPDATA%\\Programs\\Trae CN\\Trae CN.exe", args: [] },
    inject: null,
  },
  cursor: {
    launch: { cmd: "%LOCALAPPDATA%\\Programs\\cursor\\Cursor.exe", args: [] },
    inject: null,
  },
  deepseek: {
    launch: { cmd: "%LOCALAPPDATA%\\Programs\\DeepSeek Harness\\DeepSeek Harness.exe", args: [] },
    inject: null,
  },
  claude: {
    launch: null, // CLI 在 PATH，用 "claude"
    inject: { cmd: "claude", argsTemplate: ["-p", "{task}"] },
  },
  codex: {
    launch: null,
    inject: { cmd: "codex", argsTemplate: ["exec", "{task}"] },
  },
  qwen: {
    launch: null,
    inject: null,
  },
  gemini: {
    launch: null,
    inject: { cmd: "gemini", argsTemplate: ["-p", "{task}"] },
  },
};

/** 自定义端持久化 key */
const CUSTOM_KEY = "wte_multiend_customs";

/** 实时轮询定时器（模块级，不进响应式 state） */
let monitorTimer: ReturnType<typeof setInterval> | null = null;

function loadCustoms(): MultiEndInfo[] {
  try {
    const raw = localStorage.getItem(CUSTOM_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw) as MultiEndInfo[];
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

export const useMultiEndStore = defineStore("multiEnd", {
  state: () => ({
    ends: [] as MultiEndInfo[],
    runtime: {} as Record<string, EndRuntime>,
    subtasks: [] as SubTask[],
    /** 合并摘要（mergeOutputs 结果） */
    mergeSummary: "",
    /** 最近一次发现时间戳 */
    detectedAt: 0,
    /** 实时监控轮询次数（大屏心跳） */
    tick: 0,
    /** 实时监控是否开启 */
    monitoring: false,
    /** 结构化事件流（大屏右侧数据流） */
    events: [] as MultiEndEvent[],
    discovering: false,
    launching: false,
    logs: [] as string[],
    customEnds: loadCustoms(),
  }),
  getters: {
    /** 已发现（进程活着 OR 安装路径存在 OR CLI 探活成功）的端 */
    foundEnds(state): MultiEndInfo[] {
      return state.ends.filter((e) => e.found);
    },
    /** 进程在跑的端（在线） */
    onlineEnds(state): MultiEndInfo[] {
      return state.ends.filter(
        (e) => e.processAlive || e.pid || state.runtime[e.id]?.pid,
      );
    },
    /** 忙的端 */
    busyEnds(state): MultiEndInfo[] {
      return state.ends.filter((e) => state.runtime[e.id]?.status === "busy");
    },
    /** 大屏统计口径（一屏看清） */
    stats(state) {
      const total = state.ends.length;
      const found = state.ends.filter((e) => e.found).length;
      const online = state.ends.filter(
        (e) => e.processAlive || e.pid || state.runtime[e.id]?.pid,
      ).length;
      const busy = state.ends.filter((e) => state.runtime[e.id]?.status === "busy").length;
      const done = state.subtasks.filter((s) => s.status === "done").length;
      const failed = state.subtasks.filter((s) => s.status === "failed").length;
      const pending = state.subtasks.filter((s) => s.status === "pending" || s.status === "running").length;
      return { total, found, online, busy, done, failed, pending, offline: total - online };
    },
  },
  actions: {
    log(msg: string, level: MultiEndEvent["level"] = "info") {
      const line = `[${new Date().toLocaleTimeString()}] ${msg}`;
      this.logs.push(line);
      if (this.logs.length > 200) this.logs.splice(0, this.logs.length - 200);
      this.events.push({ ts: Date.now(), level, msg });
      if (this.events.length > 200) this.events.splice(0, this.events.length - 200);
      useLogStore().push("MULTIEND", msg, level);
    },
    /** 发现本机多端：Rust 进程快照 + 安装路径 + CLI 探活，合并自定义端。
     *  light=true 跳过 CLI 探活（实时轮询）；silent=true 不写日志（避免每几秒刷屏）。 */
    async discover(light = false, silent = false) {
      if (this.discovering) return;
      this.discovering = true;
      try {
        const r = await api.detectEnds(light);
        if (!r.ok) throw new Error("detect_ends 返回失败");
        // 自定义端优先展示（用户显式加的），再补自动发现
        const merged: MultiEndInfo[] = [...this.customEnds];
        for (const e of r.ends) {
          if (!merged.some((m) => m.id === e.id)) merged.push(e);
        }
        this.ends = merged;
        // 初始化 / 刷新运行时（保留 busy/queue，其余按进程实时更新 pid 与在线态）
        for (const e of merged) {
          const cur = this.runtime[e.id];
          const livePid = e.pid ?? null;
          if (!cur) {
            this.runtime[e.id] = {
              status: e.processAlive || livePid ? "idle" : "offline",
              pid: livePid,
              taskId: null,
              startedAt: null,
              finishedAt: null,
              lastOutput: "",
              exitCode: null,
            };
          } else {
            // 自动发现的端（source != custom）：以检测到的进程为准——
            // - 进程活着 → 刷新 pid（供窗口最小化/聚焦），并唤醒离线态；
            // - 进程不在 → 清掉记录的 pid（防止 pid 复用导致最小化错窗口、或永远显示在线），
            //   但 busy（注入中，CLI 可能已退出但结果未回）保持 busy 不变。
            // 自定义端无进程快照，保留平台记录，不在此清 pid。
            const trustDetect = e.source !== "custom";
            if (trustDetect) {
              if (livePid) {
                cur.pid = livePid;
                if (cur.status === "offline") cur.status = "idle";
              } else {
                cur.pid = null;
                if (cur.status === "idle") cur.status = "offline";
              }
            } else {
              if (!cur.pid && livePid) cur.pid = livePid;
              if (cur.status === "offline" && (e.processAlive || livePid)) cur.status = "idle";
            }
          }
        }
        this.detectedAt = Date.now();
        this.tick += 1;
        if (!silent) {
          const found = merged.filter((e) => e.found).length;
          const online = merged.filter((e) => e.processAlive || e.pid).length;
          this.log(`发现 ${merged.length} 个端（已装 ${found} / 进程在跑 ${online}）`);
        }
      } catch (e) {
        if (!silent) this.log(`发现失败：${errMsg(e)}`, "err");
      } finally {
        this.discovering = false;
      }
    },
    /** 总控大屏：启动实时轮询（light 扫描，默认 4s） */
    startMonitor(intervalMs = 4000) {
      if (this.monitoring) return;
      this.monitoring = true;
      void this.discover(true, true);
      monitorTimer = setInterval(() => {
        void this.discover(true, true);
      }, Math.max(1500, intervalMs));
    },
    stopMonitor() {
      this.monitoring = false;
      if (monitorTimer !== null) {
        clearInterval(monitorTimer);
        monitorTimer = null;
      }
    },
    /** 一键启动某端（detached spawn，不弹窗） */
    async launchEnd(id: string) {
      const end = this.ends.find((e) => e.id === id);
      if (!end) return;
      this.launching = true;
      try {
        const a = ADAPTERS[id];
        // CLI 在 PATH 的 agent 端：用命令名，忽略 exePath（那是配置目录如 .claude）
        const cliNamed = id === "claude" || id === "codex" || id === "gemini" || id === "qwen";
        let cmd = "";
        let args: string[] = [];
        if (cliNamed) {
          cmd = id === "claude" ? "claude" : id === "codex" ? "codex" : id === "gemini" ? "gemini" : "qwen-code";
        } else {
          // 优先 detect 返回的真实可执行路径（如 WorkBuddy versions\*\WorkBuddy-app.exe），
          // 回退适配器默认命令
          cmd = end.exePath || a?.launch?.cmd || "";
          args = a?.launch?.args || [];
        }
        if (!cmd) {
          this.log(`启动失败：${end.name} 无可执行路径，请自定义添加或安装`);
          return;
        }
        const r = await api.spawnEnd(cmd, args);
        if (r.ok && r.pid) {
          this.runtime[id] = { ...this.runtime[id], pid: r.pid, status: "idle" };
          end.processAlive = true;
          end.pid = r.pid;
          this.log(`已启动 ${end.name}（pid ${r.pid}）`);
        } else {
          this.log(`启动失败：${end.name} ${r.err ?? ""}`);
        }
      } catch (e) {
        this.log(`启动失败：${end.name} ${errMsg(e)}`);
      } finally {
        this.launching = false;
      }
    },
    /** 协作开始：最小化其它在线端的可见顶层窗口（Win32 SW_MINIMIZE） */
    async minimizeOthers(excludeId?: string) {
      const pids = this.ends
        .filter((e) => e.id !== excludeId)
        .map((e) => e.pid ?? this.runtime[e.id]?.pid)
        .filter((p): p is number => Boolean(p));
      if (!pids.length) {
        this.log("无可最小化的其他端窗口");
        return;
      }
      try {
        const r = await api.minimizeWindows(pids);
        this.log(`已最小化 ${r.windows} 个其他端窗口`);
      } catch (e) {
        this.log(`最小化失败：${errMsg(e)}`);
      }
    },
    /** 协作结束 / 聚焦某端窗口（SW_RESTORE + SetForegroundWindow） */
    async focusEnd(id: string) {
      const pid = this.runtime[id]?.pid;
      if (!pid) return;
      try {
        await api.focusWindow(pid);
      } catch {
        /* 窗口已关闭则忽略 */
      }
    },
    /** Agent 端任务注入：spawn CLI，在 <root>/_multi/<endId>/<taskId>/ 工作，收集输出 */
    async inject(id: string, taskId: string, taskText: string) {
      const end = this.ends.find((e) => e.id === id);
      const a = ADAPTERS[id];
      const proj = useProjectStore();
      if (!end || !a?.inject || !proj.root) {
        this.log(`注入跳过：${end?.name ?? id} 无 CLI 注入适配器或未选项目根`);
        return;
      }
      const workdir = `${proj.root}\\_multi\\${id}\\${taskId}`;
      const args = a.inject.argsTemplate.map((t) => t.replace("{task}", taskText));
      this.runtime[id] = { ...this.runtime[id], status: "busy", taskId, startedAt: Date.now() };
      const st = this.subtasks.find((s) => s.id === taskId);
      if (st) {
        st.status = "running";
        st.workdir = workdir;
      }
      this.log(`${end.name} 注入子任务 ${taskId}（${workdir}）`);
      try {
        // 优先用 Rust 解析出的可执行 CLI 路径（含 opencode-cli.exe 与 npm .cmd 垫片），
        // 回退适配器命令名（Rust 端还会再解析 .cmd/.exe）。
        const cmd = end.cliCmd || a.inject.cmd;
        const r = await api.runCommand(cmd, args, workdir, 600_000);
        const output = r.stdout || r.stderr;
        this.runtime[id] = {
          ...this.runtime[id],
          status: "idle",
          taskId: null,
          finishedAt: Date.now(),
          lastOutput: output.slice(0, 4000),
          exitCode: r.exitCode,
        };
        if (st) {
          st.status = r.ok ? "done" : "failed";
          st.output = output.slice(0, 4000);
        }
        this.log(
          `${end.name} 子任务 ${taskId} ${r.ok ? "完成" : r.timedOut ? "超时" : "失败"}（exit ${r.exitCode ?? "-"}）`,
        );
      } catch (e) {
        this.runtime[id] = { ...this.runtime[id], status: "idle", taskId: null, finishedAt: Date.now() };
        if (st) st.status = "failed";
        this.log(`${end.name} 子任务 ${taskId} 注入异常：${errMsg(e)}`);
      }
    },
    /** 按侧重自动派活：子任务 domain → 端 specialty 匹配，返回未派子任务数 */
    assignBySpecialty(tasks: Array<{ id: string; title: string; domain?: string }>) {
      let unmatched = 0;
      for (const t of tasks) {
        const target = this.pickEndFor(t.domain ?? t.title);
        this.subtasks.push({
          id: t.id,
          title: t.title,
          endId: target,
          workdir: "",
          status: target ? "pending" : "failed",
          output: target ? "" : `无端匹配 ${t.domain ?? ""}`,
        });
        if (!target) unmatched++;
      }
      if (unmatched) this.log(`${unmatched} 个子任务未匹配到端（可人工勾选）`);
      else this.log(`按侧重自动派活 ${tasks.length} 个子任务`);
      return unmatched;
    },
    /** 简单侧重匹配：C++/后端→deepseek/claude/codex；前端→qwen/trae；对话→doubao；默认→opencode */
    pickEndFor(domain: string): string | null {
      const d = domain.toLowerCase();
      const order: Array<[RegExp, string]> = [
        [/cpp|backend|compil|native|rust|cmake/i, "deepseek"],
        [/cpp|backend/i, "claude"],
        [/cpp|backend/i, "codex"],
        [/front|web|vue|react|dashboard|大屏|ui/i, "qwen"],
        [/front|web|vue|react|dashboard|大屏|ui/i, "trae"],
        [/chat|dialog|文案|write|voice/i, "doubao"],
        [/autonomous|agent|重构|refactor|general/i, "opencode"],
      ];
      for (const [re, id] of order) {
        if (re.test(d) && this.ends.some((e) => e.id === id && e.found)) return id;
      }
      const firstFound = this.ends.find((e) => e.found);
      return firstFound?.id ?? null;
    },
    /** 勾选派活：手动把子任务派给指定端 */
    assignManual(taskId: string, endId: string) {
      const st = this.subtasks.find((s) => s.id === taskId);
      if (st) st.endId = endId;
    },
    /** 合并摘要：列出各端任务目录产物（mergeOutputs 骨架；真正文件合并走后端后续接入） */
    mergeOutputs() {
      const proj = useProjectStore();
      if (!proj.root) {
        this.mergeSummary = "未选项目根，无法合并";
        return;
      }
      const done = this.subtasks.filter((s) => s.status === "done" && s.endId);
      if (!done.length) {
        this.mergeSummary = "无已完成子任务可合并";
        return;
      }
      const lines = done.map(
        (s) => `✓ ${s.title} ← ${this.ends.find((e) => e.id === s.endId)?.name ?? s.endId}（${s.workdir || `${proj.root}\\_multi\\${s.endId}\\${s.id}`}）`,
      );
      this.mergeSummary = `合并 ${done.length} 个端子任务到 ${proj.root}\\ 统一构建：\n${lines.join("\n")}`;
      this.log(`已合并 ${done.length} 个子任务产物`);
    },
    /** 自定义端：添加（本地持久化） */
    addCustom(c: Omit<MultiEndInfo, "source" | "found" | "pid">) {
      const full: MultiEndInfo = { ...c, source: "custom", found: true, pid: null };
      this.customEnds.push(full);
      localStorage.setItem(CUSTOM_KEY, JSON.stringify(this.customEnds));
      this.ends.push(full);
      this.runtime[full.id] = {
        status: "offline",
        pid: null,
        taskId: null,
        startedAt: null,
        finishedAt: null,
        lastOutput: "",
        exitCode: null,
      };
      this.log(`已添加自定义端 ${full.name}（${full.kind}）`);
    },
    /** 自定义端：移除 */
    removeCustom(id: string) {
      this.customEnds = this.customEnds.filter((e) => e.id !== id);
      localStorage.setItem(CUSTOM_KEY, JSON.stringify(this.customEnds));
      this.ends = this.ends.filter((e) => e.id !== id || e.source !== "custom");
      delete this.runtime[id];
      this.log(`已移除自定义端 ${id}`);
    },
  },
});

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
