// 设置配置的导入 / 导出：包含「外观 + 编辑器 + 面板布局」这类纯前端偏好。
// 不触碰 API Key、项目文件、系统环境变量，导入前一律做字段清洗。
// 安全红线：绝不纳入挂机授权、剪贴板侦测等有安全/副作用含义的行为开关。
import {
  ACCENT_PRESETS,
  SCALE_DEFAULT,
  SCALE_MAX,
  SCALE_MIN,
  type AccentKey,
  type ThemeMode,
} from "../stores/theme";
import { normalizeEditorPrefs, type EditorPrefs } from "../stores/editorPrefs";
import { BRAIN_MIN_H, BRAIN_MAX_H, TERMINAL_MIN_H, TERMINAL_MAX_H } from "../stores/layout";

export const SETTINGS_CONFIG_FORMAT = "webtoexe.settings";
/** v2：新增面板布局（显隐 + 两个高度）。v1 文件仍可导入（无 layout 则不改当前布局）。 */
export const SETTINGS_CONFIG_VERSION = 2;

/** 面板布局快照：纯视觉偏好，不含任何业务/安全状态。 */
export interface LayoutSnapshot {
  showCode: boolean;
  showLog: boolean;
  showFiles: boolean;
  showTerminal: boolean;
  showArtifacts: boolean;
  terminalHeight: number;
  brainPanelHeight: number;
}

export interface SettingsSnapshot {
  theme: {
    mode: ThemeMode;
    accent: AccentKey;
    uiScale: number;
  };
  editor: EditorPrefs;
  layout: LayoutSnapshot;
}

/** 解析结果里的布局可能为 null：v1 旧文件没有布局字段时，导入不改动当前布局。 */
export interface ParsedSettings {
  theme: SettingsSnapshot["theme"];
  editor: EditorPrefs;
  layout: LayoutSnapshot | null;
}

export interface SettingsConfigFile {
  format: string;
  version: number;
  exportedAt: string;
  settings: SettingsSnapshot;
}

export type ParseSettingsConfigResult =
  | { ok: true; settings: ParsedSettings }
  | { ok: false; error: string };

/** 生成可下载的配置对象；editor 也会过一遍清洗，导出的文件永远合法 */
export function buildSettingsConfig(settings: SettingsSnapshot): SettingsConfigFile {
  return {
    format: SETTINGS_CONFIG_FORMAT,
    version: SETTINGS_CONFIG_VERSION,
    exportedAt: new Date().toISOString(),
    settings: {
      theme: { ...settings.theme },
      editor: normalizeEditorPrefs(settings.editor),
      layout: normalizeLayout(settings.layout),
    },
  };
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(n)));
}

function boolOf(v: unknown, fallback: boolean): boolean {
  return typeof v === "boolean" ? v : fallback;
}

/**
 * 清洗布局字段：布尔开关非法回默认，两个高度夹回各自上下限。
 * 默认值与 layout store 首启缺省一致（showCode/showLog/showArtifacts 默认开，其余默认关）。
 */
export function normalizeLayout(raw: unknown): LayoutSnapshot {
  const l = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const termH = Number(l.terminalHeight);
  const brainH = Number(l.brainPanelHeight);
  return {
    showCode: boolOf(l.showCode, true),
    showLog: boolOf(l.showLog, true),
    showFiles: boolOf(l.showFiles, false),
    showTerminal: boolOf(l.showTerminal, false),
    showArtifacts: boolOf(l.showArtifacts, true),
    terminalHeight: Number.isFinite(termH)
      ? clamp(termH, TERMINAL_MIN_H, TERMINAL_MAX_H)
      : clamp(360, TERMINAL_MIN_H, TERMINAL_MAX_H),
    brainPanelHeight: Number.isFinite(brainH)
      ? clamp(brainH, BRAIN_MIN_H, BRAIN_MAX_H)
      : clamp(400, BRAIN_MIN_H, BRAIN_MAX_H),
  };
}

/** 解析导入的 JSON 文本：格式不对 / 版本过新时给出可读错误，合法字段逐项夹回范围 */
export function parseSettingsConfig(text: string): ParseSettingsConfigResult {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, error: "不是有效的 JSON 文件" };
  }
  if (!raw || typeof raw !== "object") return { ok: false, error: "配置内容为空" };

  const obj = raw as Record<string, unknown>;
  if (obj.format !== SETTINGS_CONFIG_FORMAT) {
    return { ok: false, error: "不是 WebToExe 设置配置文件" };
  }
  if (Number(obj.version) > SETTINGS_CONFIG_VERSION) {
    return { ok: false, error: "配置版本过新，请先升级应用" };
  }

  const settings = obj.settings;
  if (!settings || typeof settings !== "object") {
    return { ok: false, error: "配置缺少 settings 字段" };
  }
  const s = settings as Record<string, unknown>;
  const t = (s.theme && typeof s.theme === "object" ? s.theme : {}) as Record<string, unknown>;

  const accentRaw = String(t.accent ?? "");
  const accent = ACCENT_PRESETS.some((p) => p.key === accentRaw)
    ? (accentRaw as AccentKey)
    : "cyan";
  const scaleNum = Number(t.uiScale);
  const uiScale = Number.isFinite(scaleNum)
    ? Math.min(SCALE_MAX, Math.max(SCALE_MIN, scaleNum))
    : SCALE_DEFAULT;

  // 布局：v2 文件才有。缺失（v1 旧文件或手改无 layout）→ null，导入方不改动当前布局。
  const hasLayout = s.layout && typeof s.layout === "object";
  return {
    ok: true,
    settings: {
      theme: {
        mode: t.mode === "light" ? "light" : "dark",
        accent,
        uiScale,
      },
      editor: normalizeEditorPrefs(s.editor),
      layout: hasLayout ? normalizeLayout(s.layout) : null,
    },
  };
}
