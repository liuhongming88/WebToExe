<script setup lang="ts">
// 技能发现弹窗：从 Gitee + GitHub 双源搜索技能仓库，懒加载分页列表，一键安装。
// 弹窗打开时隐藏右侧子 Webview（原生层永远盖在 HTML 之上）。
//
// V8.0 升级点：
//   1. 懒加载列表：滚动到底自动加载下一页（IntersectionObserver），不一次性渲染全量；
//   2. AI 员工按意愿搜索：用户输入自然语言（如「我要一个打地鼠小游戏技能」），
//      前端提取关键词后自动搜索，无需手动敲精确仓库名；
//   3. 双源（Gitee / GitHub）候选统一展示，安装后实时刷新技能列表（Gitee → skills/，
//      GitHub → plugins/），已安装行自动标记。
import { ref, watch, nextTick, onBeforeUnmount, onMounted } from "vue";

/**
 * embedded=true：以「内嵌面板」形态渲染（供【扩展中心 → 发现新技能】Tab 使用），
 * 不 Teleport、不铺遮罩、不固定尺寸，由外层容器给空间；关闭仍走 discover.close。
 */
const props = withDefaults(defineProps<{ embedded?: boolean }>(), { embedded: false });
import { api, errMsg, type SkillRepo, type DshPluginLite } from "../../api/invoke";
import {
  extractWishKeyword,
  buildDshNpxCommand,
  dshRiskLevel,
  ensureNpxReady,
  useAutoScavengeStore,
} from "../../stores/autoScavenge";
import { useDiscoverStore } from "../../stores/discover";
import { useDevmodeStore } from "../../stores/devmode";
import { useSkillsStore } from "../../stores/skills";
import { usePluginStore } from "../../stores/pluginStore";
import { useToastStore } from "../../stores/toast";
import { useWebchatStore } from "../../stores/webchat";
import SoftwareOperatePanel from "./SoftwareOperatePanel.vue";

const discover = useDiscoverStore();
const dev = useDevmodeStore();
const skills = useSkillsStore();
const pluginStore = usePluginStore();
const toast = useToastStore();
const webchat = useWebchatStore();

const DEFAULT_QUERY = "";
const PER_PAGE = 20;

/** 精确搜索关键词：默认留空，用户输入后才搜索（不再用品牌词硬搜） */
const query = ref(DEFAULT_QUERY);
/** 是否已发起过搜索：区分「还没搜」与「搜过但无结果」 */
const searched = ref(false);
/** Gitee 搜索 Token 是否已配置：未配置时 Gitee 源会被后端跳过，必须显式提示 */
const giteeReady = ref(true);

/** 读取搜索源状态：Gitee 匿名搜索已 403，未配置 Token 时只能搜 GitHub / SkillsMP */
async function loadSearchSources() {
  try {
    giteeReady.value = Boolean((await api.getSearchSources())?.giteeToken?.trim());
  } catch {
    giteeReady.value = false;
  }
}
/** 用户自然语言意愿（AI 员工按意愿搜索） */
const wish = ref("");
const wishErr = ref("");
const list = ref<SkillRepo[]>([]);
const searching = ref(false);
const loadingMore = ref(false);
const hasMore = ref(false);
const page = ref(1);
const error = ref("");
/** 正在安装的仓库 key（source:owner/repo） */
const installKey = ref("");
/** 手动直达安装：用户直接输入 owner/repo（Gitee） */
const directRepo = ref("");
const directErr = ref("");
/** 懒加载哨兵元素 */
const sentinelEl = ref<HTMLElement | null>(null);

// ---------- dshfind 面板：推荐 / 已安装 双 Tab ----------
/** 当前面板 Tab：market=技能推荐（懒加载双源列表），installed=已安装（技能+插件管理），software=已装软件勾选 */
const tab = ref<"market" | "installed" | "software">("market");
/** 正在卸载的 key（skill:name / plugin:id），防连点 */
const uninstalling = ref("");

/** 切到「已安装」Tab 时刷新技能库与插件库 */
function refreshInstalled() {
  void skills.ensure();
  void pluginStore.fetchPlugins();
}

/** 卸载角色技能 */
async function uninstallSkill(name: string) {
  if (uninstalling.value) return;
  uninstalling.value = `skill:${name}`;
  try {
    const err = await skills.uninstall(name);
    if (err) toast.push(`卸载失败：${err}`);
    else toast.push(`✅ 已卸载技能：${name}`);
  } finally {
    uninstalling.value = "";
  }
}

/** 卸载插件 */
async function uninstallPlugin(id: string) {
  if (uninstalling.value) return;
  uninstalling.value = `plugin:${id}`;
  try {
    const err = await pluginStore.uninstallPlugin(id);
    if (err) toast.push(`卸载失败：${err}`);
    else toast.push(`✅ 已卸载插件：${id}`);
  } finally {
    uninstalling.value = "";
  }
}

/** 启用/禁用插件 */
async function togglePlugin(id: string, enabled: boolean) {
  const err = await pluginStore.togglePlugin(id, !enabled);
  if (err) toast.push(`切换失败：${err}`);
}

/** 挂载技能（切换到手动模式，用户选择绝对优先） */
async function selectSkill(name: string) {
  const err = await skills.select(name);
  if (err) toast.push(`切换失败：${err}`);
  else toast.push(`✅ 已挂载技能：${skills.currentTitle}`);
}

/** 官方推荐技能源：前端硬编码，绕开搜索限流，点击即装 */
const OFFICIAL_SKILLS = [
  {
    icon: "🔨",
    name: "打地鼠小游戏技能",
    owner: "WebToExeLhm",
    repo: "min-gw",
    desc: "Win32 打地鼠小游戏，纯 API 绘制，大字体可爱风格",
  },
  {
    icon: "🧰",
    name: "C++ 控制台扩展技能",
    owner: "WebToExeLhm",
    repo: "cpp-ext",
    desc: "C++ 控制台工具集扩展技能包",
  },
];

function repoKey(r: SkillRepo): string {
  return `${r.source}:${r.owner}/${r.repo}`;
}

/** 构造一个 Gitee 源仓库对象（官方推荐 / 手动直达复用） */
function giteeRepo(owner: string, repo: string, name: string): SkillRepo {
  return {
    source: "gitee",
    owner,
    repo,
    name,
    description: "",
    stars: 0,
    updatedAt: "",
    htmlUrl: `https://gitee.com/${owner}/${repo}`,
    defaultBranch: "",
  };
}

/** 已安装判定：Gitee → skills/ 技能库；GitHub → plugins/ 插件库 */
function isInstalled(r: SkillRepo): boolean {
  if (r.source === "github") {
    const repo = r.repo.toLowerCase();
    return pluginStore.plugins.some(
      (p) => (p.id || "").toLowerCase().includes(repo) || (p.name || "").toLowerCase().includes(repo),
    );
  }
  return skills.list.some((s) => s.name === r.repo || s.title === r.name);
}

/** 统一安装入口：按来源分流。Gitee → 技能包（skills/）；GitHub → 技能插件（plugins/，安全扫描+热重载） */
async function installRepo(r: SkillRepo, label = r.name) {
  if (installKey.value) return;
  installKey.value = repoKey(r);
  try {
    if (r.source === "github") {
      await api.confirmScavengeSkill(r.htmlUrl, query.value.trim() || r.name || r.repo);
      await pluginStore.fetchPlugins();
      toast.push(`✅ GitHub 技能已安装：${label}`);
    } else {
      await api.installSkillFromGitee(r.owner, r.repo);
      await skills.refresh();
      toast.push(`✅ 技能已安装：${label}`);
    }
  } catch (e) {
    // 后端错误里已带导向（发行版附件 / 源码 raw 两条路径都试过），原样透出
    toast.push(`安装失败：${errMsg(e)}`);
  } finally {
    installKey.value = "";
  }
}

/** 手动直达：支持 owner/repo，也支持整条仓库 URL 粘贴进来（Gitee） */
function installDirect() {
  const raw = directRepo.value
    .trim()
    .replace(/^https?:\/\/gitee\.com\//i, "")
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "");
  const parts = raw.split("/").filter(Boolean);
  if (parts.length < 2) {
    directErr.value = "格式不对，请输入 owner/repo，例如 WebToExeLhm/min-gw";
    return;
  }
  directErr.value = "";
  void installRepo(giteeRepo(parts[0], parts[1], `${parts[0]}/${parts[1]}`));
}

/**
 * AI 员工按意愿搜索：从用户自然语言里提取关键词。
 * 委托 autoScavenge.extractWishKeyword（「我要/给我/帮我/来一个 X 技能」等宽句式），
 * 提取不到时整句兜底（交由后端搜索，宁宽勿漏）。
 */
function wishToKeyword(text: string): string {
  return extractWishKeyword(text);
}

/** 用户点【AI 帮我找】：提取关键词 → 设为 query → 搜索第 1 页 */
function searchByWish() {
  const kw = wishToKeyword(wish.value);
  if (!kw) {
    wishErr.value = "先描述你想要的技能，例如：我要一个打地鼠小游戏技能";
    return;
  }
  wishErr.value = "";
  query.value = kw;
  void search();
}

/** 请求代次：search 与 loadMore 共用，新查询发起后旧响应一律丢弃，避免覆盖新结果 */
let repoSeq = 0;
/** 连续「整页都是重复项」计数：防止后端异常时无限续翻 */
let repoEmptyStreak = 0;
/** 本页全重复但仍有下一页 → 在 loading 复位后继续翻，避免哨兵不再触发而卡住 */
let repoContinue = false;

/** 搜索：第 1 页重置列表（关键词为空不发起品牌词兜底搜索） */
async function search() {
  if (searching.value) return;
  const q = query.value.trim();
  if (!q) {
    error.value = "";
    list.value = [];
    hasMore.value = false;
    searched.value = false;
    return;
  }
  const seq = ++repoSeq;
  searching.value = true;
  error.value = "";
  repoEmptyStreak = 0;
  try {
    const r = await api.searchSkillRepos(q, 1, PER_PAGE);
    if (seq !== repoSeq) return;
    list.value = r.items;
    page.value = 1;
    hasMore.value = r.hasMore;
    searched.value = true;
  } catch (e) {
    if (seq !== repoSeq) return;
    error.value = errMsg(e);
    list.value = [];
    hasMore.value = false;
    searched.value = true;
  } finally {
    if (seq === repoSeq) searching.value = false;
  }
}

/** 懒加载下一页：滚动到底触发，追加去重 */
async function loadMore() {
  if (loadingMore.value || !hasMore.value || searching.value) return;
  const q = query.value.trim();
  if (!q) return;
  const seq = ++repoSeq;
  loadingMore.value = true;
  try {
    const next = page.value + 1;
    const r = await api.searchSkillRepos(q, next, PER_PAGE);
    if (seq !== repoSeq) return;
    const seen = new Set(list.value.map(repoKey));
    const added = r.items.filter((x) => !seen.has(repoKey(x)));
    list.value = [...list.value, ...added];
    page.value = next;
    hasMore.value = r.hasMore;
    if (added.length === 0 && hasMore.value) {
      if (++repoEmptyStreak < 3) repoContinue = true;
      else hasMore.value = false;
    } else {
      repoEmptyStreak = 0;
    }
  } catch (e) {
    if (seq !== repoSeq) return;
    // 懒加载失败静默降级：保留已有列表，仅提示（不打断浏览）
    toast.push(`加载更多失败：${errMsg(e)}`);
  } finally {
    if (seq === repoSeq) {
      loadingMore.value = false;
      if (repoContinue) {
        repoContinue = false;
        void loadMore();
      }
    }
  }
}

/** 绑定/刷新懒加载哨兵的 IntersectionObserver（列表重建后重新挂载） */
let io: IntersectionObserver | null = null;
async function bindSentinel() {
  await nextTick();
  if (!sentinelEl.value) return;
  if (io) io.disconnect();
  io = new IntersectionObserver(
    (entries) => {
      if (entries.some((e) => e.isIntersecting)) void loadMore();
    },
    { rootMargin: "120px" },
  );
  io.observe(sentinelEl.value);
}

watch(
  () => list.value.length,
  () => void bindSentinel(),
  { immediate: true },
);

onBeforeUnmount(() => {
  io?.disconnect();
});

// 内嵌形态没有 open 事件：挂载即读一次搜索源状态，Gitee 降级不静默
onMounted(() => {
  void loadSearchSources();
});

function close() {
  discover.close();
}

// 打开时隐藏网页 + 预取插件库（已安装标记）与搜索源状态；关闭时恢复网页。
// 不再自动用品牌词搜索：关键词留空，由用户输入意愿/关键词或点官方推荐卡片。
watch(
  () => discover.open,
  (open) => {
    if (open) {
      void webchat.setOverlay(true);
      void pluginStore.fetchPlugins();
      void loadSearchSources();
      // \u5bf9\u8bdd\u91cc\u300c\u5e2e\u6211\u627e\u4e2a XX \u6280\u80fd\u300d\u81ea\u52a8\u89e6\u53d1\uff1a\u9884\u586b\u5173\u952e\u8bcd\u5e76\u53d1\u8d77\u641c\u7d22\uff0c\u968f\u540e\u6e05\u7a7a\uff0c
      // \u907f\u514d\u4e0b\u6b21\u624b\u52a8\u6253\u5f00\u8fd8\u6b8b\u7559\u4e0a\u6b21\u7684\u641c\u7d22\u8bcd\uff08\u4e5f\u4fdd\u8bc1 embedded \u5185\u5d4c\u5f62\u6001\u540c\u6837\u751f\u6548\uff09\u3002
      const pk = discover.pendingQuery.trim();
      if (pk) {
        query.value = pk;
        discover.pendingQuery = "";
        void search();
      }
    } else {
      void webchat.setOverlay(false);
    }
  },
);

// ---------- DSH 插件市场分支（数据源切换器 dsh 侧，与 repo 侧零耦合；只读元数据） ----------
const scav = useAutoScavengeStore();

/** 数据源：repo=开源仓库（Gitee/GitHub），dsh=DSH 插件市场（社区索引） */
const source = ref<"repo" | "dsh">("repo");
const dshQuery = ref("");
const dshCategory = ref("");
const dshCategories = ref<string[]>([]);
const dshList = ref<DshPluginLite[]>([]);
const dshTotal = ref(0);
const dshStale = ref(false);
const dshLoading = ref(false);
const dshLoadingMore = ref(false);
const dshHasMore = ref(false);
const dshPage = ref(1);
const dshError = ref("");
/** DSH 懒加载哨兵元素 */
const dshSentinelEl = ref<HTMLElement | null>(null);

/** 请求代次：搜索/分类切换后旧响应直接丢弃，避免覆盖新结果或提前清 loading */
let dshSeq = 0;
/** 连续「整页都是重复项」计数：防止后端异常时无限续翻 */
let dshEmptyStreak = 0;
/** 本页全重复但仍有下一页 → 在 loading 复位后继续翻 */
let dshContinue = false;

/** 浏览模式（query 空）走分页列表懒加载；有关键词走搜索接口（单次至多 50 条） */
async function dshBrowse(page: number) {
  const first = page === 1;
  const seq = ++dshSeq;
  const category = dshCategory.value.trim();
  if (first) {
    dshLoading.value = true;
    dshError.value = "";
    dshEmptyStreak = 0;
  } else {
    dshLoadingMore.value = true;
  }
  try {
    const r = await api.dshMarketList({
      page,
      pageSize: PER_PAGE,
      category: category || undefined,
    });
    if (seq !== dshSeq) return; // 查询/分类已变化，丢弃过期响应
    dshCategories.value = r.categories;
    dshTotal.value = r.total;
    dshStale.value = r.stale;
    dshPage.value = page;
    dshHasMore.value = page * r.pageSize < r.total;
    if (first) {
      dshList.value = r.plugins;
    } else {
      const seen = new Set(dshList.value.map((x) => x.name));
      const added = r.plugins.filter((x) => !seen.has(x.name));
      dshList.value = [...dshList.value, ...added];
      // 整页重复时列表长度不变，哨兵不会再触发：主动续翻，最多连跳 3 页
      if (added.length === 0 && dshHasMore.value) {
        if (++dshEmptyStreak < 3) dshContinue = true;
        else dshHasMore.value = false;
      } else {
        dshEmptyStreak = 0;
      }
    }
  } catch (e) {
    if (seq !== dshSeq) return;
    if (first) {
      dshError.value = errMsg(e);
      dshList.value = [];
      dshHasMore.value = false;
    } else {
      // 懒加载失败静默降级：保留已有列表，仅提示（不打断浏览）
      toast.push(`加载更多失败：${errMsg(e)}`);
    }
  } finally {
    if (seq === dshSeq) {
      dshLoading.value = false;
      dshLoadingMore.value = false;
      if (dshContinue) {
        dshContinue = false;
        void dshBrowse(page + 1);
      }
    }
  }
}

/** DSH 搜索：有关键词走 search 接口；关键词为空回浏览模式第 1 页 */
async function dshSearch() {
  const q = dshQuery.value.trim();
  if (!q) {
    await dshBrowse(1);
    return;
  }
  const seq = ++dshSeq;
  const category = dshCategory.value.trim();
  dshError.value = "";
  dshLoading.value = true;
  try {
    const items = await api.dshMarketSearch(q, { category: category || undefined, limit: 50 });
    if (seq !== dshSeq) return;
    dshList.value = items;
    dshTotal.value = items.length;
    dshHasMore.value = false;
  } catch (e) {
    if (seq !== dshSeq) return;
    dshError.value = errMsg(e);
    dshList.value = [];
    dshHasMore.value = false;
  } finally {
    if (seq === dshSeq) dshLoading.value = false;
  }
}

/** DSH 懒加载下一页（仅浏览模式；搜索模式单次至多 50 条无翻页） */
async function dshLoadMore() {
  if (dshLoadingMore.value || dshLoading.value || !dshHasMore.value || dshQuery.value.trim()) return;
  await dshBrowse(dshPage.value + 1);
}

let dshIo: IntersectionObserver | null = null;
async function bindDshSentinel() {
  await nextTick();
  if (!dshSentinelEl.value) return;
  if (dshIo) dshIo.disconnect();
  dshIo = new IntersectionObserver(
    (entries) => {
      if (entries.some((e) => e.isIntersecting)) void dshLoadMore();
    },
    { rootMargin: "120px" },
  );
  dshIo.observe(dshSentinelEl.value);
}
watch(
  () => dshList.value.length,
  () => void bindDshSentinel(),
);
onBeforeUnmount(() => {
  dshIo?.disconnect();
});

/** 切到 dsh 源：首次拉取（后端双层缓存，命中则秒开） */
watch(source, (s) => {
  if (s === "dsh" && !dshList.value.length) void dshBrowse(1);
});

/** DSH 已接入判定：plugins/ 里按 id/name 包含包名匹配（api_to_plugin 生成的插件含包名） */
function isDshInstalled(p: DshPluginLite): boolean {
  const key = p.name.toLowerCase();
  return pluginStore.plugins.some(
    (x) => (x.id || "").toLowerCase().includes(key) || (x.name || "").toLowerCase().includes(key),
  );
}

/** DSH 风险徽标（单个聚合 chip）：danger=红 / warn=黄 / verified=绿 */
function dshRiskChip(p: DshPluginLite): { text: string; level: string } | null {
  const level = dshRiskLevel(p);
  if (level === "danger") return { text: "高风险", level: "danger" };
  if (level === "warn") return { text: "未验证", level: "warn" };
  if (p.labels.includes("install-verified")) return { text: "已验证", level: "ok" };
  return null;
}

/**
 * DSH 统一安装入口：git 源 → 引导去仓库页；npm 源 → 黄卡确认（绝不自动安装），
 * 允许后由 autoScavenge.allowDshInstall 调 apiToPlugin 生成 MCP 插件。
 * 高风险标签（risk-* 非 low）直接拦截一键接入。
 */
function installDshPlugin(p: DshPluginLite) {
  // 专业模式下平台不与用户交互（黄卡气泡已被隐藏到开发者模式）。
  // 这里自动切到开发者模式，由用户在开发者模式下重试一键接入。
  if (!dev.enabled) {
    toast.push("插件接入属开发者模式能力，已为您切换到开发者模式，请重试一键接入");
    void dev.setEnabled(true);
    return;
  }
  if (p.sourceType !== "npm") {
    toast.push(`Git 源插件请到仓库手动安装：${p.repositoryUrl || p.name}（或用主脑「技能搜索」安装）`);
    return;
  }
  if (dshRiskLevel(p) === "danger") {
    toast.push("该插件带高风险标签（risk-*），已拦截一键接入；请自行评估仓库后手动安装");
    return;
  }
  const cmd = buildDshNpxCommand(p);
  // 前置校验：无 npx 时 Toast 友好提示 + 自动装 Node，不进入黄卡，避免拉起时才弹系统错误框。
  void ensureNpxReady().then((ready) => {
    if (!ready) return;
    // 黄卡弹出（Promise 在用户决策后 resolve，结果展示由 store 的 result 卡负责）
    void scav.requestDshInstall(p, cmd, "");
  });
}
</script>

<template>
  <Teleport to="body" :disabled="props.embedded">
    <div
      v-if="props.embedded || discover.open"
      :class="props.embedded ? 'mask mask-embedded' : 'mask'"
      @click.self="props.embedded ? undefined : close()"
    >
      <div
        :class="props.embedded ? 'modal modal-embedded' : 'modal'"
        role="dialog"
        aria-modal="true"
        aria-label="发现技能"
      >
        <div class="head">
          <div>
            <h2>发现技能</h2>
            <p class="sub">AI 员工按你的意愿自动搜索 Gitee + GitHub 技能仓库，懒加载列表一键安装</p>
          </div>
          <button class="close" title="关闭" @click="close">×</button>
        </div>

        <!-- dshfind 面板双 Tab：推荐（GitHub/Gitee 懒加载）/ 已安装（管理） -->
        <div class="tabs">
          <div :class="['tab', { active: tab === 'market' }]" @click="tab = 'market'">
            🛒 技能推荐
          </div>
          <div :class="['tab', { active: tab === 'installed' }]" @click="tab = 'installed'; refreshInstalled()">
            📦 已安装（{{ skills.list.length + pluginStore.plugins.length }}）
          </div>
          <div :class="['tab', { active: tab === 'software' }]" @click="tab = 'software'">
            🖥 已装软件
          </div>
        </div>

        <!-- 推荐：AI 意愿搜索 + 精确搜索 + 手动直达 + 官方推荐 + 懒加载双源列表 -->
        <template v-if="tab === 'market'">

        <!-- 数据源切换器：开源仓库 ↔ DSH 插件市场（只增不改，repo 分支结构零改动） -->
        <div class="tabs src-switch">
          <div :class="['tab', { active: source === 'repo' }]" @click="source = 'repo'">🌐 开源仓库</div>
          <div :class="['tab', { active: source === 'dsh' }]" @click="source = 'dsh'">🏪 DSH 插件市场</div>
        </div>

        <template v-if="source === 'repo'">

        <!-- 搜索源状态：Gitee 未配置 Token 时后端会跳过该源，必须显式告知（不静默降级） -->
        <p v-if="!giteeReady" class="src-hint">
          ⚠ Gitee 未配置 Token，当前只搜 GitHub / SkillsMP（Gitee 源已跳过）。
          可在「设置 → 技能搜索源」填入 Gitee Token 后重试。
        </p>

        <!-- AI 员工按意愿搜索：输入自然语言，自动提取关键词 -->
        <div class="wish">
          <input
            v-model="wish"
            class="input"
            placeholder="描述你的意愿，如：我要一个打地鼠小游戏技能（AI 自动提取关键词）"
            spellcheck="false"
            @keyup.enter="searchByWish"
          />
          <button class="btn accent" :disabled="searching" @click="searchByWish">
            {{ searching ? "搜索中…" : "AI 帮我找" }}
          </button>
        </div>
        <p v-if="wishErr" class="err">{{ wishErr }}</p>

        <!-- 精确搜索：直接输入仓库关键词 -->
        <div class="search">
          <input
            v-model="query"
            class="input"
            placeholder="精确搜索仓库关键词，如 game / chart / pdf / agent"
            spellcheck="false"
            @keyup.enter="search"
          />
          <button class="btn" :disabled="searching" @click="search">
            {{ searching ? "搜索中…" : "搜索" }}
          </button>
        </div>

        <!-- 手动直达：绕过搜索限流，直接按 owner/repo 安装（Gitee） -->
        <div class="direct">
          <input
            v-model="directRepo"
            class="input"
            placeholder="直接输入 Gitee 仓库 owner/repo，如 WebToExeLhm/min-gw（也支持粘贴仓库链接）"
            spellcheck="false"
            @keyup.enter="installDirect"
          />
          <button class="btn primary" :disabled="Boolean(installKey)" @click="installDirect">
            {{ installKey ? "安装中…" : "直接安装" }}
          </button>
        </div>
        <p v-if="directErr" class="err">{{ directErr }}</p>

        <!-- 官方推荐技能源（前端硬编码，搜索不可用时的主入口） -->
        <div class="reco">
          <div class="reco-head">
            <h3>官方推荐技能</h3>
            <span class="reco-tip">点击即装，无需搜索</span>
          </div>
          <div class="cards">
            <div v-for="s in OFFICIAL_SKILLS" :key="`${s.owner}/${s.repo}`" class="card">
              <span class="card-icon">{{ s.icon }}</span>
              <div class="card-main">
                <span class="card-name">{{ s.name }}</span>
                <span class="card-repo">{{ s.owner }}/{{ s.repo }}</span>
                <p class="card-desc">{{ s.desc }}</p>
              </div>
              <button
                class="btn primary"
                :disabled="Boolean(installKey)"
                @click="installRepo(giteeRepo(s.owner, s.repo, s.name), s.name)"
              >
                {{ installKey === `gitee:${s.owner}/${s.repo}` ? "安装中…" : "一键安装" }}
              </button>
            </div>
          </div>
        </div>

        <p v-if="error" class="err">{{ error }}</p>
        <div v-else-if="list.length" class="list">
          <div v-for="r in list" :key="repoKey(r)" class="row">
            <div class="row-main">
              <div class="row-top">
                <span class="name">{{ r.name }}</span>
                <span class="src" :class="r.source">{{ r.source === "github" ? "GH" : "GT" }}</span>
                <span class="full">{{ r.owner }}/{{ r.repo }}</span>
                <span class="stars">⭐ {{ r.stars }}</span>
                <span v-if="isInstalled(r)" class="installed">✓ 已安装</span>
              </div>
              <p class="desc">{{ r.description || "（无描述）" }}</p>
              <span class="time">{{ r.source === "github" ? "GitHub" : "Gitee" }} · 更新于 {{ r.updatedAt || "未知" }}</span>
            </div>
            <button
              class="btn install"
              :disabled="installKey === repoKey(r) || isInstalled(r)"
              @click="installRepo(r)"
            >
              {{ installKey === repoKey(r) ? "安装中…" : isInstalled(r) ? "已安装" : "安装" }}
            </button>
          </div>
          <!-- 懒加载哨兵 + 底部状态 -->
          <div ref="sentinelEl" class="sentinel" />
          <div v-if="loadingMore" class="loadmore">正在加载更多…</div>
          <div v-else-if="!hasMore" class="loadmore done">已加载全部（{{ list.length }} 条）</div>
        </div>
        <div v-else class="state">
          <p class="muted">
            {{ searching ? "正在搜索…" : searched ? "没有找到匹配的仓库" : "输入意愿或关键词后点击搜索" }}
          </p>
          <p v-if="!searching" class="muted small">
            直接搜索可能受 Gitee / GitHub 接口限流影响。可改用【AI 帮我找】描述意愿，
            【直接输入 owner/repo】，或点【官方推荐技能】卡片一键安装。
          </p>
        </div>

        <p class="foot">
          Gitee 仓库安装进 <code>%APPDATA%/WebToExeLhm/skills/</code>（技能包，prompt.md + manifest.json）；
          GitHub 仓库走安全扫描 + 契约校验后进 <code>plugins/</code>（技能插件，热重载）。
        </p>
        </template>

        <!-- DSH 插件市场分支：搜索 + 分类筛选 + 懒加载列表 + 一键接入（npm 源走黄卡，绝不自动安装） -->
        <template v-else>
        <div class="search">
          <input
            v-model="dshQuery"
            class="input"
            placeholder="搜索 DSH 插件市场（名称/关键词），如 pdf"
            spellcheck="false"
            @keyup.enter="dshSearch"
          />
          <button class="btn" :disabled="dshLoading" @click="dshSearch">
            {{ dshLoading ? "搜索中…" : "搜索" }}
          </button>
        </div>
        <div class="dsh-cats">
          <select v-model="dshCategory" class="input select" @change="dshSearch">
            <option value="">全部分类</option>
            <option v-for="c in dshCategories" :key="c" :value="c">{{ c }}</option>
          </select>
          <span class="dsh-total">
            {{ dshTotal ? `${dshTotal} 条` : "" }}<template v-if="dshStale"> · ⚠ 缓存回退（数据可能过期）</template>
          </span>
        </div>

        <p v-if="dshError" class="err">{{ dshError }}</p>
        <div v-else-if="dshList.length" class="list">
          <div v-for="p in dshList" :key="p.name" class="row">
            <div class="row-main">
              <div class="row-top">
                <span class="name">{{ p.title }}</span>
                <span class="src" :class="p.sourceType">{{ p.sourceType === "git" ? "GIT" : "NPM" }}</span>
                <span v-if="dshRiskChip(p)" class="lab" :class="dshRiskChip(p)!.level">{{ dshRiskChip(p)!.text }}</span>
                <span class="full">{{ p.name }} · {{ p.author || "未知作者" }}</span>
                <span class="stars">⭐ {{ p.stars }}</span>
                <span v-if="isDshInstalled(p)" class="installed">✓ 已接入</span>
              </div>
              <p class="desc">{{ p.description || "（无描述）" }}</p>
              <span class="time">
                v{{ p.latestVersion || "?" }} · {{ p.category || "未分类" }}<template v-if="p.downloads"> · 下载 {{ p.downloads }}</template>
              </span>
            </div>
            <button
              class="btn install"
              :disabled="p.sourceType !== 'npm' || isDshInstalled(p)"
              @click="installDshPlugin(p)"
            >
              {{ p.sourceType !== "npm" ? "去仓库" : isDshInstalled(p) ? "已接入" : "一键接入" }}
            </button>
          </div>
          <!-- 懒加载哨兵 + 底部状态 -->
          <div ref="dshSentinelEl" class="sentinel" />
          <div v-if="dshLoadingMore" class="loadmore">正在加载更多…</div>
          <div v-else-if="!dshHasMore" class="loadmore done">已加载全部（{{ dshList.length }} 条）</div>
        </div>
        <div v-else class="state">
          <p class="muted">{{ dshLoading ? "正在加载 DSH 插件市场…" : "输入关键词搜索，或浏览社区精选插件" }}</p>
          <p v-if="!dshLoading" class="muted small">
            数据源：DSH Market 社区索引（dsh.so，CC BY 4.0）· 只读元数据 · npm 源一键接入生成
            <code>npx -y 包名@版本</code> MCP 插件，绝不自动安装。
          </p>
        </div>
        </template>

        </template>

        <!-- 已装软件：一键列出 + 勾选（勾选后 agent 可操作） -->
        <div v-else-if="tab === 'software'" class="software-pane">
          <SoftwareOperatePanel />
        </div>

        <!-- 已安装：角色技能 + 插件 管理面板 -->
        <div v-else class="installed-pane">
          <h3 class="pane-title">🎭 角色技能（{{ skills.list.length }}）</h3>
          <div v-if="skills.list.length" class="inst-list">
            <div v-for="s in skills.list" :key="s.name" class="inst-row">
              <div class="inst-main">
                <span class="inst-name">{{ s.title || s.name }}</span>
                <span class="inst-meta">{{ s.language }}<template v-if="s.version"> · v{{ s.version }}</template></span>
                <span v-if="skills.current === s.name" class="inst-cur on">当前挂载</span>
              </div>
              <div class="inst-actions">
                <button
                  v-if="skills.current !== s.name"
                  class="btn mini"
                  :disabled="!!uninstalling"
                  @click="selectSkill(s.name)"
                >挂载</button>
                <button
                  class="btn mini danger"
                  :disabled="!!uninstalling"
                  @click="uninstallSkill(s.name)"
                >{{ uninstalling === `skill:${s.name}` ? "卸载中…" : "卸载" }}</button>
              </div>
            </div>
          </div>
          <p v-else class="muted-pane">暂无角色技能，去「技能推荐」找或导入技能包。</p>

          <h3 class="pane-title">🧩 插件（{{ pluginStore.plugins.length }}）</h3>
          <div v-if="pluginStore.plugins.length" class="inst-list">
            <div v-for="p in pluginStore.plugins" :key="p.id" class="inst-row">
              <div class="inst-main">
                <span class="inst-name">{{ p.name }}</span>
                <span class="inst-meta">{{ p.type }}<template v-if="p.version"> · v{{ p.version }}</template></span>
                <span :class="['inst-cur', p.enabled ? 'on' : 'off']">{{ p.enabled ? "已启用" : "已禁用" }}</span>
              </div>
              <div class="inst-actions">
                <button class="btn mini" @click="togglePlugin(p.id, p.enabled)">
                  {{ p.enabled ? "禁用" : "启用" }}
                </button>
                <button
                  class="btn mini danger"
                  :disabled="!!uninstalling"
                  @click="uninstallPlugin(p.id)"
                >{{ uninstalling === `plugin:${p.id}` ? "卸载中…" : "卸载" }}</button>
              </div>
            </div>
          </div>
          <p v-else class="muted-pane">暂无插件，去「技能推荐」一键安装 GitHub 技能。</p>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.mask {
  position: fixed;
  inset: 0;
  z-index: 999;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.55);
  backdrop-filter: blur(2px);
}
/* 内嵌形态：撑满外层 Tab，去掉遮罩与浮层视觉。
   用双类选择器(.mask.mask-embedded / .modal.modal-embedded)提高优先级，
   确保覆盖下方 .mask / .modal 基础样式（同单类优先级时后者会覆盖前者，
   曾导致 embedded 宽度被 .modal 的 width:680px 压回固定值 → 面板只占左边一小块）。 */
.mask.mask-embedded {
  position: static;
  inset: auto;
  z-index: auto;
  background: transparent;
  backdrop-filter: none;
  display: block;
}
.modal.modal-embedded {
  width: 100%;
  max-width: none;
  max-height: none;
  height: 100%;
  border: none;
  border-radius: 0;
  box-shadow: none;
  background: transparent;
  /* 内容与板块边框保持边距：横向 16px（对齐其它 tab 的 .ext-section padding:14px 16px 8px），
     让标题/文字/按钮不再贴着边框线被截断 */
  padding: 4px 16px;
  /* 防爆边：box-sizing 保证 width:100% 含自身 padding；min-width:0 随容器收缩 */
  min-width: 0;
  box-sizing: border-box;
}
.modal {
  width: 680px;
  max-width: calc(calc(100vw / var(--ui-scale, 1)) - 48px);
  max-height: calc(calc(100vh / var(--ui-scale, 1)) - 80px);
  overflow: auto;
  padding: 20px;
  border-radius: 10px;
  border: 1px solid var(--border-color);
  background: var(--bg-panel);
  color: var(--text-main);
  box-shadow: 0 18px 60px rgba(0, 0, 0, 0.55);
}
.head { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; }
/* 标题容器：min-width:0 + flex:1，长副标题可收缩换行，不把头部撑爆贴边 */
.head > div { flex: 1; min-width: 0; }
.head h2 { margin: 0; font-size: 17px; font-weight: 650; letter-spacing: 0.3px; }
.sub { margin: 6px 0 0; font-size: 12px; color: var(--text-muted); }
.close {
  width: 28px; height: 28px; border-radius: 6px; cursor: pointer;
  border: 1px solid var(--border-color); background: transparent; color: var(--text-muted);
  font-size: 18px; line-height: 1;
}
.close:hover { color: var(--text-main); border-color: var(--accent); }
/* dshfind 双 Tab */
.tabs { display: flex; gap: 6px; margin-top: 14px; border-bottom: 1px solid var(--border-color); }
.tab {
  padding: 6px 14px; border-radius: 6px 6px 0 0; cursor: pointer; font-size: var(--fs-13);
  color: var(--text-muted); border: 1px solid transparent; border-bottom: none;
}
.tab:hover { color: var(--text-main); }
.tab.active {
  color: var(--text-main); font-weight: 650; background: var(--bg-base);
  border-color: var(--border-color);
}
/* 已安装管理面板 */
.installed-pane { margin-top: 14px; }
.pane-title { margin: 10px 0 8px; font-size: 13px; font-weight: 650; color: var(--text-main); }
.inst-list { display: flex; flex-direction: column; gap: 6px; }
.inst-row {
  display: flex; align-items: center; gap: 10px; padding: 8px 10px;
  border: 1px solid var(--border-color); border-radius: 8px; background: var(--bg-base);
}
.inst-main { flex: 1; min-width: 0; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.inst-name { font-size: var(--fs-13); font-weight: 650; color: var(--text-main); }
.inst-meta { font-size: var(--fs-12); color: var(--text-muted); font-family: Consolas, monospace; }
.inst-cur { flex-shrink: 0; font-size: var(--fs-12); padding: 1px 6px; border-radius: 4px; font-weight: 650; }
.inst-cur.on { background: rgba(52, 211, 153, 0.16); color: #34d399; }
.inst-cur.off { background: rgba(148, 163, 184, 0.16); color: var(--t2); }
.inst-actions { flex-shrink: 0; display: flex; gap: 6px; }
.btn.mini { padding: 4px 10px; font-size: var(--fs-12); }
.btn.mini.danger:hover:not(:disabled) { color: var(--error); border-color: var(--error); }
.muted-pane { margin: 4px 0 0; font-size: var(--fs-12); color: var(--text-muted); }
/* 意愿搜索行：AI 员工按用户意愿提取关键词 */
.wish { display: flex; gap: 10px; margin-top: 16px; }
/* 精确搜索行：输入框 + 搜索按钮 */
.search { display: flex; gap: 10px; margin-top: 8px; }
.input {
  flex: 1; min-width: 0; padding: 8px 10px; border-radius: 6px;
  border: 1px solid var(--border-color); background: var(--bg-base); color: var(--text-main);
  font-size: var(--fs-13); font-family: Consolas, monospace; outline: none;
}
.input:focus { border-color: var(--accent); }
.btn {
  padding: 8px 16px; border-radius: 6px; font-size: var(--fs-13); cursor: pointer;
  border: 1px solid var(--border-color); background: var(--bg-elevated); color: var(--text-main);
}
.btn:hover:not(:disabled) { border-color: var(--accent); color: var(--accent); }
.btn:disabled { opacity: 0.5; cursor: not-allowed; }
/* AI 帮我找：强调意图入口 */
.btn.accent {
  background: linear-gradient(135deg, #4f8cff, #7a5cff);
  border-color: transparent; color: #fff; white-space: nowrap;
}
.btn.accent:hover:not(:disabled) { color: #fff; opacity: 0.88; }
/* 主按钮：强调手动直达 / 官方推荐这类「一定走通」的入口 */
.btn.primary {
  background: var(--accent); border-color: var(--accent); color: #fff;
}
.btn.primary:hover:not(:disabled) { color: #fff; opacity: 0.88; }
/* 手动直达行：owner/repo 输入 + 直接安装 */
.direct { display: flex; gap: 10px; margin-top: 8px; }
/* 官方推荐技能：两列卡片 */
.reco { margin-top: 18px; }
.reco-head { display: flex; align-items: baseline; gap: 8px; }
.reco-head h3 { margin: 0; font-size: 13px; font-weight: 650; }
.reco-tip { font-size: var(--fs-12); color: var(--text-muted); }
.cards { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-top: 10px; }
.card {
  display: flex; align-items: center; gap: 10px; padding: 10px 12px;
  border: 1px solid var(--border-color); border-radius: 8px; background: var(--bg-base);
}
.card-icon { font-size: 20px; line-height: 1; }
.card-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.card-name { font-size: var(--fs-13); font-weight: 650; color: var(--text-main); }
.card-repo { font-size: var(--fs-12); color: var(--text-muted); font-family: Consolas, monospace; }
.card-desc {
  margin: 2px 0 0; font-size: var(--fs-12); color: var(--text-muted);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.card .btn { flex-shrink: 0; padding: 6px 12px; }
@media (max-width: 640px) { .cards { grid-template-columns: 1fr; } }
/* 仓库列表：名称/来源/全名/star + 描述 + 更新时间 + 安装按钮 */
.list { display: flex; flex-direction: column; gap: 8px; margin-top: 14px; }
.row {
  display: flex; align-items: center; gap: 12px; padding: 10px 12px;
  border: 1px solid var(--border-color); border-radius: 8px; background: var(--bg-base);
}
.row-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.row-top { display: flex; align-items: center; gap: 8px; min-width: 0; flex-wrap: wrap; }
.name {
  font-size: 13px; font-weight: 650; color: var(--text-main);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
/* 来源徽标：GH=GitHub / GT=Gitee */
.src {
  flex-shrink: 0; font-size: var(--fs-12); font-weight: 700; padding: 1px 6px; border-radius: 4px;
  font-family: Consolas, monospace; letter-spacing: 0.3px;
}
.src.github { background: rgba(110, 84, 148, 0.18); color: var(--accent); }
.src.gitee { background: rgba(200, 80, 60, 0.16); color: #e07a5f; }
.installed { flex-shrink: 0; font-size: var(--fs-12); font-weight: 650; color: #34d399; }
.full { font-size: var(--fs-12); color: var(--text-muted); font-family: Consolas, monospace; }
.stars { margin-left: auto; flex-shrink: 0; font-size: var(--fs-12); color: #e8b34b; }
.desc {
  margin: 0; font-size: 12px; line-height: 1.5; color: var(--text-main);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.time { font-size: var(--fs-12); color: var(--text-muted); }
.btn.install { flex-shrink: 0; }
/* 懒加载哨兵 + 底部状态 */
.sentinel { height: 1px; }
.loadmore { padding: 8px 0 2px; text-align: center; font-size: var(--fs-12); color: var(--text-muted); }
.loadmore.done { color: var(--text-muted); opacity: 0.75; }
.err { margin: 14px 0 0; font-size: 12px; color: var(--error); }
/* 搜索源状态提示：Gitee 未配置 Token 时的显式降级说明 */
.src-hint {
  margin: 10px 0 0;
  padding: 7px 10px;
  font-size: var(--fs-12);
  line-height: 1.55;
  border-radius: 8px;
  border: 1px solid rgba(245, 158, 11, 0.45);
  background: rgba(245, 158, 11, 0.1);
  color: #fbbf24;
}
.state { padding: 28px 0 12px; text-align: center; font-size: 12px; }
.state .muted { margin: 0; color: var(--text-muted); }
.state .small { margin-top: 6px; font-size: var(--fs-12); opacity: 0.8; }
.foot { margin: 16px 0 0; font-size: var(--fs-12); line-height: 1.6; color: var(--text-muted); }
.foot code { color: var(--accent); font-family: Consolas, monospace; }
/* 数据源切换器（market Tab 内二级 segmented，复用 .tabs/.tab 样式） */
.src-switch { margin-top: 8px; }
/* DSH 来源徽标：NPM=绿（可一键接入）/ GIT=紫（引导去仓库） */
.src.npm { background: rgba(52, 211, 153, 0.16); color: #34d399; }
.src.git { background: rgba(110, 84, 148, 0.18); color: var(--accent); }
/* DSH 风险徽标：ok=绿 / warn=黄（install-unverified 或无标签）/ danger=红（risk-*） */
.lab { flex-shrink: 0; font-size: var(--fs-12); font-weight: 650; padding: 1px 6px; border-radius: 4px; }
.lab.ok { background: rgba(52, 211, 153, 0.16); color: #34d399; }
.lab.warn { background: rgba(232, 179, 75, 0.18); color: #e8b34b; }
.lab.danger { background: rgba(239, 68, 68, 0.16); color: var(--c-alert); }
/* DSH 分类筛选行 */
.dsh-cats { display: flex; align-items: center; gap: 10px; margin-top: 8px; }
.select { max-width: 220px; flex: none; }
.dsh-total { margin-left: auto; font-size: var(--fs-12); color: var(--text-muted); }
</style>
