// @vitest-environment jsdom
// 编辑器偏好：默认值 / 越界夹取 / 持久化 / 导入应用 / 恢复默认。
import { beforeEach, describe, expect, it } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import {
  DEFAULT_EDITOR_PREFS,
  EDITOR_PREFS_KEY,
  normalizeEditorPrefs,
  readEditorPrefs,
  useEditorPrefsStore,
} from "../src/stores/editorPrefs";

describe("editorPrefs store：字号 / 行高 / Tab / 自动换行", () => {
  beforeEach(() => {
    localStorage.clear();
    setActivePinia(createPinia());
  });

  it("无本地存储时使用默认值", () => {
    const prefs = useEditorPrefsStore();
    expect({ ...prefs.$state }).toEqual(DEFAULT_EDITOR_PREFS);
  });

  it("设置字号并落盘，越界值夹回范围", () => {
    const prefs = useEditorPrefsStore();
    prefs.setFontSize(14);
    expect(prefs.fontSize).toBe(14);
    expect(JSON.parse(localStorage.getItem(EDITOR_PREFS_KEY) || "{}").fontSize).toBe(14);

    prefs.setFontSize(99);
    expect(prefs.fontSize).toBe(18);
    prefs.setFontSize(1);
    expect(prefs.fontSize).toBe(11);
  });

  it("行高与 Tab 只接受预设档位，非法值不生效", () => {
    const prefs = useEditorPrefsStore();
    prefs.setLineHeightRatio(1.8);
    expect(prefs.lineHeightRatio).toBe(1.8);
    prefs.setLineHeightRatio(1.33);
    expect(prefs.lineHeightRatio).toBe(1.8);

    prefs.setTabSize(2);
    expect(prefs.tabSize).toBe(2);
    prefs.setTabSize(3);
    expect(prefs.tabSize).toBe(2);
  });

  it("apply 会清洗导入值并一次性写入", () => {
    const prefs = useEditorPrefsStore();
    prefs.apply({ fontSize: 999, lineHeightRatio: 1.2, tabSize: 8, wordWrap: false });
    expect(prefs.fontSize).toBe(18);
    expect(prefs.lineHeightRatio).toBe(1.2);
    expect(prefs.tabSize).toBe(8);
    expect(prefs.wordWrap).toBe(false);
    expect(JSON.parse(localStorage.getItem(EDITOR_PREFS_KEY) || "{}")).toMatchObject({
      fontSize: 18,
      lineHeightRatio: 1.2,
      tabSize: 8,
      wordWrap: false,
    });
  });

  it("reset 恢复默认并清掉自定义值", () => {
    const prefs = useEditorPrefsStore();
    prefs.setFontSize(16);
    prefs.setWordWrap(false);
    prefs.reset();
    expect({ ...prefs.$state }).toEqual(DEFAULT_EDITOR_PREFS);
  });

  it("readEditorPrefs 能读回已存偏好，损坏 JSON 回落默认", () => {
    localStorage.setItem(
      EDITOR_PREFS_KEY,
      JSON.stringify({ fontSize: 15, lineHeightRatio: 1.8, tabSize: 2, wordWrap: false }),
    );
    expect(readEditorPrefs()).toEqual({
      fontSize: 15,
      lineHeightRatio: 1.8,
      tabSize: 2,
      wordWrap: false,
    });

    localStorage.setItem(EDITOR_PREFS_KEY, "{bad json");
    expect(readEditorPrefs()).toEqual(DEFAULT_EDITOR_PREFS);
  });

  it("normalizeEditorPrefs 对非对象输入回落到默认值", () => {
    expect(normalizeEditorPrefs(null)).toEqual(DEFAULT_EDITOR_PREFS);
    expect(normalizeEditorPrefs("x")).toEqual(DEFAULT_EDITOR_PREFS);
  });
});
