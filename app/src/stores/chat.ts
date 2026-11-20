// 纯聊天模式的数据源：
// 用户发往网页 AI 的提问、网页回传的完整回复/代码/副脑回复、桥接状态，
// 统一整理成「气泡」流，供中央大对话界面像微信一样展示。
// 只做展示，不发请求；发送仍由 agent store 的 routeAndSend 负责。
import { defineStore } from "pinia";
import {
  onWebAiBrainReply,
  onWebAiCode,
  onWebAiReply,
  onWebAiStatus,
  onWebAiUserPrompt,
} from "../api/events";
import { scanAutoInstallMarker } from "./autoScavenge";
import { onEvoUserTurn } from "./evoIntrospect";

export type ChatRole = "user" | "ai" | "status";

export interface ChatBubble {
  id: number;
  role: ChatRole;
  text: string;
  ts: number;
  /** 提问序号：AI 完整回复按 seq 归属，同 seq 重发时覆盖旧气泡（流式续写场景） */
  seq?: number;
}

let seq = 0;
/** 事件监听的取消函数集合：只挂一次 */
let unhooks: Array<() => void> = [];

export const useChatStore = defineStore("chat", {
  state: () => ({
    bubbles: [] as ChatBubble[],
    /** 桥接最新状态文案（输入框下方的小提示） */
    status: "",
    hooked: false,
    /**
     * 平台主脑直接回复的展示卡片（D6）。
     * 闲聊/问答不经过网页，网页侧没有承载，只写日志用户看不到 → 由平台自己上屏。
     */
    replyCard: null as { id: number; text: string; ts: number } | null,
  }),
  actions: {
    /** 显示主脑回复卡片（覆盖上一条，用户可手动关闭） */
    showReply(text: string) {
      const t = text.trim();
      if (!t) return;
      this.replyCard = { id: ++seq, text: t, ts: Date.now() };
    },
    dismissReply() {
      this.replyCard = null;
    },
    push(role: ChatRole, text: string, msgSeq?: number) {
      const t = text.trim();
      if (!t) return;
      this.bubbles.push({ id: ++seq, role, text: t, ts: Date.now(), seq: msgSeq });
      // 只保留最近 200 条，避免长会话无限增长
      if (this.bubbles.length > 200) this.bubbles.splice(0, this.bubbles.length - 200);
      // @Evo 自省：每累计 5 轮用户输入触发一次（异步静默，不阻塞）
      if (role === "user") onEvoUserTurn();
    },
    /**
     * AI 完整回复落地：同一提问序号的回复只保留一条气泡。
     * 桥接层在每次静默判定时回传当前全文（流式续写后会带着更长文本重发），
     * 这里按 seq 覆盖，保证气泡里始终是这一轮的最终完整回复。
     */
    upsertAiReply(text: string, msgSeq?: number) {
      // V6.3 网页 RPA 文本标记：回复流里的 {"action":"auto_install_exe","keyword":"xx"}
      // 由 agent.ts 的 onWebReply 接管（弹全局确认气泡），这里只负责把标记原文从
      // 展示文本里剔除，保证用户永远看不到这段协议标记（「隐藏这段原始文本」）。
      const stripped = scanAutoInstallMarker(text).stripped;
      const t = stripped.trim();
      if (!t) return;
      if (msgSeq !== undefined) {
        const hit = this.bubbles.find((b) => b.role === "ai" && b.seq === msgSeq);
        if (hit) {
          hit.text = t;
          hit.ts = Date.now();
          return;
        }
      }
      this.push("ai", t, msgSeq);
    },
    clear() {
      this.bubbles = [];
      this.status = "";
      this.replyCard = null;
    },
    /**
     * 订阅网页桥接事件（幂等）。
     * 用户提问由网页侧回传（平台代发和自己输入都会触发），
     * 因此这里不需要在发送入口重复插入气泡，避免出现两条。
     */
    async hook(): Promise<void> {
      if (this.hooked) return;
      this.hooked = true;
      unhooks = [
        await onWebAiUserPrompt((p) => this.push("user", p.text, p.seq)),
        await onWebAiReply((p) => this.upsertAiReply(p.text, p.seq)),
        await onWebAiCode((p) => {
          const kb = (p.bytes / 1024).toFixed(1);
          this.push("status", `✅ 已收到代码（${kb} KB），可在代码区查看/编译`);
        }),
        await onWebAiBrainReply((p) => {
          if (p.ok && p.text) this.push("ai", p.text);
          else if (!p.ok && p.reason) this.push("status", `副脑：${p.reason}`);
        }),
        await onWebAiStatus((p) => {
          this.status = p.message || p.stage;
        }),
      ];
    },
  },
});

/** 卸载事件监听（页面销毁时调用） */
export function unhookChat() {
  unhooks.forEach((fn) => fn());
  unhooks = [];
}
