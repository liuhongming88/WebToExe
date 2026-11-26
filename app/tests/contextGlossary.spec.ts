import { describe, expect, it } from "vitest";
import {
  adrFileName,
  adrFrontMatter,
  contextGlossaryBlock,
  glossaryToBlock,
  parseGlossary,
  pickGlossaryTerms,
} from "../src/utils/contextGlossary";

const SAMPLE = [
  "接单台 | 多目标意图入口 | intake、接单 | stores/requirement.ts",
  "复现闸门 | 失败修复前硬判定 | 复现卡 | stores/reproGatePure.ts",
  "需求账本 | 澄清结果落盘 | IntentLedger | utils/intentLedger.ts",
  "副脑 | 内嵌本地模型 | brain、免费池 | stores/requirement.ts",
].join("\n");

describe("parseGlossary", () => {
  it("解析术语/定义/别名/落点", () => {
    const terms = parseGlossary(SAMPLE);
    expect(terms.length).toBe(4);
    expect(terms[0].term).toBe("接单台");
    expect(terms[1].aliases).toEqual(["复现卡"]);
    expect(terms[2].location).toBe("utils/intentLedger.ts");
  });
  it("忽略注释与空行", () => {
    const md = "# 注释\n\n术语A | 定义A | | 落点A";
    const terms = parseGlossary(md);
    expect(terms.length).toBe(1);
    expect(terms[0].term).toBe("术语A");
  });
});

describe("pickGlossaryTerms / glossaryToBlock", () => {
  it("需求命中术语优先，不足则补足", () => {
    const terms = parseGlossary(SAMPLE);
    const picked = pickGlossaryTerms(terms, "我要修 bug，走复现闸门", 3);
    expect(picked[0].term).toBe("复现闸门");
    expect(picked.length).toBe(3);
  });
  it("摘要 ≤800 字且带别名/落点", () => {
    const block = glossaryToBlock(parseGlossary(SAMPLE), 800);
    expect(block.length).toBeLessThanOrEqual(800);
    expect(block).toContain("接单台");
    expect(block).toContain("别名");
  });
});

describe("contextGlossaryBlock", () => {
  it("返回术语表注入块且非空", () => {
    const block = contextGlossaryBlock("做个客户管理工具，接单台派单");
    expect(block).toContain("【术语表");
    expect(block.length).toBeGreaterThan(0);
    expect(block.length).toBeLessThanOrEqual(800);
  });
  it("空需求也返回兜底术语（不抛异常）", () => {
    expect(contextGlossaryBlock("")).toContain("【术语表");
  });
});

describe("ADR 命名与模板", () => {
  it("文件名 NNN-slug 化", () => {
    expect(adrFileName(7, "IPC 契约 变更")).toBe("007-ipc-契约-变更.md");
    expect(adrFileName(1, "发版口径")).toBe("001-发版口径.md");
    expect(adrFileName(2, "")).toBe("002-decision.md");
  });
  it("模板包含决策/后果/状态", () => {
    const md = adrFrontMatter("IPC 契约", "锁定 JSON 消息结构", "改字段需双端同步");
    expect(md).toContain("## 决策");
    expect(md).toContain("锁定 JSON 消息结构");
    expect(md).toContain("不可逆");
    expect(md).toContain("已接受");
  });
});
