import { describe, expect, it } from "vitest";
import {
  buildCapChecks,
  buildPromptBlock,
  detectRequirementDeps,
  detectRequirementLanguage,
  feasibilityOf,
  MODEL_FALLBACK_RULE,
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
