// 🛠 工具岛甲板 + @ 自动召唤候选的契约测试。
// 用户三条硬抱怨：「专家不要在 3 个点按钮里面」「@ 自动弹出列表」「在开发者模式都没有」，
// 这里逐条钉住：悬停工具条弹甲板、芯片平铺、权限三档直选、专家独立成芯片、@ 有候选下拉。
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (p: string) => readFileSync(resolve(__dirname, p), "utf8");
const DEV = "../src/components/dev/DevTerminal.vue";
const DECK = "../src/components/dev/DevToolDeck.vue";
const DOCK = "../src/components/workbench/FloatingDock.vue";
const LAYOUT = "../src/components/layout/MainLayout.vue";

describe("🛠 工具岛 · 已退场（V8.5 极简工具条）", () => {
  it("DevTerminal 不再挂载悬停甲板，改为 composer 内 ＋/⋯ 合并菜单", () => {
    const src = read(DEV);
    // 工具岛整段撤出：没有 hover 区、没有 DevToolDeck 实例、没有 300ms 移入缓冲
    expect(src).not.toContain('class="tool-zone"');
    expect(src).not.toContain("@mouseenter=\"onToolEnter\"");
    expect(src).not.toContain("<DevToolDeck");
    expect(src).not.toContain("deckInitialSub");
    // 取而代之：＋ 添加 / ⋯ 工具与权限（权限三档、计费、辩论、提示词、截图都在里面）
    expect(src).toContain('class="icon plus"');
    expect(src).toContain('class="icon tools"');
    expect(src).toContain('class="mini-pop"');
    expect(src).toContain("setPermLevel(p.id)");
  });

  it("旧的 ＋ 菜单整段已删，不出现第二份目录/文件入口", () => {
    const src = read(DEV);
    expect(src).not.toContain('v-if="menuOpen"');
    expect(src).not.toContain("permOpen");
    // open-hub 出口已随 💡 提示词一起上移到底部坞，DevTerminal 不再对外开扩展中心
    expect(src).not.toContain("open-hub");
    expect(src).not.toContain("defineEmits");
    expect(src).not.toContain('"open-welfare"');
    expect(src).not.toContain('"open-prompts"');
  });
});

describe("🛠 工具岛 · 芯片平铺（用户点名的入口都在）", () => {
  const deck = read(DECK);

  it("＋ 文件·文件夹 / 💬 网页 / 📱 手机 / 📦 项目 全平铺", () => {
    expect(deck).toContain("＋ 文件·文件夹");
    expect(deck).toContain("💬 网页");
    expect(deck).toContain("📱 手机");
    expect(deck).toContain("📦 项目");
  });

  it("＋ 展开的是本地电脑弹窗三项（目录 / 文件 / 图片），走 add-target 事件", () => {
    expect(deck).toContain("选择项目目录（按需求分析 / 操作）");
    expect(deck).toContain("选择文件（只分析这个文件）");
    expect(deck).toContain("选择图片（放大预览 / 作为参考）");
    expect(deck).toContain('emit(\'add-target\', \'dir\')');
    expect(deck).toContain('emit(\'add-target\', \'file\')');
    expect(deck).toContain('emit(\'add-target\', \'image\')');
  });

  it("技能 / 插件 / 专家 / @ / 福利 各有独立芯片，专家不再依赖 ⋯", () => {
    expect(deck).toContain("🎓 技能");
    expect(deck).toContain("🧩 插件");
    expect(deck).toContain("👥 专家");
    expect(deck).toContain("@ 召唤");
    expect(deck).toContain("🎁 福利");
    expect(deck).toContain("💡 提示词");
    // 坞的三点菜单里不该再放专家
    expect(read(DOCK)).not.toContain("👥 专家");
  });

  it("技能连扩展中心技能页（installed 折叠区是「已接入插件与技能」），插件默认自动", () => {
    expect(deck).toContain("技能天梯热榜 · 已安装");
    expect(deck).toContain("默认自动");
    expect(deck).toContain('emit(\'open-hub\', \'installed\')');
    expect(deck).toContain('emit(\'open-hub\', \'experts\')');
  });

  it("权限三档直接可见可切（自动允许 / 手动允许 / 完全允许）", () => {
    expect(deck).toContain("自动允许");
    expect(deck).toContain("手动允许");
    expect(deck).toContain("完全允许");
    expect(deck).toContain("dev.setRunPermission(level)");
    expect(deck).toContain('id: "manual"');
    expect(deck).toContain('id: "auto"');
    expect(deck).toContain('id: "full"');
  });

  it("项目芯片显示当前项目 + 历史列表可切回", () => {
    expect(deck).toContain("api.getRecentProjects()");
    expect(deck).toContain("project.open(r.path)");
    expect(deck).toContain("当前构建项目");
    expect(deck).toContain("历史项目");
  });

  it("手机芯片给的是三件可执行的事（配对页 / 换新码 / 生成 APK）", () => {
    expect(deck).toContain("🔗 打开配对页");
    expect(deck).toContain("🔄 换新码");
    expect(deck).toContain("📦 生成 APK");
    expect(deck).toContain("/v1/multimodal/pair");
    expect(deck).toContain("api.buildMobileApk()");
    // 更多设置仍指路扩展中心手机遥控页
    expect(deck).toContain('emit(\'open-hub\', \'mobile\')');
  });

  it("子面板定高 + 内部滚动：甲板不会因面板长短变高变矮把光标甩出面板", () => {
    // 真机事故：点「手机」（只有 3 颗按钮）后甲板变矮、芯片往下跳，光标落到甲板外
    // → mouseleave → 甲板自己关掉。定高后任何子面板占同样高度，芯片不再移动。
    expect(deck).toMatch(/\.sub\s*\{[^}]*height:\s*196px/);
    expect(deck).toMatch(/\.sub\s*\{[^}]*overflow-y:\s*auto/);
  });

  it("甲板背景半透明 + 背景模糊：不许整块挡死后面的代码/日志", () => {
    // 用户原话「工具岛背景要半透明，不要完全遮挡后面内容」。
    // 判据：deck 与子面板的底色必须是 rgba(...)，且带 backdrop-filter；
    // 出现不透明的 #18202c / #11161e / #0f141c 实心底色即为回归。
    expect(deck).toMatch(/\.deck\s*\{[\s\S]*?background:\s*linear-gradient\(180deg,\s*rgba\(/);
    expect(deck).toMatch(/\.deck\s*\{[\s\S]*?backdrop-filter:\s*blur\(/);
    expect(deck).toMatch(/\.sub\s*\{[\s\S]*?background:\s*rgba\(/);
    expect(deck).not.toMatch(/\.deck\s*\{[\s\S]*?background:\s*linear-gradient\(180deg,\s*#/);
    expect(deck).not.toMatch(/\.sub\s*\{[\s\S]*?background:\s*#0f141c/);
  });

  it("坞 ⋯ 与 composer 去重：两边已有的一律不在「更多」里重复", () => {
    const dock = read(DOCK);
    expect(dock).not.toContain("🎯 本次操作目标（目录 / 文件分析）");
    // 气泡已有 🧩 插件 / 🎁 福利 / 模式 / 技能，composer 已有 💡 提示词与 📷🎤 发送，
    // 所以「更多」里这些旧入口必须全部删掉
    expect(dock).not.toContain("💡 提示词库（prompts.chat 直达）");
    expect(dock).not.toContain("🛑 终止任务（立刻停抓取 / 编译队列）");
    expect(dock).not.toContain("🧩 发现技能");
    expect(dock).not.toContain("📊 今日免费额度");
    expect(dock).not.toContain("网页 AI 站点（切换 / 添加 / 删除）");
    expect(dock).not.toContain('variant="tri"');
  });
});

describe("@ 召唤 · 输入即弹列表", () => {
  const dev = read(DEV);

  it("输入框绑了 @ 检测，选中即插入规范 token", () => {
    expect(dev).toContain('@input="refreshMention"');
    expect(dev).toContain("activeMentionToken(before)");
    expect(dev).toContain("mentionCandidates(before, emp.all, 8)");
    expect(dev).toContain("function chooseMention");
    expect(dev).toContain("mentionToken(m)");
  });

  it("@ 面板打开时方向键/Enter/Esc 归面板，不会把需求发出去", () => {
    const at = dev.indexOf("function onKeydown");
    const body = dev.slice(at, at + 1200);
    expect(body).toContain('e.key === "ArrowDown"');
    expect(body).toContain('e.key === "ArrowUp"');
    expect(body).toContain("chooseMention(m)");
    expect(body).toContain('e.key === "Escape"');
    // 面板处理在前、发送在后：Enter 命中候选就 return
    expect(body.indexOf("chooseMention(m)")).toBeLessThan(body.indexOf("void send()"));
  });

  it("没打 @ 时维持原来的自动派活口径", () => {
    expect(dev).toContain("await useOrchestratorStore().dispatch(finalText)");
    expect(dev).toContain('finalText.startsWith("@")');
  });

  it("甲板 @ 芯片已撤；composer 里 @ 仍走输入即弹列表", () => {
    expect(dev).not.toContain("function openMentionFromDeck");
    expect(dev).not.toContain('@open-mention=');
    // @ 能力本身不能丢：输入框仍绑 refreshMention
    expect(dev).toContain('@input="refreshMention"');
  });
});

describe("扩展中心接线", () => {
  it("MainLayout 只保留一条 open-hub，实例仍只有一个", () => {
    const src = read(LAYOUT);
    expect(src).toContain('@open-hub="openHubFromDev"');
    expect(src).toContain("async function openHubFromDev");
    const hub = src.match(/<ExtensionHub[\s>]/g) ?? [];
    expect(hub).toHaveLength(1);
  });
});
