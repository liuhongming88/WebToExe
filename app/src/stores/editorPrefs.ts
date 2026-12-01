// 代码编辑器偏好：字号 / 行高 / Tab 宽度 / 自动换行。
// 存 localStorage，设置页可调，CodePreview 的 Monaco 实例实时跟随。
import { defineStore } from "pinia";

export interface EditorPrefs {
  /** 编辑器字号（px） */
  fontSize: number;
  /** 行高倍数：实际行高 = round(fontSize * lineHeightRatio) */
  lineHeightRatio: number;
  /** Tab 宽度（空格数） */
  tabSize: number;
  /** 自动换行：关闭后长行横向滚动 */
  wordWrap: boolean;
}

export const EDITOR_PREFS_KEY = "webtoexe.editorPrefs";

export const EDITOR_FONT_MIN = 11;
export const EDITOR_FONT_MAX = 18;
/** 行高三档：紧凑 / 标准 / 宽松 */
export const EDITOR_LINE_HEIGHT_PRESETS = [1.2, 1.5, 1.8] as const;
/** Tab 宽度三档 */
export const EDITOR_TAB_SIZES = [2, 4, 8] as const;

export const DEFAULT_EDITOR_PREFS: EditorPrefs = {
  fontSize: 12.5,
  lineHeightRatio: 1.5,
  tabSize: 4,
  wordWrap: true,
};

function clampNumber(v: unknown, min: number, max: number, fallback: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** 把任意来源（localStorage / 导入的 JSON）清洗成合法偏好，越界值一律夹回范围 */
export function normalizeEditorPrefs(raw: unknown): EditorPrefs {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const ratio = Number(obj.lineHeightRatio);
  const tabSize = Number(obj.tabSize);
  return {
    fontSize: clampNumber(
      obj.fontSize,
      EDITOR_FONT_MIN,
      EDITOR_FONT_MAX,
      DEFAULT_EDITOR_PREFS.fontSize,
    ),
    lineHeightRatio: (EDITOR_LINE_HEIGHT_PRESETS as readonly number[]).includes(ratio)
      ? ratio
      : DEFAULT_EDITOR_PREFS.lineHeightRatio,
    tabSize: (EDITOR_TAB_SIZES as readonly number[]).includes(tabSize)
      ? tabSize
      : DEFAULT_EDITOR_PREFS.tabSize,
    wordWrap:
      typeof obj.wordWrap === "boolean" ? obj.wordWrap : DEFAULT_EDITOR_PREFS.wordWrap,
  };
}

/** 启动时读本地偏好；损坏或缺失一律回落默认值 */
export function readEditorPrefs(): EditorPrefs {
  try {
    const raw = localStorage.getItem(EDITOR_PREFS_KEY);
    if (!raw) return { ...DEFAULT_EDITOR_PREFS };
    return normalizeEditorPrefs(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_EDITOR_PREFS };
  }
}

export const useEditorPrefsStore = defineStore("editorPrefs", {
  state: (): EditorPrefs => readEditorPrefs(),
  actions: {
    /** 落盘当前四项；本地存储不可用时本次仍生效 */
    persist() {
      try {
        localStorage.setItem(
          EDITOR_PREFS_KEY,
          JSON.stringify({
            fontSize: this.fontSize,
            lineHeightRatio: this.lineHeightRatio,
            tabSize: this.tabSize,
            wordWrap: this.wordWrap,
          }),
        );
      } catch {
        /* 忽略 */
      }
    },
    setFontSize(px: number) {
      this.fontSize = clampNumber(px, EDITOR_FONT_MIN, EDITOR_FONT_MAX, this.fontSize);
      this.persist();
    },
    setLineHeightRatio(ratio: number) {
      this.lineHeightRatio = (EDITOR_LINE_HEIGHT_PRESETS as readonly number[]).includes(ratio)
        ? ratio
        : this.lineHeightRatio;
      this.persist();
    },
    setTabSize(size: number) {
      this.tabSize = (EDITOR_TAB_SIZES as readonly number[]).includes(size)
        ? size
        : this.tabSize;
      this.persist();
    },
    setWordWrap(on: boolean) {
      this.wordWrap = on;
      this.persist();
    },
    /** 导入配置：一次性写入四项并只落盘一次 */
    apply(prefs: EditorPrefs) {
      const next = normalizeEditorPrefs(prefs);
      this.fontSize = next.fontSize;
      this.lineHeightRatio = next.lineHeightRatio;
      this.tabSize = next.tabSize;
      this.wordWrap = next.wordWrap;
      this.persist();
    },
    reset() {
      Object.assign(this, DEFAULT_EDITOR_PREFS);
      this.persist();
    },
  },
});
