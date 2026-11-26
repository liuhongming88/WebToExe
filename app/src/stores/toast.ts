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

/** 网关活着但上游免费池全部失败（502 upstream_failed / 免费池全部失败）时的提示。 */
export const LOCAL_GATEWAY_UPSTREAM_DOWN_TEXT =
  "⚠️ 本地网关在运行，但上游免费模型池暂时全部不可用（网络波动或免费额度耗尽）。请稍后重试，或在设置中填入自己的硅基流动 API Key 走付费通道。";

/** 仅当错误确实指向本地 8787 网关时触发。用户 2026-11-26 拍板：不再弹橙黄文本，内部静默记录即可——
 *  免费池通不通已由「开发」栏最右的四色状态圆球实时呈现，弹窗是冗余噪音。 */
export function notifyLocalGatewayOffline(message: string, _ms = 8000) {
  if (!/127\.0\.0\.1:8787|localhost:8787|本地网关未启动/.test(message)) return;
  if (/upstream_failed|免费池全部失败|上游 HTTP 5|上游请求失败|网关返回 HTTP 502/.test(message)) {
    // 内部知道：上游免费池全挂（网络波动或额度耗尽），状态球转黄，不打扰用户
    console.warn("[WebToExeLhm] 本地免费池上游暂不可用：", message);
    return;
  }
  // 内部知道：本地网关未启动，状态球转黄，不打扰用户
  console.warn("[WebToExeLhm] 本地免费网关未启动：", message);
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
