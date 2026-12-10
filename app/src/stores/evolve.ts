// L7 自举进化隔离舱 store：会话状态 + 变异编译门禁 + 最高级别审批 + 崩溃回滚结果。
// 流程：开启会话(evolveStart) → 沙箱内改(evolveApplyPatch) → cargo check/test → 前端构建 → 生成补丁包
//       → 后端 emit evolve://approval → 人类点【立即重启】→ 启动器替换+崩溃回滚 → 重启后 evolveResult。
import { defineStore } from "pinia";
import { api, errMsg } from "../api/invoke";
import { onEvolveApproval, onEvolveLog } from "../api/events";
import type {
  EvolveApprovalPayload,
  EvolveLastAuto,
  EvolveLogLine,
  EvolvePreflight,
  EvolveResult,
  EvolveSession,
} from "../api/types";
import { useToastStore } from "./toast";

export const useEvolveStore = defineStore("evolve", {
  state: () => ({
    session: null as EvolveSession | null,
    log: [] as EvolveLogLine[],
    /** 待人类裁决的审批载荷（最高级别通知） */
    approval: null as EvolveApprovalPayload | null,
    result: null as EvolveResult | null,
    /** 启动/点击前的环境预检（源码根 / git / cargo / node / 待处理会话） */
    ready: null as EvolvePreflight | null,
    /** 自动回路最近一次收尾报告（启动自检据此决定续跑/重试） */
    lastAuto: null as EvolveLastAuto | null,
    busy: false,
    /** 当前正在跑的阶段文案（check/test/build…） */
    runningStage: "",
    bound: false,
  }),
  getters: {
    /** 是否已生成补丁包、等待授权 */
    awaitingApproval: (s) => s.session?.state === "awaiting_approval" || !!s.approval,
  },
  actions: {
    /** 全局事件订阅（幂等）：evolve://log 流式日志 + evolve://approval 最高级别通知 */
    async bind() {
      if (this.bound) return;
      this.bound = true;
      try {
        await onEvolveLog((p) => {
          this.log.push(p);
          if (this.log.length > 600) this.log.splice(0, this.log.length - 600);
        });
      } catch {
        /* 事件不存在时忽略 */
      }
      try {
        await onEvolveApproval((p) => {
          const session = (p.session ?? null) as EvolveSession | null;
          if (session) this.session = session;
          this.approval = { session: session ?? ({} as EvolveSession), message: p.message };
          // 最高级别系统通知（尽力而为）
          void api
            .notifyDone("🧬 自进化升级请求", p.message)
            .catch(() => undefined);
        });
      } catch {
        /* 事件不存在时忽略 */
      }
    },

    async refreshStatus() {
      try {
        this.session = await api.evolveStatus();
        // 重启回来时 evolve://approval 事件早已丢失：从持久化会话恢复「等待授权」入口，
        // 否则会话停在 awaiting_approval 后既不能应用也不能放弃。
        if (this.session?.state === "awaiting_approval" && !this.approval) {
          this.approval = {
            session: this.session,
            message: `补丁包已就绪（${this.session.id}），需要重启应用。点击【立即重启并应用】前还会再经一次安全确认。`,
          };
        }
      } catch {
        // 后端无会话/命令不存在：保持现状
      }
    },

    async loadResult() {
      try {
        this.result = await api.evolveResult();
      } catch {
        this.result = null;
      }
    },

    /** 环境预检：能不能跑进化（源码根 / git / cargo / node / 待处理会话） */
    async refreshPreflight(): Promise<EvolvePreflight | null> {
      try {
        // 老后端/测试桩可能返回 undefined：统一收敛成 null，避免模板读 undefined.canAutoRun
        this.ready = (await api.evolvePreflight()) ?? null;
      } catch {
        this.ready = null;
      }
      return this.ready;
    },

    async loadLastAuto() {
      try {
        this.lastAuto = (await api.evolveLastAuto()) ?? null;
      } catch {
        this.lastAuto = null;
      }
    },

    /** 启动/打开面板时一次性把状态捞齐（含幽灵会话自愈与预检） */
    async prepare() {
      await this.bind();
      await this.refreshStatus();
      await this.loadResult();
      await this.loadLastAuto();
      await this.refreshPreflight();
    },

    /** 开启一次进化（git clone 活仓库到影子沙箱） */
    async start(brief: string) {
      const toast = useToastStore();
      if (this.busy) return;
      const b = brief.trim();
      if (!b) {
        toast.push("请先填写本次进化的目标说明（用于审批文案）。");
        return;
      }
      this.busy = true;
      this.runningStage = "cloning";
      this.log = [];
      this.result = null;
      try {
        this.session = await api.evolveStart(b);
        toast.push("已开启自进化会话，影子沙箱克隆完成。", 5000);
      } catch (e) {
        toast.push(`开启进化失败：${errMsg(e)}`, 7000);
      } finally {
        this.busy = false;
        this.runningStage = "";
      }
    },

    /** 全自动进化回路：AI 在沙箱里自己 list/read/edit/check，编译通过后可自动出包 */
    async autoRun(brief: string, autoFinish = true) {
      const toast = useToastStore();
      if (this.busy) return;
      // 点击即预检：未绑定源码 / 缺 git/cargo/node / 上一轮待授权 → 直接给出可执行指引，
      // 不再让用户等 clone 失败后只看一条红字。
      const ready = await this.refreshPreflight();
      if (ready && !ready.canAutoRun) {
        toast.push(`还不能自动进化：${ready.blockers.join("；")}`, 9000);
        return;
      }
      this.busy = true;
      this.runningStage = "auto";
      this.log = [];
      this.result = null;
      try {
        const r = await api.evolveAutoRun(brief.trim() || null, 16, autoFinish);
        await this.refreshStatus();
        await this.loadResult();
        await this.loadLastAuto();
        await this.refreshPreflight();
        if (r.ok && r.patchZip) {
          toast.push(`🤖 自动进化完成：改 ${r.edits} 处，补丁包已生成，等待授权应用`, 9000);
        } else if (r.ok) {
          toast.push(`🤖 沙箱编译已通过（${r.edits} 处改动），可继续跑测试/出包`, 8000);
        } else {
          toast.push(`自动进化未完成：${r.lastError || r.summary || "未知原因"}`, 9000);
        }
      } catch (e) {
        toast.push(`自动进化失败：${errMsg(e)}`, 8000);
      } finally {
        this.busy = false;
        this.runningStage = "";
      }
    },

    /** 通用跑一段变异编译门禁，并把流式日志接到 log */
    async _run(stage: string, fn: () => Promise<unknown>): Promise<boolean> {
      const toast = useToastStore();
      if (this.busy) return false;
      this.busy = true;
      this.runningStage = stage;
      try {
        const r = (await fn()) as { ok?: boolean; tail?: string; state?: string } | EvolveSession;
        const outcome = r as { ok?: boolean; tail?: string; state?: string };
        if (typeof outcome.ok === "boolean" && !outcome.ok) {
          toast.push(`❌ ${stage} 未通过，请查看日志`, 7000);
          return false;
        }
        await this.refreshStatus();
        return true;
      } catch (e) {
        toast.push(`${stage} 失败：${errMsg(e)}`, 7000);
        return false;
      } finally {
        this.busy = false;
        this.runningStage = "";
      }
    },

    compileCheck() {
      return this._run("cargo check", () => api.evolveCompileCheck());
    },
    compileTest() {
      return this._run("cargo test", () => api.evolveCompileTest());
    },
    frontendBuild() {
      return this._run("前端构建", () => api.evolveFrontendBuild());
    },
    /** 生成 patch.zip；成功进入 awaiting_approval，后端会 emit evolve://approval */
    async buildPatch() {
      const toast = useToastStore();
      if (this.busy) return;
      this.busy = true;
      this.runningStage = "build-patch";
      try {
        const s = await api.evolveBuildPatch();
        this.session = s;
        if (s.state !== "awaiting_approval") {
          toast.push("补丁包已生成，但状态异常，请刷新查看。", 7000);
        }
      } catch (e) {
        toast.push(`生成补丁包失败：${errMsg(e)}`, 7000);
      } finally {
        this.busy = false;
        this.runningStage = "";
      }
    },

    /** 人类点【立即重启】：验签→写交易文件→拉起启动器→退出主程序 */
    async approve() {
      const toast = useToastStore();
      // 先收起自进化审批模态，避免与紧随其后的 security::gate 安全确认框叠两层；
      // 若安全确认被拒绝，面板仍会按 session.state=awaiting_approval 显示应用入口。
      this.approval = null;
      try {
        await api.evolveApproveApply();
        // 正常路径：后端 app.exit(0)，进程直接退出
      } catch (e) {
        const msg = errMsg(e);
        // 进程退出会打断 IPC 回包（channel closed），属预期；其余失败（拒绝授权/超时/
        // 验签失败/缺启动器）必须让用户看到，不能静默。
        if (/channel|closed|IPC/i.test(msg)) return;
        toast.push(`应用补丁失败：${msg}`, 8000);
      }
    },

    /** 人类点【暂不】：放弃本次进化并清理影子沙箱 */
    async reject() {
      const toast = useToastStore();
      try {
        await api.evolveReject();
        this.approval = null;
        await this.refreshStatus();
        toast.push("已放弃本次进化，影子沙箱已清理。", 5000);
      } catch (e) {
        toast.push(`放弃失败：${errMsg(e)}`, 6000);
      }
    },

    clearApproval() {
      this.approval = null;
    },
  },
});
