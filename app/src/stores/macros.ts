// 自定义快捷键（「自定义宏」）：
// 用户把一句常用指令（如「写个贪吃蛇」）绑成快捷指令，
// 点击后直接把预设 Prompt 走与语音相同的链路发送给网页 AI。
// 配置持久化在 localStorage，不涉及任何后端调用。
import { defineStore } from "pinia";
import { useOrchestratorStore } from "./orchestrator";
import { useToastStore } from "./toast";

export interface MacroShortcut {
  id: string;
  /** 指令名称，要求至少 4 个字（太短无法表达功能） */
  label: string;
  /** 点击后直接发送给网页 AI 的预设指令 */
  prompt: string;
}

const LS_KEY = "webtoexe.macros";
/** 按钮名称最短字数 */
export const MACRO_LABEL_MIN = 4;

function readStored(): MacroShortcut[] {
  try {
    const raw = JSON.parse(localStorage.getItem(LS_KEY) || "[]") as unknown;
    if (!Array.isArray(raw)) return [];
    return raw
      .filter(
        (x): x is MacroShortcut =>
          Boolean(x) &&
          typeof (x as MacroShortcut).label === "string" &&
          typeof (x as MacroShortcut).prompt === "string",
      )
      .map((x, i) => ({
        id: String(x.id ?? `macro-${i}`),
        label: x.label.trim(),
        prompt: x.prompt,
      }));
  } catch {
    return [];
  }
}

export const useMacrosStore = defineStore("macros", {
  state: () => ({
    items: readStored() as MacroShortcut[],
  }),
  actions: {
    persist() {
      try {
        localStorage.setItem(LS_KEY, JSON.stringify(this.items));
      } catch {
        // 本地存储不可用：本次会话仍生效，只是不记忆
      }
    },
    /** 新增快捷键；校验失败返回错误文案，成功返回 null */
    add(label: string, prompt: string): string | null {
      const name = label.trim();
      const body = prompt.trim();
      if (name.length < MACRO_LABEL_MIN) {
        return `按钮名称至少要 ${MACRO_LABEL_MIN} 个字`;
      }
      if (!body) return "请填写预设 Prompt";
      this.items.push({ id: `macro-${Date.now()}`, label: name, prompt: body });
      this.persist();
      return null;
    },
    remove(id: string) {
      this.items = this.items.filter((m) => m.id !== id);
      this.persist();
    },
    /** 点击快捷指令：直接发送预设 Prompt（与语音输入同一条发送链路） */
    async apply(m: MacroShortcut): Promise<boolean> {
      const orchestrator = useOrchestratorStore();
      const toast = useToastStore();
      const ok = await orchestrator.dispatch(m.prompt);
      toast.push(ok ? `已发送预设指令：${m.label}` : `预设指令发送失败：${m.label}`);
      return ok;
    },
  },
});
