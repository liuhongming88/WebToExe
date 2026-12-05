// 技能发现弹窗的开关状态：顶栏「发现技能」与弹窗组件跨组件共享。
import { defineStore } from "pinia";

export const useDiscoverStore = defineStore("discover", {
  state: () => ({
    /** 弹窗是否打开 */
    open: false,
    /**
     * 对话里「帮我找个 XX 技能」自动触发时预填的搜索词。
     * SkillDiscoverModal 在弹窗打开时消费它并自动发起搜索，消费后清空，
     * 避免下次手动打开还残留上次的关键词。
     */
    pendingQuery: "",
  }),
  actions: {
    openModal() {
      this.open = true;
    },
    /** 自动触发入口：带关键词打开技能发现弹窗 */
    openWithQuery(keyword: string) {
      this.pendingQuery = String(keyword ?? "").trim();
      this.open = true;
    },
    close() {
      this.open = false;
      this.pendingQuery = "";
    },
  },
});
