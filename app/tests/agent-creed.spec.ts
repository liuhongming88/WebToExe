// 心智架构注入 · 回归测试
//
// 覆盖三层可纯函数验证的注入：
//   ① 架构师铁律（System Prompt 最前端）
//   ② 同类失败判据（连续 2 次同类型 → 触发 replan）
//   ③ 对话结束偏好自动提取（落盘 user_prefs.json 前的那一步）
//
// 不覆盖的部分（需真机联调）：replan 在 toolLoop 里的触发时机、强模型池实际分派结果。

import { describe, expect, it } from "vitest";
import {
  ARCHITECT_CREED,
  ARCHITECT_CREED_LITE,
  creedBlock,
  ensureCreed,
} from "../src/utils/architectCreed";
import { extractUserPrefs } from "../src/utils/prefExtract";
import { classifyErrorKind } from "../src/stores/planEvolution";

describe("架构师铁律 · 注入块", () => {
  it("完整版包含四条硬约束（先勘察 / 诚实失败 / 失败反思 / 最小改动）", () => {
    expect(ARCHITECT_CREED).toContain("绝不写未经思考的代码");
    expect(ARCHITECT_CREED).toContain("先分析现场");
    expect(ARCHITECT_CREED).toContain("禁止伪造 done");
    expect(ARCHITECT_CREED).toContain("连续 2 次失败");
    expect(ARCHITECT_CREED).toContain("最高优先级");
  });

  it("瘦身版显著更短，但三条核心仍在", () => {
    expect(ARCHITECT_CREED_LITE.length).toBeLessThan(ARCHITECT_CREED.length);
    expect(ARCHITECT_CREED_LITE).toContain("先勘察现场");
    expect(ARCHITECT_CREED_LITE).toContain("禁止伪造完成");
    expect(ARCHITECT_CREED_LITE).toContain("连续 2 次失败");
  });

  it("creedBlock 按 lite 切换，且永不为空（空串会让注入点静默失效）", () => {
    expect(creedBlock(false)).toBe(ARCHITECT_CREED);
    expect(creedBlock(true)).toBe(ARCHITECT_CREED_LITE);
    expect(creedBlock(false).trim().length).toBeGreaterThan(0);
    expect(creedBlock(true).trim().length).toBeGreaterThan(0);
  });

  it("ensureCreed 幂等：多入口叠加不会串成两份，且永远排在最前", () => {
    const once = ensureCreed("【角色 · 编码工程师】你是编码工程师");
    expect(once.startsWith(ARCHITECT_CREED)).toBe(true);
    expect(once).toContain("【角色 · 编码工程师】");
    // 第二次、第三次再包一层，长度与内容都不再增长
    expect(ensureCreed(once)).toBe(once);
    expect(ensureCreed(once).length).toBe(once.length);
    // lite 版同样幂等，且已被完整版注入过的不会被降级替换
    expect(ensureCreed(ensureCreed("X", true), true)).toBe(ensureCreed("X", true));
  });

  it("ensureCreed 处理空 system：只有铁律，不留空块", () => {
    expect(ensureCreed("")).toBe(ARCHITECT_CREED);
    expect(ensureCreed("   ")).toBe(ARCHITECT_CREED);
  });
});

describe("同类失败判据 classifyErrorKind", () => {
  it("五类根因能区分（路径 / 依赖 / 权限 / 语法 / 参数）", () => {
    expect(classifyErrorKind("ENOENT: no such file or directory, open 'E:\\a.cpp'")).toBe("path");
    expect(classifyErrorKind("cannot find module 'lodash'")).toBe("deps");
    expect(classifyErrorKind("EACCES: permission denied")).toBe("permission");
    expect(classifyErrorKind("error C2143: syntax error: missing ';'")).toBe("syntax");
    expect(classifyErrorKind("invalid argument: bad_args")).toBe("param");
  });

  it("超时单独归类，空文本判 unknown（unknown 不计同类型，避免误 replan）", () => {
    expect(classifyErrorKind("request timed out after 30s")).toBe("timeout");
    expect(classifyErrorKind("")).toBe("unknown");
    expect(classifyErrorKind("   ")).toBe("unknown");
  });

  it("换工具但同根因仍归同一类（write_file 的 ENOENT 与 apply_patch 的 路径不存在 都算 path）", () => {
    const a = classifyErrorKind("ENOENT: no such file or directory");
    const b = classifyErrorKind("apply_patch 失败：目标路径不存在");
    expect(a).toBe(b);
    expect(a).toBe("path");
  });
});

describe("对话结束偏好自动提取", () => {
  it("界面风格类出现即记（深色 / 浅色 / 字号 / 字体底线）", () => {
    expect(extractUserPrefs("界面用深色模式", "")).toEqual([{ key: "ui.theme", value: "dark" }]);
    expect(extractUserPrefs("给我浅色主题", "")).toEqual([{ key: "ui.theme", value: "light" }]);
    expect(extractUserPrefs("年纪大看字费力，字号调大", "")).toEqual([
      { key: "ui.font_scale", value: "large" },
    ]);
    expect(
      extractUserPrefs("不要 MiSans，界面沿用系统字体", "").map((p) => p.key),
    ).toEqual(["ui.font_family"]);
  });

  it("技术栈没有强度词就不记（这条是本次任务要求，不是长期偏好）", () => {
    expect(extractUserPrefs("帮我用 C++17 写个计算器", "")).toEqual([]);
  });

  it("技术栈带强度词才记（以后 / 一律 / 统一 / 默认）", () => {
    expect(extractUserPrefs("以后一律用 C++17 编译", "")).toEqual([
      { key: "stack.cpp", value: "C++17" },
    ]);
    expect(extractUserPrefs("默认用 Vue3 做前端", "")).toEqual([{ key: "stack.web", value: "Vue 3" }]);
    expect(extractUserPrefs("统一用 Tauri 2 打包", "")).toEqual([
      { key: "stack.shell", value: "Tauri 2" },
    ]);
  });

  it("回复语言同样需要强度词，且同 key 只取首个命中（不互相覆盖）", () => {
    expect(extractUserPrefs("用中文回复我", "")).toEqual([]);
    expect(extractUserPrefs("以后用中文回复", "")).toEqual([{ key: "reply.lang", value: "zh-CN" }]);
    const hits = extractUserPrefs("以后用中文回复，一律用 C++17", "");
    expect(hits.map((p) => p.key)).toEqual(["stack.cpp", "reply.lang"]);
  });

  it("空对话返回空数组，不制造垃圾偏好", () => {
    expect(extractUserPrefs("", "")).toEqual([]);
    expect(extractUserPrefs("   ", "  ")).toEqual([]);
  });
});
