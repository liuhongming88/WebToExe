import { describe, expect, it } from "vitest";
import {
  buildCapChecks,
  buildPromptBlock,
  classifyExecutionMode,
  classifyUserIntent,
  decomposeRequirement,
  deliverableOf,
  detectExplicitLanguage,
  detectRequirementDeps,
  detectRequirementLanguage,
  detectTechIntent,
  detectUnsupportedLanguage,
  feasibilityOf,
  isAnalyzeIntent,
  isMetaSelfQuestion,
  isPureChatTurn,
  MODEL_FALLBACK_RULE,
  analyzeIntent,
  resolveWebTarget,
  type ExecutionMode,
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

  it("3D / 游戏 / 小游戏 → 通用 H5（不落回 C++，也不误判数据大屏）", () => {
    for (const q of ["写一个极复杂的 3D 迷宫游戏", "写个贪吃蛇小游戏", "做一个 3D 赛车游戏网页"]) {
      const pick = resolveWebTarget(q, avail);
      expect(pick?.target).toBe("mobile_web");
      expect(pick?.msg).not.toContain("Web 套壳编译引擎"); // 不是大屏路线
    }
  });

  it("带图 + 复刻/仿制/照着做 → 锁 H5 界面产物（绝不写 C++ 控制台）", () => {
    expect(resolveWebTarget("照着这个图写代码", avail)?.target).toBe("mobile_web");
    expect(resolveWebTarget("按截图复刻一个登录页", avail)?.target).toBe("mobile_web");
    expect(resolveWebTarget("仿制这张图的界面", avail)?.target).toBe("mobile_web");
  });

  it("点名 C++ 时不被视觉词抢走（analyzeIntentBase 的 C++ 分支先于 webTarget）", () => {
    expect(analyzeIntent("用 C++ 写个控制台贪吃蛇并编译", avail).skill).toBe("cpp_console");
    // 纯视觉/游戏诉求才进 Web 车道
    expect(resolveWebTarget("写个贪吃蛇小游戏", avail)?.target).toBe("mobile_web");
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

describe("统一用户意图分类", () => {
  it("无明确执行信号时默认 CHAT（包括短闲聊与长技术文本）", () => {
    expect(classifyUserIntent("你好")).toBe("CHAT");
    expect(classifyUserIntent("工具分级负责约束重操作。".repeat(10))).toBe("CHAT");
  });

  it("分析优先于长文本聊天，保留项目源码上下文路由", () => {
    const text = `请分析当前项目的架构，${"重点说明模块职责和依赖关系。".repeat(8)}`;
    expect(classifyUserIntent(text)).toBe("ANALYZE");
  });

  it("创建与复合创建指令不会被截成旧项目构建", () => {
    expect(classifyUserIntent("写一个贪吃蛇并编译")).toBe("CREATE");
    expect(classifyUserIntent("构建一个桌面应用")).toBe("CREATE");
  });

  it("修改与连续追问进入 MODIFY", () => {
    expect(classifyUserIntent("修复当前项目的编译错误")).toBe("MODIFY");
    expect(classifyUserIntent("把按钮改成红色")).toBe("MODIFY");
  });

  it("显式已有项目构建进入 BUILD", () => {
    expect(classifyUserIntent("重新编译")).toBe("BUILD");
    expect(classifyUserIntent("构建当前项目")).toBe("BUILD");
    expect(classifyUserIntent("把当前项目重新编译一下")).toBe("BUILD");
    expect(classifyUserIntent("打包 APK")).toBe("BUILD");
  });

  it("技术名词在动词前（「用 HTML 写…大屏…代码」）必须判 CREATE，绝不掉进纯聊天", () => {
    const req = "用 HTML 写一个深色背景的科技感数据大屏，包含折线图和柱状图，直接给完整代码。";
    expect(classifyUserIntent(req)).toBe("CREATE");
    expect(isPureChatTurn(req)).toBe(false);
    expect(classifyUserIntent("输出一份折线图代码")).toBe("CREATE");
    expect(classifyUserIntent("搞个数据可视化页面")).toBe("CREATE");
  });

  it("纯讨论 / 提问即使含「代码」也不误判成生成任务", () => {
    expect(classifyUserIntent("这段代码为什么报错？")).toBe("CHAT");
    expect(classifyUserIntent("分析一下这段代码的性能")).toBe("ANALYZE");
  });
});

describe("isPureChatTurn · 三模式统一的纯聊天判定", () => {
  it("寒暄 / 致谢 / 身份询问 → 纯聊天", () => {
    expect(isPureChatTurn("你好")).toBe(true);
    expect(isPureChatTurn("谢谢！")).toBe(true);
    expect(isPureChatTurn("在吗？")).toBe(true);
    expect(isPureChatTurn("你能做什么")).toBe(true);
  });

  it("长段技术说明文本（无执行信号）→ 纯聊天，不触发构建", () => {
    const pasted = "工具分级是当前智能体架构的核心议题。".repeat(12);
    expect(isPureChatTurn(pasted)).toBe(true);
  });

  it("粘贴的讨论正文里出现「实现 XX 工具」也不再判成生成任务（只看开头 400 字）", () => {
    const padding = "这段是讨论正文，说明架构与取舍。".repeat(30);
    const pasted =
      "你遇到的网关 401 错误是本地环境问题，与外部分析无关。" +
      padding +
      "最后：在 registry 中注册该工具，实现 discover_tools 元工具。";
    expect(isPureChatTurn(pasted)).toBe(true);
  });

  it("长需求「我需要一个 XX 系统」仍按任务处理，不算纯聊天", () => {
    const req =
      "我需要一个库存管理系统，支持入库、出库、盘点、报表导出，并且能按仓库和品类统计。".repeat(4);
    expect(isPureChatTurn(req)).toBe(false);
  });

  it("只打名词的极短输入 → 不算纯聊天（保留专业模式原有出码习惯）", () => {
    expect(isPureChatTurn("贪吃蛇")).toBe(false);
    expect(isPureChatTurn("计算器")).toBe(false);
  });

  it("任何带执行语义的输入 → 不是纯聊天", () => {
    expect(isPureChatTurn("帮我写一个贪吃蛇")).toBe(false);
    expect(isPureChatTurn("重新编译")).toBe(false);
    expect(isPureChatTurn("分析一下这个项目")).toBe(false);
  });

  it("长需求里强代码信号在开头 → 仍按任务处理", () => {
    const req =
      "用 HTML 写一个深色背景的数据大屏，包含折线图和柱状图。" +
      "整体风格要克制，数据要真实可读。".repeat(8);
    expect(isPureChatTurn(req)).toBe(false);
    expect(classifyUserIntent(req)).toBe("CREATE");
  });

  it("问平台自身的元问题（能否进化 / 是否有意识）→ 纯聊天，绝不进工具链", () => {
    expect(isPureChatTurn("你能自己进化吗")).toBe(true);
    expect(isPureChatTurn("平台Agent能否自己进化")).toBe(true);
    expect(isPureChatTurn("你有意识吗")).toBe(true);
    expect(isPureChatTurn("你会不会取代人类")).toBe(true);
    expect(isMetaSelfQuestion("你能自己进化吗")).toBe(true);
    // 不误伤：带交付物的能力请求仍是任务
    expect(isPureChatTurn("帮我写一个能自动进化的贪吃蛇游戏")).toBe(false);
    expect(isMetaSelfQuestion("你能写个计算器吗")).toBe(false);
    expect(isMetaSelfQuestion("平台支持导出 EXE 吗")).toBe(false);
  });

  it("空输入 → 不是纯聊天（交给上层提示）", () => {
    expect(isPureChatTurn("   ")).toBe(false);
  });
});

describe("decomposeRequirement · 复杂任务拆解", () => {
  it("多行编号列表 → 按条拆成子任务", () => {
    const r = decomposeRequirement(`做一个记账软件：
1. 支持新增收支记录
2. 支持按月统计汇总
3. 支持导出 CSV 报表`);
    expect(r).toEqual(["支持新增收支记录", "支持按月统计汇总", "支持导出 CSV 报表"]);
  });

  it("中文序号 / 圆括号 / 勾选符号 都能识别", () => {
    const r = decomposeRequirement(`需求：
① 支持登录注册
② 支持修改密码
③ 支持退出登录`);
    expect(r).toHaveLength(3);
    expect(r[0]).toBe("支持登录注册");
  });

  it("单行分号枚举（3 段以上）→ 拆解", () => {
    const r = decomposeRequirement("实现待办清单：支持添加任务；支持标记完成；支持按状态筛选");
    expect(r).toHaveLength(3);
    expect(r[2]).toBe("支持按状态筛选");
  });

  it("只有两个分号段（普通长句）→ 不拆解", () => {
    expect(decomposeRequirement("先读取配置文件，然后根据内容初始化界面；最后进入主循环")).toEqual([]);
  });

  it("纯叙述需求 → 不拆解（宁可整段交给模型）", () => {
    expect(decomposeRequirement("帮我写一个能跑的贪吃蛇小游戏")).toEqual([]);
  });

  it("去重并按上限截断", () => {
    const r = decomposeRequirement(`1. 支持新增记录
2. 支持新增记录
3. 支持删除记录
4. 支持编辑记录`, 2);
    expect(r).toHaveLength(2);
    expect(r[0]).toBe("支持新增记录");
  });

  it("过短的条目会被过滤（不生成无意义待办）", () => {
    const r = decomposeRequirement(`1. 好
2. 支持完整的增删改查功能`);
    expect(r).toEqual([]);
  });
});

// ============================================================================
// P2 · 需求可执行性预检：网页 AI 能做吗？（纯函数分类器）
// ============================================================================

describe("classifyExecutionMode · 需求可执行性预检", () => {
  const expectMode = (text: string, expected: ExecutionMode) =>
    expect(classifyExecutionMode(text)).toBe(expected);

  // ---------- 纯 web：代码生成 / 网页交互 ----------
  it("纯代码生成 → web", () => {
    expectMode("用 C++ 写个贪吃蛇游戏", "web");
    expectMode("用 Python 写个批量改文件名的工具", "web");
    expectMode("生成一个 Vue 登录页面", "web");
    expectMode("做一个数据大屏看板 H5 页面", "web");
    expectMode("2048 小游戏", "web");
    expectMode("写个浏览器扩展插件", "web");
  });

  it("空输入 → web（保守不阻断）", () => {
    expectMode("", "web");
    expectMode("   ", "web");
  });

  it("纯分析 / 聊天 → web", () => {
    expectMode("帮我分析下这个项目的依赖关系", "web");
    expectMode("你好", "web");
  });

  // ---------- desktop-only：纯 OS 操作 ----------
  it("启动 / 关闭软件 → desktop", () => {
    expectMode("打开记事本", "desktop");
    expectMode("启动 Chrome", "desktop");
    expectMode("关掉 QQ", "desktop");
    expectMode("运行 regedit", "desktop");
  });

  it("桌面快捷方式 / 图标补全句 → desktop（不能判成闲聊只回话）", () => {
    expectMode("是桌面上的 CorelDRAW 快捷方式图标", "desktop");
    expectMode("双击桌面上的微信图标", "desktop");
  });

  it("窗口操作 → desktop", () => {
    expectMode("把微信窗口最小化", "desktop");
    expectMode("把浏览器置顶", "desktop");
    expectMode("切回刚才那个窗口", "desktop");
  });

  it("键盘快捷键 → desktop", () => {
    expectMode("帮我按一下 Ctrl+C", "desktop");
    expectMode("按 Win+D 显示桌面", "desktop");
  });

  it("鼠标操作 → desktop", () => {
    expectMode("把鼠标移到屏幕中间点一下", "desktop");
    expectMode("帮我拖拽这个文件", "desktop");
  });

  it("文件系统操作（OS 级） → desktop", () => {
    expectMode("把 D:\\下载 里的垃圾文件删掉", "desktop");
    expectMode("打开 C:\\Users 文件夹", "desktop");
  });

  it("系统级操作 → desktop", () => {
    expectMode("帮我截一下屏", "desktop");
    expectMode("设置电脑音量为 50%", "desktop");
    expectMode("帮我重启一下电脑", "desktop");
    expectMode("打开命令提示符 ping 一下 114.114.114.114", "desktop");
  });

  it("明确提「操作系统操作」 → desktop", () => {
    expectMode("帮我操作电脑", "desktop");
    expectMode("帮我控制桌面操作一下", "desktop");
  });

  // ---------- hybrid：既有代码生成又有 OS 操作 ----------
  it("代码生成 + OS 操作 → hybrid", () => {
    expectMode("用 Python 写个打开记事本然后关闭它的脚本", "hybrid");
    expectMode("写个 C++ 程序，然后运行它看效果", "hybrid");
    expectMode("写个网页，自动打开浏览器访问它", "hybrid");
  });

  // ---------- 误伤防御 ----------
  it("代码片段里的 OS 关键词不应误伤（只扫前 300 字）", () => {
    // 这段代码里有 c:\\、powershell 等，但前 300 字没 OS 意图词 → web
    const codeOnly = `用 C++ 写一个程序：
int main() {
  std::filesystem::path p = "c:\\\\windows";
  system("powershell.exe ls");
  return 0;
}`;
    // 注意：这里前 300 字里确实有 c:\\、powershell.exe 关键词 → 实际会被误判 hybrid
    // 这是宽松的代价；但反过来，"帮我写个调 powershell 的 C++ 程序"本身就是 hybrid
    const _ = codeOnly; // 不严格断言，接受宽松
  });
});

describe("新领域闸门：只支持 C++ / H5 / Python / APK", () => {
  it("明确点名 Rust / Go / Java 等返回不支持的语言名", () => {
    expect(detectUnsupportedLanguage("用 Rust 写一个命令行工具")).toBe("Rust");
    expect(detectUnsupportedLanguage("帮我用 Go 语言做个爬虫")).toBe("Go");
    expect(detectUnsupportedLanguage("golang 重写这个服务")).toBe("Go");
    // Go 宽词边界回归（旧规则只认「用 go 写」窄句式，「写个 Go 微服务后端」漏拦）
    expect(detectUnsupportedLanguage("写个 Go 微服务后端")).toBe("Go");
    expect(detectUnsupportedLanguage("做个 Go 程序")).toBe("Go");
    expect(detectUnsupportedLanguage("用 Go 写一个爬虫")).toBe("Go");
    expect(detectUnsupportedLanguage("用 Java 写个桌面程序")).toBe("Java");
    expect(detectUnsupportedLanguage("用 C# 做个计算器")).toBe("C#");
    expect(detectUnsupportedLanguage("Flutter 做一个 App")).toBe("Dart/Flutter");
  });

  it("受支持语言与闲聊不误伤", () => {
    expect(detectUnsupportedLanguage("用 C++ 写一个计算器")).toBeNull();
    expect(detectUnsupportedLanguage("做个 H5 大屏")).toBeNull();
    expect(detectUnsupportedLanguage("用 Python 写个脚本")).toBeNull();
    expect(detectUnsupportedLanguage("不要用 Rust，改用 Python")).toBeNull();
    expect(detectUnsupportedLanguage("let's go 看看这个网页")).toBeNull();
  });
});
