// 儿童模式右上角 🎁 → 扩展中心【Token 福利】Tab 的接线契约测试。
//
// 为什么不 mount 组件：KidHome 依赖 @tauri-apps/api/window、agent/build/webchat 等一堆 store，
// mount 成本高且要 mock 掉半个世界；而这条链路只有「按钮 → emit → 父级开弹层 + focusTab」三跳，
// 用源码契约守住「谁把接线拆了 / 谁又塞回第二个实例」这类事故就够了，跑得还飞快。
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (p: string) => readFileSync(resolve(__dirname, p), "utf8");
const KID = "../src/components/kid/KidHome.vue";
const LAYOUT = "../src/components/layout/MainLayout.vue";
const HUB = "../src/components/ExtensionHub.vue";

// 📸 选图 / 🧩 物品拆解：这条链路依赖网页多模态附件框，必须「有就绪检查、失败保留照片」，
// 不能静默发出去然后什么都不发生。
describe("儿童模式 📸 选图 / 🧩 物品拆解", () => {
  it("按钮文案与实际行为一致（打开相册/文件选择，不是相机）", () => {
    const src = read(KID);
    // 只认措辞：按钮上的 📸 已换成线性图标（第5批 UI 改版），文案本身不变
    expect(src).toContain("选张照片");
    expect(src).not.toContain("拍张照片");
    expect(src).toContain("api.pickImage()");
    expect(src).toContain("🧩 物品拆解");
  });

  it("拆解模式用 DISASM_PROMPT（解剖图解），清图后复位", () => {
    const src = read(KID);
    expect(src).toContain("disasmMode");
    expect(src).toContain("DISASM_PROMPT");
    expect(src).toMatch(/内部解剖图解/);
    expect(src).toMatch(/function clearPhoto[\s\S]{0,300}?disasmMode\.value = false/);
  });

  it("拆解/识图直连 API 通道，不再借网页 AI 的附件框（网页那边会串台）", () => {
    const src = read(KID);
    // 照片一律走 kid_disassemble（后端 chat_vision：识图模型轮询，402 自动切通道）
    expect(src).toContain("api.kidDisassemble(img.path, prompt)");
    expect(src).not.toContain("api.sendWebImage(img.path, prompt)");
    // 拆解结果在页面内出卡片，原图与图解并排
    expect(src).toContain("disasmResult");
    expect(src).toContain("disasm-svg");
    // 识别不出结果时要有明确提示，不能静默
    expect(src).toMatch(/这次没拆开/);
  });
  it("儿童模式纯文字：API 主通道 + 网页 AI 最终兜底（2026-11-28 刘总口径：不许没结果）", () => {
    const src = read(KID);
    expect(src).toContain("儿童模式：API 通道直出游戏");
    // API 全通道失败后必须转三模式最终兜底（儿童=网页 AI），而不是直接报「没做出来」
    // 只断言「调了 finalFallback + 兜底文案」这一契约，不绑定实参变量名（指令可能被知识主题等包装）
    expect(src).toMatch(/agent\.finalFallback\([^,]+, "儿童模式：网页 AI 最终兜底"/);
    expect(src).toMatch(/这次没做出来/);
  });
});

describe("儿童模式 🎁 Token 福利入口归属", () => {
  it("儿童界面不再放大人的 🎁 福利按钮（入口统一在专业/开发者模式的扩展中心）", () => {
    const src = read(KID);
    // Token 福利属于大人功能，新版儿童 UI 已移除右上角直达按钮
    expect(src).not.toContain("welfare-btn");
    expect(src).not.toMatch(/emit\('open-welfare'\)/);
    expect(src).toContain("Token 福利是大人功能");
    // 声明保留，避免父组件监听落到根节点变成未知属性
    expect(src).toMatch(/defineEmits<\{[^}]*open-welfare/);
  });

  it("MainLayout 收到事件后开弹层并 focusTab('token')", () => {
    const src = read(LAYOUT);
    expect(src).toContain('@open-welfare="openTokenFromKid"');
    const at = src.indexOf("async function openTokenFromKid");
    expect(at, "找不到 openTokenFromKid").toBeGreaterThan(-1);
    const fn = src.slice(at, at + 500);
    expect(fn).toContain("showExtension.value = true");
    expect(fn).toContain('focusTab?.("token", "儿童模式")');
    // 必须先等一帧再切 Tab，否则打在上一个实例上无效
    expect(fn).toContain("await nextTick()");
  });

  it("扩展中心实例只有一个、且在 rail 之外（儿童模式没有 rail 也能弹）", () => {
    const src = read(LAYOUT);
    const instances = src.match(/<ExtensionHub[\s>]/g) ?? [];
    expect(instances, "只能有一个 ExtensionHub 实例，否则 focusTab 会打错对象").toHaveLength(1);
    // rail 是 v-if="!kid.enabled"，实例若留在里面，儿童模式就永远弹不出来
    const navStart = src.indexOf('<nav v-if="!kid.enabled"');
    const navEnd = src.indexOf("</nav>", navStart);
    expect(navStart).toBeGreaterThan(-1);
    expect(navEnd).toBeGreaterThan(navStart);
    expect(src.slice(navStart, navEnd)).not.toContain("<ExtensionHub");
  });

  it("ExtensionHub 暴露 focusTab，旧 token 深链定位到统一算力页的福利区", () => {
    const src = read(HUB);
    expect(src).toContain("defineExpose({ focusTab })");
    expect(src).toMatch(/type ExtTab = [^;]*"token"/);
    expect(src).toContain('token: "models"');
    // 旧 token 深链仍是特例分支（锁判定键，不锁 if 写法）
    expect(src).toContain('id === "token"');
    expect(src).not.toContain('{ id: "token"');
  });
});

// 返回按钮（关闭按钮左边）：一点回上一事件 —— 儿童模式 🎁 进福利分页 → 回儿童模式，
// 开发者页 📱 进手机配对 → 回开发者模式；在弹层内部切过 Tab 则先逐级退回。
describe("扩展中心 · 返回按钮", () => {
  it("返回按钮位于关闭按钮左边", () => {
    const src = read(HUB);
    const back = src.indexOf('class="ext-back"');
    const close = src.indexOf('class="ext-close"');
    expect(back, "找不到返回按钮").toBeGreaterThan(-1);
    expect(close).toBeGreaterThan(-1);
    expect(back).toBeLessThan(close);
  });

  it("返回先退 Tab 历史栈，栈空才关闭弹层", () => {
    const src = read(HUB);
    const at = src.indexOf("function goBack()");
    expect(at).toBeGreaterThan(-1);
    const fn = src.slice(at, at + 400);
    expect(fn).toContain("tabHistory.value.pop()");
    expect(fn).toContain("closeModal()");
    // 切 Tab 要压栈，否则返回无从谈起
    const sw = src.indexOf("function switchTab(");
    expect(sw).toBeGreaterThan(-1);
    expect(src.slice(sw, sw + 300)).toContain("tabHistory.value.push(activeTab.value)");
  });

  it("外部入口传入来源界面名（返回按钮提示 + 返回即回到来源界面）", () => {
    const src = read(LAYOUT);
    expect(src).toContain('focusTab?.("mobile", origin)');
    expect(src).toContain("开发者模式");
    expect(src).toContain("儿童模式");
    // 弹层关闭后清空历史与来源，下次打开是全新一次
    expect(read(HUB)).toContain("openedFrom.value = \"\"");
  });
});
