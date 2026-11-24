<script setup lang="ts">
import { onMounted, ref } from "vue";
import { api } from "../../api/invoke";
import { useEvalRunnerStore } from "../../stores/evalRunner";
import { useLogStore } from "../../stores/log";
import { useRequirementStore } from "../../stores/requirement";
import { useSkillsStore } from "../../stores/skills";
import { EVAL_TASKS } from "../../utils/evalTaskset";
import { makeDevRunTask } from "../../utils/evalRunTask";

const skills = useSkillsStore();
const requirement = useRequirementStore();
const log = useLogStore();

/**
 * 「自动识别技术栈」开关：开 = auto（发送前按需求自动切技能），
 * 关 = manual（保留当前技能，完全手动选择，极客用）。
 */
function toggleAutoRoute(ev: Event) {
  const on = (ev.target as HTMLInputElement).checked;
  if (on) skills.selectAuto();
  else skills.selectManual();
}

/** 「强制降级」总开关：关（默认）= 缺库先引导部署环境；开 = 允许 Prompt 注入占位降级约束 */
function toggleForceDegrade(ev: Event) {
  requirement.setForceDegrade((ev.target as HTMLInputElement).checked);
}

// ---------- ccache 编译缓存（默认关，agent 确定性策略自动分派）----------
/** C++ 编译缓存开关：默认关（全量编译可回滚）。开启后大项目多次构建由 agent 确定性策略自动走 ccache 命中加速。 */
const ccache = ref<{ enabled: boolean; lastSelftest: string | null; lastSelftestAt: string | null }>({
  enabled: false,
  lastSelftest: null,
  lastSelftestAt: null,
});
async function loadCcachePref() {
  ccache.value = await api.ccacheGetPref().catch(() => ccache.value);
}
/** 切开关：只写 enabled，保留 lastSelftest/lastSelftestAt（策略函数据此决定命中/降级/再自检） */
async function toggleCcache(ev: Event) {
  const on = (ev.target as HTMLInputElement).checked;
  const next = { ...ccache.value, enabled: on };
  try {
    await api.ccacheSetPref(next);
    ccache.value = next;
  } catch (e) {
    log.push("SYS", `保存 ccache 开关失败：${String(e)}`, "err");
  }
}

// ---------- 交付评测（A/B 考卷，真实调开发者模式生成链路）----------
// `evalRunner` 自 V8.3 起只有单测在调、生产无入口；这里补上唯一的产品入口。
// 只评「生成侧」：不跑编译/运行，编译类维度记 skipped（不伪造证据）。
const evalRunner = useEvalRunnerStore();
const evalMsg = ref("");
const evalLines = ref<string[]>([]);
const evalRunning = ref(false);

async function runEval(mode: "sample" | "full") {
  if (evalRunning.value) return;
  const tasks = mode === "sample" ? EVAL_TASKS.slice(0, 1) : EVAL_TASKS;
  const calls = tasks.length * 2;
  const okConfirm = window.confirm(
    `即将串行调用「开发者模式生成」${calls} 次（${tasks.length} 条任务 × baseline/evolved 两个变体）。\n\n` +
      `· 会消耗模型额度，耗时约 ${mode === "sample" ? "1–2" : "5–10"} 分钟；\n` +
      `· 本轮只评生成侧，不跑编译与运行（编译类维度记 skipped）；\n` +
      `· 结果只告警、不自动回滚任何开关。\n\n继续？`,
  );
  if (!okConfirm) return;
  evalRunning.value = true;
  evalLines.value = [];
  evalMsg.value = "运行中…";
  try {
    const r = await evalRunner.runSuite({
      tasks,
      runTask: makeDevRunTask(),
      onProgress: (line) => {
        evalLines.value = [...evalLines.value.slice(-30), line];
      },
    });
    const cmp = r.compare;
    evalMsg.value = r.ran
      ? `已跑 ${r.ran} 条（跳过 ${r.skipped}）。` +
        (cmp
          ? `baseline ${cmp.baseline ?? "无可评证据"} / evolved ${cmp.evolved ?? "无可评证据"}` +
            `（${cmp.verdict}${cmp.delta === null ? "" : `，Δ${cmp.delta}`}）`
          : "两侧样本未齐，暂不可比（需要 baseline 与 evolved 各跑过同一任务）。")
      : "本轮没有跑出记录（模型不可用或无代码产出）。";
  } catch (e) {
    evalMsg.value = `评测失败：${e instanceof Error ? e.message : String(e)}`;
  } finally {
    evalRunning.value = false;
  }
}

const skillMsg = ref("");
const skillBusy = ref("");

// ---------- 技能搜索源：Gitee Token（匿名搜索已 403，可选；不影响 GitHub/SkillsMP） ----------
const giteeToken = ref("");
const giteeBusy = ref(false);
const giteeMsg = ref("");

async function loadSearchSources() {
  try {
    giteeToken.value = (await api.getSearchSources())?.giteeToken ?? "";
  } catch (e) {
    giteeMsg.value = `读取搜索源配置失败：${String(e)}`;
  }
}

async function saveGiteeToken() {
  giteeBusy.value = true;
  giteeMsg.value = "";
  try {
    const t = giteeToken.value.trim();
    await api.setGiteeSearchToken(t);
    giteeMsg.value = t
      ? "已保存：下次「发现技能」搜索会自动带上 Gitee Token"
      : "已清除：Gitee 源将跳过，仅搜 GitHub + SkillsMP";
  } catch (e) {
    giteeMsg.value = `保存失败：${String(e)}`;
  } finally {
    giteeBusy.value = false;
  }
}

async function uninstallSkill(name: string) {
  if (skillBusy.value) return;  skillBusy.value = name;
  skillMsg.value = "";
  const err = await skills.uninstall(name);
  skillMsg.value = err ? `卸载失败：${err}` : `已卸载技能：${name}`;
  skillBusy.value = "";
}

onMounted(() => {
  void skills.ensure();
  void loadCcachePref();
  void loadSearchSources();
});
</script>

<template>
  <div class="settings-panel-group">
    <details class="panel">
      <summary class="panel-head">
        <span class="caret">▸</span>
        技术栈自动识别
      </summary>
      <p class="note">
        开启后，平台会在发送需求前先读懂你的大白话，自动挑选最合适的引擎：
        出现「好看 / 漂亮 / 炫酷 / 3D / 大屏 / 动画 / 小游戏 / 网页 / App / 渐变 / 霓虹」→ 自动切到 H5 套壳引擎；
        出现「C++ / cpp / 原生 / 控制台 / 黑框 / 算法 / 底层 / Win32」→ 自动切到 C++ 编译器；
        两类词同时出现时（例如「用 C++ 写个 3D 射击游戏」）按视觉优先降维成 H5，保证界面好看、编译能过。
        极客如需完全手动指定技能，关掉本开关即可。
      </p>
      <label class="boot-switch">
        <input type="checkbox" :checked="skills.isAuto" @change="toggleAutoRoute" />
        <span>{{ skills.isAuto ? "已开启（按需求自动匹配技术栈）" : "已关闭（只用手动选择的技能）" }}</span>
      </label>
    </details>

    <details class="panel">
      <summary class="panel-head">
        <span class="caret">▸</span>
        依赖环境策略
      </summary>
      <p class="note">
        默认策略：需求命中 OpenCV / FFmpeg / Whisper 等重型依赖且本地 <code>toolchains/</code> 未部署时，
        平台会<strong>暂停发送</strong>并弹出部署卡片，由你选择「一键部署（用真实完整代码编译）」或「强制降级（生成占位演示版）」。
        只有你拒绝部署、或手动打开下面的开关时，提示词里才会出现降级约束。
      </p>
      <label class="boot-switch">
        <input type="checkbox" :checked="requirement.forceDegrade" @change="toggleForceDegrade" />
        <span>强制降级（不推荐：跳过部署询问，直接生成占位演示版）</span>
      </label>
    </details>

    <details class="panel">
      <summary class="panel-head">
        <span class="caret">▸</span>
        C++ 编译缓存（ccache）
      </summary>
      <p class="note">
        大项目<strong>多次构建</strong>时，ccache 可把「改 1 行 → 重编全部」降成「只重编改动文件」，构建提速明显。
        平台<strong>内置</strong> ccache 能力：开关打开后由 <em>agent 按确定性策略自动分派</em>——
        项目大（编译单元多）走 ccache，小项目仍走全量编译；非 ASCII 目录会在构建日志里提醒改用英文目录。<strong>你无需写任何提示词。</strong>
        默认关闭（保持全量编译，行为零变化、可随时回滚）；首次构建会写缓存，加速发生在第二次及以后。
      </p>
      <label class="boot-switch">
        <input type="checkbox" :checked="ccache.enabled" @change="toggleCcache" />
        <span>{{ ccache.enabled ? "已开启（agent 自动分派 ccache）" : "已关闭（全量编译）" }}</span>
      </label>
      <p v-if="ccache.lastSelftest" class="note" style="margin-top:8px">
        自检状态：
        <template v-if="ccache.lastSelftest === 'hit'">命中缓存 ✅</template>
        <template v-else-if="ccache.lastSelftest === 'miss'">未命中（建议英文目录项目）⚠️</template>
        <template v-else>未自检</template>
        <template v-if="ccache.lastSelftestAt">（{{ ccache.lastSelftestAt }}）</template>
      </p>
    </details>

    <details class="panel">
      <summary class="panel-head">
        <span class="caret">▸</span>
        交付评测（A/B 考卷）
      </summary>
      <div class="mem-block">
        <div class="mem-head">
          <strong>🧪 固定考卷 {{ EVAL_TASKS.length }} 条</strong>
          <button class="btn mini" :disabled="evalRunning" @click="runEval('sample')">
            {{ evalRunning ? "运行中…" : "跑 1 条抽样" }}
          </button>
          <button class="btn mini primary" :disabled="evalRunning" @click="runEval('full')">跑全卷</button>
        </div>
        <p class="note">
          同一条任务跑两遍：baseline（不带 persona/阶段）与 evolved（带「软件顶级架构大师」persona），
          用确定性 scorer 打分，再按同一考卷指纹做 A/B 比对（<strong>只告警、不自动回滚</strong>）。
          本轮只评生成侧，<strong>不跑编译与运行</strong>，编译类维度记为 skipped（不伪造通过）。
        </p>
        <p v-if="evalMsg" class="note intent-summary">{{ evalMsg }}</p>
        <p class="note">
          当前考卷已覆盖：baseline {{ evalRunner.covered.baseline }} / evolved
          {{ evalRunner.covered.evolved }} 条 · 指纹 {{ evalRunner.hash }}
        </p>
        <ul v-if="evalLines.length" class="intent-misses">
          <li v-for="(l, i) in evalLines" :key="i">{{ l }}</li>
        </ul>
      </div>
    </details>

    <details class="panel">
      <summary class="panel-head">
        <span class="caret">▸</span>
        技能库
      </summary>
      <p class="note">
        技能约束会拼接到系统 Prompt 最前方。可在中栏控制坞「更多 → 🧩 发现技能」搜索并安装技能包，
        也可直接导入 zip（manifest.json + prompt.md）。
      </p>
      <div class="skill-list">
        <div v-for="s in skills.list" :key="s.name" class="skill-row">
          <span class="sr-icon">{{ s.packaged ? "📦" : "📄" }}</span>
          <span class="sr-main">
            <span class="sr-name">
              {{ s.title }}
              <span class="sr-tag" :class="{ py: s.language === 'python' }">
                {{ s.language === "python" ? "Python" : "C++" }}
              </span>
              <span v-if="s.version" class="sr-ver">v{{ s.version }}</span>
              <span v-if="s.name === skills.current" class="sr-current">当前挂载</span>
            </span>
            <span v-if="s.description" class="sr-desc">{{ s.description }}</span>
          </span>
          <button
            v-if="!['cpp_console', 'cpp_gui', 'cpp_qt', 'python', 'mobile_web'].includes(s.name)"
            class="btn danger"
            :disabled="skillBusy === s.name"
            :title="`卸载技能 ${s.name}（删除 ${s.packaged ? 'skills/' + s.name + '/' : 'skills/' + s.name + '.md'}）`"
            @click="uninstallSkill(s.name)"
          >
            {{ skillBusy === s.name ? "卸载中…" : "卸载" }}
          </button>
          <span v-else class="sr-builtin" title="内置技能不可卸载">内置</span>
        </div>
      </div>
      <span v-if="skillMsg" class="msg">{{ skillMsg }}</span>
    </details>

    <details class="panel">
      <summary class="panel-head">
        <span class="caret">▸</span>
        技能搜索源 · Gitee Token
      </summary>
      <p class="note">
        Gitee 匿名搜索接口现已要求 <code>access_token</code>（未配置时返回 403）。
        不填也能搜：「发现技能」会自动只走 GitHub + SkillsMP。
        Token 仅存本机 <code>%APPDATA%\WebToExeLhm\search_sources.json</code>，不会上传。
      </p>
      <div class="pf-row">
        <input
          v-model="giteeToken"
          class="pf-input"
          type="password"
          placeholder="Gitee 私人令牌（留空 = 不搜 Gitee）"
          spellcheck="false"
          autocomplete="off"
          @keyup.enter="saveGiteeToken"
        />
        <button class="btn" :disabled="giteeBusy" @click="saveGiteeToken">
          {{ giteeBusy ? "保存中…" : "保存" }}
        </button>
      </div>
      <span v-if="giteeMsg" class="msg">{{ giteeMsg }}</span>
    </details>
  </div>
</template>
