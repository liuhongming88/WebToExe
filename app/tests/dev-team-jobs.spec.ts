//
// 开发者模式「多智能体团队」岗位通道必须三层贯通，任何一层断了都会退回单 agent：
// 1) 岗位表 DEV_JOBS（前端定义岗位人设 + 模型）
// 2) IPC 参数（generateDevCode 真正把 model/persona 传下去）
// 3) Rust 侧（dev_generate_code / dev_chat_with_tools 收到并覆盖 cfg.model、注入 persona）
//
// 这套链路是「复杂组合任务交给开发者团队协作」的地基：
// 专业模式只做简单直线需求，团队能力集中在开发者模式。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { DEV_JOBS } from "../src/stores/devmode";

const DEVMODE = resolve(__dirname, "../src/stores/devmode.ts");
const INVOKE = resolve(__dirname, "../src/api/modules/misc.ts");
// brain.rs 已按职责拆成 brain.rs + brain/intent.rs + brain/tools.rs，
// 源码契约扫描要把三处拼起来看，否则「搬到子模块」会被误判成「功能被删」。
const BRAIN = ["brain.rs", "brain/intent.rs", "brain/tools.rs"]
  .map((f) => readFileSync(resolve(__dirname, "../src-tauri/src", f), "utf8"))
  .join("\n");
const BRAIN_CMD = resolve(__dirname, "../src-tauri/src/commands/brain.rs");

describe("岗位表", () => {
  it("四个岗位齐全，且都带人设", () => {
    const ids = Object.keys(DEV_JOBS);
    expect(ids.sort()).toEqual(["chat", "coder", "fixer", "reviewer"]);
    for (const k of ids) {
      const job = DEV_JOBS[k as keyof typeof DEV_JOBS];
      expect(job.name.length).toBeGreaterThan(0);
      expect(job.persona.length).toBeGreaterThan(10);
    }
  });

  it("默认模型留空 = 沿用网关 auto（不硬编码模型名，避免网关没这模型直接失败）", () => {
    for (const job of Object.values(DEV_JOBS)) {
      expect(job.model).toBe("");
    }
  });
});

describe("前端透传", () => {
  it("generateDevCode 把 model / persona 一起发给后端", () => {
    const src = readFileSync(INVOKE, "utf8");
    const block = src.match(/generateDevCode:[\s\S]{0,400}?\}\),/);
    expect(block).toBeTruthy();
    expect(block![0]).toContain("model: model ?? null");
    expect(block![0]).toContain("persona: persona ?? null");
  });

  it("写码轮按岗位传参（不再只传 stage）", () => {
    const src = readFileSync(DEVMODE, "utf8");
    // 至少有两处 generateDevCode 调用带上 jobModel(job, this.dispatchModels)
    const calls = [...src.matchAll(/api\.generateDevCode\([\s\S]{0,260}?\)/g)];
    const withJob = calls.filter((c) => c[0].includes("jobModel(job,"));
    expect(withJob.length).toBeGreaterThanOrEqual(2);
    // 首轮 = 编码岗、修复轮 = 修复岗
    expect(src).toContain('stage === "repair" ? DEV_JOBS.fixer : DEV_JOBS.coder');
  });
});

describe("Rust 侧", () => {
  it("generate_dev_code 支持岗位模型覆盖与人设注入", () => {
    const src = BRAIN;
    expect(src).toContain("model: Option<&str>");
    expect(src).toContain("persona: Option<&str>");
    // 参数优先、配置兜底：指定模型时清掉免费池标记，否则会被 is_free_pool 拉回去
    expect(src).toContain("cfg.active_provider_id = String::new()");
    expect(src).toContain("【岗位】");
  });

  it("命令层把参数透传到 brain", () => {
    const src = readFileSync(BRAIN_CMD, "utf8");
    expect(src).toContain("model: Option<String>");
    expect(src).toContain("persona: Option<String>");
    expect(src).toContain("model.as_deref()");
    expect(src).toContain("persona.as_deref()");
  });

  it("工具循环也能按岗位指定模型", () => {
    const src = BRAIN;
    expect(src).toContain("model_override: Option<&str>");
  });
});
