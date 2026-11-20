// web-tool-toolknit · ToolKnit 在线工具箱（内置网页工具插件）
//
// 【说明】本插件封装免费在线工具箱 toolknit.com（97 个工具，10 大分类）。
//   主脑经 type=skill + get_system_prompt 感知本工具与调用方式；openTool 用
//   系统默认浏览器（explorer.exe url）打开 toolknit 工具页，随后主脑走
//   视觉闭环（desktop_snapshot / desktop_find / desktop_look + desktop_act / desktop_input）
//   完成交互——网页工具无 stdout，不能像 CLI 直接拿返回值。
//
// 【安全红线】openTool 只允许 toolknit.com 域名的 http/https URL，且仅 spawn
//   explorer.exe（打开浏览器），绝不执行任意命令。
//
// 协议：docs/plugin-contract.md §4（NDJSON 单行帧，stdin=请求 / stdout=响应）。
import { spawn } from "node:child_process";
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, terminal: false });
const send = (o) => process.stdout.write(JSON.stringify(o) + "\n");

const HOME_URL = "https://toolknit.com/zh";

const SYSTEM_PROMPT = `【内置网页工具】ToolKnit 在线工具箱（插件 id=web-tool-toolknit）
ToolKnit 是免费在线工具箱：97 个工具、10 大分类，无需注册，文件在本机处理。
调用方式：用本插件 openTool({ url }) 在系统浏览器打开对应工具页 → 用 wait_for_window 等浏览器窗口出现 → 有 UIA 树时 desktop_snapshot / desktop_find 拿 ref 后 desktop_act 操作；无 UIA 树时 desktop_look 看图拿坐标 → desktop_pointer 确认屏幕范围 → desktop_input（click/type/key/hotkey/scroll/drag）完成操作（上传文件、点按钮、填参数）→ 再用 desktop_look / desktop_snapshot 确认结果；下载产物由用户在浏览器里保存。

【任务 → 工具页 URL 映射】openTool 的 url 必须是 toolknit.com 域名的 https 链接，例如：
- PDF：转 Word /zh/tools/pdf-to-word.html · 合并 /zh/tools/merge-pdf.html · 压缩 /zh/tools/compress-pdf.html · 转图片 /zh/tools/pdf-to-image.html · Word 转 PDF /zh/tools/word-to-pdf.html
- 图片：压缩 /zh/tools/compress-image.html · 转 PDF /zh/tools/image-to-pdf.html · 移除背景(抠图) /zh/tools/background-remover.html · 裁剪 /zh/tools/image-crop.html · 调整大小 /zh/tools/image-resizer.html · JPG↔PNG↔WebP /zh/tools/jpg-to-png.html /zh/tools/png-to-jpg.html /zh/tools/webp-to-png.html
- 文本：字数统计 /zh/tools/character-counter.html · 提取文本 /zh/tools/extract-text.html · 文本对比 /zh/tools/text-diff.html · JSON 格式化 /zh/tools/json-formatter.html · 哈希生成 /zh/tools/hash-generator.html · 文本转语音 /zh/tools/text-to-speech.html
- 创意：白板 /zh/tools/whiteboard.html · 二维码生成 /zh/tools/qr-code-generator.html · Emoji 搜索 /zh/tools/emoji-finder.html · 取色器 /zh/tools/color-picker.html · 密码生成 /zh/tools/password-generator.html · 签名生成 /zh/tools/signature-maker.html · ASCII 艺术 /zh/tools/ascii-art.html
- 视频：压缩 /zh/tools/compress-video.html · 转 GIF /zh/tools/video-to-gif.html · 截图 /zh/tools/video-screenshot.html · 转音频 /zh/tools/video-to-audio.html
- 音频：MP3 转 WAV /zh/tools/mp3-to-wav.html · WAV 转 MP3 /zh/tools/wav-to-mp3.html · 节拍器 /zh/tools/metronome.html · BPM 检测 /zh/tools/bpm-detector.html
- 计算/时间：单位换算 /zh/tools/unit-converter.html · 百分比 /zh/tools/percentage-calculator.html · BMI /zh/tools/bmi-calculator.html · 番茄钟 /zh/tools/pomodoro-timer.html · 倒计时 /zh/tools/countdown-timer.html · 世界时钟 /zh/tools/world-clock.html
- AI 辅助：降 AI 与润色 /zh/tools/ai-humanizer.html · 文字冒险 /zh/tools/ai-text-adventure.html · 塔罗 /zh/tools/ai-tarot.html
- 兜底：不明确用哪个工具时，openTool 打开首页 https://toolknit.com/zh（含全部分类导航，按需进入）。

【操作铁律】网页工具无 stdout——不能像 CLI 一样拿返回值；上传/下载文件、点击等需要用户在浏览器界面配合的操作，必须用 desktop_look / desktop_snapshot 看清界面后再用 desktop_input 操作，绝不假定操作必然成功。`;

// openTool 安全校验：只允许 toolknit.com 域名的 http/https URL（返回规范化 URL 或 null）。
function safeToolknitUrl(url) {
  if (typeof url !== "string") return null;
  const trimmed = url.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  let u;
  try {
    u = new URL(trimmed);
  } catch {
    return null;
  }
  if (u.hostname !== "toolknit.com") return null;
  return u.toString();
}

// 用系统默认浏览器打开 toolknit 工具页（对齐宿主 open_app：explorer.exe url）。
// url 缺省/空 → 打开首页（用户未指定工具）；显式传入非法 URL → 拒绝，绝不兜底打开。
function openTool(url) {
  if (url === undefined || url === null || url === "") {
    return Promise.resolve({ opened: true, url: HOME_URL });
  }
  const target = safeToolknitUrl(url);
  if (!target) {
    return Promise.resolve({
      opened: false,
      error: "url 必须是 toolknit.com 域名的 http/https 链接",
    });
  }
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn("explorer.exe", [target], { windowsHide: true });
    } catch (e) {
      resolve({ opened: false, error: String(e) });
      return;
    }
    child.on("error", (e) => resolve({ opened: false, error: String(e) }));
    child.on("spawn", () => resolve({ opened: true, url: target }));
  });
}

rl.on("line", async (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params = {} } = msg || {};
  if (method === "handshake") {
    send({
      jsonrpc: "2.0",
      id,
      result: { contractVersion: "0.1.0", runtime: "node", methods: ["get_system_prompt", "openTool"] },
    });
  } else if (method === "get_system_prompt") {
    send({ jsonrpc: "2.0", id, result: { systemPrompt: SYSTEM_PROMPT } });
  } else if (method === "openTool") {
    const r = await openTool(params.url);
    send({ jsonrpc: "2.0", id, result: r });
  } else {
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: "unknown method: " + method } });
  }
});
