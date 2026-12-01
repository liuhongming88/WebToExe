// @vitest-environment jsdom
// 设置配置导入 / 导出：格式校验、越界清洗、版本过新拦截。
import { describe, expect, it } from "vitest";
import {
  SETTINGS_CONFIG_FORMAT,
  SETTINGS_CONFIG_VERSION,
  buildSettingsConfig,
  parseSettingsConfig,
} from "../src/utils/settingsConfig";

const SNAPSHOT = {
  theme: { mode: "light" as const, accent: "green" as const, uiScale: 1.25 },
  editor: { fontSize: 14, lineHeightRatio: 1.8, tabSize: 2, wordWrap: false },
};

describe("settingsConfig：配置导入 / 导出", () => {
  it("build 生成带格式标记的配置对象", () => {
    const cfg = buildSettingsConfig(SNAPSHOT);
    expect(cfg.format).toBe(SETTINGS_CONFIG_FORMAT);
    expect(cfg.version).toBe(SETTINGS_CONFIG_VERSION);
    expect(Number.isNaN(Date.parse(cfg.exportedAt))).toBe(false);
    expect(cfg.settings).toEqual(SNAPSHOT);
  });

  it("导出 → 导入可原样还原", () => {
    const text = JSON.stringify(buildSettingsConfig(SNAPSHOT));
    const res = parseSettingsConfig(text);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.settings).toEqual(SNAPSHOT);
  });

  it("非 JSON / 非本应用配置会被拦下", () => {
    const bad = parseSettingsConfig("{not json");
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toContain("JSON");

    const wrong = parseSettingsConfig(JSON.stringify({ format: "other", settings: {} }));
    expect(wrong.ok).toBe(false);
    if (!wrong.ok) expect(wrong.error).toContain("WebToExe");
  });

  it("版本过新时拒绝导入", () => {
    const res = parseSettingsConfig(
      JSON.stringify({
        format: SETTINGS_CONFIG_FORMAT,
        version: SETTINGS_CONFIG_VERSION + 1,
        settings: SNAPSHOT,
      }),
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("版本过新");
  });

  it("缺失 settings 字段时拒绝导入", () => {
    const res = parseSettingsConfig(
      JSON.stringify({ format: SETTINGS_CONFIG_FORMAT, version: 1 }),
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("settings");
  });

  it("非法字段被清洗：未知主题色回默认、缩放夹回范围、编辑器越界夹取", () => {
    const res = parseSettingsConfig(
      JSON.stringify({
        format: SETTINGS_CONFIG_FORMAT,
        version: 1,
        settings: {
          theme: { mode: "neon", accent: "unknown", uiScale: 9 },
          editor: { fontSize: 99, lineHeightRatio: 9, tabSize: 7, wordWrap: "yes" },
        },
      }),
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.settings.theme.mode).toBe("dark");
      expect(res.settings.theme.accent).toBe("azure");
      expect(res.settings.theme.uiScale).toBe(1.25);
      expect(res.settings.editor.fontSize).toBe(18);
      expect(res.settings.editor.lineHeightRatio).toBe(1.5);
      expect(res.settings.editor.tabSize).toBe(4);
      expect(res.settings.editor.wordWrap).toBe(true);
    }
  });
});
