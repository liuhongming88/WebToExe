// 自主研究闸门（V8.3）：判定 + 抽取 + 文案（纯函数）
import { describe, expect, it } from "vitest";
import {
  composeEvidencePrompt,
  composeEvidenceSummary,
  extractRepos,
  extractUrls,
  isResearchAsk,
  parseGithubSearch,
  pickEvidenceLines,
  readmeCandidates,
  researchConclusionSkeleton,
  researchGapText,
  researchSubject,
  startsWithBuildVerb,
} from "../src/utils/researchGate";

describe("researchGate · 是否走自主研究", () => {
  it("用户原句（装配评估 + 判断语义 + 外部实体）→ 命中", () => {
    const text =
      "oc ferry 这类项目要接入免费模型池，关键只看三点：base_url、鉴权、模型名，" +
      "你判断一下能不能接、要改哪几行？";
    expect(isResearchAsk(text)).toBe(true);
  });

  it("写程序类需求不被吞（构建动词开头）", () => {
    expect(isResearchAsk("写个 C++ 控制台贪吃蛇并编译成 exe")).toBe(false);
    expect(isResearchAsk("帮我做个数据大屏看板")).toBe(false);
    expect(startsWithBuildVerb("帮我写个贪吃蛇")).toBe(true);
  });

  it("纯执行祈使（无判断语义）不进研究通道", () => {
    expect(isResearchAsk("帮我装 npx 插件")).toBe(false);
    expect(isResearchAsk("把这个 mcp 接进来")).toBe(false);
  });

  it("纯闲聊不命中", () => {
    expect(isResearchAsk("你好，今天天气不错")).toBe(false);
    expect(isResearchAsk("")).toBe(false);
  });

  it("有判断语义但纯粹要产物、无外部实体 → 不命中", () => {
    expect(isResearchAsk("这个程序怎么改哪里能生成大屏看板")).toBe(false);
  });
});

describe("researchGate · 抽取与取证材料", () => {
  it("抽 URL 与 owner/repo", () => {
    const text = "看 https://github.com/colbymchenry/codegraph 和 AnythingLLM 的 readme";
    expect(extractUrls(text)).toContain("https://github.com/colbymchenry/codegraph");
    const repos = extractRepos("接入 colbymchenry/codegraph 这个 mcp");
    expect(repos[0]).toEqual({ owner: "colbymchenry", repo: "codegraph" });
  });

  it("README 候选含 HEAD 默认分支别名与配置文件", () => {
    const cands = readmeCandidates("owner", "repo");
    expect(cands[0]).toContain("raw.githubusercontent.com/owner/repo/HEAD/README.md");
    expect(cands.some((c) => c.endsWith("package.json"))).toBe(true);
    expect(cands.some((c) => c.endsWith("pyproject.toml"))).toBe(true);
  });

  it("证据行只挑配置/鉴权/模型/安装相关行", () => {
    const body = [
      "# CoolTool",
      "",
      "Some marketing text about how great it is and nothing else.",
      "",
      "export BASE_URL=https://api.openai.com/v1",
      "npm install cool-tool",
      "rate limit: 60/min",
    ].join("\n");
    const lines = pickEvidenceLines(body);
    expect(lines.join("\n")).toContain("BASE_URL");
    expect(lines.join("\n")).toContain("npm install");
    expect(lines.join("\n")).toContain("rate limit");
    expect(lines.join("\n")).not.toContain("marketing text");
  });

  it("GitHub 搜索 JSON 能被解析（坏 JSON 不抛错）", () => {
    const json = JSON.stringify({
      items: [
        { full_name: "colbymchenry/codegraph", stargazers_count: 77000, description: "code graph" },
      ],
    });
    const hits = parseGithubSearch(json);
    expect(hits[0]).toEqual({
      owner: "colbymchenry",
      repo: "codegraph",
      stars: 77000,
      desc: "code graph",
    });
    expect(parseGithubSearch("not json")).toEqual([]);
  });

  it("主题短语优先取仓库名", () => {
    expect(researchSubject("接入 colbymchenry/codegraph 试试")).toBe("colbymchenry/codegraph");
    expect(researchSubject("看看 https://github.com/affaan-m/ECC")).toBe("affaan-m/ECC");
  });
});

describe("researchGate · 结论与缺口文案", () => {
  it("三条判据骨架齐全", () => {
    const s = researchConclusionSkeleton("oc ferry");
    expect(s).toContain("自定义 base_url");
    expect(s).toContain("本地无 key 网关");
    expect(s).toContain("模型名可配置");
    expect(s).toContain("验证顺序");
  });

  it("取证失败说明含失败原因与最小补充项，不把全文甩给用户", () => {
    const s = researchGapText("oc ferry", ["https://x/README.md"], ["404"]);
    expect(s).toContain("自主取证未果");
    expect(s).toContain("404");
    expect(s).toContain("仓库完整 URL");
  });

  it("证据摘要与证据包都带真实地址", () => {
    const items = [
      { url: "https://raw.githubusercontent.com/o/r/HEAD/README.md", label: "README", lines: ["BASE_URL=..."] },
    ];
    expect(composeEvidenceSummary(items)).toContain("https://raw.githubusercontent.com/o/r/HEAD/README.md");
    const prompt = composeEvidencePrompt("o/r", items, "能不能接");
    expect(prompt).toContain("用户原始问题：能不能接");
    expect(prompt).toContain("未取证到");
  });
});
