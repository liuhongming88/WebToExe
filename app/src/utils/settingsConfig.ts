// 设置配置的导入 / 导出：只包含「外观 + 编辑器」这类纯前端偏好。
// 不触碰 API Key、项目文件、系统环境变量，导入前一律做字段清洗。
import {
  ACCENT_PRESETS,
  SCALE_DEFAULT,
  SCALE_MAX,
  SCALE_MIN,
  type AccentKey,
  type ThemeMode,
} from "../stores/theme";
import { normalizeEditorPrefs, type EditorPrefs } from "../stores/editorPrefs";

export const SETTINGS_CONFIG_FORMAT = "webtoexe.settings";
export const SETTINGS_CONFIG_VERSION = 1;

export interface SettingsSnapshot {
  theme: {
    mode: ThemeMode;
    accent: AccentKey;
    uiScale: number;
  };
  editor: EditorPrefs;
}

export interface SettingsConfigFile {
  format: string;
  version: number;
  exportedAt: string;
  settings: SettingsSnapshot;
}

export type ParseSettingsConfigResult =
  | { ok: true; settings: SettingsSnapshot }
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
    },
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
    : "azure";
  const scaleNum = Number(t.uiScale);
  const uiScale = Number.isFinite(scaleNum)
    ? Math.min(SCALE_MAX, Math.max(SCALE_MIN, scaleNum))
    : SCALE_DEFAULT;

  return {
    ok: true,
    settings: {
      theme: {
        mode: t.mode === "light" ? "light" : "dark",
        accent,
        uiScale,
      },
      editor: normalizeEditorPrefs(s.editor),
    },
  };
}
