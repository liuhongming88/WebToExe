// 真机审查第 3 轮（2026-11-26）三条 UI 缺陷的回归锁。
//
//   1. 左右侧栏底色不一致：右栏代码预览底色是 --editor-bg: #1E1E1E（跟着 Monaco 的 vs-dark 走），
//      属于体系外的中性灰；左栏 / 终端是深空底 #070A12。改成：Monaco 注册 wte-dark 主题，
//      底色读设计令牌 --surface-0，外框 --editor-bg 指向同一个变量。
//   2. 标题栏儿童按钮是彩色 emoji 👦，和旁边线性的手机图标不是一套：换成 LineIcon kid 线性轮廓。
//   3. （见 logo-mount.spec.ts 与 skills.rs 单测）
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (p: string) => readFileSync(resolve(__dirname, p), "utf8");
const APP = "../src/App.vue";
const PREVIEW = "../src/components/code/CodePreview.vue";
const MODE = "../src/components/common/ModeSwitch.vue";
const ICON = "../src/components/common/LineIcon.vue";

describe("右栏底色 · 并入深空底", () => {
  it("App.vue 不再写死 #1E1E1E，编辑器底色指向设计令牌", () => {
    const app = read(APP);
    expect(app).not.toMatch(/#1e1e1e/i);
    // 两个作用域（:root 与 开发者模式硬兜底）都必须指向令牌，少改一处就会在某种状态下复发
    const hits = app.match(/--editor-bg:\s*var\(--surface-0\);/g) ?? [];
    expect(hits.length).toBe(2);
  });

  it("Monaco 用自定义主题：底色读令牌，不再直接用 vs-dark 的灰底", () => {
    const src = read(PREVIEW);
    // 主题名是 Monaco 注册表的对外键，锁字符串即可，不锁承载它的局部变量名
    expect(src).toContain('"wte-dark"');
    expect(src).not.toMatch(/monacoTheme\s*=\s*\(\)\s*=>\s*\(theme\.isDark\s*\?\s*"vs-dark"/);
    expect(src).toMatch(/MONACO_DARK,\s*\{[\s\S]{0,120}base:\s*"vs-dark"[\s\S]{0,160}"editor\.background":\s*editorBgFromTokens\("--surface-0"/);
    expect(src).toMatch(/MONACO_LIGHT,\s*\{[\s\S]{0,120}base:\s*"vs"[\s\S]{0,160}"editor\.background":\s*editorBgFromTokens\("--surface-1"/);
    // 创建编辑器前必须先注册主题，否则 create 时按名字找不到 wte-dark
    const order = src.indexOf("ensureMonacoThemes(m);");
    expect(order).toBeGreaterThan(src.indexOf("const m = await loadMonaco();"));
    expect(order).toBeLessThan(src.indexOf("editor = m.editor.create("));
    // 主题切换后重新注册再 setTheme（等一帧让令牌先生效）
    expect(src).toMatch(/watch\(\s*\(\)\s*=>\s*theme\.isDark,\s*async\s*\(\)\s*=>\s*\{[\s\S]{0,160}?await nextTick\(\);[\s\S]{0,80}?ensureMonacoThemes\(monaco\);[\s\S]{0,60}?setTheme\(monacoTheme\(\)\)/);
  });
});

describe("标题栏儿童按钮 · 线性轮廓", () => {
  it("单图标版用 LineIcon kid，不再用彩色 emoji；图标库里有 kid", () => {
    const src = read(MODE);
    const single = src.slice(src.indexOf(`variant === 'single'`), src.indexOf(`v-else class="seg"`));
    expect(single).toContain('<LineIcon name="kid" :size="15" />');
    expect(single).not.toContain("👦");
    expect(read(ICON)).toContain("kid: '<circle");
  });

  it("儿童页内的分段版保留角色 emoji（儿童模式保留 emoji 是既定口径）", () => {
    const src = read(MODE);
    const seg = src.slice(src.indexOf(`v-else class="seg"`), src.indexOf("</template>"));
    expect(seg).toContain("👦");
  });
});
