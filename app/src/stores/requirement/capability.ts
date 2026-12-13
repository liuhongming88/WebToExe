// 能力探测 → 三态决策：从需求文本识别依赖、按语言给出实际做法、汇总可行性、注入 Prompt 环境契约。
// 纯函数，无 store 依赖；类型与依赖元数据来自 capabilityTypes.ts。
import { DEGRADE_RULE } from "./constants";
import type { CodeLanguage } from "../skills";
import {
  DEP_META,
  DEP_RULES,
  type CapCheck,
  type CapState,
  type EnvState,
  type RequirementSpec,
} from "./capabilityTypes";

/** 从需求文本探测依赖 id（去重） */
export function detectRequirementDeps(text: string): string[] {
  const out: string[] = [];
  for (const rule of DEP_RULES) {
    if (rule.re.test(text) && !out.includes(rule.id)) out.push(rule.id);
  }
  return out;
}

/** 交付形态（给用户看的通俗说法）；skill 用于区分「桌面大屏」与「通用 H5」 */
export function deliverableOf(language: CodeLanguage, gui: boolean, skill = ""): string {
  if (language === "html") {
    // 桌面大屏 / 看板技能 → 明确是 Windows 桌面 Web 应用（.exe），不再含含糊糊说成「手机 APK / 桌面 Web」
    if (/bigdata|dashboard/i.test(skill)) return "Windows 桌面 Web 大屏应用（.exe）";
    if (/css|svg|gsap|animation|explainer|anatomy/i.test(skill))
      return "Windows 桌面 Web 动画演示（.exe）";
    return "单文件 H5（手机 APK / Windows 桌面 Web 应用）";
  }
  if (language === "python") return "Windows 可执行程序（PyInstaller 打包 .exe）";
  return gui ? "Windows 桌面程序（原生 GUI，.exe）" : "Windows 控制台程序（.exe）";
}

/** 能力探测 → 三态决策：按语言给出每条依赖的实际做法
 *  degradeMissing=true 表示用户已同意（或设置里强制）降级，缺库直接判 degradable；
 *  否则缺库判 pending —— 先问用户要不要部署，绝不默认阉割功能。 */
export function buildCapChecks(
  language: CodeLanguage,
  deps: string[],
  env: EnvState,
  network: boolean,
  degradeMissing = false,
): CapCheck[] {
  const checks: CapCheck[] = [];
  const push = (c: CapCheck) => checks.push(c);

  for (const id of deps) {
    const meta = DEP_META[id];
    if (!meta) continue;
    if (language === "html") {
      if (id === "qt") continue; // H5 不涉及 Qt
      const how =
        id === "opencv"
          ? "改用 Canvas / 纯 JavaScript 实现同等效果，禁止引用任何外部库"
          : id === "ffmpeg"
            ? "改用浏览器内置视频/音频能力与纯 JS 处理，禁止外部转码库"
            : "用浏览器内置 Web Audio / 文本模拟，禁止加载模型文件或调用本地 COM";
      push({
        id,
        name: meta.name,
        state: "degradable",
        detail: "H5 产物必须离线可用，不能引用本地库或模型",
        plan: how,
      });
      continue;
    }
    if (language === "python") {
      if (id === "qt") {
        push({
          id,
          name: meta.name,
          state: "degradable",
          detail: "Python 端只允许标准库与 tkinter 文字/简单界面",
          plan: "改用 tkinter 或文字菜单实现，禁止 PySide/PyQt",
        });
        continue;
      }
      push({
        id,
        name: meta.name,
        state: "degradable",
        detail: "Python 打包只使用标准库，第三方库无法随 exe 稳定携带",
        plan: "改用标准库模拟同等逻辑，禁止 import 该第三方库",
      });
      continue;
    }
    // C++ 语言
    if (id === "qt") {
      push({
        id,
        name: meta.name,
        state: env.qt ? "available" : "blocked",
        detail: env.qt ? `已配置：${env.qtRoot}` : "当前未配置 Qt 环境",
        plan: env.qt
          ? "使用已配置的 Qt6 环境，编译自动注入 include/lib 路径"
          : "自动模式会改用 Win32 原生 GUI；也可到「设置 → 环境向导」配置 Qt 后重发",
      });
      continue;
    }
    if (id === "opencv") {
      push({
        id,
        name: meta.name,
        state: env.opencv ? "available" : degradeMissing ? "degradable" : "pending",
        detail: env.opencv ? `已配置：${env.opencvRoot}` : "本地 toolchains/ 未部署 OpenCV",
        plan: env.opencv
          ? "使用已配置的 OpenCV，编译自动注入 -I/-L 与导入库"
          : degradeMissing
            ? DEGRADE_RULE
            : "等待用户决定：一键部署 OpenCV（约 95MB）后使用真实图像处理能力",
      });
      continue;
    }
    if (id === "ffmpeg") {
      push({
        id,
        name: meta.name,
        state: env.ffmpeg ? "available" : degradeMissing ? "degradable" : "pending",
        detail: env.ffmpeg ? `已配置：${env.ffmpegRoot}` : "本地 toolchains/ 未部署 FFmpeg",
        plan: env.ffmpeg
          ? "使用已配置的 FFmpeg，编译自动注入 -I/-L 与导入库"
          : degradeMissing
            ? DEGRADE_RULE
            : "等待用户决定：一键部署 FFmpeg（约 80MB）后使用真实音视频能力",
      });
      continue;
    }
    if (id === "wasapi") {
      push({
        id,
        name: meta.name,
        state: "available",
        detail: "Windows 自带 WASAPI；平台会自动补 ole32 / uuid / mmdevapi / ksuser / avrt，并在需要时启用 INITGUID",
        plan: "按标准 COM 方式实现即可；链接库与 IID 符号由平台自动补齐，无需手写 -l 参数",
        forbid: false,
      });
      continue;
    }
    if (id === "whisper") {
      push({
        id,
        name: meta.name,
        state: env.whisper ? "available" : degradeMissing ? "degradable" : "pending",
        detail: env.whisper
          ? "头文件/库已部署到 toolchains/"
          : "本地 toolchains/ 未部署 whisper.cpp；模型文件仍需另行导入",
        plan: env.whisper
          ? "使用已部署的 whisper.cpp，编译自动注入 -I/-L；模型缺失时保留演示模式兜底"
          : degradeMissing
            ? DEGRADE_RULE
            : "等待用户决定：一键部署 whisper.cpp 头文件与库，模型文件可之后再导入",
        forbid: false,
      });
    }
  }

  if (network) {
    if (language === "html") {
      push({
        id: "network",
        name: "网络请求",
        state: "degradable",
        detail: "H5 产物要求完全离线，不能依赖任何网络接口",
        plan: "全部逻辑本地实现，禁止 fetch/XHR 请求外部服务",
      });
    } else if (language === "cpp") {
      push({
        id: "network",
        name: "网络请求",
        state: "available",
        detail: "平台已自动链接 WinSock（-lws2_32）",
        plan: "可使用 <winsock2.h> / <ws2tcpip.h>，无需手写链接参数",
      });
    } else {
      push({
        id: "network",
        name: "网络请求",
        state: "available",
        detail: "Python 标准库自带 urllib / socket",
        plan: "只使用标准库 urllib / socket，禁止 requests 等第三方库",
      });
    }
  }
  return checks;
}

/** 三态汇总：阻断 > 待部署 > 可降级 > 可用 */
export function feasibilityOf(checks: CapCheck[]): CapState {
  if (checks.some((c) => c.state === "blocked")) return "blocked";
  if (checks.some((c) => c.state === "pending")) return "pending";
  if (checks.some((c) => c.state === "degradable")) return "degradable";
  return "available";
}

function goalSummary(goal: string): string {
  const t = goal.replace(/\s+/g, " ").trim();
  return t.length > 200 ? `${t.slice(0, 200)}…` : t;
}

/** 外部模型缺失时的降维编译约束：保证没有模型也能编译、启动并显示 UI */
export const MODEL_FALLBACK_RULE = [
  "【外部模型降维 · 编译期硬约束】",
  "如果代码依赖外部模型/权重文件（ggml-*.bin、*.gguf、*.onnx、*.pt、*.tflite、*.safetensors 等）：",
  "① 启动时先检测模型是否存在；缺失就进入内置演示模式（示例文本 / 演示数据 / 进度条），UI 与按钮必须完整可用；",
  "② 绝不能因缺模型而编译失败、启动崩溃或直接退出；真实模型代码路径保留并隔离；",
  "③ 界面明确提示「演示模式（未检测到模型文件）」；",
  "④ 禁止把模型二进制写死进源码，也禁止依赖平台自动下载超大模型。",
].join("\n");

export function buildPromptBlock(spec: RequirementSpec): string {
  const lines = [
    "【需求理解 · 环境契约（平台已完成能力探测，必须严格遵守）】",
    `目标：${goalSummary(spec.goal)}`,
    `交付形态：${spec.deliverable}`,
  ];
  if (spec.domain) {
    lines.push(`功能域：${spec.domain}——必须按该域实现，严禁跑偏成其它类型的程序。`);
  }
  // 【语义接住 · 执行侧】副脑理解的功能点/约束/产物名必须进生成提示词，不能只停留在回显。
  // 例：做 3D 迷宫、要通关动画、离线单文件 → 这些写进 prompt，模型照着做，不用再猜。
  if (spec.features?.length) {
    lines.push(`功能点（大脑已理解，必须实现）：${spec.features.join("、")}。`);
  }
  if (spec.constraints?.length) {
    lines.push(`约束（大脑已理解，必须遵守）：${spec.constraints.join("、")}。`);
  }
  if (spec.target) {
    lines.push(`产物名（大脑已理解，按此命名）：${spec.target}。`);
  }
  const avail = spec.checks.filter((c) => c.state === "available");
  const degraded = spec.checks.filter((c) => c.state === "degradable");
  const blocked = spec.checks.filter((c) => c.state === "blocked");
  if (avail.length) {
    lines.push(`已确认可用：${avail.map((c) => c.name).join("、")}（按现有约束正常使用）`);
  }
  // 降级只可能来自「用户点了强制降级」或「设置里强制降级」，话术必须如实说明，避免模型自行阉割
  for (const c of degraded) {
    lines.push(
      c.forbid === false
        ? `降级 · ${c.name}：${DEGRADE_RULE}`
        : `降级 · ${c.name}：${DEGRADE_RULE}；禁止 #include 其头文件、禁止调用其 API/COM 接口。`,
    );
  }
  for (const c of blocked) {
    lines.push(`环境阻断 · ${c.name}：${c.plan}；禁止依赖该能力，输出不依赖它的替代实现。`);
  }
  if (spec.notes.length) {
    lines.push(`平台备注：${spec.notes.join("；")}`);
  }
  return lines.join("\n");
}
