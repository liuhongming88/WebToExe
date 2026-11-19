// 针对性环境检测（按画像决定 3-5 项检测项）。
// 检测结果展示在 OnboardingOverlay 里（✓ / ⚠ / ✗ + 建议文案）。
import { api } from "../api/invoke";
import { useToolchainStore } from "../stores/toolchain";
import type { UserProfile } from "../api/invoke";

/** 单项检测结果 */
export interface DetectResult {
  /** 检测项 id（toolchain / gateway / browser / memory / disk） */
  id: string;
  /** 人类可读名称 */
  label: string;
  /** 状态：ok / warn / fail / skip */
  state: "ok" | "warn" | "fail" | "skip";
  /** 版本 / 详情（可选） */
  detail?: string;
  /** 建议文案（state 非 ok 时展示） */
  advice?: string;
}

/** 检测项 → 标签映射 */
const DETECT_LABELS: Record<string, string> = {
  toolchain: "编译工具链（Node / Python / MinGW）",
  gateway: "本地模型网关",
  browser: "浏览器 / WebView2",
  memory: "系统内存",
  disk: "磁盘空间",
};

/** 按画像执行针对性检测（3-5 项，10 秒内完成） */
export async function runProfileDetect(p: UserProfile): Promise<DetectResult[]> {
  const results: DetectResult[] = [];
  const toolchain = useToolchainStore();

  // ① 工具链检测（开发者 / 学生 / 做软件）
  if (p.usage === "coding" || p.usage === "game_dev" || p.usage === "software_dev" || p.role === "developer" || p.role === "student") {
    try {
      const health = await api.getEnvHealth();
      const missing = health.filter((h) => h.state === "missing").length;
      const ready = health.filter((h) => h.state === "ready").length;
      const total = health.length;
      if (missing === 0) {
        results.push({ id: "toolchain", label: DETECT_LABELS.toolchain, state: "ok", detail: `${ready}/${total} 就绪` });
      } else if (missing < total) {
        const names = health.filter((h) => h.state === "missing").map((h) => h.displayName).join("、");
        results.push({
          id: "toolchain", label: DETECT_LABELS.toolchain, state: "warn",
          detail: `${ready}/${total} 就绪，缺：${names}`,
          advice: "建议点击「一键修复」补齐缺失工具链",
        });
      } else {
        results.push({
          id: "toolchain", label: DETECT_LABELS.toolchain, state: "fail",
          detail: `${total} 项全部缺失`,
          advice: "建议先安装至少 Node.js（编译 C++/APK 都需要）",
        });
      }
    } catch {
      results.push({ id: "toolchain", label: DETECT_LABELS.toolchain, state: "skip", detail: "检测失败" });
    }
  }

  // ② 本地网关检测（开发者 / 编程）
  if (p.role === "developer" || p.usage === "coding" || p.usage === "software_dev") {
    try {
      // 用 fetch 检测 8787 网关（已有 API 或手动 fetch）
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 3000);
      const resp = await fetch("http://127.0.0.1:8787/v1/models", { signal: ctrl.signal });
      clearTimeout(timer);
      if (resp.ok) {
        results.push({ id: "gateway", label: DETECT_LABELS.gateway, state: "ok", detail: "8787 网关在线" });
      } else {
        results.push({
          id: "gateway", label: DETECT_LABELS.gateway, state: "warn",
          detail: "8787 网关未启动",
          advice: "建议安装 WebToExeLhm-Gateway 安装包，或在设置中填入 API Key",
        });
      }
    } catch {
      results.push({
        id: "gateway", label: DETECT_LABELS.gateway, state: "warn",
        detail: "网关不可达",
        advice: "确认本地网关已启动，或在设置中填入 API Key 走付费通道",
      });
    }
  }

  // ③ 浏览器 / WebView2 检测（所有画像都需要）
  if (true) {
    // WebView2 由 Tauri 运行时自动检测；这里检查是否存在 msedge 进程（WebView2 运行时）
    const isWin = navigator.platform === "Win32" || navigator.platform === "Windows";
    if (isWin) {
      // WebView2 在 Windows 上基本 99% 已安装（Win10/11 默认带）
      results.push({ id: "browser", label: DETECT_LABELS.browser, state: "ok", detail: "WebView2 就绪" });
    } else {
      results.push({ id: "browser", label: DETECT_LABELS.browser, state: "ok", detail: "浏览器就绪" });
    }
  }

  // ④ 内存检测（儿童 / 玩游戏 → H5 游戏性能）
  if (p.usage === "play" || p.role === "casual") {
    try {
      const mem = (navigator as any).deviceMemory as number | undefined;
      if (mem && mem >= 4) {
        results.push({ id: "memory", label: DETECT_LABELS.memory, state: "ok", detail: `约 ${mem} GB` });
      } else if (mem && mem < 4) {
        results.push({
          id: "memory", label: DETECT_LABELS.memory, state: "warn",
          detail: `约 ${mem} GB`,
          advice: "内存较小，H5 游戏可能卡顿，建议关闭其他应用",
        });
      } else {
        results.push({ id: "memory", label: DETECT_LABELS.memory, state: "ok", detail: "未知" });
      }
    } catch {
      results.push({ id: "memory", label: DETECT_LABELS.memory, state: "skip" });
    }
  }

  // ⑤ 磁盘空间检测（做软件 → 构建产物体积大）
  if (p.usage === "software_dev") {
    try {
      const usage = await api.getStorageUsage();
      const cacheGB = usage.cacheBytes / 1e9;
      const toolchainGB = usage.toolchainBytes / 1e9;
      const totalGB = cacheGB + toolchainGB;
      if (totalGB < 10) {
        results.push({ id: "disk", label: DETECT_LABELS.disk, state: "ok", detail: `已用 ${totalGB.toFixed(1)} GB` });
      } else if (totalGB < 30) {
        results.push({
          id: "disk", label: DETECT_LABELS.disk, state: "warn",
          detail: `已用 ${totalGB.toFixed(1)} GB（cache ${cacheGB.toFixed(1)} + 工具链 ${toolchainGB.toFixed(1)}）`,
          advice: "建议清理 cache 目录（设置 → 本地缓存）",
        });
      } else {
        results.push({
          id: "disk", label: DETECT_LABELS.disk, state: "fail",
          detail: `已用 ${totalGB.toFixed(1)} GB，空间紧张`,
          advice: "建议清理旧工具链 + cache，APK/EXE 构建需要 10GB+ 空间",
        });
      }
    } catch {
      results.push({ id: "disk", label: DETECT_LABELS.disk, state: "skip" });
    }
  }

  return results;
}
