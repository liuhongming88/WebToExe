// 轻量 Toast：全局浮层提示（4 秒自动消失，同文案去重防刷屏）。
// 用于登录引导、体验通道提示等不需要进日志流水的瞬时提醒。
import { defineStore } from "pinia";

export interface ToastItem {
  id: number;
  text: string;
}

let seq = 0;

/** 本地 8787 网关未启动时给小白看的统一提示。 */
export const LOCAL_GATEWAY_OFFLINE_TEXT =
  "⚠️ 本地免费网关未启动。请先前往仓库下载并安装 WebToExeLhm-Gateway 安装包，或在设置中更换为「内置免费池」或填入自己的 API Key。";

/** 仅当错误确实指向本地 8787 网关时弹窗，避免误伤普通网络错误。 */
export function notifyLocalGatewayOffline(message: string, ms = 8000) {
  if (!/127\.0\.0\.1:8787|localhost:8787|本地网关未启动/.test(message)) return;
  useToastStore().push(LOCAL_GATEWAY_OFFLINE_TEXT, ms);
}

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
