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
import { ref, watch, nextTick, onBeforeUnmount } from "vue";

/**
 * embedded=true：以「内嵌面板」形态渲染（供【扩展中心 → 发现新技能】Tab 使用），
 * 不 Teleport、不铺遮罩、不固定尺寸，由外层容器给空间；关闭仍走 discover.close。
 */
const props = withDefaults(defineProps<{ embedded?: boolean }>(), { embedded: false });
import { api, errMsg, type SkillRepo } from "../../api/invoke";
import { extractWishKeyword } from "../../stores/autoScavenge";
import { useDiscoverStore } from "../../stores/discover";
import { useSkillsStore } from "../../stores/skills";
import { usePluginStore } from "../../stores/pluginStore";
import { useToastStore } from "../../stores/toast";
import { useWebchatStore } from "../../stores/webchat";

const discover = useDiscoverStore();
const skills = useSkillsStore();
const pluginStore = usePluginStore();
const toast = useToastStore();
const webchat = useWebchatStore();

const DEFAULT_QUERY = "WebToExeLhm-Skill";
const PER_PAGE = 20;

const query = ref(DEFAULT_QUERY);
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
/** 当前面板 Tab：market=技能推荐（懒加载双源列表），installed=已安装（技能+插件管理） */
const tab = ref<"market" | "installed">("market");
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
      await api.confirmScavengeSkill(r.htmlUrl, query.value.trim() || DEFAULT_QUERY);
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

/** 搜索：第 1 页重置列表 */
async function search() {
  if (searching.value) return;
  searching.value = true;
  error.value = "";
  try {
    const r = await api.searchSkillRepos(query.value.trim() || DEFAULT_QUERY, 1, PER_PAGE);
    list.value = r.items;
    page.value = 1;
    hasMore.value = r.hasMore;
  } catch (e) {
    error.value = errMsg(e);
    list.value = [];
    hasMore.value = false;
  } finally {
    searching.value = false;
  }
}

/** 懒加载下一页：滚动到底触发，追加去重 */
async function loadMore() {
  if (loadingMore.value || !hasMore.value || searching.value) return;
  loadingMore.value = true;
  try {
    const next = page.value + 1;
    const r = await api.searchSkillRepos(query.value.trim() || DEFAULT_QUERY, next, PER_PAGE);
    const seen = new Set(list.value.map(repoKey));
    list.value = [...list.value, ...r.items.filter((x) => !seen.has(repoKey(x)))];
    page.value = next;
    hasMore.value = r.hasMore;
  } catch (e) {
    // 懒加载失败静默降级：保留已有列表，仅提示（不打断浏览）
    toast.push(`加载更多失败：${errMsg(e)}`);
  } finally {
    loadingMore.value = false;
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

function close() {
  discover.close();
}

// 打开时隐藏网页并自动搜索一次 + 预取插件库（已安装标记）；关闭时恢复网页
watch(
  () => discover.open,
  (open) => {
    if (open) {
      void webchat.setOverlay(true);
      void pluginStore.fetchPlugins();
      void search();
    } else {
      void webchat.setOverlay(false);
    }
  },
);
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
        </div>

        <!-- 推荐：AI 意愿搜索 + 精确搜索 + 手动直达 + 官方推荐 + 懒加载双源列表 -->
        <template v-if="tab === 'market'">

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
            placeholder="精确搜索仓库关键词，如 WebToExeLhm-Skill"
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
            {{ searching ? "正在搜索…" : "输入意愿或关键词后点击搜索" }}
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
  max-width: calc(100vw - 48px);
  max-height: calc(100vh - 80px);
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
  padding: 6px 14px; border-radius: 6px 6px 0 0; cursor: pointer; font-size: 12.5px;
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
.inst-name { font-size: 12.5px; font-weight: 650; color: var(--text-main); }
.inst-meta { font-size: 10.5px; color: var(--text-muted); font-family: Consolas, monospace; }
.inst-cur { flex-shrink: 0; font-size: 10.5px; padding: 1px 6px; border-radius: 4px; font-weight: 650; }
.inst-cur.on { background: rgba(52, 211, 153, 0.16); color: #34d399; }
.inst-cur.off { background: rgba(148, 163, 184, 0.16); color: #94a3b8; }
.inst-actions { flex-shrink: 0; display: flex; gap: 6px; }
.btn.mini { padding: 4px 10px; font-size: 11.5px; }
.btn.mini.danger:hover:not(:disabled) { color: var(--error); border-color: var(--error); }
.muted-pane { margin: 4px 0 0; font-size: 11.5px; color: var(--text-muted); }
/* 意愿搜索行：AI 员工按用户意愿提取关键词 */
.wish { display: flex; gap: 10px; margin-top: 16px; }
/* 精确搜索行：输入框 + 搜索按钮 */
.search { display: flex; gap: 10px; margin-top: 8px; }
.input {
  flex: 1; min-width: 0; padding: 8px 10px; border-radius: 6px;
  border: 1px solid var(--border-color); background: var(--bg-base); color: var(--text-main);
  font-size: 12.5px; font-family: Consolas, monospace; outline: none;
}
.input:focus { border-color: var(--accent); }
.btn {
  padding: 8px 16px; border-radius: 6px; font-size: 12.5px; cursor: pointer;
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
.reco-tip { font-size: 11px; color: var(--text-muted); }
.cards { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-top: 10px; }
.card {
  display: flex; align-items: center; gap: 10px; padding: 10px 12px;
  border: 1px solid var(--border-color); border-radius: 8px; background: var(--bg-base);
}
.card-icon { font-size: 20px; line-height: 1; }
.card-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.card-name { font-size: 12.5px; font-weight: 650; color: var(--text-main); }
.card-repo { font-size: 10.5px; color: var(--text-muted); font-family: Consolas, monospace; }
.card-desc {
  margin: 2px 0 0; font-size: 11px; color: var(--text-muted);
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
  flex-shrink: 0; font-size: 10px; font-weight: 700; padding: 1px 6px; border-radius: 4px;
  font-family: Consolas, monospace; letter-spacing: 0.3px;
}
.src.github { background: rgba(110, 84, 148, 0.18); color: #a78bfa; }
.src.gitee { background: rgba(200, 80, 60, 0.16); color: #e07a5f; }
.installed { flex-shrink: 0; font-size: 11px; font-weight: 650; color: #34d399; }
.full { font-size: 11px; color: var(--text-muted); font-family: Consolas, monospace; }
.stars { margin-left: auto; flex-shrink: 0; font-size: 11px; color: #e8b34b; }
.desc {
  margin: 0; font-size: 12px; line-height: 1.5; color: var(--text-main);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.time { font-size: 10.5px; color: var(--text-muted); }
.btn.install { flex-shrink: 0; }
/* 懒加载哨兵 + 底部状态 */
.sentinel { height: 1px; }
.loadmore { padding: 8px 0 2px; text-align: center; font-size: 11px; color: var(--text-muted); }
.loadmore.done { color: var(--text-muted); opacity: 0.75; }
.err { margin: 14px 0 0; font-size: 12px; color: var(--error); }
.state { padding: 28px 0 12px; text-align: center; font-size: 12px; }
.state .muted { margin: 0; color: var(--text-muted); }
.state .small { margin-top: 6px; font-size: 11px; opacity: 0.8; }
.foot { margin: 16px 0 0; font-size: 11px; line-height: 1.6; color: var(--text-muted); }
.foot code { color: var(--accent); font-family: Consolas, monospace; }
</style>
