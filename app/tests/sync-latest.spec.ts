// @vitest-environment node
// 发版链路元数据对齐：纯函数单测。真实文件写入需要 .sig，不在这里造。
import { describe, expect, it } from "vitest";
import {
  defaultUrl,
  diffManifest,
  manifestFor,
  LATEST_PATHS,
} from "../scripts/sync-latest.mjs";

const base = {
  version: "9.3.1",
  notes: "V9.3.1 补丁版",
  pubDate: "2026-12-06T00:00:00Z",
  signature: "SIG-ABC",
  url: defaultUrl("9.3.1"),
};

describe("sync-latest 发版元数据", () => {
  it("manifestFor 生成标准结构", () => {
    const m = manifestFor(base);
    expect(m.version).toBe("9.3.1");
    expect(m.platforms["windows-x86_64"].signature).toBe("SIG-ABC");
    expect(m.platforms["windows-x86_64"].url).toContain("v9.3.1");
  });

  it("四处 latest.json 路径都在预期位置", () => {
    expect(LATEST_PATHS).toContain("latest.json");
    expect(LATEST_PATHS).toContain("updater/latest.json");
    expect(LATEST_PATHS).toContain("app/src-tauri/updater/latest.json");
    expect(LATEST_PATHS).toContain("app/src-tauri/bundle/latest.json");
  });

  it("完全一致时无差异", () => {
    const m = manifestFor(base);
    expect(diffManifest(m, m)).toEqual([]);
  });

  it("版本 / notes / 签名 / 地址任一漂移都能报出来", () => {
    const m = manifestFor(base);
    expect(diffManifest({ ...m, version: "9.1.1" }, m)).toContain("version 9.1.1 → 9.3.1");
    expect(diffManifest({ ...m, notes: "旧文案" }, m)).toContain("notes 与基准不一致");
    const badSig = {
      ...m,
      platforms: { "windows-x86_64": { ...m.platforms["windows-x86_64"], signature: "OLD" } },
    };
    expect(diffManifest(badSig, m)).toContain("signature 与当前 .sig 不一致");
    const badUrl = {
      ...m,
      platforms: { "windows-x86_64": { ...m.platforms["windows-x86_64"], url: "https://old" } },
    };
    expect(diffManifest(badUrl, m).some((d) => d.startsWith("url "))).toBe(true);
  });

  it("check 模式（pubDate 为 null）不把当前时间误报为漂移", () => {
    const m = manifestFor(base);
    const expected = manifestFor({ ...base, pubDate: null });
    expect(diffManifest(m, expected)).toEqual([]);
  });

  it("缺失 windows-x86_64 视为漂移", () => {
    const m = manifestFor(base);
    expect(diffManifest({ version: "9.3.1", notes: base.notes, pub_date: base.pubDate }, m)).toContain(
      "缺少 windows-x86_64",
    );
  });

  it("defaultUrl 与版本绑定", () => {
    expect(defaultUrl("9.3.1")).toContain("/v9.3.1/WebToExeLhm_9.3.1_x64-setup.exe");
  });
});
