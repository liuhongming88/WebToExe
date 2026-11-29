// 领域专家池（后端 experts.rs 下发）：专家团队页展示 + 对话框 @ 召唤候选。
// 与 employee（岗位人设 / 组织架构）是两个维度：这里是「领域专家视角」（法务/金融/安全/网文…），
// 召唤后由主脑 summor_expert / summon_expert_team / summon_experts 注入人格视角。
import { defineStore } from "pinia";
import { api } from "../api/invoke";
import type { ExpertMeta, ExpertTeam } from "../api/types";

export const useExpertsStore = defineStore("experts", {
  state: () => ({
    experts: [] as ExpertMeta[],
    teams: [] as ExpertTeam[],
    loaded: false,
  }),
  getters: {
    /** 专家 slug → 中文名（@ 命中与名册展示用） */
    bySlug: (s) => Object.fromEntries(s.experts.map((e) => [e.slug, e])),
  },
  actions: {
    async load(force = false) {
      if (this.loaded && !force) return;
      try {
        const cat = await api.listExperts();
        this.experts = Array.isArray(cat.experts) ? cat.experts : [];
        this.teams = Array.isArray(cat.teams) ? cat.teams : [];
        this.loaded = true;
      } catch {
        // 拉取失败不阻断 UI（专家区块自动隐藏，@ 回退纯员工候选）
      }
    },
  },
});
