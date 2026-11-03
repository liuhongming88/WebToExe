// 轻量 Toast：全局浮层提示（4 秒自动消失，同文案去重防刷屏）。
// 用于登录引导、体验通道提示等不需要进日志流水的瞬时提醒。
import { defineStore } from "pinia";

export interface ToastItem {
  id: number;
  text: string;
}

let seq = 0;

export const useToastStore = defineStore("toast", {
  state: () => ({
    items: [] as ToastItem[],
  }),
  actions: {
    push(text: string, ms = 4000) {
      if (this.items.some((t) => t.text === text)) return;
      const id = ++seq;
      this.items.push({ id, text });
      setTimeout(() => {
        this.items = this.items.filter((t) => t.id !== id);
      }, ms);
    },
  },
});
