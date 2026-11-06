// 技能发现弹窗的开关状态：顶栏「发现技能」与弹窗组件跨组件共享。
import { defineStore } from "pinia";

export const useDiscoverStore = defineStore("discover", {
  state: () => ({
    /** 弹窗是否打开 */
    open: false,
  }),
  actions: {
    openModal() {
      this.open = true;
    },
    close() {
      this.open = false;
    },
  },
});
