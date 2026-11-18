//
// 站点限流识别的两道闸门必须一致：
// 1) 注入网页的 web_ai_bridge.js（第一现场，命中即上报 engine-limited）
// 2) 前端 utils/engineLimit.ts（兜底二次判定）
// 短语表一旦漂移，就会出现「网页说额度用完了、平台还在按 45 秒空等」的老问题。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { LIMIT_SIGNS, CAPTCHA_SIGNS, detectLimitBlock, detectCaptcha } from "../src/utils/engineLimit";

const BRIDGE = resolve(__dirname, "../src-tauri/scripts/web_ai_bridge.js");

/** 从桥接 JS 里抽出 LIMIT_SIGNS = [ ... ] 中的字符串字面量 */
function bridgeSigns(): string[] {
  const src = readFileSync(BRIDGE, "utf8");
  const block = src.match(/var LIMIT_SIGNS = \[([\s\S]*?)\];/);
  if (!block) return [];
  return [...block[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
}

/** 同理抽 CAPTCHA_SIGNS */
function bridgeCaptchaSigns(): string[] {
  const src = readFileSync(BRIDGE, "utf8");
  const block = src.match(/var CAPTCHA_SIGNS = \[([\s\S]*?)\];/);
  if (!block) return [];
  return [...block[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
}

describe("detectLimitBlock", () => {
  it("命中 DeepSeek 的额度上限文案", () => {
    const text = "你好，请等会儿再来吧\n服务器繁忙，使用额度已达上限，将于 2026年11月19日 01:00 恢复";
    expect(detectLimitBlock(text)).toBeTruthy();
  });

  it("命中通义/豆包的请求过于频繁", () => {
    expect(detectLimitBlock("当前请求过于频繁，请稍后再试")).toBe("请稍后再试");
  });

  it("英文站点 rate limit / quota exceeded 也认", () => {
    expect(detectLimitBlock("Rate Limit exceeded, try later")).toBe("rate limit");
    expect(detectLimitBlock("Quota Exceeded")).toBe("quota exceeded");
  });

  it("正常代码回复不误判", () => {
    const code = "```cpp\n#include <iostream>\nint main(){ std::cout << \"hi\"; }\n```";
    expect(detectLimitBlock(code)).toBe("");
  });

  it("空文本不命中", () => {
    expect(detectLimitBlock("")).toBe("");
    expect(detectLimitBlock(null)).toBe("");
  });
});

describe("桥接与前端短语表一致", () => {
  it("web_ai_bridge.js 的 LIMIT_SIGNS 与 engineLimit.ts 完全相同", () => {
    const fromBridge = bridgeSigns();
    expect(fromBridge.length).toBeGreaterThan(5);
    expect(fromBridge).toEqual([...LIMIT_SIGNS]);
  });

  it("桥接命中限流时上报 engine-limited（前端据此切站，而不是等 45 秒）", () => {
    const src = readFileSync(BRIDGE, "utf8");
    expect(src).toContain('status("engine-limited"');
    expect(src).toContain("detectLimitBlock");
  });

  it("CAPTCHA_SIGNS 与桥接一致，且桥接上报 captcha-blocked", () => {
    expect(bridgeCaptchaSigns()).toEqual([...CAPTCHA_SIGNS]);
    const src = readFileSync(BRIDGE, "utf8");
    expect(/status\(\s*"captcha-blocked"/.test(src)).toBe(true);
  });

  it("限流扫描覆盖页尾横幅（不再只看 body 前 3000 字）", () => {
    const src = readFileSync(BRIDGE, "utf8");
    const fn = src.slice(src.indexOf("function siteLimitedReason"));
    const body = fn.slice(0, fn.indexOf("\n  }"));
    // 真机 11-19 01:00：DeepSeek 额度墙横幅在长会话页尾，扫前 3000 字必漏检
    expect(body).toContain("slice(-8000)");
    expect(body).not.toContain("slice(0, 3000)");
    // 短语表必须与 LIMIT_SIGNS 同源，不另写一份正则
    expect(body).toContain("LIMIT_SIGNS");
  });

  it("45 秒超时兜底之前先复核限流：命中就直接换站，不再回传纠正指令", () => {
    const src = readFileSync(BRIDGE, "utf8");
    const checkIdx = src.lastIndexOf("const limitHit = siteLimitedReason();");
    const timeoutIdx = src.indexOf('status(\n          "reply-timeout"');
    const timeoutIdx2 = src.indexOf('"reply-timeout"');
    expect(checkIdx).toBeGreaterThan(-1);
    expect(timeoutIdx2).toBeGreaterThan(-1);
    expect(checkIdx).toBeLessThan(timeoutIdx2);
    // 复核命中后必须走 engine-limited（前端 failoverSite 的入口）
    const between = src.slice(checkIdx, timeoutIdx2);
    expect(between).toContain('status("engine-limited"');
    void timeoutIdx;
  });
});

describe("detectCaptcha", () => {
  it("命中千问的滑块验证文案", () => {
    expect(detectCaptcha("亲，请拖动下方滑块完成验证\n通过验证以确保正常访问")).toBe("拖动下方滑块");
  });

  it("命中英文 captcha", () => {
    expect(detectCaptcha("Please verify you are human")).toBe("verify you are human");
    expect(detectCaptcha("Enter the captcha code")).toBe("captcha");
  });

  it("正常回复不误判", () => {
    expect(detectCaptcha("这是 C++ 代码，请直接编译")).toBe("");
  });
});
