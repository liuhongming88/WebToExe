// agent store 的「验证码处理」action 簇。
// 工厂返回方法对象，主 store actions 里 `...createCaptchaActions()` 展开。
// 依赖：api/invoke、captchaSolver 工具、log store；滑块几何由桥接以 captcha-slider-geom 事件回传，onStatus 里继续。
import { api, errMsg } from "../../api/invoke";
import { loadImageData, solveSliderGap, type SliderGeom } from "../../utils/captchaSolver";
import { useLogStore } from "../log";

/** 本簇用到的 store 上下文（仅声明所需成员，避免依赖 agent.ts 类型造成循环） */
export interface CaptchaCtx {
  captchaPending: boolean;
  captchaSolving: boolean;
  captchaSolveAt: number;
  captchaOrigin: { x: number; y: number };
  status: string;
}

export function createCaptchaActions() {
  return {
    /**
     * 验证码人工接管：用户手动完成中间网页验证码后点「我已完成」，
     * 通知桥接恢复自动发送流程（验证码仍存在时桥接会重新进入接管，不会误放行）。
     */
    async confirmCaptcha(this: CaptchaCtx): Promise<void> {
      const log = useLogStore();
      try {
        await api.execWebviewScript(
          "window.__WTE_BRIDGE__ && window.__WTE_BRIDGE__.resumeCaptcha && window.__WTE_BRIDGE__.resumeCaptcha();",
        );
      } catch (e) {
        log.push("SYS", `恢复自动流程失败：${errMsg(e)}`, "err");
      }
      this.captchaPending = false;
      this.status = "待命：验证已确认完成，平台会自动继续";
    },

    /**
     * 滑块验证码半自动求解（第 1 步）：量屏幕几何 + 让桥接量网页内几何。
     * 同一轮验证码只尝试 1 次（60 秒冷却），避免反复拖拽触发风控；
     * 识别/拖拽失败不会改变 captchaPending，仍保留原有人工接管提示。
     */
    async tryAutoSolveCaptcha(this: CaptchaCtx): Promise<void> {
      if (this.captchaSolving) return;
      if (Date.now() - this.captchaSolveAt < 60_000) return;
      this.captchaSolveAt = Date.now();
      this.captchaSolving = true;
      // 看门狗：几何事件万一没回来（桥接异常/网页改版），20 秒后允许后续重试，避免永久卡住
      window.setTimeout(() => {
        this.captchaSolving = false;
      }, 20_000);
      const log = useLogStore();
      try {
        log.push("WEB", "检测到滑块验证：正在尝试自动拖拽（会弹出安全审批，允许后执行）…", "info");
        const rect = await api.webViewGeometry();
        if (!rect.ok) throw new Error(rect.message || "未取到右侧网页的屏幕位置");
        this.captchaOrigin = { x: rect.screenX ?? 0, y: rect.screenY ?? 0 };
        // 桥接量完几何会以 captcha-slider-geom 事件回传，后续在 onStatus 里继续
        await api.execWebviewScript(
          "window.__WTE_BRIDGE__ && window.__WTE_BRIDGE__._captcha && window.__WTE_BRIDGE__._captcha.sliderInfo && window.__WTE_BRIDGE__._captcha.sliderInfo();",
        );
      } catch (e) {
        this.captchaSolving = false;
        log.push("WEB", `滑块自动求解不可用：${errMsg(e)}，请在右侧手动完成验证`, "warn");
      }
    },

    /**
     * 滑块验证码半自动求解（第 2 步）：截图 → 识别缺口 → 拟人拖拽 → 交回桥接复核。
     * 任一步失败都静默回落人工接管，不抛错、不切站。
     */
    async solveCaptchaSlider(this: CaptchaCtx, geom: SliderGeom): Promise<void> {
      // 防重入：重复的几何事件只处理一次
      if (!this.captchaSolving) return;
      const log = useLogStore();
      try {
        if (!geom.handle || !geom.image || !geom.viewport) throw new Error("滑块几何不完整");
        const shot = await api.captureWebPixels();
        if (!shot.ok || !shot.image || !shot.pixelWidth || !shot.pixelHeight) {
          throw new Error(shot.message || "网页截图失败");
        }
        const img = await loadImageData(shot.image);
        const found = solveSliderGap(img, shot.pixelWidth, shot.pixelHeight, geom);
        if (!found) throw new Error("未能识别验证码缺口");

        const scaleX = shot.pixelWidth / geom.viewport.w;
        const scaleY = shot.pixelHeight / geom.viewport.h;
        const startX = Math.round(this.captchaOrigin.x + (geom.handle.x + geom.handle.w / 2) * scaleX);
        const startY = Math.round(this.captchaOrigin.y + (geom.handle.y + geom.handle.h / 2) * scaleY);
        const endX = Math.round(startX + found.offsetCss * scaleX);
        log.push(
          "WEB",
          `识别到缺口：需右移 ${Math.round(found.offsetCss)}px（置信度 ${found.confidence.toFixed(2)}），执行拟人拖拽`,
          "info",
        );
        await api.computerDrag(startX, startY, endX, startY, 950);
        // 拖完交给桥接复核（验证码弹窗有退出动画，桥接会重试 3 次再判结果）
        await api.execWebviewScript(
          "window.__WTE_BRIDGE__ && window.__WTE_BRIDGE__._captcha && window.__WTE_BRIDGE__._captcha.checkAfterDrag && window.__WTE_BRIDGE__._captcha.checkAfterDrag();",
        );
      } catch (e) {
        log.push("WEB", `自动拖拽未完成：${errMsg(e)}，请在右侧手动完成滑块验证`, "warn");
      } finally {
        this.captchaSolving = false;
      }
    },
  };
}
