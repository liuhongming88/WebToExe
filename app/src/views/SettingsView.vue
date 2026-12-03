<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { RouterLink, useRoute, useRouter } from "vue-router";
import { useLayoutStore } from "../stores/layout";
import { useThemeStore } from "../stores/theme";
import { useToastStore } from "../stores/toast";
import { api } from "../api/invoke";
import FeatureGuide from "../components/common/FeatureGuide.vue";
import SystemMatrix from "../components/SystemMatrix.vue";
import GeneralPanel from "../components/settings/GeneralPanel.vue";
import ModelsPanel from "../components/settings/ModelsPanel.vue";
import BuildPanel from "../components/settings/BuildPanel.vue";
import EnvPanel from "../components/settings/EnvPanel.vue";
import ShipPanel from "../components/settings/ShipPanel.vue";
import MaintainPanel from "../components/settings/MaintainPanel.vue";
import AdvancedPanel from "../components/settings/AdvancedPanel.vue";
import LineIcon from "../components/common/LineIcon.vue";
import "./settings.css";

const layout = useLayoutStore();
const theme = useThemeStore();
const toast = useToastStore();
const route = useRoute();
const router = useRouter();

/**
 * Esc 返回工作台。
 * 焦点在输入框/下拉时只失焦、不退出，避免调参数时误触把页面关了。
 */
function onSettingsKeydown(e: KeyboardEvent) {
  if (e.key !== "Escape") return;
  const el = e.target as HTMLElement | null;
  const tag = (el?.tagName || "").toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el?.isContentEditable) {
    el?.blur();
    return;
  }
  void router.push("/");
}

/** 软件功能引导弹窗（分组导航「功能引导」按钮打开） */
const guideOpen = ref(false);
/** 数据大屏（System Matrix）弹窗：由顶部赛博朋克流光按钮唤起 */
const showMatrix = ref(false);

// ---------- 极客保险箱：所有人可见，6 连击解锁，状态永久记忆 ----------
// v3：保险箱范围调整（锁定时下方全部高级设置隐藏，解锁后一次性展开），旧版解锁状态不再沿用
const VAULT_KEY = "webtoexe.vault.unlocked.v2";
/** 连击间隔超过 3 秒即清零，防止瞎点误触 */
const VAULT_TIMEOUT_MS = 3000;
/** 第 1~5 次双击的提示；第 6 次是解锁成功 */
const VAULT_HINTS = [
  "距离解锁还有 5 次...",
  "你确定你是开发者吗？还有 4 次...",
  "小心点，里面是核武器按钮！还有 3 次...",
  "别停，马上就到了！还有 2 次...",
  "最后一下，见证奇迹！还有 1 次...",
];

/** 设置页顶层分组（2026-11-22 二轮改造）：默认全局只露「普通设置 / 极客高级设置」两个按钮。
 * 极客锁挂在高级组上——锁定态点进去只有一把锁；6 连击解锁后隐藏子分页
 * （模型与 API / 生成与编译 / 环境与工具 / 打包与发布 / 运行与维护 / 极客调试）才展开。 */
type SettingsTabId = "general" | "models" | "build" | "env" | "ship" | "maintain" | "advanced";
type SettingsGroupId = "normal" | "geek";
const settingsGroups: { id: SettingsGroupId; label: string; icon: string; tip: string }[] = [
  { id: "normal", label: "普通设置", icon: "settings", tip: "界面字号 / 主题色 / 剪贴板侦测 / 开源许可" },
  { id: "geek", label: "极客高级设置", icon: "lock", tip: "极客保险箱 · 6 连击解锁后展开模型与 API / 生成与编译等高级分页" },
];
/* icon 是 LineIcon 的图标名（线性图标，不再用 emoji） */
const settingsTabs: { id: SettingsTabId; label: string; icon: string; tip: string }[] = [
  { id: "general", label: "通用", icon: "settings", tip: "界面字号 / 主题色 / 剪贴板侦测" },
  { id: "models", label: "模型与 API", icon: "cloud", tip: "免费 / API 直连开关 / 免费模型池 / 今日额度 / 副脑 / 模型战绩" },
  { id: "build", label: "生成与编译", icon: "wrench", tip: "技术栈 / 依赖策略 / ccache / 交付评测 / 技能库" },
  { id: "env", label: "环境与工具", icon: "plug", tip: "第三方环境 / 采集引擎 / 环境体检 / 工具链" },
  { id: "ship", label: "打包与发布", icon: "rocket", tip: "应用图标 / 启动屏 / 发布配置" },
  { id: "maintain", label: "运行与维护", icon: "history", tip: "循环内核 / 记忆库 / 缓存 / 安装目录 / 检查更新" },
  { id: "advanced", label: "极客调试", icon: "cpu", tip: "核心开发者工具 / 开发者自举模式" },
];
/** 极客组子分页（解锁后才渲染）：通用归普通设置组，不在这里出现 */
const geekTabs = computed(() => settingsTabs.filter((t) => t.id !== "general"));
const settingsGroup = ref<SettingsGroupId>("normal");
const activeTab = ref<SettingsTabId>("general");

// ---------- 设置项搜索：按关键字过滤静态索引，点击直达对应分组 / 分页 / 面板 ----------
interface SettingsSearchEntry {
  title: string;
  keywords: string;
  group: SettingsGroupId;
  tab: SettingsTabId;
  /** 普通设置里的 <details> 面板锚点；缺省表示只切到分页 */
  anchor?: string;
}
const SEARCH_ENTRIES: SettingsSearchEntry[] = [
  { title: "界面字号 / 界面缩放", keywords: "字体 大小 放大 缩小 缩放 显示", group: "normal", tab: "general", anchor: "set-interface" },
  { title: "主题色 / 强调色", keywords: "颜色 配色 accent 按钮", group: "normal", tab: "general", anchor: "set-interface" },
  { title: "网页跟随平台深色", keywords: "网页 主题 深浅 换肤", group: "normal", tab: "general", anchor: "set-interface" },
  { title: "剪贴板侦测", keywords: "剪贴板 复制 截图 ocr 通知 范围", group: "normal", tab: "general", anchor: "set-interface" },
  { title: "代码编辑器", keywords: "编辑器 字号 行高 tab 缩进 自动换行 折行", group: "normal", tab: "general", anchor: "set-editor" },
  { title: "挂机安全协议", keywords: "托盘 挂机 后台 通知策略 运行", group: "normal", tab: "general", anchor: "set-idle" },
  { title: "圆桌辩论", keywords: "多专家 审查 交叉质询", group: "normal", tab: "general", anchor: "set-debate" },
  { title: "语音内核", keywords: "语音 播报 tts 朗读 麦克风", group: "normal", tab: "general", anchor: "set-voice" },
  { title: "配置导入 / 导出", keywords: "备份 迁移 还原 恢复 json 设置", group: "normal", tab: "general", anchor: "set-config-io" },
  { title: "模型与 API", keywords: "模型 api key 免费 额度 副脑", group: "geek", tab: "models" },
  { title: "生成与编译", keywords: "技术栈 依赖 编译 ccache 技能库", group: "geek", tab: "build" },
  { title: "环境与工具", keywords: "第三方 环境 采集 体检 工具链", group: "geek", tab: "env" },
  { title: "打包与发布", keywords: "图标 启动屏 发布 打包 exe", group: "geek", tab: "ship" },
  { title: "运行与维护", keywords: "循环 记忆 缓存 安装目录 更新", group: "geek", tab: "maintain" },
  { title: "极客调试", keywords: "开发者 自举 核心 工具 调试", group: "geek", tab: "advanced" },
];
const searchQuery = ref("");
const searchResults = computed(() => {
  const terms = searchQuery.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  return SEARCH_ENTRIES.filter((e) =>
    terms.every((t) => `${e.title} ${e.keywords}`.toLowerCase().includes(t)),
  ).slice(0, 8);
});
const searchGroupLabel = (g: SettingsGroupId) => (g === "geek" ? "极客高级设置" : "普通设置");

/** 点击搜索结果：切到对应分组与分页，展开并滚动到目标面板 */
async function gotoSearchResult(entry: SettingsSearchEntry) {
  settingsGroup.value = entry.group;
  if (entry.group === "geek" && !vaultUnlocked.value) {
    // 极客分页锁在保险箱里：不清空搜索词，方便解锁后再点一次
    toast.push("该设置在极客保险箱内：双击锁卡 6 次解锁后即可进入", 4200);
    return;
  }
  activeTab.value = entry.tab;
  searchQuery.value = "";
  await nextTick();
  if (!entry.anchor) return;
  const el = document.getElementById(entry.anchor);
  if (!el) return;
  if (el instanceof HTMLDetailsElement) el.open = true;
  el.scrollIntoView({ block: "start", behavior: "smooth" });
}

/** 切换顶层分组：普通组只有通用一栏；极客组解锁后默认落在模型与 API */
function switchGroup(g: SettingsGroupId) {
  settingsGroup.value = g;
  if (g === "normal") {
    activeTab.value = "general";
  } else if (vaultUnlocked.value && activeTab.value === "general") {
    activeTab.value = "models";
  }
}
const settingsEl = ref<HTMLElement | null>(null);// 切换 Tab 后回到顶部，避免长页面残留滚动位置
watch(activeTab, () => {
  const el = settingsEl.value;
  // jsdom 等环境没有 Element.scrollTo，防御性守卫（真实浏览器不受影响）
  if (el && typeof el.scrollTo === "function") el.scrollTo({ top: 0 });
});

const vaultUnlocked = ref(localStorage.getItem(VAULT_KEY) === "1");
const unlockCount = ref(0);
const vaultShake = ref(false);
let vaultTimer: number | null = null;

function clearVaultTimer() {
  if (vaultTimer !== null) {
    clearTimeout(vaultTimer);
    vaultTimer = null;
  }
}

/** 双击一次：计数 + 抖动 + Toast；第 6 次解锁并永久落盘 */
function bumpVault() {
  // 抖动反馈：先复位再触发，保证连续双击每次都有动画
  vaultShake.value = false;
  requestAnimationFrame(() => {
    vaultShake.value = true;
    window.setTimeout(() => (vaultShake.value = false), 260);
  });

  unlockCount.value += 1;
  if (unlockCount.value >= 6) {
    clearVaultTimer();
    vaultUnlocked.value = true;
    localStorage.setItem(VAULT_KEY, "1");
    // 解锁瞬间若正停在极客组锁面板，直接展开第一个隐藏子分页（模型与 API）
    if (settingsGroup.value === "geek" && activeTab.value === "general") activeTab.value = "models";
    toast.push("🔓 极客保险箱已解锁！", 5000);
    return;
  }

  toast.push(VAULT_HINTS[unlockCount.value - 1], 2600);
  clearVaultTimer();
  vaultTimer = window.setTimeout(() => {
    unlockCount.value = 0;
    vaultTimer = null;
    toast.push("解锁超时，请重新开始。", 3000);
  }, VAULT_TIMEOUT_MS);
}

onUnmounted(() => {
  window.removeEventListener("keydown", onSettingsKeydown);
  clearVaultTimer();
});

/**
 * 一键上锁：把极客保险箱立刻收回锁定态。
 * 解锁不再是「一次解锁永久开放」——看完高级设置点一下上锁就归还，避免误改。
 */
function lockVault() {
  if (!vaultUnlocked.value) return;
  clearVaultTimer();
  unlockCount.value = 0;
  vaultUnlocked.value = false;
  localStorage.setItem(VAULT_KEY, "0");
  // 上锁后留在极客组展示锁面板，明文 Key / 发布参数分页立刻收起，不留残影
  settingsGroup.value = "geek";
  activeTab.value = "advanced";
  toast.push("🔒 极客保险箱已上锁", 3000);
}

const appInfo = ref<{ version: string; platform: string } | null>(null);

// 事件监听已由 App.vue 在应用启动时注册一次，这里只刷新状态，避免重复绑定
onMounted(() => {
  // 旧深链兼容：token 别名直达「扩展中心 → 算力调度 → 我的模型源」，不再打开保险箱
  if (route.query.panel === "gateway-sources") {
    layout.requestOpenHubTab("token");
    void router.replace("/");
  }
  // 深链：/settings?tab=<models|build|env|ship|maintain|advanced> → 极客组；已解锁则直接落该分页。
  // 工具调度台「部署」卡片用它直达「打包与发布」（?tab=ship）。
  const deepTab = route.query.tab;
  if (
    typeof deepTab === "string" &&
    deepTab !== "general" &&
    settingsTabs.some((t) => t.id === deepTab)
  ) {
    settingsGroup.value = "geek";
    if (vaultUnlocked.value) activeTab.value = deepTab as SettingsTabId;
  }
  // Esc 返回工作台：原来设置页只能靠右上角「返回工作台」按钮或重启应用退出，
  // 键盘用户/自动化脚本都出不去（2026-11-18 真机走查记录）。
  window.addEventListener("keydown", onSettingsKeydown);
  api.getAppInfo().then((i) => (appInfo.value = i)).catch(() => {});
});
</script>

<template>
  <div ref="settingsEl" class="settings">
    <!-- 设置页头部：扁平一行（图标 + 标题 + 副标题 + 右侧按钮），固定在顶部不随内容滚走 -->
    <div class="settings-head">
      <div class="sh-title">
        <span class="sh-ico"><LineIcon name="settings" /></span>
        <h2>全局设置</h2>
        <span class="sh-sub">配置只保存在本机，不写注册表、不改系统环境变量</span>
      </div>
      <div class="sh-actions">
        <span v-if="appInfo" class="sh-ver">V{{ appInfo.version.replace(/\.0$/, "") }}</span>
        <button class="sh-btn" title="关于 WebToExeLhm · 打开 SystemMatrix 数据大屏" @click="showMatrix = true">
          <LineIcon name="grid" :size="15" />
          <span>数据大屏</span>
        </button>
        <RouterLink to="/" class="sh-home" title="返回工作台" aria-label="返回工作台">
          <LineIcon name="home" :size="15" />
          <span>返回</span>
        </RouterLink>
      </div>
    </div>

    <!-- 主体：左侧导航 + 右侧内容，两栏各自滚动。窗口太窄时导航回到顶部横排（见 settings.css） -->
    <div class="settings-frame">
      <aside class="settings-side">
        <!-- 设置项搜索：输入关键字直达对应分组 / 分页 / 面板 -->
        <div class="settings-search">
          <input
            v-model="searchQuery"
            type="search"
            placeholder="搜索设置…"
            aria-label="搜索设置项"
            @keydown.esc="searchQuery = ''"
          />
          <ul v-if="searchQuery.trim()" class="settings-search-results">
            <li v-for="r in searchResults" :key="`${r.group}-${r.tab}-${r.title}`">
              <button @click="gotoSearchResult(r)">
                <span>{{ r.title }}</span>
                <small>{{ searchGroupLabel(r.group) }}</small>
              </button>
            </li>
            <li v-if="!searchResults.length" class="ss-empty">没有匹配的设置项</li>
          </ul>
        </div>

        <!-- 顶层分组：功能引导打头（与分组按钮同样式），其后「普通设置 / 极客高级设置」，极客锁挂在高级组上 -->
        <nav class="settings-groups" aria-label="设置分组">
          <button
            class="settings-group-btn"
            title="功能引导 · 一屏看懂当前全部功能与入口"
            @click="guideOpen = true"
          >
            <span class="sg-ico"><LineIcon name="graduation" /></span>
            <span class="sg-label">功能引导</span>
          </button>
          <button
            v-for="g in settingsGroups"
            :key="g.id"
            :title="g.tip"
            class="settings-group-btn"
            :class="{ active: settingsGroup === g.id }"
            @click="switchGroup(g.id)"
          >
            <span class="sg-ico">
              <LineIcon :name="g.id === 'geek' ? (vaultUnlocked ? 'unlock' : 'lock') : g.icon" />
            </span>
            <span class="sg-label">{{ g.label }}</span>
          </button>
        </nav>

        <!-- 极客组子分页：解锁后才展开（模型与 API / 生成与编译 / … / 极客调试），竖排在分组下方 -->
        <nav
          v-if="settingsGroup === 'geek' && vaultUnlocked"
          class="settings-tabs"
          :class="{ 'tabs-icon-only': theme.uiScale > 1.101 }"
          aria-label="极客高级分类"
        >
          <button
            v-for="t in geekTabs"
            :key="t.id"
            :title="t.tip"
            class="settings-tab"
            :class="{ active: activeTab === t.id }"
            @click="activeTab = t.id"
          >
            <span class="settings-tab-ico"><LineIcon :name="t.icon" :size="16" /></span>
            <span class="settings-tab-label">{{ t.label }}</span>
          </button>
        </nav>
      </aside>

      <main class="settings-body">
        <!-- 普通设置组：界面与字号 / 主题色 / 网页跟随 / 剪贴板侦测 + 开源许可
             （加 settingsGroup==='normal' 守卫：切到极客组时不再与锁卡同屏） -->
        <GeneralPanel v-show="settingsGroup === 'normal' && activeTab === 'general'" />

        <!-- 极客保险箱：锁挂在「极客高级设置」组上，锁着时点进去只有一张锁卡；6 连击解锁后子分页展开 -->
        <div class="cat-title" v-show="settingsGroup === 'geek'"><span>极客保险箱</span></div>
        <div
          v-if="!vaultUnlocked" v-show="settingsGroup === 'geek'"
          class="vault-lock"
          :class="{ 'vault-shake': vaultShake }"
          title="如果你知道怎么操作，连续双击这里 6 次解锁"
          @dblclick="bumpVault"
        >
          <div class="vl-lock-icon"><LineIcon name="lock" :size="26" /></div>
          <div class="vl-main">
            <div class="vl-title">极客高级设置已锁定</div>
            <div class="vl-sub">模型与 API / 生成与编译 / 核心开发者工具等进阶分页都在这里。知道怎么操作的话，连续双击这里 6 次解锁。</div>
          </div>
          <div v-if="unlockCount > 0" class="vl-count">已连击 {{ unlockCount }} / 6</div>
        </div>

        <!-- 解锁态：高级设置区展开（含一键上锁条） -->
        <div v-if="vaultUnlocked" class="vault-reveal">
          <div class="vault-open-bar" v-show="settingsGroup === 'geek'">
            <span class="vault-badge ok"><LineIcon name="unlock" :size="14" /> 已解锁 · 全部高级设置已展开</span>
            <button class="vault-lock-btn" @click="lockVault">
              <LineIcon name="lock" :size="14" /> 一键上锁
            </button>
          </div>

          <ModelsPanel v-show="activeTab === 'models'" />
          <BuildPanel v-show="activeTab === 'build'" />
          <EnvPanel v-show="activeTab === 'env'" />
          <ShipPanel v-show="activeTab === 'ship'" />
          <MaintainPanel v-show="activeTab === 'maintain'" />
          <AdvancedPanel v-show="activeTab === 'advanced'" />
        </div><!-- /vault-reveal -->
      </main>
    </div><!-- /settings-frame -->

    <!-- 软件功能引导：分组导航「功能引导」按钮打开 -->
    <FeatureGuide v-model:open="guideOpen" />

    <!-- SystemMatrix 数据大屏：顶部「关于 WebToExeLhm」按钮唤起，v-model:visible 控制显隐 -->
    <SystemMatrix v-model:visible="showMatrix" :version="appInfo?.version" />
  </div>
</template>
