// 对话结束 → 自动提取用户核心偏好（纯规则，零模型调用）
//
// 为什么要自动：平台的 user_prefs.json 落盘机制一直存在，但此前只有「用户显式要求」
// 或工具链显式 rememberPref 才会写。真实使用中用户不会主动说「记住我用深色模式」，
// 于是平台每次都像失忆。这里把「对话里已经明确表达过的稳定偏好」在收尾时抽出来落盘，
// 下次请求由 memory.promptBlock 自动拼到 Prompt 最前面（已有的注入链路，不需另造）。
//
// 刻意保守：宁可漏记，也不把「这一次任务的临时要求」误记成长期偏好。
// 所以分两类判据——
//   ① 界面/主题类（深色、浅色、字号、字体）本身就是偏好语义词，出现即记；
//   ② 技术栈 / 回复语言类，必须带「以后 / 一律 / 统一 / 必须 / 默认 / 始终」等强度词才记。

export interface PrefHit {
  /** 偏好 key（与 memory.promptBlock 的 key: value 展示口径一致） */
  key: string;
  /** 偏好值 */
  value: string;
}

/** 强度词：出现才把「技术栈 / 语言」当长期偏好，否则视为本次任务的临时要求 */
const STRONG_RE = /(以后|今后|一律|统一|必须|全部|全都|默认|每次|始终|永远|都(?:要|用)|一直)/;

/** 主题类偏好（无需强度词：语义本身就是界面风格） */
const THEME_RULES: Array<{ re: RegExp; key: string; value: string }> = [
  { re: /(深色模式|深色主题|暗色模式|暗黑模式|黑色主题|dark ?mode)/i, key: "ui.theme", value: "dark" },
  { re: /(浅色模式|浅色主题|亮色模式|白色主题|light ?mode)/i, key: "ui.theme", value: "light" },
  { re: /(字体(?:放大|大一点|调大)|字大一点|看字费力|字号(?:放大|调大))/, key: "ui.font_scale", value: "large" },
  { re: /(禁止 ?MiSans|不要 MiSans|别用 MiSans)/i, key: "ui.font_family", value: "禁止 MiSans（沿用系统字体）" },
];

/** 技术栈类偏好（必须带强度词） */
const STACK_RULES: Array<{ re: RegExp; key: string; value: string }> = [
  { re: /(C\+\+17|cpp17)/i, key: "stack.cpp", value: "C++17" },
  { re: /(C\+\+20|cpp20)/i, key: "stack.cpp", value: "C++20" },
  { re: /(Vue ?3|vue3)/i, key: "stack.web", value: "Vue 3" },
  { re: /(Tauri(?:\s?2)?)/i, key: "stack.shell", value: "Tauri 2" },
  { re: /(ArkTS|ArkUI)/i, key: "stack.harmony", value: "ArkTS / ArkUI" },
  { re: /(Python ?3|py3)/i, key: "stack.python", value: "Python 3" },
];

/** 回复语言类偏好（必须带强度词） */
const LANG_RULES: Array<{ re: RegExp; key: string; value: string }> = [
  { re: /(用中文|中文回复|说中文|用简体中文)/, key: "reply.lang", value: "zh-CN" },
  { re: /(用英文|英文回复|reply in english)/i, key: "reply.lang", value: "en" },
];

/** 单条偏好值上限（防止把一整段需求塞进偏好库） */
const MAX_VALUE_CHARS = 40;

function push(list: PrefHit[], key: string, value: string): void {
  const v = String(value ?? "").trim();
  if (!v || v.length > MAX_VALUE_CHARS) return;
  if (list.some((p) => p.key === key)) return; // 同一 key 只取首个命中，避免互相覆盖
  list.push({ key, value: v });
}

/**
 * 从一轮对话（用户需求 + 助手最终产出）里抽取长期偏好。
 * 返回空数组表示「本轮没发现稳定偏好」——这是常态，不要为了有产出而放宽判据。
 */
export function extractUserPrefs(user: string, content: string): PrefHit[] {
  const text = `${String(user ?? "")}\n${String(content ?? "")}`;
  if (!text.trim()) return [];
  const out: PrefHit[] = [];
  // ① 界面 / 主题类：出现即记（本身是风格偏好语义词）
  for (const r of THEME_RULES) if (r.re.test(text)) push(out, r.key, r.value);
  // ② 技术栈 / 语言类：必须同时命中强度词，才算「以后都这么干」
  if (STRONG_RE.test(text)) {
    for (const r of STACK_RULES) if (r.re.test(text)) push(out, r.key, r.value);
    for (const r of LANG_RULES) if (r.re.test(text)) push(out, r.key, r.value);
  }
  return out;
}
