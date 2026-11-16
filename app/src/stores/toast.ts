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
  "⚠️ 本地网关在运行，但上游免费模型池暂时全部不可用（网络波动或免费额度耗尽）。请稍后重试，或在设置中填入自己的WTE 云端引擎 API Key 走付费通道。";

/** 仅当错误确实指向本地 8787 网关时弹窗，避免误伤普通网络错误。 */
export function notifyLocalGatewayOffline(message: string, ms = 8000) {
  if (!/127\.0\.0\.1:8787|localhost:8787|本地网关未启动/.test(message)) return;
  // 网关活着但上游全挂（网关内 502 的唯一来源是 router.rs upstream_failed）：
  // 提示「上游暂不可用」而非误导性的「网关未启动」，避免让用户去装一个已在运行的安装包。
  if (/upstream_failed|免费池全部失败|上游 HTTP 5|上游请求失败|网关返回 HTTP 502/.test(message)) {
    useToastStore().push(LOCAL_GATEWAY_UPSTREAM_DOWN_TEXT, ms);
    return;
  }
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
