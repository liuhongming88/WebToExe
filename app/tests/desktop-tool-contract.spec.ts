// V8.6 GUI 接入闭环：提示词引用的工具必须真实存在，且补齐看图 / 等窗口。
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { getTool, riskOfTool, toolSchemasForModel } from "../src/stores/toolRegistry";
import { DESKTOP_OPERATE_TOOLS, desktopInitialDisclosed } from "../src/stores/devmodePure";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");

describe("GUI 眼手工具注册", () => {
  it("desktop_look / wait_for_window 已注册、可用、on-demand、低风险", () => {
    setActivePinia(createPinia());
    for (const name of ["desktop_look", "wait_for_window"]) {
      const t = getTool(name);
      expect(t, `${name} 应存在`).toBeTruthy();
      expect(t?.available).toBe(true);
      expect(t?.tier).toBe("on-demand");
      expect(riskOfTool(name)).toBe("low");
    }
  });

  it("wait_for_window 必填 title；desktop_look 支持 question / imagePath", () => {
    setActivePinia(createPinia());
    const wait = getTool("wait_for_window")!;
    expect(wait.args.title?.required).toBe(true);
    expect(wait.args.timeoutMs?.type).toBe("number");
    const look = getTool("desktop_look")!;
    expect(look.args.question).toBeDefined();
    expect(look.args.imagePath).toBeDefined();
  });

  it("模型工具 schema 能拿到两个新工具", () => {
    setActivePinia(createPinia());
    const names = toolSchemasForModel().map((s) => s.function.name);
    expect(names).toContain("desktop_look");
    expect(names).toContain("wait_for_window");
  });
});

describe("桌面闭环工具下发完整性（防「提示词点名但模型看不到 schema」）", () => {
  it("白名单里的工具全部真实注册（写错名字会被 allowedTools 静默过滤）", () => {
    setActivePinia(createPinia());
    for (const name of DESKTOP_OPERATE_TOOLS) {
      expect(getTool(name), `${name} 应已注册`).toBeTruthy();
    }
  });

  it("软件搜索 / 等窗口 / 看图必须开局下发，不能只给 on-demand 摘要", () => {
    const disclosed = desktopInitialDisclosed();
    for (const n of ["software_list", "software_find", "wait_for_window", "desktop_look", "list_user_dir"]) {
      expect(disclosed, `${n} 必须开局下发`).toContain(n);
    }
    // 下发集合必须覆盖白名单全集，别再有漏网之鱼
    for (const n of DESKTOP_OPERATE_TOOLS) {
      expect(disclosed, `${n} 必须开局下发`).toContain(n);
    }
  });
});

describe("GUI 提示词与工具池一致性（防「写了不存在的工具」）", () => {
  const ghosts = ["wte_shot", "simulate_click", "simulate_type", "simulate_key"];

  it("agent.ts 的 GUI 插件铁律不再引用不存在的工具", () => {
    const src = read("../src/stores/agent.ts") + read("../src/stores/agentPrompts.ts");
    for (const g of ghosts) {
      expect(src.includes(g), `agent.ts 不应再出现 ${g}`).toBe(false);
    }
    expect(src).toContain("desktop_snapshot");
    expect(src).toContain("desktop_look");
    expect(src).toContain("desktop_input");
  });

  it("内置插件（GUI）systemPrompt 不再引用不存在的工具", () => {
    const dir = new URL("../src-tauri/plugins/", import.meta.url);
    for (const name of readdirSync(dir)) {
      const file = new URL(`${name}/index.mjs`, dir);
      if (!existsSync(file)) continue;
      const src = readFileSync(file, "utf8");
      for (const g of [...ghosts, "capture_screen", "open_url"]) {
        expect(src.includes(g), `${name}/index.mjs 不应再出现 ${g}`).toBe(false);
      }
    }
  });

  it("GUI/CLI 插件提示词用 invoke_plugin 调方法，不把 checkOutput 当工具名", () => {
    const agent = read("../src/stores/agent.ts") + read("../src/stores/agentPrompts.ts");
    expect(agent).not.toContain("必须调用 checkOutput");
    expect(agent).toContain("invoke_plugin");
    expect(agent).toContain("checkOutput");

    const rust = read("../src-tauri/src/commands/plugins.rs").split("#[cfg(test)]")[0];
    expect(rust).not.toContain("通过 call_plugin_method 调用");
    expect(rust).not.toContain("调用 checkOutput 或");
    expect(rust).toContain("invoke_plugin");
    expect(rust).toContain("checkOutput");
  });

  it("exe 转插件的 GUI systemPrompt 不再引用不存在的工具", () => {
    // 只看生产代码（测试断言里会故意提到幽灵工具名做防回归）
    const src = read("../src-tauri/src/commands/plugins.rs").split("#[cfg(test)]")[0];
    for (const g of ghosts) {
      expect(src.includes(g), `plugins.rs 不应再出现 ${g}`).toBe(false);
    }
    expect(src).toContain("wait_for_window");
    expect(src).toContain("desktop_look");
  });
});
