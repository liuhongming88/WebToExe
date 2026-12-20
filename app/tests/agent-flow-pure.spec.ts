import { describe, expect, it } from "vitest";
import {
  codeDedupeKey,
  intentSourceOf,
  srcLabelOf,
  isForcedCapture,
  mergeResumeTail,
  shouldIgnoreSendFailed,
  parsePartProgress,
  firstTokenLatencyText,
} from "../src/utils/agentWebFlow";
import {
  joinBuildLogs,
  isMissingLibError,
  isHeavyDepLike,
  isInternalCompilerError,
  isTruncatedCode,
  firstErrorLine,
  heavyDepHint,
} from "../src/utils/agentBuildFail";
import {
  buildSiteOrder,
  siteNameOf,
  winRatePct,
  latencyText,
  manualRouteResult,
  fallbackRouteResult,
  primaryTargetOf,
  degradeLogText,
  switchFailText,
  sendFailText,
} from "../src/utils/agentRoute";

describe("agentWebFlow: 代码去重键", () => {
  it("同 seq+同长度+同首尾 80 字 → 相同键", () => {
    const code = "a".repeat(1000);
    const k1 = codeDedupeKey({ code, seq: 3, bytes: 1000 }, 0);
    const k2 = codeDedupeKey({ code, seq: 3, bytes: 1000 }, 0);
    expect(k1).toBe(k2);
  });

  it("不同 seq → 不同键", () => {
    const code = "a".repeat(1000);
    expect(codeDedupeKey({ code, seq: 3, bytes: 1000 }, 0)).not.toBe(
      codeDedupeKey({ code, seq: 4, bytes: 1000 }, 0),
    );
  });

  it("seq 缺失时用 fallbackSeq", () => {
    const code = "x".repeat(200);
    // 键格式：`${seq}:${len}:${首80}:${尾80}`
    expect(codeDedupeKey({ code, bytes: 200 }, 7)).toContain("7:200:");
  });
});

describe("agentWebFlow: 意图源文本", () => {
  it("取最后一个【用户需求】之后", () => {
    expect(intentSourceOf("用C++17写。【用户需求】做一个计算器")).toBe("做一个计算器");
  });
  it("无标记 → 原样返回", () => {
    expect(intentSourceOf("做一个计算器")).toBe("做一个计算器");
  });
});

describe("agentWebFlow: 代码来源标签", () => {
  it("forced → 全页兜底", () => {
    expect(srcLabelOf("forced")).toBe("网页强制提取（全页兜底）");
  });
  it("copy-fallback → 剪贴板拼装", () => {
    expect(srcLabelOf("copy-fallback")).toBe("网页复制兜底（剪贴板拼装）");
  });
  it("early → 生成中提前提取", () => {
    expect(srcLabelOf("early")).toBe("网页抓取（生成中提前提取）");
  });
  it("默认 → 网页抓取", () => {
    expect(srcLabelOf("normal")).toBe("网页抓取");
  });
});

describe("agentWebFlow: 强制抓取判定", () => {
  it("forced/early/copy-fallback → true", () => {
    expect(isForcedCapture("forced")).toBe(true);
    expect(isForcedCapture("early")).toBe(true);
    expect(isForcedCapture("copy-fallback")).toBe(true);
  });
  it("普通 → false", () => {
    expect(isForcedCapture("normal")).toBe(false);
  });
});

describe("agentWebFlow: 截断续写合并", () => {
  it("整页 → fullPage=true 直接用新代码", () => {
    const r = mergeResumeTail("anchor", "<!doctype html><html></html>");
    expect(r.fullPage).toBe(true);
    expect(r.code).toBe("<!doctype html><html></html>");
  });
  it("片段 → 拼回锚点", () => {
    const r = mergeResumeTail("int main(){", "return 0;}");
    expect(r.fullPage).toBe(false);
    expect(r.code).toBe("int main(){\nreturn 0;}");
    expect(r.bytes).toBe(r.code.length);
  });
});

describe("agentWebFlow: 假失败防线", () => {
  it("生成中 → 忽略", () => {
    expect(shouldIgnoreSendFailed({ webGenerating: true, sentSeen: false, lastTextGrowthAt: 0, now: 1 })).toBe(true);
  });
  it("已发送 → 忽略", () => {
    expect(shouldIgnoreSendFailed({ webGenerating: false, sentSeen: true, lastTextGrowthAt: 0, now: 1 })).toBe(true);
  });
  it("8 秒内刚有新增 → 忽略", () => {
    expect(shouldIgnoreSendFailed({ webGenerating: false, sentSeen: false, lastTextGrowthAt: Date.now() - 3000, now: Date.now() })).toBe(true);
  });
  it("平静且未发送 → 不忽略", () => {
    expect(shouldIgnoreSendFailed({ webGenerating: false, sentSeen: false, lastTextGrowthAt: 0, now: 1 })).toBe(false);
  });
});

describe("agentWebFlow: 分段进度解析", () => {
  it("解析第 i/n 段", () => {
    // 桥接消息格式为「第 3/5 段」样式
    expect(parsePartProgress("检测到长文本，已分段发送 第 3/5 段…")).toEqual({ index: 3, total: 5 });
  });
  it("未匹配 → 1/1", () => {
    expect(parsePartProgress("任意文本")).toEqual({ index: 1, total: 1 });
  });
});

describe("agentWebFlow: 首字延迟文案", () => {
  it("格式正确", () => {
    expect(firstTokenLatencyText(1000, 3500)).toBe("网页开始输出，首字延迟 2500ms");
  });
});

describe("agentBuildFail: 日志拼接", () => {
  it("过滤空行并连接", () => {
    expect(joinBuildLogs([{ line: "a" }, { line: "" }, { line: " b " }])).toBe("a\nb");
  });
});

describe("agentBuildFail: 缺库错误判定", () => {
  it("命中缺头文件/未定义符号", () => {
    expect(isMissingLibError("fatal error: no such file or directory")).toBe(true);
    expect(isMissingLibError("undefined reference to `foo'")).toBe(true);
    expect(isMissingLibError("cannot find -lSDL2")).toBe(true);
  });
  it("普通语法错误 → false", () => {
    expect(isMissingLibError("expected ';' before '}'")).toBe(false);
  });
});

describe("agentBuildFail: 超纲依赖熔断", () => {
  const heavy = /WASAPI|whisper|OpenCV/i;
  it("缺头文件 + 需求含重依赖 → true", () => {
    expect(isHeavyDepLike("no such file: whisper.h", "做一个whisper语音识别", heavy)).toBe(true);
  });
  it("缺头文件但需求无重依赖 → false", () => {
    expect(isHeavyDepLike("no such file: a.h", "做一个计算器", heavy)).toBe(false);
  });
  it("普通错误 → false", () => {
    expect(isHeavyDepLike("syntax error", "whisper", heavy)).toBe(false);
  });
});

describe("agentBuildFail: 内部编译器错误", () => {
  it("ICE 命中", () => {
    expect(isInternalCompilerError("internal compiler error: Segmentation fault")).toBe(true);
    expect(isInternalCompilerError("ice in 'gimple'")).toBe(true);
    expect(isInternalCompilerError("please submit a bug report")).toBe(true);
  });
  it("普通错误 → false", () => {
    expect(isInternalCompilerError("expected '}'")).toBe(false);
  });
});

describe("agentBuildFail: 截断判定", () => {
  it("expected '}' at end of input → true", () => {
    expect(isTruncatedCode("error: expected '}' at end of input")).toBe(true);
    expect(isTruncatedCode("unterminated string literal")).toBe(true);
  });
  it("普通 → false", () => {
    // 不含「at end of input」/「unterminated」的普通语法错误不算截断
    expect(isTruncatedCode("error: expected ';' before '}'")).toBe(false);
  });
});

describe("agentBuildFail: 首行错误", () => {
  it("找第一条含 error 的行", () => {
    const detail = "warning: unused\n  main.cpp:3: error: foo\nfatal: bar";
    expect(firstErrorLine(detail)).toContain("error: foo");
  });
  it("无 error → 第一行", () => {
    expect(firstErrorLine("  随便  \n  第二行")).toBe("随便");
  });
});

describe("agentBuildFail: 超纲提示", () => {
  it("有依赖 → 用 fuseHint", () => {
    expect(heavyDepHint({ names: ["WASAPI"], fuseHint: "需要补环境" })).toBe("需要补环境");
  });
  it("无依赖 → 用 VS 建议", () => {
    expect(heavyDepHint({ names: [], fuseHint: "" })).toContain("Visual Studio");
  });
});

describe("agentRoute: 站点顺序", () => {
  const sites = [{ id: "deepseek" }, { id: "doubao" }, { id: "qianwen" }];
  it("过滤不存在的站点", () => {
    expect(buildSiteOrder("deepseek", ["doubao", "nonexist"], sites)).toEqual(["deepseek", "doubao"]);
  });
  it("空则回退 primary", () => {
    expect(buildSiteOrder("deepseek", [], sites)).toEqual(["deepseek"]);
  });
  it("去重", () => {
    expect(buildSiteOrder("deepseek", ["deepseek", "doubao"], sites)).toEqual(["deepseek", "doubao"]);
  });
});

describe("agentRoute: 站点名", () => {
  it("有 name → 用 name", () => {
    expect(siteNameOf([{ id: "a", name: "A站" }], "a")).toBe("A站");
  });
  it("无 name → id", () => {
    expect(siteNameOf([{ id: "a" }], "a")).toBe("a");
  });
});

describe("agentRoute: 胜率/延迟", () => {
  it("winRate 0.5 → 50%", () => {
    expect(winRatePct(0.5)).toBe(50);
  });
  it("winRate 缺省 → 50%", () => {
    expect(winRatePct(undefined)).toBe(50);
  });
  it("延迟 >0 → 秒", () => {
    expect(latencyText(1500)).toBe("1.5s");
  });
  it("延迟 0 → 暂无", () => {
    expect(latencyText(0)).toBe("暂无");
  });
});

describe("agentRoute: 路由结果", () => {
  it("手动指定模型", () => {
    const r = manualRouteResult("p", "需求", ["a", "b"]);
    expect(r.target).toBe("p");
    expect(r.note).toBe("手动指定模型");
    expect(r.alternatives).toEqual(["a", "b"]);
  });
  it("路由失败兜底", () => {
    const r = fallbackRouteResult("cur", "def", "需求", "boom");
    expect(r.target).toBe("cur");
    expect(r.note).toContain("boom");
  });
  it("首选目标", () => {
    expect(primaryTargetOf("t", "def")).toBe("t");
    expect(primaryTargetOf(undefined, "def")).toBe("def");
    expect(primaryTargetOf("", "")).toBe("deepseek");
  });
});

describe("agentRoute: 文案", () => {
  it("降级文案", () => {
    expect(degradeLogText("A", "B", 1, 3)).toContain("A 无响应");
    expect(degradeLogText("A", "B", 1, 3)).toContain("第 2/3 顺位");
  });
  it("切换失败", () => {
    expect(switchFailText("A", "err")).toContain("A 失败");
  });
  it("发送失败", () => {
    expect(sendFailText("A", "err")).toContain("A 失败");
  });
});
