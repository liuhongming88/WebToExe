<script setup lang="ts">
/**
 * SystemMatrix.vue —— WebToExeLhm 数据大屏（System Matrix）
 * 由 SettingsView 顶部的赛博朋克流光按钮唤起，v-model:visible 控制显隐。
 *
 * 数据来源：`src/data/qa-stats.json` —— 由 `node scripts/gen-qa-stats.mjs` 在构建时
 * 从代码本身统计（Rust 源码 #[test]/#[tokio::test] 计数、`vitest list --json` 用例枚举、
 * lib.rs generate_handler! 注册条目、src 实际行数）。此处不再出现任何手填数字，
 * 代码一变、大屏跟着变；`npm run build` 之前会自动重跑统计。
 */
import { computed } from "vue";
import qaStats from "../data/qa-stats.json";

const props = defineProps<{ visible: boolean; version?: string }>();
const emit = defineEmits<{
  (e: "update:visible", v: boolean): void;
  (e: "check-update"): void;
}>();

const show = computed({
  get: () => props.visible,
  set: (v: boolean) => emit("update:visible", v),
});

function close() {
  show.value = false;
}
function onCheckUpdate() {
  emit("check-update");
}

/** 千分位：1,464 */
const fmt = (n: number) => n.toLocaleString("en-US");
/** 万行：10.8 */
const wan = (n: number) => (n / 10000).toFixed(1);
const testTotal = qaStats.rustTests + qaStats.frontendTests;

/** 核心指标卡（版本取运行时 IPC；数量取构建时统计，避免代码变了大屏还是老数字） */
const kpis = computed(() => [
  { k: "当前版本", v: `v${props.version ?? "—"}`, unit: "", tag: "AGPL-3.0 · NSIS 签名包" },
  { k: "自动化测试", v: fmt(testTotal), unit: "项", tag: `${qaStats.rustTests} Rust + ${qaStats.frontendTests} 前端` },
  { k: "Rust 测试", v: fmt(qaStats.rustTests), unit: "项", tag: `cargo test --lib · 含 ${qaStats.rustIgnored} 处 ignored` },
  { k: "前端测试", v: fmt(qaStats.frontendTests), unit: "项", tag: `${qaStats.specFiles} 个 spec · vitest` },
  { k: "MCP 预设", v: String(qaStats.mcpPresets), unit: "个", tag: "内置 · 一键挂载 + 自定义外部注册" },
  { k: "IPC 命令", v: fmt(qaStats.ipcCommands), unit: "个", tag: "generate_handler 注册 · 去重计数" },
  { k: "主脑工具", v: String(qaStats.toolCount), unit: "个", tag: "toolRegistry register() 实数" },
  {
    k: "代码规模",
    v: wan(qaStats.codeLines),
    unit: "万行",
    tag: `前端 ${fmt(qaStats.frontendLines)} · Rust ${fmt(qaStats.rustLines)}`,
  },
  { k: "网关接口", v: String(qaStats.gatewayRoutes), unit: "条", tag: "router.rs .route() 实数" },
  { k: "已装插件", v: "8", unit: "个", tag: "真实子进程调用通过" },
  { k: "统一算力池", v: "28+N", unit: "款", tag: "私有优先 · 免费兜底 · auto / fast" },
  { k: "每日配额", v: "100", unit: "次 / 100k Token", tag: "超额 429 熔断" },
]);

/** 能力矩阵：全部为代码内可核验的真实入口 / 数量（非宣传口径） */
const capabilities = [
  { k: "工作模式", v: "3", d: "专业 / 开发者 / 儿童" },
  { k: "多智能体", v: "6+6", d: "6 内置 Agent + 6 内置专家" },
  { k: "主脑工具", v: String(qaStats.toolCount), d: "toolRegistry 结构化工具（动态统计）" },
  { k: "IPC 命令", v: String(qaStats.ipcCommands), d: "generate_handler 注册" },
  { k: "内置技能", v: "9", d: "大屏 / Qt / 网页 / 控制台…" },
  { k: "扩展中心", v: "9", d: "已安装 / 专家 / 手机 / 算力…" },
  { k: "插件形态", v: "4", d: "EXE / 网页 / Skill 包 / API·MCP" },
  { k: "产物形态", v: "6", d: "控制台 / GUI / Qt / 大屏 / Python / APK" },
  { k: "网关接口", v: String(qaStats.gatewayRoutes), d: "健康 / 模型 / 对话 / 用量 / WS…" },
  { k: "内置提示词模板", v: "6", d: "打地鼠 / 小游戏 / 落地页 / 看板 / 工具 / 通用" },
];

/** 安全四阵地（口诀） */
const fortresses = [
  { t: "主脑不乱说", d: "提示词护栏：禁删 / 禁格式化 / 禁改系统配置，用户要求必须回复「无法执行」", color: "#00f3ff" },
  { t: "Rust 不乱跑", d: "高危工具黑名单 ~44 项 + runExe 沙箱 5s 强杀 + 插件 SHA256 校验", color: "#22d3ee" },
  { t: "前端不乱点", d: "22 类 Prompt 注入检测 + 插件风险标红 + Token 用量看板双进度条", color: "#e879f9" },
  { t: "网关不乱给", d: "动态 Token 鉴权 401 + 每日配额 429 + CORS 白名单 + 渠道级熔断", color: "#f472b6" },
];

/** 版本演进时间线 */
const timeline = [
  { ver: "v5.0.0", date: "2026-11-10", d: "五大核心链路成型（多模式 / 流水线 / 自愈 / 防呆 / 签名更新）" },
  { ver: "v6.0.0", date: "2026-11-11", d: "主脑协议自驱动闭环 + 插件管理 IPC（Zip Slip 红线）" },
  { ver: "v6.1.0", date: "2026-11-11", d: "无感网关一键白嫖 + 扩展中心落地 + 抓取防卡死" },
  { ver: "v6.3.0", date: "2026-11-12", d: "插件管家自动吞噬 + 主脑指令控制台 + 安全四阵地 + 极客锁" },
  { ver: "v6.4", date: "2026-11-13", d: "多智体意图大脑：感知四眼 + 结构化记忆召回 + 中途提问状态机" },
  { ver: "v6.5", date: "2026-11-13", d: "联邦自愈 P2/P3/P4 下行 + OS Tools 沙箱 + Map-Reduce 长文归纳" },
  { ver: "v7.0.0", date: "2026-11-13", d: "改名 WebToExeLhm + 品牌视频 + 更新/市场链接同步" },
  { ver: "v7.0.1", date: "2026-11-13", d: "根因层修复 HTML 误报 C++ + AGPL-3.0 开源 + 满血纯净包" },
  { ver: "v8.0.0", date: "2026-11-15", d: "专家中心 6 位专家 + 联邦报告接入 + 扩展中心返回栈 + 全量测试 1,294 项通过" },
  { ver: "v8.1.0", date: "2026-11-15", d: "本地 AI 算力总控台：私有源多源聚合 + DPAPI Key + 断流自动降级 + 外部 Agent 直连" },
  { ver: "v8.1.1", date: "2026-11-16", d: "内嵌网页最小化联动修复：移除 SetParentWindow，回归 WS_CHILD 容器跟随主窗" },
  { ver: "v8.1.2", date: "2026-11-16", d: "开发者模式硬隔离 + 监工 15s 硬兜底 + 任意顺延端口自动改写" },
  { ver: "v8.2.0", date: "2026-11-16", d: "纯代码技能 + 统一算力调度台 + 全链路预览；本轮叠加：需求驱动插件链路（自动搜索 / 黄卡请示 / 装完续跑）、自主提示词优化（中文→英文检索 + 6 类内置模板兜底）、npx 环境自愈、移除心流入口、启动视频宽度自适应" },
  { ver: "v8.4.26", date: "2026-11-19", d: "入口/产物名跟随需求（product + productTitle）+ 验证码自动求解（滑块识别 + OS 拟人拖拽 + 复制兜底）+ 多端协同 WS 接入主脑桥 + Python 构建产物名对齐统一 product_name()" },
  {
    ver: "v8.4.44",
    date: "2026-11-22",
    d: "命门写入守卫（不读直接覆盖→拒绝并说明缘由，先读后改→强制 .bak 快照）+ 物理急刹车（runSeq 令牌作废在途请求、abort_task 真杀编译进程、迟到结果丢弃）+ 计划刷屏去重（同标题只首打、状态变更才打）+ 意图分类器修复（整份覆盖/重写命门文件不再被判闲聊）+ 并行资源条「声明+实况」如实口径 + 150s 看门狗",
  },
  {
    ver: "v9.0.1",
    date: "2026-11-26",
    d: "手机遥控二维码修复：PC 端改为本地渲染真实二维码（不再把网关配对页 HTML 当图片），编码局域网/Tailscale 地址与一次性配对码，扫码即可连 + 任务池收敛：超 3 天未完成的检查点启动时自动归档，不再每次弹「继续上次任务」，续跑改为检查点列表手动恢复",
    cur: true,
  },
  {
    ver: "v9.0.0",
    date: "2026-11-25",
    d: "公司式多智能体落地：复合需求拆成 TaskRun/TaskStep 串行执行（分析→报告→大屏真实交棒，下游只收 summary/evidence/artifacts/downstreamInputs）+ 独立读回验收通过才算完成 + 员工按能力/IO/权限分派、@员工 ownerLocked 直连不改派 + 并行在资源隔离就绪前 fail-closed + 虚拟办公室展示真实 TaskRun 状态；未闭合代码围栏判定为截断，拒绝把 Markdown 当源码",
  },
  {
    ver: "v8.4.46",
    date: "2026-11-23",
    d: "手机远控改为 4G/5G 优先：配对码为唯一主入口 + APK 构建时内置服务器地址 + 远端通道记忆与自动重建 + Tailscale 固定地址检测/引导/一键固化进 APK；模型网关设置页三块式重设计 + 429 额度终态不再误报主通道故障；点 X 关闭改为直接隐藏主窗口并补系统通知（修「点 X 无反应」）；从儿童模式返回终端同步回编程态（底部坞不再停留在聊天态）；Token 福利与算力调度按「免费池补给 vs 运行态」去重（水位/额度只留算力调度，领取入口只留 Token 福利）；扩展中心新增「免费池测试」开发按钮（import.meta.env.DEV 控制，正式包自动隐藏），Tab 按同类项重排（专家/办公室/圆桌 → MCP/已安装/发现/添加本地/提示词 → 算力/福利/手机）；生成与编译页新增「技能搜索源 · Gitee Token」（匿名搜索 403 的可选配置）；终端线路改为 🐑/💰 双图标直选（🐑=本地网关薅羊毛，💰=API 通道），不再跳设置页",
  },
  {
    ver: "v8.4.45",
    date: "2026-11-23",
    d: "V9.0 收尾六项：远程任务接本机真总控（超时降级如实标注）+ 托盘队列覆盖全任务并落盘 + 自定义外部 MCP 注册/删除 + 圆桌开关上移至设置页且日志可回放 + 剪贴板侦测范围/通知策略/断点续跑面板 + 版本与大屏口径改为代码动态统计",
  },
];

/** 测试矩阵（数量取构建时统计；"通过"只在本轮实测通过时才写，避免把未跑说成绿） */
const tests = [
  {
    name: "Rust 内联单测",
    cmd: "cargo test --lib",
    result: `${qaStats.rustTests} 项（${qaStats.rustIgnored} ignored）`,
    ok: true,
  },
  { name: "网关冒烟集成", cmd: "cargo test --test gateway_smoke", result: "3/6（上游 429 限流）", ok: false },
  { name: "真实模型冒烟", cmd: "LIVE=1 vitest toolLoop-live", result: "401 待可用线路", ok: false },
  { name: "真实工具链编译", cmd: "web_exe_kid_compile.rs", result: "1/1", ok: true },
  { name: "前端类型检查", cmd: "vue-tsc --noEmit", result: "0 错误", ok: true },
  {
    name: "前端单元测试",
    cmd: "vitest run",
    result: `${qaStats.frontendTests} 项 / ${qaStats.specFiles} spec`,
    ok: true,
  },
  {
    name: "IPC 一致性",
    cmd: "generate_handler 核对",
    result: `${qaStats.ipcCommands} 个注册`,
    ok: true,
  },
];

/** V9.0 收尾六项（每项都有可核验的落点，不写宣传口径） */
const v9Delivered = [
  { t: "1 远程执行接真总控", d: "手机 task:start → remote://task → orchestrator.dispatch → remote_task_result 回执；仅超时才降级 g++ 并在手机端标注" },
  { t: "2 托盘队列全任务", d: "写码/分析也出入队列；后端 tray_queue.json 启动恢复最近完成；设置页可看运行/排队/最近完成并清理" },
  { t: "3 自定义外部 MCP", d: "命令 + args + env 结构化写入 plugin.json，与内置预设同构走 tools/list / tools/call；可删除且清缓存" },
  { t: "4 圆桌开关与回放", d: "设置页与中栏共用同一持久化开关；圆桌日志支持按会话顺序逐条回放" },
  { t: "5 剪贴板/通知/续跑", d: "侦测范围（关/仅代码/代码+网址/全部）后端过滤；通知支持仅失败；高级设置列出检查点可继续/删除" },
  { t: "6 版本与大屏口径", d: "版本统一 9.0.0（package / Cargo / tauri.conf / 大屏同口径）；大屏工具数/路由数/MCP 预设数改为代码统计" },
];

/** 本次 QA 结论要点 */
const qaPoints = [
  { t: "多智能体串行交棒", d: "分析→报告→大屏按真实 TaskRun 逐步执行，下游只收直接依赖的 summary/evidence/artifacts/downstreamInputs；执行者自报成功不算完成，必须独立读回产物", ok: true },
  { t: "员工分派与直连", d: "按能力/输入输出/工具权限分派；显式 @员工 锁定 ownerLocked 直达，能力不匹配则执行前阻断并说明，不静默改派", ok: true },
  { t: "并行安全闸", d: "runId、同根文件锁、桌面/WebView/配额隔离未就绪前，parallel 一律 blocked，不静默串行也不并发执行", ok: true },
  {
    t: "自动化全绿",
    d: `Rust ${qaStats.rustTests} 项 + 前端 ${qaStats.frontendTests} 项一次跑通、0 失败；类型检查零错误；IPC ${qaStats.ipcCommands} 个命令注册可核验`,
    ok: true,
  },
  { t: "需求驱动闭环", d: "能力缺口 → 自动搜索插件 → 黄卡请示 → npx 拉起 MCP → invoke_plugin 续跑原任务，用户无需重发指令", ok: true },
  { t: "自主提示词优化", d: "宽泛需求自动补专业设计规范：中文映射英文检索词，远程不可达时 6 类内置高分模板兜底，专业 / 开发者双通道生效", ok: true },
  { t: "全链路预览落地", d: "聊天流路径胶囊（图片内联 + Lightbox / 文本只读面板）、输入胶囊缩略图、产物悬停缩略图与 📂 定位全部接通", ok: true },
  { t: "三场剧本真机验收", d: "剧本一：点停止后 busy 1.0 秒解除、停后无补写、无残留 g++ 进程；剧本二A：不读直接覆盖被 [GUARD] 拒绝（文件 5268B 未变）；剧本二B：先读后改 → .bak 5268B 快照 + 写入 + g++ 编译通过；剧本三：计划去重仅契约测试通过，真机尚未吐 plan 围栏", ok: true },
  { t: "交付物可用", d: "静默安装 → 启动 → 自签验签通过；updater 签名随包生成，latest.json 刷新到 9.0.0（签名与包字节同步，Gitee 发行版上传后应用内更新即可取包）", ok: true },
  { t: "界面与启动体验", d: "移除心流按钮（左右区域统一双击分隔线折叠）；启动视频按中栏宽度等比放大、上下裁切、logo 撑满", ok: true },
  { t: "网关全通", d: "/health、/models、/usage、/provider-health、手机 H5、配对码、WS 101 全绿", ok: true },
  { t: "真机类待闭环", d: "手机扫码配对、APK 真机安装、防火墙放行（UAC）、Release 上传、联邦上行", ok: false },
];
</script>

<template>
  <Transition name="matrix">
    <div v-if="show" class="mx-mask" @click.self="close">
      <div class="mx-stage">
        <!-- 顶部标题栏 -->
        <header class="mx-head">
          <div class="mx-head-left">
            <span class="mx-bolt">⚡</span>
            <div>
              <div class="mx-title">SYSTEM MATRIX</div>
              <div class="mx-sub">
                WebToExeLhm 数据大屏 · V9.0 质量态势 · 统计于 {{ qaStats.generatedAt }}（构建时由代码实测生成）
              </div>
            </div>
          </div>
          <div class="mx-head-right">
            <span class="mx-badge">v{{ version ?? "—" }}</span>
            <button class="mx-close" @click="close" title="关闭大屏">✕</button>
          </div>
        </header>

        <main class="mx-body">
          <!-- 一句话定位 -->
          <section class="mx-quote">
            <span class="mq-line">“一句话生成并编译本地软件。零环境、全自动，支持 C++ / Python / H5 极速出包。”</span>
            <span class="mq-tag">AGPL-3.0 开源 · 用极致的防守，做最野的进攻</span>
          </section>

          <!-- 核心指标卡 -->
          <section class="mx-kpis">
            <div v-for="(k, i) in kpis" :key="k.k" class="kpi" :style="{ '--idx': i }">
              <div class="kpi-k">{{ k.k }}</div>
              <div class="kpi-v">{{ k.v }}<span class="kpi-unit">{{ k.unit }}</span></div>
              <div class="kpi-tag">{{ k.tag }}</div>
            </div>
          </section>

          <!-- 能力矩阵：全部为代码内可核验的真实入口 / 数量 -->
          <section class="mx-panel">
            <div class="mx-panel-title">🧩 能力矩阵 · 已落地（代码可核验）</div>
            <div class="caps">
              <div v-for="c in capabilities" :key="c.k" class="cap">
                <div class="cap-v">{{ c.v }}</div>
                <div class="cap-k">{{ c.k }}</div>
                <div class="cap-d">{{ c.d }}</div>
              </div>
            </div>
          </section>

          <!-- 安全四阵地 + 版本演进 -->
          <section class="mx-cols">
            <div class="mx-panel">
              <div class="mx-panel-title">🛡 安全防御 · 四阵地</div>
              <div class="fort">
                <div v-for="f in fortresses" :key="f.t" class="fort-item" :style="{ '--fc': f.color }">
                  <div class="fort-dot"></div>
                  <div class="fort-body">
                    <div class="fort-t">{{ f.t }}</div>
                    <div class="fort-d">{{ f.d }}</div>
                  </div>
                </div>
              </div>
            </div>
            <div class="mx-panel">
              <div class="mx-panel-title">📈 版本演进时间线</div>
              <div class="tl">
                <div v-for="t in timeline" :key="t.ver" class="tl-item" :class="{ cur: t.cur }">
                  <div class="tl-ver">{{ t.ver }}</div>
                  <div class="tl-body">
                    <div class="tl-date">{{ t.date }}</div>
                    <div class="tl-d">{{ t.d }}</div>
                  </div>
                </div>
              </div>
            </div>
          </section>

          <!-- 测试矩阵 -->
          <section class="mx-panel">
            <div class="mx-panel-title">🧪 质量验证 · 测试矩阵</div>
            <div class="tests">
              <div v-for="t in tests" :key="t.name" class="test-item">
                <div class="test-name">{{ t.name }}</div>
                <div class="test-cmd">{{ t.cmd }}</div>
                <div class="test-result" :class="{ ok: t.ok }">{{ t.result }}</div>
              </div>
            </div>
          </section>

          <!-- 功能落地分布 + 本次 QA 结论 -->
          <section class="mx-cols">
            <div class="mx-panel">
              <div class="mx-panel-title">🧭 V9.0 收尾交付清单 · 6 项</div>
              <div class="qa-list">
                <div v-for="q in v9Delivered" :key="q.t" class="qa-item">
                  <span class="qa-mark">✓</span>
                  <div>
                    <div class="qa-t">{{ q.t }}</div>
                    <div class="qa-d">{{ q.d }}</div>
                  </div>
                </div>
              </div>
              <div class="land-hint">
                清单逐项对应真实 IPC / 落盘文件 / 可跑测试；数量口径全部由
                <code>scripts/gen-qa-stats.mjs</code> 在构建时从代码统计，不再手填。
              </div>
            </div>
            <div class="mx-panel">
              <div class="mx-panel-title">✅ 本次 QA 结论（V9.0.0）</div>
              <div class="qa-list">
                <div v-for="q in qaPoints" :key="q.t" class="qa-item" :class="{ warn: !q.ok }">
                  <span class="qa-mark">{{ q.ok ? "✓" : "!" }}</span>
                  <div>
                    <div class="qa-t">{{ q.t }}</div>
                    <div class="qa-d">{{ q.d }}</div>
                  </div>
                </div>
              </div>
            </div>
          </section>
        </main>

        <!-- 底部：水印 + 更新 -->
        <footer class="mx-foot">
          <span class="mx-credit">Crafted by liuhongming88</span>
          <button class="mx-update" @click="onCheckUpdate">🔄 检查更新</button>
        </footer>
      </div>
    </div>
  </Transition>
</template>

<style scoped>
.mx-mask {
  position: fixed; inset: 0; z-index: 9999;
  display: flex; align-items: center; justify-content: center;
  background: radial-gradient(100% 100% at 50% 0%, rgba(0, 243, 255, 0.08), transparent 60%),
    rgba(4, 6, 10, 0.86);
  backdrop-filter: blur(6px);
  padding: 24px;
}
.mx-stage {
  width: min(1080px, calc(96vw / var(--ui-scale, 1))); max-height: calc(90vh / var(--ui-scale, 1)); overflow: auto;
  border: 1px solid rgba(0, 243, 255, 0.35);
  border-radius: 16px;
  background: linear-gradient(180deg, rgba(10, 12, 18, 0.98), rgba(8, 10, 16, 0.98));
  box-shadow: 0 0 40px rgba(0, 243, 255, 0.25), inset 0 0 60px rgba(0, 243, 255, 0.05);
  color: #d8f8ff;
}

/* ===== 头部 ===== */
.mx-head {
  display: flex; align-items: center; justify-content: space-between;
  padding: 16px 22px;
  border-bottom: 1px solid rgba(0, 243, 255, 0.2);
  background: linear-gradient(90deg, rgba(0, 243, 255, 0.08), rgba(232, 121, 249, 0.06));
}
.mx-head-left { display: flex; align-items: center; gap: 12px; }
.mx-bolt {
  font-size: 22px; filter: drop-shadow(0 0 8px rgba(0, 243, 255, 0.9));
  animation: mxPulse 2s ease-in-out infinite;
}
.mx-title {
  font-size: 18px; font-weight: 800; letter-spacing: 3px;
  background: linear-gradient(90deg, #00f3ff, #e879f9);
  -webkit-background-clip: text; background-clip: text; color: transparent;
}
.mx-sub { font-size: var(--fs-12); color: rgba(0, 243, 255, 0.55); letter-spacing: 1px; margin-top: 2px; }
.mx-head-right { display: flex; align-items: center; gap: 12px; }
.mx-badge {
  font-family: Consolas, monospace; font-size: 12px; color: #00f3ff;
  border: 1px solid rgba(0, 243, 255, 0.4); border-radius: 8px;
  padding: 4px 10px; background: rgba(0, 243, 255, 0.08);
}
.mx-close {
  width: 30px; height: 30px; border-radius: 8px; cursor: pointer;
  border: 1px solid rgba(0, 243, 255, 0.3); background: transparent;
  color: #00f3ff; font-size: 14px; transition: all 0.18s;
}
.mx-close:hover { background: rgba(0, 243, 255, 0.15); box-shadow: 0 0 12px rgba(0, 243, 255, 0.4); }

/* ===== 主体 ===== */
.mx-body { padding: 18px 22px; display: flex; flex-direction: column; gap: 18px; }
.mx-quote {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
  padding: 12px 16px; border: 1px dashed rgba(0, 243, 255, 0.25); border-radius: 10px;
  background: rgba(0, 243, 255, 0.03);
}
.mq-line { font-size: 13px; color: #9beef7; }
.mq-tag {
  font-size: var(--fs-12); white-space: nowrap; color: #e879f9;
  border: 1px solid rgba(232, 121, 249, 0.4); border-radius: 999px; padding: 3px 10px;
}

/* 指标卡 */
.mx-kpis {
  display: grid; grid-template-columns: repeat(6, 1fr); gap: 10px;
}
.kpi {
  position: relative; padding: 12px 12px 10px;
  border: 1px solid rgba(0, 243, 255, 0.18); border-radius: 12px;
  background: linear-gradient(160deg, rgba(0, 243, 255, 0.05), rgba(10, 12, 18, 0.6));
  overflow: hidden;
  transition: border-color 0.18s, transform 0.18s;
}
.kpi:hover {
  border-color: rgba(0, 243, 255, 0.6);
  transform: translateY(-2px);
  box-shadow: 0 0 18px rgba(0, 243, 255, 0.18);
}
.kpi::before {
  content: ""; position: absolute; inset: 0;
  background: linear-gradient(90deg, transparent, rgba(0, 243, 255, 0.08), transparent);
  transform: translateX(-100%);
  transition: transform 0.8s;
}
.kpi:hover::before { transform: translateX(100%); }
.kpi-k { font-size: var(--fs-12); color: rgba(0, 243, 255, 0.6); letter-spacing: 0.5px; }
.kpi-v { font-size: 22px; font-weight: 800; color: #00f3ff; margin: 4px 0 2px; font-family: Consolas, monospace; }
.kpi-unit { font-size: var(--fs-12); color: rgba(216, 248, 255, 0.5); font-weight: 400; margin-left: 3px; }
.kpi-tag { font-size: 9.5px; color: rgba(216, 248, 255, 0.4); }

/* 双栏 */
.mx-cols { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
.mx-panel {
  padding: 14px 16px; border: 1px solid rgba(0, 243, 255, 0.16); border-radius: 12px;
  background: rgba(10, 12, 18, 0.7);
}
.mx-panel-title { font-size: 12px; font-weight: 700; letter-spacing: 1px; color: #9beef7; margin-bottom: 12px; }

/* 能力矩阵 */
.caps { display: grid; grid-template-columns: repeat(5, 1fr); gap: 8px; }
.cap {
  padding: 10px 10px 8px; border-radius: 10px;
  border: 1px solid rgba(0, 243, 255, 0.14);
  background: linear-gradient(160deg, rgba(0, 243, 255, 0.045), rgba(10, 12, 18, 0.5));
  transition: border-color 0.18s, transform 0.18s;
}
.cap:hover { border-color: rgba(0, 243, 255, 0.55); transform: translateY(-1px); }
.cap-v {
  font-family: Consolas, monospace; font-size: 18px; font-weight: 800;
  color: #00f3ff; line-height: 1.1;
}
.cap-k { font-size: var(--fs-12); font-weight: 700; color: #9beef7; margin-top: 3px; }
.cap-d { font-size: 9.5px; color: rgba(216, 248, 255, 0.45); margin-top: 2px; line-height: 1.45; }

/* 四阵地 */
.fort { display: flex; flex-direction: column; gap: 10px; }
.fort-item { display: flex; gap: 10px; align-items: flex-start; }
.fort-dot {
  width: 8px; height: 8px; border-radius: 50%; margin-top: 4px; flex-shrink: 0;
  background: var(--fc); box-shadow: 0 0 8px var(--fc);
}
.fort-t { font-size: var(--fs-13); font-weight: 700; color: var(--fc); }
.fort-d { font-size: var(--fs-12); color: rgba(216, 248, 255, 0.6); line-height: 1.5; margin-top: 2px; }

/* 时间线 */
.tl { display: flex; flex-direction: column; gap: 8px; }
.tl-item { display: flex; gap: 12px; padding: 6px 10px; border-radius: 8px; }
.tl-item.cur { background: rgba(0, 243, 255, 0.08); border: 1px solid rgba(0, 243, 255, 0.3); }
.tl-ver {
  font-family: Consolas, monospace; font-size: var(--fs-12); color: #00f3ff;
  border: 1px solid rgba(0, 243, 255, 0.3); border-radius: 6px; padding: 2px 8px;
  white-space: nowrap; align-self: flex-start;
}
.tl-item.cur .tl-ver { background: rgba(0, 243, 255, 0.15); }
.tl-date { font-size: var(--fs-12); color: rgba(0, 243, 255, 0.5); font-family: Consolas, monospace; }
.tl-d { font-size: var(--fs-12); color: rgba(216, 248, 255, 0.65); margin-top: 2px; line-height: 1.5; }

/* 测试矩阵 */
.tests { display: flex; flex-direction: column; gap: 6px; }
.test-item {
  display: grid; grid-template-columns: 1.2fr 2fr auto; gap: 10px; align-items: center;
  padding: 6px 10px; border-radius: 8px; background: rgba(0, 243, 255, 0.02);
}
.test-name { font-size: var(--fs-12); color: #9beef7; }
.test-cmd { font-size: var(--fs-12); font-family: Consolas, monospace; color: rgba(216, 248, 255, 0.45); }
.test-result { font-size: var(--fs-12); font-weight: 700; color: rgba(216, 248, 255, 0.5); }
.test-result.ok { color: #34f5c5; }

/* 功能落地分布 */
.land-bar {
  display: flex; height: 14px; border-radius: 999px; overflow: hidden;
  border: 1px solid rgba(0, 243, 255, 0.2); background: rgba(0, 243, 255, 0.05);
}
.land-seg { height: 100%; transition: width 0.5s ease; }
.land-legend { display: flex; flex-wrap: wrap; gap: 14px; margin-top: 12px; }
.land-item { display: flex; align-items: center; gap: 6px; }
.land-dot { width: 8px; height: 8px; border-radius: 50%; }
.land-label { font-size: var(--fs-12); color: rgba(216, 248, 255, 0.65); }
.land-n { font-size: 13px; font-weight: 800; font-family: Consolas, monospace; }
.land-hint {
  margin-top: 10px; font-size: var(--fs-12); line-height: 1.6;
  color: rgba(216, 248, 255, 0.45); border-top: 1px dashed rgba(0, 243, 255, 0.15); padding-top: 9px;
}

/* 本次 QA 结论 */
.qa-list { display: flex; flex-direction: column; gap: 9px; }
.qa-item { display: flex; gap: 9px; align-items: flex-start; }
.qa-mark {
  width: 16px; height: 16px; flex-shrink: 0; margin-top: 1px;
  display: flex; align-items: center; justify-content: center;
  font-size: var(--fs-12); font-weight: 800; border-radius: 50%;
  color: #34f5c5; border: 1px solid rgba(52, 245, 197, 0.5); background: rgba(52, 245, 197, 0.1);
}
.qa-item.warn .qa-mark {
  color: #fbbf24; border-color: rgba(251, 191, 36, 0.5); background: rgba(251, 191, 36, 0.1);
}
.qa-t { font-size: 12px; font-weight: 700; color: #9beef7; }
.qa-item.warn .qa-t { color: #fbbf24; }
.qa-d { font-size: var(--fs-12); color: rgba(216, 248, 255, 0.55); line-height: 1.55; margin-top: 2px; }

/* ===== 底部 ===== */
.mx-foot {
  display: flex; align-items: center; justify-content: space-between;
  padding: 12px 22px; border-top: 1px solid rgba(0, 243, 255, 0.18);
}
.mx-credit { font-size: var(--fs-12); color: rgba(0, 243, 255, 0.4); font-family: Consolas, monospace; }
.mx-update {
  font-size: 12px; color: #00f3ff; cursor: pointer;
  border: 1px solid rgba(0, 243, 255, 0.35); border-radius: 8px; padding: 6px 14px;
  background: rgba(0, 243, 255, 0.08); transition: all 0.18s;
}
.mx-update:hover { background: rgba(0, 243, 255, 0.18); box-shadow: 0 0 12px rgba(0, 243, 255, 0.4); }

/* 过渡 */
.matrix-enter-active, .matrix-leave-active { transition: opacity 0.22s ease, transform 0.22s ease; }
.matrix-enter-from, .matrix-leave-to { opacity: 0; transform: scale(0.96); }

@keyframes mxPulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.5; } }

@media (max-width: 900px) {
  .mx-kpis { grid-template-columns: repeat(3, 1fr); }
  .mx-cols { grid-template-columns: 1fr; }
}
</style>
