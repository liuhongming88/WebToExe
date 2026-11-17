// @Evo · 自省逻辑：静默调用免费模型池分析近期对话 + 操作日志，提炼用户偏好落盘。
//
// 触发条件（任一满足即自省）：
//   1. 会话内累计 5 轮用户输入（对话轮次阈值）
//   2. 一次构建成功（buildDone）
//
// 节流：同一会话 10 分钟内最多自省一次（防止频繁触发吃 Token）。
// 失败降级：免费模型池不通 / 超时 / 返回非 JSON → 静默跳过，不影响主流程。
// 落盘：走 useMemoryStore.rememberPref（与用户手动设置的偏好同库，同去重）。
//
// 设计原则（v8.2 封版线）：
//   - 只提炼，不编造：没把握时返回空列表比瞎加好
//   - 约束 key 空间：只允许 stack / lang / ui / tool / path / workflow / style 等稳定偏好
//   - 单次最多写 3 条：宁可少写也不滥用 Token
//   - 完全异步：不阻塞 UI、不阻塞 agent 循环

import { api, errMsg } from "../api/invoke";
import { useChatStore } from "./chat";
import { useLogStore } from "./log";
import { useMemoryStore } from "./memory";

/** 每累计 5 轮用户输入触发一次自省 */
const TRIGGER_ROUNDS = 5;
/** 两次自省最小间隔（ms）：10 分钟，防止短时间内反复调用免费池 */
const COOLDOWN_MS = 10 * 60 * 1000;
/** 单次自省最多落盘的偏好条数（避免滥用） */
const MAX_PREFS_PER_RUN = 3;
/** 自省用的对话窗口：取最近 N 轮 user/ai 气泡对 */
const CHAT_WINDOW = 10;
/** 自省用的日志窗口：取最近 N 条关键操作日志 */
const LOG_WINDOW = 50;

/** 允许的偏好 key 前缀（白名单；不在白名单的一律拒收，防止模型乱造 key） */
const ALLOWED_KEY_PREFIX = [
  "stack.", // stack.python = "Python 优先"
  "lang.", // lang.prefer = "C++ > Python"
  "ui.", // ui.theme = "dark"
  "tool.", // tool.packager = "pyinstaller"
  "path.", // path.default = "D:/code"
  "workflow.", // workflow.build = "先 CMake 后 make"
  "style.", // style.code = "中文注释"
  "project.", // project.arch = "单文件 H5"
  "evo.", // 系统自进化元信息（如 evo.lastUserSummary）
];

/** 自省输出的单条偏好 */
interface EvoPrefCandidate {
  key: string;
  value: string;
  /** 模型给出的置信度（0-1），< 0.6 直接丢 */
  confidence: number;
  /** 推理依据（展示用，落盘时不入 user_prefs.json） */
  reason?: string;
}

/** 模型返回原始 JSON 的宽容解析结果 */
interface RawEvoOut {
  prefs?: Array<{ key?: unknown; value?: unknown; confidence?: unknown; reason?: unknown }>;
}

// ============================================================
// 内部状态（模块级，不进 Pinia store——自省是后台隐式行为，
// 用户不需要实时感知到每次轮次计数变化，只读最终结果）
// ============================================================

let userTurnCount = 0; // 会话内用户输入轮次
let lastIntrospectAt = 0; // 上次自省完成时间戳（ms）
let introspectBusy = false; // 防重入（用户连续输入 + 构建同时触发）

// ============================================================
// 触发入口（供 chat.ts / build.ts 调用）
// ============================================================

/** chat.ts 在 push("user", ...) 里调——每累计 TRIGGER_ROUNDS 轮触发一次自省 */
export function onEvoUserTurn() {
  userTurnCount += 1;
  if (userTurnCount % TRIGGER_ROUNDS !== 0) return;
  void triggerIntrospect("对话轮次阈值触发");
}

/** build.ts 在构建成功后调——构建结束触发自省 */
export function onEvoBuildDone() {
  void triggerIntrospect("构建成功触发");
}

/** 手动触发（SettingsView 里的「立即自省」按钮）——返回写入条数 */
export async function triggerEvoNow(): Promise<number> {
  return triggerIntrospect("用户手动触发");
}

// ============================================================
// 核心：自省主流程
// ============================================================

async function triggerIntrospect(cause: string): Promise<number> {
  const now = Date.now();
  if (introspectBusy) return 0;
  if (now - lastIntrospectAt < COOLDOWN_MS) {
    // 仍在冷却：静默跳过（不打日志，避免刷屏）
    return 0;
  }
  introspectBusy = true;
  try {
    const written = await doIntrospect(cause);
    lastIntrospectAt = Date.now();
    return written;
  } catch (e) {
    // 自省失败：完全吞掉，不污染主流程
    // 注意：Tauri 抛的可能不是 Error 实例（常见是 {code, message} 对象），
    // 直接 String(e) 会打出 "[object Object]"，所以统一走 errMsg 归一化。
    const msg = errMsg(e);
    useLogStore().push("MEMORY", `🧠 @Evo 自省跳过：${msg}`, "info");
    return 0;
  } finally {
    introspectBusy = false;
  }
}

async function doIntrospect(cause: string): Promise<number> {
  const chat = useChatStore();
  const log = useLogStore();
  const memory = useMemoryStore();

  // ---- 1. 采集上下文 ----
  const chatWindow = chat.bubbles.slice(-CHAT_WINDOW).map((b) => ({
    role: b.role,
    text: b.text.slice(0, 300), // 截断单条气泡，省 Token
  }));
  const logWindow = log.entries
    .filter((e) => ["USER", "AGENT", "BUILD", "BRAIN", "SYS"].includes(e.tag))
    .slice(-LOG_WINDOW)
    .map((e) => `[${e.tag}] ${e.text.slice(0, 120)}`);

  if (chatWindow.length === 0 && logWindow.length === 0) {
    return 0; // 没有任何上下文，无法自省
  }

  // ---- 2. 拼 Prompt（走免费模型池 chatWithTools） ----
  const systemPrompt = [
    "你是 AI 助手的自进化引擎 @Evo。你观察了用户最近的对话和操作日志，",
    "请从中提炼出 1-3 条稳定的用户偏好（key=value 格式）。",
    "",
    "【约束】",
    "1. 只提炼稳定偏好，不要提炼单次任务的临时选择。",
    "   例：连续 3 次用 C++ 才是 lang.prefer=C++，一次用 Python 不是偏好。",
    "2. key 必须以以下前缀之一开头：",
    "   stack. / lang. / ui. / tool. / path. / workflow. / style. / project.",
    "3. value 用短词或短句，不超过 40 字。",
    "4. 没有把握时返回空数组，绝对不要编造。",
    "5. 已有相同 key 的偏好不要重复输出。",
    "",
    "【已有偏好（供对照，不要重复）】",
    ...memory.prefs
      .filter((p) => ALLOWED_KEY_PREFIX.some((pf) => p.key.startsWith(pf)) && !p.key.startsWith("proj."))
      .map((p) => `- ${p.key} = ${p.value}`)
      .slice(0, 30),
  ].join("\n");

  const userPrompt = [
    `【触发原因】${cause}`,
    "",
    "【近期对话气泡】（最近 10 轮，按时间顺序）",
    ...chatWindow.map((b) => `${b.role === "user" ? "👤 用户" : "🤖 AI"}: ${b.text}`),
    "",
    "【近期操作日志】（最近 50 条关键事件）",
    ...logWindow,
    "",
    "请严格按以下 JSON 格式输出（只输出 JSON，不要其它文字）：",
    '{"prefs": [{"key": "lang.prefer", "value": "C++", "confidence": 0.85}]}',
  ].join("\n");

  // ---- 3. 调用免费模型池 ----
  const resp = await api.chatWithTools(
    [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ],
    [], // 无工具调用，纯文本生成
    1024, // 最多输出 1K Token，省成本
  );
  if (!resp.ok) {
    throw new Error(`免费模型池不可用：${resp.note ?? resp.content.slice(0, 80)}`);
  }

  // ---- 4. 宽容解析 JSON ----
  const candidates = parseEvoJson(resp.content);
  if (candidates.length === 0) {
    return 0; // 模型没提炼出任何有效偏好 → 静默跳过（正常情况）
  }

  // ---- 5. 过滤 + 校验 ----
  const nowKeyed = new Set(memory.prefs.map((p) => p.key));
  const accepted: EvoPrefCandidate[] = [];
  for (const c of candidates) {
    // 白名单 key 前缀
    if (!ALLOWED_KEY_PREFIX.some((pf) => c.key.startsWith(pf))) continue;
    // 置信度阈值
    if (c.confidence < 0.6) continue;
    // 与已有偏好去重
    if (nowKeyed.has(c.key)) continue;
    // 与本轮已接受的去重
    if (accepted.some((a) => a.key === c.key)) continue;
    // value 长度兜底
    if (!c.value.trim() || c.value.length > 80) continue;
    // 落盘
    accepted.push(c);
    if (accepted.length >= MAX_PREFS_PER_RUN) break;
  }

  if (accepted.length === 0) {
    return 0;
  }

  // ---- 6. 落盘 ----
  let written = 0;
  for (const c of accepted) {
    await memory.rememberPref(c.key, c.value);
    written += 1;
  }

  // ---- 7. 打 MEMORY 日志（给用户可见的反馈） ----
  const preview = accepted.map((c) => `${c.key}=${c.value}`).join(", ");
  useLogStore().push(
    "MEMORY",
    `🧠 @Evo 自省完毕（${cause}）：AI 学会了 ${written} 条新偏好 → ${preview}`,
    "ok",
  );

  return written;
}

// ============================================================
// JSON 解析（模型输出不保证严格 JSON：宽容抓 prefs 数组）
// ============================================================

function parseEvoJson(raw: string): EvoPrefCandidate[] {
  const text = (raw ?? "").trim();
  if (!text) return [];

  // 1) 直接 try 全量 JSON
  let obj: RawEvoOut | null = null;
  try {
    obj = JSON.parse(text) as RawEvoOut;
  } catch {
    // 2) 抓第一个 { ... } 块再 try
    const m = text.match(/\{[\s\S]*\}/);
    if (m) {
      try {
        obj = JSON.parse(m[0]) as RawEvoOut;
      } catch {
        obj = null;
      }
    }
  }
  if (!obj || !Array.isArray(obj.prefs)) return [];

  const out: EvoPrefCandidate[] = [];
  for (const item of obj.prefs) {
    const key = String(item?.key ?? "").trim();
    const value = String(item?.value ?? "").trim();
    const confRaw = Number(item?.confidence ?? 0);
    const confidence = Number.isFinite(confRaw) ? Math.min(1, Math.max(0, confRaw)) : 0;
    const reason = item?.reason ? String(item.reason).trim() : undefined;
    if (!key || !value) continue;
    out.push({ key, value, confidence, reason });
  }
  return out;
}

// ============================================================
// 只读工具（供 UI 展示用）
// ============================================================

/** 当前距上次自省还有多久（ms），-1 表示可立即触发 */
export function evoCooldownRemaining(): number {
  const remain = COOLDOWN_MS - (Date.now() - lastIntrospectAt);
  return remain > 0 ? remain : -1;
}

/** 会话内已累计的用户输入轮次（对 TRIGGER_ROUNDS 取模） */
export function evoUserTurnProgress(): { current: number; target: number } {
  return { current: userTurnCount % TRIGGER_ROUNDS, target: TRIGGER_ROUNDS };
}
