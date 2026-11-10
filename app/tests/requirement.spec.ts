import { describe, expect, it } from "vitest";
import {
  buildCapChecks,
  buildPromptBlock,
  deliverableOf,
  detectExplicitLanguage,
  detectRequirementDeps,
  detectRequirementLanguage,
  detectTechIntent,
  feasibilityOf,
  isAnalyzeIntent,
  MODEL_FALLBACK_RULE,
  resolveWebTarget,
  type RequirementSpec,
} from "../src/stores/requirement";

const noEnv = {
  qt: false,
  opencv: false,
  ffmpeg: false,
  whisper: false,
  qtRoot: "",
  opencvRoot: "",
  ffmpegRoot: "",
};
const fullEnv = {
  qt: true,
  opencv: true,
  ffmpeg: true,
  whisper: true,
  qtRoot: "C:/Qt",
  opencvRoot: "C:/opencv",
  ffmpegRoot: "C:/ffmpeg",
};

function specOf(goal: string, env = noEnv, degradeMissing = false): RequirementSpec {
  const language = detectRequirementLanguage(goal);
  const deps = detectRequirementDeps(goal);
  const checks = buildCapChecks(language, deps, env, true, degradeMissing);
  return {
    goal,
    language,
    deliverable: "Windows 桌面程序（原生 GUI，.exe）",
    gui: true,
    deps,
    checks,
    notes: [],
    feasibility: feasibilityOf(checks),
  };
}

describe("需求理解：依赖探测与三态决策", () => {
  it("识别 H5 / Python / C++ 三种交付语言", () => {
    expect(detectRequirementLanguage("做一个打地鼠 H5 小游戏")).toBe("html");
    expect(detectRequirementLanguage("用 Python 写个批量改名工具")).toBe("python");
    expect(detectRequirementLanguage("做一个带窗口的记事本")).toBe("cpp");
  });

  it("C++/控制台/console 硬锁：优先级最高，绝不被 H5 词覆盖", () => {
    expect(detectTechIntent("用 C++ 写个控制台")).toEqual({
      intent: "cpp",
      words: ["C++", "控制台"],
    });
    expect(detectTechIntent("用 cpp 写个 console 程序").intent).toBe("cpp");
    // 视觉词 + 原生词同时出现：原生词硬锁优先，不再走「视觉优先」降维
    expect(detectTechIntent("用 C++ 写个好看的网页大屏").intent).toBe("cpp");
    expect(detectRequirementLanguage("用 C++ 写个控制台")).toBe("cpp");
    expect(detectRequirementLanguage("用 C++ 写个好看的网页大屏")).toBe("cpp");
    expect(detectExplicitLanguage("用 C++ 写个控制台")).toBe("cpp");
    expect(detectExplicitLanguage("写个好看的数据大屏")).toBe("html");
  });

  it("语言词 > 视觉词：C++ + 大屏 UI 必须锁 cpp17，视觉描述留作 Prompt 约束", () => {
    const q = "用C++写个带大屏UI的程序";
    expect(detectRequirementLanguage(q)).toBe("cpp");
    expect(detectExplicitLanguage(q)).toBe("cpp");
    expect(detectTechIntent(q).intent).toBe("cpp");
    // 「大屏 UI」保留在原始需求文本里，交给上层注入视觉约束（不被路由改写）
    expect(q).toContain("大屏UI");
  });

  it("Python + 控制台不会被判成 C++（语言名优先于原生倾向词）", () => {
    expect(detectRequirementLanguage("用 Python 写个控制台程序")).toBe("python");
    expect(detectExplicitLanguage("用 Python 写个控制台程序")).toBe("python");
    // 显式点名 Python → 不抢 H5，也不判 C++，交回加权技能匹配
    expect(detectTechIntent("用 Python 写个控制台程序").intent).toBeNull();
  });

  it("只有完全没提 C++/Python 时，网页/H5/大屏才走 H5 引擎", () => {
    expect(detectTechIntent("写个好看的数据大屏").intent).toBe("h5");
    expect(detectTechIntent("用 Python 写个网页爬虫").intent).toBeNull();
    expect(detectRequirementLanguage("用 Python 写个网页爬虫")).toBe("python");
  });

  it("缺库默认先问用户要不要部署（pending），只有拒绝部署才降级", () => {
    const goal = "做一个 OpenCV 摄像头人脸识别程序";
    const ask = specOf(goal);
    expect(ask.feasibility).toBe("pending");
    expect(buildPromptBlock(ask)).not.toContain("拒绝部署");

    const degraded = specOf(goal, noEnv, true);
    expect(degraded.feasibility).toBe("degradable");
    expect(buildPromptBlock(degraded)).toContain("拒绝部署");
    expect(buildPromptBlock(degraded)).toContain("[演示模式]");

    const present = specOf(goal, fullEnv);
    expect(present.feasibility).toBe("available");
    expect(buildPromptBlock(present)).toContain("已确认可用");
  });

  it("WASAPI 可直接尝试（平台自动补系统库），whisper 缺库也先询问部署", () => {
    const goal = "监听系统音频并做 whisper 语音转文字";
    const spec = specOf(goal);
    expect(spec.deps).toEqual(expect.arrayContaining(["wasapi", "whisper"]));
    expect(spec.checks.find((c) => c.id === "wasapi")?.state).toBe("available");
    expect(spec.checks.find((c) => c.id === "whisper")?.state).toBe("pending");
    expect(spec.feasibility).toBe("pending");

    // 用户拒绝部署后：whisper 转为降级，但仍允许真实头文件优先（forbid:false）
    const degraded = specOf(goal, noEnv, true);
    expect(degraded.checks.find((c) => c.id === "whisper")?.state).toBe("degradable");
    expect(degraded.feasibility).toBe("degradable");
    const block = buildPromptBlock(degraded);
    expect(block).toContain("WASAPI");
    expect(block).toContain("演示模式");
    expect(block).not.toContain("禁止 #include 其头文件、禁止调用其 API/COM 接口。");
  });

  it("模型降维规则要求缺模型也能编译并显示 UI", () => {
    expect(MODEL_FALLBACK_RULE).toContain("ggml-*.bin");
    expect(MODEL_FALLBACK_RULE).toContain("演示模式");
    expect(MODEL_FALLBACK_RULE).toContain("绝不能因缺模型而编译失败");
  });

  it("未配置 Qt 时判为阻断，并要求降级为 Win32 原生 GUI", () => {
    const spec = specOf("用 Qt6 做一个桌面窗口程序");
    expect(spec.feasibility).toBe("blocked");
    expect(spec.checks.find((c) => c.id === "qt")?.state).toBe("blocked");
    expect(buildPromptBlock(spec)).toContain("Win32");
  });
});

describe("前置意图路由：大屏/看板必须走桌面 Web 套壳（.exe），绝不落回移动端 APK", () => {
  const avail = ["bigdata_dashboard", "mobile_web", "cpp_console", "cpp_gui"];

  it("「服装销售数据大屏」命中 bigdata_dashboard（桌面 web_exe → .exe）", () => {
    const pick = resolveWebTarget("帮我做一个服装销售数据大屏", avail);
    expect(pick?.target).toBe("bigdata_dashboard");
    expect(pick?.msg).toContain("桌面端 Web 套壳编译引擎");
  });

  it("「看板 / dashboard / 可视化 / 网页」均命中桌面大屏技能", () => {
    for (const q of ["做一个实时监控看板", "生成 BI dashboard 页面", "数据可视化页面", "做一个销售网页"]) {
      expect(resolveWebTarget(q, avail)?.target).toBe("bigdata_dashboard");
    }
  });

  it("只有明确移动端（手机/安卓/App/apk）才允许 mobile_web → 安卓 APK", () => {
    expect(resolveWebTarget("做个手机端的 App", avail)?.target).toBe("mobile_web");
    expect(resolveWebTarget("打包成安卓 apk", avail)?.target).toBe("mobile_web");
    expect(resolveWebTarget("移动端 H5 页面", avail)?.target).toBe("mobile_web");
  });

  it("大屏需求即使没有 bigdata_dashboard 技能，也绝不明目张胆落回移动端（给出 APK 提示）", () => {
    const noBoard = ["mobile_web", "cpp_console"];
    const pick = resolveWebTarget("做数据大屏", noBoard);
    expect(pick?.target).toBe("mobile_web");
    expect(pick?.msg).toContain("未安装");
  });

  it("未命中（通用视觉）时返回 null，交由调用方桌面优先兜底", () => {
    expect(resolveWebTarget("做一个好看的工具", avail)).toBeNull();
  });
});

describe("交付形态：桌面大屏技能 → Windows 桌面 Web 大屏应用（.exe）", () => {
  it("bigdata_dashboard 技能的 html 交付形态明确为桌面 .exe", () => {
    expect(deliverableOf("html", false, "bigdata_dashboard")).toContain("Windows 桌面 Web 大屏应用");
    expect(deliverableOf("html", false, "bigdata_dashboard")).toContain(".exe");
  });
  it("通用 H5 仍保留 APK/桌面双形态说明", () => {
    expect(deliverableOf("html", false, "mobile_web")).toContain("APK");
  });
});

describe("分析意图判定：分析项目/检查代码 vs 写/做构建", () => {
  it("分析/检查/看代码类意图命中", () => {
    expect(isAnalyzeIntent("帮我分析下这个项目")).toBe(true);
    expect(isAnalyzeIntent("看下当前代码")).toBe(true);
    expect(isAnalyzeIntent("项目怎么样")).toBe(true);
    expect(isAnalyzeIntent("检查代码")).toBe(true);
    expect(isAnalyzeIntent("code review 一下")).toBe(true);
    expect(isAnalyzeIntent("评估一下这个项目结构")).toBe(true);
  });
  it("写/做 XX 的构建请求绝不误判为分析", () => {
    expect(isAnalyzeIntent("写个代码分析工具")).toBe(false);
    expect(isAnalyzeIntent("帮我做一个项目管理系统")).toBe(false);
    expect(isAnalyzeIntent("写个贪吃蛇游戏")).toBe(false);
    expect(isAnalyzeIntent("做数据大屏")).toBe(false);
  });
  it("空串 / 纯闲聊不命中", () => {
    expect(isAnalyzeIntent("")).toBe(false);
    expect(isAnalyzeIntent("你好")).toBe(false);
    expect(isAnalyzeIntent("你是谁")).toBe(false);
  });
});
