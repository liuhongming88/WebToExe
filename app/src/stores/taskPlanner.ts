// 任务规划器：平台用免费池把需求拆成 3~6 个可验收步骤。
// 规划失败/额度不足时退回固定流水线，保证「拆任务」永远不会阻塞交付。
import { defineStore } from "pinia";
import { api } from "../api/invoke";
import { useLogStore } from "./log";
import { useUsageStore } from "./usage";
import { useEnvSnapshotStore } from "./envSnapshot";
import {
  fallbackPlan,
  parsePlannerReply,
  planToSummary,
  type PlannedTask,
} from "../utils/plannerParse";

const REUSE_MS = 10 * 60 * 1000;
const PLAN_TIMEOUT_MS = 20000;

const PLANNER_SYSTEM = [
  "你是任务规划器，为一个 Windows 桌面上的本地编译任务拆步骤。",
  "只输出 JSON，不要解释、不要代码：",
  '{"steps":[{"title":"3~8 字的中文步骤名","verify":"可执行的验收条件"}]}',
  "要求：3~6 步；每步都必须能由平台本地验证（编译退出码 / 运行探针 / 文件落盘）；",
  "不要写「理解需求」「分析用户」这类无法验收的空步骤。",
].join("\n");

export const useTaskPlannerStore = defineStore("taskPlanner", {
  state: () => ({
    plan: null as PlannedTask | null,
    requirement: "",
    language: "",
    at: 0,
    building: false,
    /** 当前正在推进的步骤下标（-1 = 未开始） */
    cursor: -1,
  }),
  getters: {
    summary(state): string {
      return state.plan ? planToSummary(state.plan) : "";
    },
    /** 修复循环可用的计划（含验收条件） */
    steps(state) {
      return state.plan?.steps ?? [];
    },
  },
  actions: {
    /**
     * 为新需求建立计划。先用固定流水线立即占位（日志可见），
     * 再用免费池异步替换成模型计划；额度耗尽 / 超时 / 解析失败都保留兜底。
     */
    async ensure(requirement: string, language: string, root = ""): Promise<PlannedTask> {
      const req = (requirement || "").trim();
      if (!req) return this.plan ?? fallbackPlan(language);
      if (
        this.plan &&
        this.requirement === req &&
        this.language === language &&
        Date.now() - this.at < REUSE_MS
      ) {
        return this.plan;
      }
      this.plan = fallbackPlan(language);
      this.requirement = req;
      this.language = language;
      this.at = Date.now();
      this.cursor = 0;
      this.building = true;
      this.logPlan("固定流水线（先用它保证任务可推进）");

      const usage = useUsageStore();
      usage.ensureDay();
      if (usage.exhausted && !usage.allowPaidChannels) {
        this.building = false;
        this.logPlan("免费额度已用尽，保留固定流水线，不再调用规划模型");
        return this.plan;
      }

      try {
        const env = await useEnvSnapshotStore().refresh(root, language);
        const envBrief = env ? useEnvSnapshotStore().brief : "";
        const reply = await Promise.race([
          api.chatWithTools(
            [
              { role: "system", content: PLANNER_SYSTEM },
              {
                role: "user",
                content: [`【本机环境】`, envBrief || "未知", "", `【用户需求】`, req.slice(0, 1200)].join(
                  "\n",
                ),
              },
            ],
            [],
            800,
          ),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), PLAN_TIMEOUT_MS)),
        ]);
        const parsed = reply?.ok ? parsePlannerReply(reply.content || "") : null;
        if (parsed && parsed.steps.length >= 2) {
          this.plan = parsed;
          this.at = Date.now();
          this.cursor = 0;
          this.logPlan("免费池规划完成");
        } else {
          this.logPlan("规划模型未给出可用计划，保留固定流水线");
        }
      } catch {
        this.logPlan("规划调用失败，保留固定流水线");
      } finally {
        this.building = false;
      }
      return this.plan;
    },
    logPlan(reason: string) {
      if (!this.plan) return;
      try {
        useLogStore().push(
          "ORCHESTRATOR",
          `🗺 任务计划（${reason}）：${planToSummary(this.plan)}`,
          "info",
        );
      } catch {
        /* 单测环境无日志不影响计划 */
      }
    },
    /** 修复成功后推进游标：仅用于日志可读性，不阻塞主流程 */
    advance() {
      if (!this.plan) return;
      if (this.cursor >= 0 && this.cursor < this.plan.steps.length) {
        this.cursor += 1;
        const next = this.plan.steps[this.cursor];
        if (next) useLogStore().push("ORCHESTRATOR", `🗺 推进到 ${next.id}·${next.title}`, "info");
      }
    },
    completeAll() {
      this.cursor = this.plan ? this.plan.steps.length : -1;
    },
    reset() {
      this.plan = null;
      this.requirement = "";
      this.language = "";
      this.at = 0;
      this.building = false;
      this.cursor = -1;
    },
  },
});
