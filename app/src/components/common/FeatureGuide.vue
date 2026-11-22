<!-- 软件功能引导：一屏讲清「这个软件能干什么、每个区域在哪、进阶怎么玩」。
     入口：设置页分组导航打头的「🎓 功能引导」按钮、控制坞「更多 → 🎓 软件功能引导」；首次启动（已登录且未看过）自动弹一次。
     2026-11-22 按当前 UI 全量重建：设置页双分组（普通设置 / 极客高级设置）+ 折叠面板、
     扩展中心 11 Tab、算力调度 🔌 测试连接 / ⚙ 直达配置、开发者终端 🐑/💰 图标线路 chip、
     提示词一键存技能、本地专家目录关联、托盘挂机队列、剪贴板侦测默认关。 -->
<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useWebchatStore } from "../../stores/webchat";

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{ (e: "update:open", v: boolean): void }>();

const webchat = useWebchatStore();

const LS_SEEN = "webtoexe.feature_guide.seen";

type Group = {
  id: string;
  icon: string;
  title: string;
  desc: string;
  items: Array<{ icon: string; name: string; text: string }>;
};

const GROUPS: Group[] = [
  {
    id: "start",
    icon: "🚀",
    title: "五分钟上手",
    desc: "四步做出第一个能双击运行的软件",
    items: [
      {
        icon: "①",
        name: "建个壳",
        text: "左栏底部「＋ 新建项目」→ 起中文名、选模板（C++ / Python / 网页 / 空白），平台自动建好目录骨架。",
      },
      {
        icon: "②",
        name: "找个大脑",
        text: "中栏是原生 AI 网页，默认豆包；控制坞「⋯更多」或 🌐 站点面板可切 DeepSeek / 通义千问，也能随手添加 Kimi 等自定义站点。不登录也能先用免费算力池。",
      },
      {
        icon: "③",
        name: "说人话提需求",
        text: "例如「用 C++ 写个贪吃蛇，方向键控制」。开启自动编译后：自动收码 → 编译 → 报错自修 → 出 exe。开发者模式则在终端里直接指挥主脑。",
      },
      {
        icon: "④",
        name: "产物在哪",
        text: "左栏项目卡片里，每次编译出的 exe / 安装包都在，双击即可运行；标题是中文项目名，目录名保持英文。",
      },
    ],
  },
  {
    id: "map",
    icon: "🗺️",
    title: "界面地图",
    desc: "一块一块认清楚",
    items: [
      {
        icon: "📦",
        name: "左栏：项目 + 入口",
        text: "上面是项目与产物列表；底部竖排按钮：新建 / 切换项目、代码预览、执行日志、扩展中心、全局设置。",
      },
      {
        icon: "🌐",
        name: "中栏：AI 网页",
        text: "原生网页铺满中栏，和平时用网页版 AI 一样；网页配色默认不干预，它自己白就白、深就深。",
      },
      {
        icon: "🎛",
        name: "控制坞：网页下方一排图标",
        text: "🎙 语音 → 📷 截屏 → 🤖 自动编译 → 🛑 终止 → ✨ 技能 → 💡 提示词 → 模式切换 → ⋯ 更多。窄栏时次要图标收进 ⋯，核心开关不收。",
      },
      {
        icon: "💻",
        name: "开发者终端（开发者模式）",
        text: "全黑极客指挥台：输入栏常驻 👦 模式 / 🐑💰 线路 / 🎤 话筒；鼠标移进工具条弹起工具岛甲板；@员工名把任务派给对应专家。",
      },
      {
        icon: "🧩",
        name: "扩展中心：11 个 Tab",
        text: "已安装 · MCP 推荐 · 专家团队 · 办公室 · 发现技能（含天梯热榜） · 添加本地 · 手机遥控 · 算力调度（含巡航引擎） · 提示词（一键存技能） · Token 福利 · 圆桌日志。",
      },
      {
        icon: "⚙️",
        name: "全局设置：两个分组",
        text: "默认只露「普通设置 / 极客高级设置」两个按钮（🎓 功能引导在最前）。普通设置里各面板默认折叠；极客组 6 连击解锁后才展开模型与 API 等高级分页。",
      },
    ],
  },
  {
    id: "brain",
    icon: "🧠",
    title: "主脑与算力",
    desc: "它凭什么自己跑完整个任务",
    items: [
      {
        icon: "🤖",
        name: "L6 全自主循环",
        text: "主脑自己拆任务、跑循环、结算成败；思考轨迹与任务日志在右栏，预算（Token / 时长 / 轮数 / 金额）可在设置里改。",
      },
      {
        icon: "📊",
        name: "统一算力调度台",
        text: "扩展中心【算力调度】：每个节点的延迟、成功率、频控水位与额度一目了然；每行 🔌 一键实测连接（✅ 通 / ❌ 断，悬停看详情），头部 ⚙ 直达配置。",
      },
      {
        icon: "🛠",
        name: "工具能力徽标",
        text: "「工具✓」= 能正确回 tool_calls，可当 Agent 用；「[不支持工具]」= 只会聊天，带工具的任务网关自动跳过它。工具能力 6 小时重探，聊天可用性 10 分钟一探。",
      },
      {
        icon: "🐑",
        name: "线路 chip：烧谁的钱",
        text: "开发者终端输入栏 🐑（内置免费池）⇄ 💰（我的 API）只留图标，悬停看状态；没配过自己的 API 时点 💰 直接带去设置页「模型与 API」填 Key。",
      },
      {
        icon: "🔒",
        name: "私有节点与降级",
        text: "自己的 API / 中转站在极客保险箱「模型与 API」里填，Key 经 DPAPI 加密绝不明文落盘；私有节点失败自动降级到内置免费池，不卡死任务。",
      },
      {
        icon: "🎁",
        name: "今日免费额度",
        text: "扩展中心【Token 福利】看今天用了多少免费 Token、还剩多少；免费池用尽且你授权后才会动私有付费额度。",
      },
    ],
  },
  {
    id: "skills",
    icon: "🧩",
    title: "技能 · 插件 · 提示词",
    desc: "把 AI 变成懂你规矩的程序员",
    items: [
      {
        icon: "✨",
        name: "技能 = 技术栈",
        text: "控制坞 ✨ 决定代码风格与落盘语言；选「自动判断」会按需求与抓到的代码判 C++ / Python / H5。",
      },
      {
        icon: "💡",
        name: "提示词直达 + 一键存技能",
        text: "控制坞 💡 打开扩展中心【提示词】，搜 prompts.chat 取现成提示词；看中哪条点「💾 存为技能」，下次直接当技能挂载。",
      },
      {
        icon: "🔌",
        name: "接口注入",
        text: "控制坞「⋯更多 → 🔌 接口注入」：把已启用插件的方法注入给 AI，让它直接调你的工具。",
      },
      {
        icon: "🛠",
        name: "发现技能 / 添加本地",
        text: "【发现技能】页顶是官方天梯热榜 Top 50，往下搜 Gitee / GitHub 装技能；【添加本地】支持「网址 → 插件」「本地软件 → 技能」。",
      },
      {
        icon: "👥",
        name: "专家团队 + 本地目录",
        text: "【专家团队】一页搞定：组织架构 + 专家搜索召唤 + 并行协作室，还能关联桌面 SKILL 等本地专家技能目录（只读接入，不改原文件）。",
      },
      {
        icon: "🗣",
        name: "圆桌日志",
        text: "多 Agent 辩论的群聊式回放：谁说了什么、结论与分歧，一屏看清主脑是怎么拍板的。",
      },
    ],
  },
  {
    id: "modes",
    icon: "🖥️",
    title: "模式与装修",
    desc: "换个模式，整个界面都变",
    items: [
      {
        icon: "🎚",
        name: "三模式循环",
        text: "控制坞模式图标单击即循环：专业 → 儿童 → 开发者。儿童是马卡龙配色极简版；开发者直接进终端指挥台。",
      },
      {
        icon: "🔠",
        name: "字号可调",
        text: "设置 → 普通设置 → 展开「界面与字号」：标准 / 较大 / 特大 / 极大四档，立即生效并记住；字小看不清直接调大。",
      },
      {
        icon: "🎨",
        name: "主题色 + 网页跟随",
        text: "同一面板里挑主题色（只换强调色，不改对比度）；「网页跟随平台深色」默认关——网页用自己的配色，平台不注入。",
      },
      {
        icon: "📋",
        name: "剪贴板侦测（默认关）",
        text: "普通设置里手动开启后，复制代码 / 网址或截图会给一次提示；关着时后端不读剪贴板内容，隐私默认安全。",
      },
      {
        icon: "📱",
        name: "手机遥控",
        text: "扩展中心【手机遥控】用 WiFi 扫码配对，手机当遥控器发指令。",
      },
      {
        icon: "🔥",
        name: "天梯热榜",
        text: "【发现技能】页顶部就是官方精选 Top 50 热榜，挑技能不用翻文档。",
      },
    ],
  },
  {
    id: "tips",
    icon: "✨",
    title: "小技巧",
    desc: "这些细节能让手感好很多",
    items: [
      {
        icon: "↔️",
        name: "拖分隔线调宽",
        text: "三栏之间的细线可左右拖；双击分隔线折叠 / 展开该栏，专注当前工作。",
      },
      {
        icon: "🗂",
        name: "托盘挂机队列",
        text: "关窗不退出：任务排队继续在托盘跑，托盘图标悬停看进度；右键「常用设置」直达设置页，左键唤回主窗口。",
      },
      {
        icon: "⌨️",
        name: "自定义指令",
        text: "控制坞「⋯更多 → ⌨ 自定义指令」把常用需求存成快捷宏，一点即发。",
      },
      {
        icon: "🔀",
        name: "分任务",
        text: "多件事并行时「⋯更多 → 🔀 分任务」切换上下文，每个任务各自留日志与产物。",
      },
      {
        icon: "🎓",
        name: "随时重看这份引导",
        text: "设置页分组导航最前的「🎓 功能引导」按钮，或控制坞「⋯更多 → 🎓 软件功能引导」；按 Esc 可关闭任何弹层。",
      },
    ],
  },
];


const active = ref(GROUPS[0].id);
const current = computed(() => GROUPS.find((g) => g.id === active.value) ?? GROUPS[0]);

function close() {
  localStorage.setItem(LS_SEEN, "1");
  emit("update:open", false);
}

function onKey(e: KeyboardEvent) {
  if (e.key === "Escape" && props.open) close();
}

watch(
  () => props.open,
  (v) => {
    // 原生 Webview 永远盖住同矩形 HTML：引导弹窗打开时须隐藏网页，否则会被盖死（z-index 对原生层无效）
    void webchat.setOverlay(v);
    if (v) {
      active.value = GROUPS[0].id;
      window.addEventListener("keydown", onKey);
    } else {
      window.removeEventListener("keydown", onKey);
    }
  },
  { immediate: true },
);
onBeforeUnmount(() => {
  window.removeEventListener("keydown", onKey);
  void webchat.setOverlay(false);
});
</script>

<template>
  <Teleport to="body">
    <div v-if="open" class="fg-mask" @click.self="close">
      <div class="fg-card">
        <div class="fg-hero">
          <div class="fg-hero-text">
            <div class="fg-badge">WebToExeLhm · AI 软件工厂</div>
            <div class="fg-title">软件功能引导</div>
            <div class="fg-sub">说一句话 → 主脑自主拆任务 → 写码 / 编译 / 修错 → 直接产出可双击运行的软件</div>
          </div>
          <button class="fg-close" title="关闭（Esc）" @click="close">✕</button>
        </div>

        <div class="fg-body">
          <nav class="fg-nav">
            <button
              v-for="g in GROUPS"
              :key="g.id"
              class="fg-nav-item"
              :class="{ active: active === g.id }"
              @click="active = g.id"
            >
              <span class="fg-nav-icon">{{ g.icon }}</span>
              <span class="fg-nav-main">
                <b>{{ g.title }}</b>
                <span>{{ g.desc }}</span>
              </span>
            </button>
          </nav>

          <div class="fg-list">
            <div class="fg-list-head">
              <span class="fg-list-icon">{{ current.icon }}</span>
              <span class="fg-list-title">{{ current.title }}</span>
              <span class="fg-list-desc">{{ current.desc }}</span>
            </div>
            <div class="fg-items">
              <div v-for="it in current.items" :key="it.name" class="fg-item">
                <span class="fg-item-icon">{{ it.icon }}</span>
                <div class="fg-item-text">
                  <b>{{ it.name }}</b>
                  <p>{{ it.text }}</p>
                </div>
              </div>
            </div>
          </div>
        </div>

        <div class="fg-foot">
          <span class="fg-foot-tip">随时可从设置页「🎓 功能引导」按钮或控制坞「更多 → 🎓 软件功能引导」再次打开</span>
          <button class="fg-ok" @click="close">我知道了</button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.fg-mask {
  position: fixed; inset: 0; z-index: 2600;
  display: flex; align-items: center; justify-content: center;
  padding: 24px;
  background: rgba(6, 8, 12, 0.62);
  backdrop-filter: blur(3px);
}
.fg-card {
  width: min(880px, calc(94vw / var(--ui-scale, 1))); max-height: calc(84vh / var(--ui-scale, 1));
  display: flex; flex-direction: column; overflow: hidden;
  background: var(--bg-panel);
  border: 1px solid color-mix(in srgb, var(--accent) 38%, transparent);
  border-radius: 14px;
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.6);
  animation: fg-in 0.18s ease;
}
@keyframes fg-in {
  from { opacity: 0; transform: translateY(10px) scale(0.99); }
  to { opacity: 1; transform: translateY(0) scale(1); }
}
.fg-hero {
  position: relative;
  display: flex; align-items: flex-start; gap: 12px;
  padding: 18px 20px 16px;
  background: linear-gradient(140deg, color-mix(in srgb, var(--accent) 22%, transparent) 0%, rgba(125, 87, 255, 0.16) 55%, transparent 100%);
  border-bottom: 1px solid var(--border-color);
}
.fg-hero-text { flex: 1; min-width: 0; }
.fg-badge {
  display: inline-block;
  font-size: 10px; font-weight: 700; letter-spacing: 0.5px;
  padding: 2px 8px; border-radius: 999px;
  color: var(--accent);
  background: color-mix(in srgb, var(--accent) 14%, transparent);
  border: 1px solid color-mix(in srgb, var(--accent) 35%, transparent);
}
.fg-title { margin-top: 8px; font-size: 18px; font-weight: 800; color: var(--text-main); }
.fg-sub { margin-top: 4px; font-size: 12px; line-height: 1.6; color: var(--text-muted); }
.fg-close {
  flex-shrink: 0; width: 26px; height: 26px;
  border: 1px solid var(--border-color); border-radius: 7px;
  background: transparent; color: var(--text-muted); cursor: pointer; font-size: 12px;
  transition: color 0.15s, border-color 0.15s;
}
.fg-close:hover { color: var(--text-main); border-color: var(--accent); }
.fg-body {
  flex: 1; min-height: 0;
  display: flex; gap: 0;
  overflow: hidden;
}
.fg-nav {
  width: 216px; flex-shrink: 0;
  display: flex; flex-direction: column; gap: 4px;
  padding: 12px; overflow: auto;
  border-right: 1px solid var(--border-color);
  background: var(--bg-base);
}
.fg-nav-item {
  display: flex; align-items: flex-start; gap: 9px;
  padding: 9px 10px; text-align: left;
  border: 1px dashed transparent; border-radius: 9px;
  background: transparent; color: var(--text-main); cursor: pointer;
  transition: background 0.15s, border-color 0.15s;
}
.fg-nav-item:hover { background: var(--bg-elevated); border-color: color-mix(in srgb, var(--accent) 45%, transparent); }
.fg-nav-item.active {
  background: color-mix(in srgb, var(--accent) 12%, transparent);
  border: 1px solid var(--accent);
}
.fg-nav-icon { font-size: 15px; line-height: 1.4; flex-shrink: 0; }
.fg-nav-main { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.fg-nav-main b { font-size: 12.5px; font-weight: 600; }
.fg-nav-main span { font-size: 10.5px; line-height: 1.45; color: var(--text-muted); }
.fg-list { flex: 1; min-width: 0; display: flex; flex-direction: column; overflow: auto; padding: 14px 18px 16px; }
.fg-list-head { display: flex; align-items: center; gap: 8px; margin-bottom: 10px; }
.fg-list-icon { font-size: 16px; }
.fg-list-title { font-size: 14px; font-weight: 700; color: var(--text-main); }
.fg-list-desc { font-size: 11.5px; color: var(--text-muted); }
.fg-items { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
@media (max-width: 760px) { .fg-items { grid-template-columns: 1fr; } }
.fg-item {
  display: flex; align-items: flex-start; gap: 9px;
  padding: 10px 12px;
  border: 1px solid var(--border-color); border-radius: 10px;
  background: var(--bg-base);
  transition: border-color 0.15s, transform 0.15s;
}
.fg-item:hover { border-color: color-mix(in srgb, var(--accent) 50%, transparent); transform: translateY(-1px); }
.fg-item-icon {
  flex-shrink: 0; width: 22px; height: 22px; line-height: 22px; text-align: center;
  border-radius: 6px; font-size: 12px;
  background: color-mix(in srgb, var(--accent) 12%, transparent); color: var(--accent);
}
.fg-item-text { min-width: 0; }
.fg-item-text b { font-size: 12.5px; color: var(--text-main); }
.fg-item-text p { margin: 3px 0 0; font-size: 11.5px; line-height: 1.65; color: var(--text-muted); }
.fg-foot {
  display: flex; align-items: center; gap: 12px;
  padding: 11px 18px;
  border-top: 1px solid var(--border-color);
  background: var(--bg-header, var(--bg-base));
}
.fg-foot-tip { flex: 1; min-width: 0; font-size: 11px; color: var(--text-muted); }
.fg-ok {
  flex-shrink: 0; padding: 7px 20px; font-size: 12.5px; font-weight: 600; cursor: pointer;
  border: 1px solid var(--accent); border-radius: 999px;
  background: var(--accent); color: #fff;
}
.fg-ok:hover { filter: brightness(1.08); }
</style>
