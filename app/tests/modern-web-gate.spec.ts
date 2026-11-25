import { describe, expect, it } from "vitest";
import {
  MODERN_WEB_ERROR_CODE,
  formatViolationsForHealer,
  isModernWebTarget,
  judgeModernWeb,
  scanModernWebHtml,
} from "../src/utils/modernWeb";
import {
  composeModernWebBlock,
  loadModernWebMount,
  shouldMountModernWeb,
} from "../src/utils/skillMount";

const GOOD = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>看板</title>
<style>
:root { --gap: 1rem; }
.board { display: grid; gap: var(--gap); grid-template-columns: minmax(0,1fr); }
.bar { transform: scaleX(.5); transition: transform .2s; }
@media (prefers-reduced-motion: reduce) { .bar { transition: none; } }
</style>
</head>
<body>
<header><h1>数据</h1></header>
<main>
<label for="q">搜索</label><input id="q" type="search" autocomplete="off">
<button type="button" id="open">打开弹窗</button>
<dialog id="d"><button type="button" id="close">关闭</button></dialog>
<ul><li>项目 1</li></ul>
</main>
<script>
document.getElementById("open").addEventListener("click", () => document.getElementById("d").showModal());
document.getElementById("close").addEventListener("click", () => document.getElementById("d").close());
</script>
</body>
</html>`;

describe("MWG 扫描器", () => {
  it("合规产物零违规", () => {
    expect(scanModernWebHtml(GOOD)).toEqual([]);
    expect(judgeModernWeb("index.html", GOOD).ok).toBe(true);
  });

  it("div onclick 命中，且给 Healer 可执行改法", () => {
    const html = `<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width"></head><body><div onclick="go()">点我</div></body></html>`;
    const v = scanModernWebHtml(html);
    const rules = v.map((x) => x.rule);
    expect(rules).toContain("MWG-1-clickable-not-button");
    expect(formatViolationsForHealer(v)).toContain("改法");
  });

  it("手写 modal 无 <dialog> 被打回", () => {
    const html = `<html><head><meta name="viewport" content="x"></head><body><div class="modal">弹窗</div></body></html>`;
    expect(scanModernWebHtml(html).map((v) => v.rule)).toContain("MWG-3-handmade-modal");
  });

  it("有动画但没有 prefers-reduced-motion 被打回", () => {
    const html = `<html><head><meta name="viewport" content="x"><style>@keyframes spin{to{transform:rotate(360deg)}} .a{animation:spin 2s infinite}</style></head></html>`;
    expect(scanModernWebHtml(html).map((v) => v.rule)).toContain("MWG-4-no-reduced-motion");
  });

  it("float 布局与布局属性过渡都被识别；进度条 width 过渡不误杀", () => {
    const html = `<html><head><meta name="viewport" content="x"><style>.l{float:left}.c{transition:all .3s}.d{transition:left .3s}</style></head></html>`;
    const rules = scanModernWebHtml(html).map((v) => v.rule);
    expect(rules).toContain("MWG-5-float-layout");
    expect(rules).toContain("MWG-7-layout-animation");
    // 真机教训：进度条 .meter{transition:width} 被误判成布局抖动，把合格产物打回给 Healer
    const meter = `<html><head><meta name="viewport" content="x"><style>.m{transition:width .6s cubic-bezier(.22,1,.36,1)}</style></head></html>`;
    expect(scanModernWebHtml(meter).map((v) => v.rule)).not.toContain("MWG-7-layout-animation");
  });

  it("门禁打回时抛固定错误码并带完整清单", () => {
    const html = `<html><body><span onclick="x()">a</span></body></html>`;
    const verdict = judgeModernWeb("dashboard.html", html);
    expect(verdict.ok).toBe(false);
    expect(verdict.code).toBe(MODERN_WEB_ERROR_CODE);
    expect(verdict.message).toContain("未通过现代 Web 规范门禁");
  });

  it("非网页产物不扫（源码/报告不受影响）", () => {
    expect(isModernWebTarget("src/main.cpp")).toBe(false);
    expect(judgeModernWeb("REPORT.md", "<div onclick='x'>").ok).toBe(true);
  });
});

describe("MWG 自动挂载（层 1）", () => {
  it("大屏/网页/表单任务自动命中", () => {
    expect(shouldMountModernWeb({ requirement: "生成一个项目数据大屏" })).toBe(true);
    expect(shouldMountModernWeb({ requirement: "做个 H5 报名页" })).toBe(true);
    expect(shouldMountModernWeb({ language: "html" })).toBe(true);
    expect(shouldMountModernWeb({ requirement: "写个排序算法" })).toBe(false);
  });

  it("技能文件缺失时用内置铁律托底，不降级", async () => {
    const out = await loadModernWebMount(
      "生成一个数据大屏",
      {},
      {
        readSkill: async () => {
          throw new Error("not installed");
        },
      },
    );
    expect(out.block).toContain("MWG");
    expect(out.block).toContain("<dialog>");
    expect(out.log.join(" ")).toContain("内置");
  });

  it("技能文件存在时优先挂真文件", async () => {
    const out = await loadModernWebMount(
      "大屏",
      {},
      { readSkill: async () => "# MWG\n原生 dialog 必须有" },
    );
    expect(out.block).toContain("modern-web-expert.md");
  });

  it("内置块覆盖四条硬规则", () => {
    const { block } = composeModernWebBlock({});
    expect(block).toContain("prefers-reduced-motion");
    expect(block).toContain("<dialog>");
    expect(block).toContain("flex");
    expect(block).toContain("button");
  });
});
