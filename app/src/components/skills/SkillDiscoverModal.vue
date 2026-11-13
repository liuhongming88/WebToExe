<script setup lang="ts">
// 技能发现弹窗：从 Gitee 搜索技能仓库并一键安装。
// 弹窗打开时隐藏右侧子 Webview（原生层永远盖在 HTML 之上）。
import { ref, watch } from "vue";
import { api, errMsg, type GiteeSkillRepo } from "../../api/invoke";
import { useDiscoverStore } from "../../stores/discover";
import { useSkillsStore } from "../../stores/skills";
import { useToastStore } from "../../stores/toast";
import { useWebchatStore } from "../../stores/webchat";

const discover = useDiscoverStore();
const skills = useSkillsStore();
const toast = useToastStore();
const webchat = useWebchatStore();

const DEFAULT_QUERY = "WebToExeLhm-Skill";
const query = ref(DEFAULT_QUERY);
const list = ref<GiteeSkillRepo[]>([]);
const searching = ref(false);
const error = ref("");
/** 正在安装的仓库 key（owner/repo） */
const installKey = ref("");
/** 手动直达安装：用户直接输入 owner/repo */
const directRepo = ref("");
const directErr = ref("");

/** 官方推荐技能源：前端硬编码，绕开 Gitee 匿名搜索限流 */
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

function repoKey(r: GiteeSkillRepo): string {
  return `${r.owner}/${r.repo}`;
}

/** 统一安装入口：搜索结果、官方推荐、手动直达都走这里 */
async function installRepo(owner: string, repo: string, label = repo) {
  if (installKey.value) return;
  installKey.value = `${owner}/${repo}`;
  try {
    await api.installSkillFromGitee(owner, repo);
    await skills.refresh();
    toast.push(`✅ 技能已安装：${label}`);
  } catch (e) {
    // 后端错误里已带导向（发型版附件 / 源码 raw 两条路径都试过），原样透出
    toast.push(`安装失败：${errMsg(e)}`);
  } finally {
    installKey.value = "";
  }
}

/** 手动直达：支持 owner/repo，也支持整条仓库 URL 粘贴进来 */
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
  void installRepo(parts[0], parts[1], `${parts[0]}/${parts[1]}`);
}

/** 搜索：回车或点按钮触发，query 为空时用默认关键词 */
async function search() {
  if (searching.value) return;
  searching.value = true;
  error.value = "";
  try {
    list.value = await api.searchGiteeSkills(query.value.trim() || DEFAULT_QUERY);
  } catch (e) {
    error.value = errMsg(e);
    list.value = [];
  } finally {
    searching.value = false;
  }
}

/** 一键安装（搜索结果行） */
async function install(r: GiteeSkillRepo) {
  await installRepo(r.owner, r.repo, r.name);
}


function close() {
  discover.close();
}

// 打开时隐藏网页并自动搜索一次；关闭时恢复网页
watch(
  () => discover.open,
  (open) => {
    if (open) {
      void webchat.setOverlay(true);
      void search();
    } else {
      void webchat.setOverlay(false);
    }
  },
);
</script>

<template>
  <Teleport to="body">
    <div v-if="discover.open" class="mask" @click.self="close">
      <div class="modal" role="dialog" aria-modal="true" aria-label="发现技能">
        <div class="head">
          <div>
            <h2>发现技能</h2>
            <p class="sub">从 Gitee 搜索技能包仓库，一键下载安装（manifest.json + prompt.md）</p>
          </div>
          <button class="close" title="关闭" @click="close">×</button>
        </div>

        <div class="search">
          <input
            v-model="query"
            class="input"
            placeholder="搜索 Gitee 技能仓库，如 WebToExeLhm-Skill"
            spellcheck="false"
            @keyup.enter="search"
          />
          <button class="btn" :disabled="searching" @click="search">
            {{ searching ? "搜索中…" : "搜索" }}
          </button>
        </div>

        <!-- 手动直达：绕过 Gitee 匿名搜索限流，直接按 owner/repo 安装 -->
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
                @click="installRepo(s.owner, s.repo, s.name)"
              >
                {{ installKey === `${s.owner}/${s.repo}` ? "安装中…" : "一键安装" }}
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
                <span class="full">{{ r.owner }}/{{ r.repo }}</span>
                <span class="stars">⭐ {{ r.stars }}</span>
              </div>
              <p class="desc">{{ r.description || "（无描述）" }}</p>
              <span class="time">更新于 {{ r.updatedAt }}</span>
            </div>
            <button class="btn install" :disabled="installKey === repoKey(r)" @click="install(r)">
              {{ installKey === repoKey(r) ? "安装中…" : "安装" }}
            </button>
          </div>
        </div>
        <div v-else class="state">
          <p class="muted">
            {{ searching ? "正在搜索…" : "输入关键词后点击搜索" }}
          </p>
          <p v-if="!searching" class="muted small">
            由于 Gitee 接口限制，直接搜索可能失效。请改用上方的【直接输入 owner/repo】，
            或点击【官方推荐技能】卡片一键安装。
          </p>
        </div>

        <p class="foot">
          安装优先读取仓库最新发行版里的 <code>prompt.md</code> / <code>manifest.json</code> 附件；
          仓库没有发行版时回退到源码根目录（master / main）。文件按技能包规范写入
          <code>%APPDATA%/WebToExeLhm/skills/</code>。
        </p>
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
.head h2 { margin: 0; font-size: 17px; font-weight: 650; letter-spacing: 0.3px; }
.sub { margin: 6px 0 0; font-size: 12px; color: var(--text-muted); }
.close {
  width: 28px; height: 28px; border-radius: 6px; cursor: pointer;
  border: 1px solid var(--border-color); background: transparent; color: var(--text-muted);
  font-size: 18px; line-height: 1;
}
.close:hover { color: var(--text-main); border-color: var(--accent); }
/* 搜索行：输入框 + 搜索按钮 */
.search { display: flex; gap: 10px; margin-top: 16px; }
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
/* 仓库列表：名称/全名/star + 描述 + 更新时间 + 安装按钮 */
.list { display: flex; flex-direction: column; gap: 8px; margin-top: 14px; }
.row {
  display: flex; align-items: center; gap: 12px; padding: 10px 12px;
  border: 1px solid var(--border-color); border-radius: 8px; background: var(--bg-base);
}
.row-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.row-top { display: flex; align-items: center; gap: 8px; min-width: 0; }
.name {
  font-size: 13px; font-weight: 650; color: var(--text-main);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.full { font-size: 11px; color: var(--text-muted); font-family: Consolas, monospace; }
.stars { margin-left: auto; flex-shrink: 0; font-size: 11px; color: #e8b34b; }
.desc {
  margin: 0; font-size: 12px; line-height: 1.5; color: var(--text-main);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.time { font-size: 10.5px; color: var(--text-muted); }
.btn.install { flex-shrink: 0; }
.err { margin: 14px 0 0; font-size: 12px; color: var(--error); }
.state { padding: 28px 0 12px; text-align: center; font-size: 12px; }
.state .muted { margin: 0; color: var(--text-muted); }
.state .small { margin-top: 6px; font-size: 11px; opacity: 0.8; }
.foot { margin: 16px 0 0; font-size: 11px; line-height: 1.6; color: var(--text-muted); }
.foot code { color: var(--accent); font-family: Consolas, monospace; }
</style>
