// @vitest-environment jsdom
// 平台主题「真源」测试：儿童/开发者模式的强制深浅只改显示，不改用户偏好；
// 退出时按 userMode 恢复，绝不依赖内存快照（历史上多次进出模式会把平台恢复成错误的浅色）。
import { beforeEach, describe, expect, it } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { useThemeStore } from "../src/stores/theme";

const KEY = "webtoexe.theme";

describe("theme store：用户真源与强制恢复", () => {
  beforeEach(() => {
    localStorage.clear();
    setActivePinia(createPinia());
  });

  it("用户手动切主题 → 写 localStorage 并同步 userMode", () => {
    const theme = useThemeStore();
    theme.setMode("light");
    expect(theme.mode).toBe("light");
    expect(theme.userMode).toBe("light");
    expect(localStorage.getItem(KEY)).toBe("light");
  });

  it("模式强制深浅（persist=false）不动 userMode、不写 localStorage", () => {
    const theme = useThemeStore();
    theme.setMode("light"); // 用户偏好浅色
    theme.setMode("dark", false); // 开发者模式强制深色
    expect(theme.mode).toBe("dark");
    expect(theme.userMode).toBe("light");
    expect(localStorage.getItem(KEY)).toBe("light");
  });

  it("退出强制后 restoreUser() 回到用户偏好，连续进出也不会漂", () => {
    const theme = useThemeStore();
    theme.setMode("light");
    for (let i = 0; i < 5; i++) {
      theme.setMode("dark", false); // 进开发者模式
      theme.restoreUser(); // 退出
      theme.setMode("light", false); // 进儿童模式（也是浅色）
      theme.restoreUser();
    }
    expect(theme.mode).toBe("light");
    expect(theme.userMode).toBe("light");
  });

  it("深色偏好 + 两次不同模式叠加 → 退出后仍是深色", () => {
    const theme = useThemeStore();
    theme.setMode("light");
    theme.setMode("dark"); // 用户手动选深色 → 落盘
    theme.setMode("light", false); // 儿童模式
    theme.setMode("dark", false); // 开发者模式叠上来
    theme.restoreUser();
    expect(theme.mode).toBe("dark");
    expect(localStorage.getItem(KEY)).toBe("dark");
  });
});
