<!-- 软件功能引导：一屏讲清「这个软件能干什么、每个区域在哪、进阶怎么玩」。
     入口：控制坞「更多 → 🎓 软件功能引导」、设置页头部按钮；首次启动（已登录且未看过）自动弹一次。 -->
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
    title: "快速上手",
    desc: "三步做出第一个能双击运行的软件",
    items: [
      {
        icon: "①",
        name: "新建项目",
        text: "点左栏「新建项目」，起个名字、选模板（C++ / Python / 网页 / 空白），平台自动建好目录骨架。",
      },
      {
        icon: "②",
        name: "登录中间网页 AI",
        text: "中间是原生 AI 网页（DeepSeek / 豆包 / 千问），用你自己的账号登录，它就是你的程序员。",
      },
      {
        icon: "③",
        name: "说需求 · 等产物",
        text: "直接说「用 C++ 写个贪吃蛇」。开启自动编译后，代码自动抓取 → 编译 → 报错自修 → 产出 exe。",
      },
    ],
  },
  {
    id: "map",
    icon: "🗺️",
    title: "界面地图",
    desc: "每个区域负责什么",
    items: [
      {
        icon: "📦",
        name: "最左：构建产物",
        text: "每次编译出的 exe / 安装包都在这里，双击即可运行；上方标题是中文项目名，目录名保持英文。",
      },
      {
        icon: "🌐",
        name: "中间：AI 网页",
        text: "原生网页铺满中栏，和平时用网页版 AI 一样。底部一条控制坞负责语音、截屏、技能、自动编译。",
      },
      {
        icon: "🧠",
        name: "底部：主脑面板",
        text: "控制坞「展开」按钮 4 态循环：思考轨迹 → 任务日志 → 同时展开 → 全部收起。上边缘可拖动调高。",
      },
      {
        icon: "💻",
        name: "右侧：代码与日志",
        text: "抓到的代码实时上屏，可直接编辑后「保存并编译」；下方执行日志会告诉你每一步发生了什么。",
      },
      {
        icon: "🧩",
        name: "扩展中心",
        text: "左栏「扩展中心」向上展开：一键装免费大模型 Provider、网页转插件、本地 exe 转插件。",
      },
      {
        icon: "🔒",
        name: "极客保险箱",
        text: "设置页里的高级区：技术栈识别、依赖策略、技能库、自举打包。解锁后才显示，可一键上锁归还。",
      },
    ],
  },
  {
    id: "power",
    icon: "⚡",
    title: "进阶玩法",
    desc: "把生产力拉满的几件事",
    items: [
      {
        icon: "🤖",
        name: "自动编译（托管）",
        text: "控制坞机器人按钮开启后，网页一输出代码就自动收码编译，不用手动点，适合长任务挂机。",
      },
      {
        icon: "🛠️",
        name: "AI 报错自动修复",
        text: "设置里开启「免费模式」：编译报错自动交给 AI 修，修完自动重编，零配置零 Key。",
      },
      {
        icon: "🖼️",
        name: "图标与启动屏",
        text: "设置 → 资产：选一张 PNG，自动生成多尺寸 ico 注入 exe；启动屏让打包后的程序不再白屏。",
      },
      {
        icon: "☁️",
        name: "一键发布",
        text: "填好 Gitee / GitHub Token 后，构建产物可一键发布 Release，把成品直接分发给别人。",
      },
      {
        icon: "🧩",
        name: "技能 = 技术栈",
        text: "控制坞「技能」决定代码风格与落盘语言；右键技能项可看它到底做什么、怎么用。",
      },
      {
        icon: "🎙️",
        name: "语音与截屏",
        text: "说话就能提需求；截屏会直接上传到网页附件，让 AI 照着截图写界面。",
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
        name: "拖动分隔线调宽",
        text: "三栏之间的亮蓝细线可左右拖动；双击分隔线可折叠 / 展开该栏，专注当前工作。",
      },
      {
        icon: "↕️",
        name: "拖动面板上缘调高",
        text: "主脑面板（思考轨迹 / 任务日志）上边缘按住上下拖，能把面板拉到更高看更多内容。",
      },
      {
        icon: "🌗",
        name: "主题切换",
        text: "控制坞「更多 → 深色 / 浅色主题」，一键切换整套界面配色。",
      },
      {
        icon: "⌨️",
        name: "自定义指令",
        text: "控制坞「更多 → ⌨ 自定义指令」把常用需求存成快捷指令，一点即发。",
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
            <div class="fg-sub">说一句话，平台自动写代码、编译、修错，直到产出可运行的软件</div>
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
          <span class="fg-foot-tip">随时可从控制坞「更多 → 🎓 软件功能引导」再次打开</span>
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
  border: 1px solid rgba(77, 141, 255, 0.38);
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
  background: linear-gradient(140deg, rgba(77, 141, 255, 0.22) 0%, rgba(125, 87, 255, 0.16) 55%, transparent 100%);
  border-bottom: 1px solid var(--border-color);
}
.fg-hero-text { flex: 1; min-width: 0; }
.fg-badge {
  display: inline-block;
  font-size: 10px; font-weight: 700; letter-spacing: 0.5px;
  padding: 2px 8px; border-radius: 999px;
  color: var(--accent);
  background: rgba(77, 141, 255, 0.14);
  border: 1px solid rgba(77, 141, 255, 0.35);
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
.fg-nav-item:hover { background: var(--bg-elevated); border-color: rgba(77, 141, 255, 0.45); }
.fg-nav-item.active {
  background: rgba(77, 141, 255, 0.12);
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
.fg-item:hover { border-color: rgba(77, 141, 255, 0.5); transform: translateY(-1px); }
.fg-item-icon {
  flex-shrink: 0; width: 22px; height: 22px; line-height: 22px; text-align: center;
  border-radius: 6px; font-size: 12px;
  background: rgba(77, 141, 255, 0.12); color: var(--accent);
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
