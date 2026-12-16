<!-- 用户级主动执行（对照 OpenClaw cron/hooks/webhook）：定时任务 + webhook 本地触发 + 主动推送。
     显式授权门：全局开关开启前必须过 security.request 确认（计划任务/服务持久化是安全红线）。 -->
<script setup lang="ts">
import { onMounted, ref } from "vue";
import { useScheduleStore } from "../../stores/schedule";
import { parseToolArgs } from "../../stores/schedule";
import type { ScheduleTask } from "../../api/modules/schedule";
import { errMsg } from "../../api/invoke";
import { useToastStore } from "../../stores/toast";

const schedule = useScheduleStore();
const toast = useToastStore();

/** 编辑态：null = 未编辑 */
const editing = ref<ScheduleTask | null>(null);
/** 表单草稿 */
const draft = ref({
  name: "",
  schedule: "every:30m",
  prompt: "",
  target: "",
  enabled: true,
  runType: "prompt",
  toolName: "",
  toolInput: "",
});
/** 保存错误 */
const err = ref("");

function newTask() {
  err.value = "";
  editing.value = {
    id: "",
    name: "",
    schedule: "every:30m",
    prompt: "",
    target: "",
    runType: "prompt",
    toolName: "",
    toolInput: "",
    enabled: true,
    lastRunAt: 0,
    lastStatus: "",
    runCount: 0,
    missedCount: 0,
  };
  draft.value = { name: "", schedule: "every:30m", prompt: "", target: "", enabled: true, runType: "prompt", toolName: "", toolInput: "" };
}

function editTask(t: ScheduleTask) {
  err.value = "";
  editing.value = { ...t };
  draft.value = {
    name: t.name,
    schedule: t.schedule,
    prompt: t.prompt,
    target: t.target,
    enabled: t.enabled,
    runType: t.runType || "prompt",
    toolName: t.toolName || "",
    toolInput: t.toolInput || "",
  };
  void schedule.loadHistory(t.id);
}

function cancel() {
  editing.value = null;
  err.value = "";
}

/** 调度表达式校验：every:N / daily:HH:MM / weekly:<day>,<HH:MM> / cron:<5 字段> */
function validSchedule(s: string): boolean {
  const v = s.trim();
  if (/^every:\d+[smhd]$/.test(v)) return true;
  if (/^daily:\d{1,2}:\d{2}$/.test(v)) return true;
  if (/^weekly:[0-6],\d{1,2}:\d{2}$/.test(v)) return true;
  if (/^cron:[0-9*,\-/ ]{5,}$/.test(v) && v.split(/\s+/).length === 6) return true;
  return false;
}

async function save() {
  if (!editing.value) return;
  if (!draft.value.name.trim()) {
    err.value = "任务名必填";
    return;
  }
  if (draft.value.runType === "tool") {
    if (!draft.value.toolName.trim()) {
      err.value = "直调工具需填工具名";
      return;
    }
    // 真实 JSON 解析（旧实现只数花括号，`{bad}` 能保存，执行时又静默当成 {} 跑）
    const args = parseToolArgs(draft.value.toolInput);
    if (!args.ok) {
      err.value = `工具入参须是合法 JSON 对象，如 {"path":"src"}（${args.error}）`;
      return;
    }
  } else if (!draft.value.prompt.trim()) {
    err.value = "执行指令必填（prompt 类型）";
    return;
  }
  if (!validSchedule(draft.value.schedule)) {
    err.value =
      "调度表达式不合法：every:30s / every:5m / every:1h / daily:09:30 / weekly:1,09:00（周一到点）/ cron:0 18 * * 1-5（5 字段：分 时 日 月 周）";
    return;
  }
  const task: ScheduleTask = {
    ...editing.value,
    name: draft.value.name.trim(),
    schedule: draft.value.schedule.trim(),
    prompt: draft.value.prompt.trim(),
    target: draft.value.target.trim(),
    enabled: draft.value.enabled,
    runType: draft.value.runType,
    toolName: draft.value.toolName.trim(),
    toolInput: draft.value.toolInput.trim(),
  };
  if (!task.id) task.id = `t_${Date.now().toString(36)}`;
  const ok = await schedule.saveTask(task);
  if (ok) editing.value = null;
}

function fmtStatus(t: ScheduleTask): string {
  if (!t.lastStatus) return "未运行";
  // 「已派发」≠「已成功」：总控接管后真实结果看总控执行记录，不能显示成「上次成功」
  if (t.lastStatus === "dispatched") return "已派发（未验证完成）";
  if (t.lastStatus === "ok") return "上次成功";
  return t.lastStatus.slice(0, 40);
}

function fmtLogAt(at: number): string {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
}

onMounted(() => {
  void schedule.initListeners();
});
</script>

<template>
  <details class="panel">
    <summary class="panel-head">
      <span class="caret">▸</span>
      主动执行（{{ schedule.tasks.length }}）
    </summary>
    <div class="mem-block">
      <p class="mem-empty" style="margin: 4px 0 8px">
        让智能体无需你开口即可<strong>定时执行任务</strong>（对照 OpenClaw cron/hooks/webhook）。
        到点触发 → 总控派发 → 结果回推（日志 + 通知）。<strong>计划任务/服务持久化属安全红线</strong>，
        开启前须显式确认。
      </p>

      <!-- 授权门开关 -->
      <div class="mem-row" style="align-items: center">
        <label class="an-label">全局授权（主动执行总开关）</label>
        <button
          class="btn"
          :class="{ danger: schedule.enabledGlobal }"
          :disabled="!!schedule.busy"
          @click="schedule.setGlobal(!schedule.enabledGlobal)"
        >
          {{ schedule.enabledGlobal ? "已开启 · 点击关闭" : "未开启 · 点击开启（需确认）" }}
        </button>
        <span class="mem-ts">
          {{ schedule.enabledGlobal ? "调度器与 Webhook(127.0.0.1:8797) 已授权" : "默认关闭：定时/Webhook 均不触发" }}
        </span>
      </div>

      <!-- 系统级守护：开机自启（P0） -->
      <div class="mem-row" style="align-items: center">
        <label class="an-label">开机自启（系统级守护）</label>
        <button
          class="btn"
          :class="{ danger: schedule.autostart.enabled }"
          :disabled="!!schedule.busy || !schedule.autostart.supported"
          @click="schedule.setAutostart(!schedule.autostart.enabled)"
        >
          {{ schedule.autostart.enabled ? "已登记 · 点击取消" : "未登记 · 点击开启（需确认）" }}
        </button>
        <span class="mem-ts">
          {{
            !schedule.autostart.supported
              ? "当前平台不支持（仅 Windows）"
              : !schedule.autostart.enabled
                ? "未登记：软件退出后定时任务不会执行"
                : schedule.autostart.stale
                  ? "已登记，但指向的不是当前程序（程序被移动/换目录过），建议重新登记"
                  : "用户登录后在托盘静默启动（不弹窗），离线错过的任务启动后补跑一次"
          }}
        </span>
      </div>

      <!-- 新建按钮 -->
      <div class="mem-foot" style="margin: 8px 0">
        <button class="btn" :disabled="!!schedule.busy" @click="newTask">＋ 新建任务</button>
      </div>

      <!-- 编辑表单 -->
      <div v-if="editing" class="mem-block" style="border: 1px solid var(--border, #333); padding: 8px; border-radius: 6px">
        <div class="mem-head">
          <strong>{{ editing.id ? `编辑「${editing.name}」` : "新建任务" }}</strong>
          <button class="btn mini ghost" :disabled="!!schedule.busy" @click="cancel">取消</button>
        </div>
        <div class="sc-field">
          <label>任务名</label>
          <input v-model="draft.name" class="an-input" placeholder="如：每半小时健康检查" spellcheck="false" />
        </div>
        <div class="sc-field">
          <label>调度表达式</label>
          <input v-model="draft.schedule" class="an-input" spellcheck="false" placeholder="every:30s / daily:09:30 / weekly:1,09:00 / cron:0 18 * * 1-5" />
        </div>
        <div class="sc-field">
          <label>执行方式</label>
          <select v-model="draft.runType" class="an-input" :disabled="!!schedule.busy">
            <option value="prompt">prompt（模型回合）</option>
            <option value="tool">tool（直调工具，不走模型）</option>
          </select>
        </div>
        <template v-if="draft.runType === 'tool'">
          <div class="sc-field">
            <label>工具名</label>
            <input v-model="draft.toolName" class="an-input" spellcheck="false" placeholder="如：list_dir / read_file / grep_files" />
          </div>
          <div class="sc-field">
            <label>入参(JSON)</label>
            <input v-model="draft.toolInput" class="an-input" spellcheck="false" placeholder='可选，如 {"dir":"src","depth":1}' />
          </div>
        </template>
        <div v-else class="sc-field">
          <label>执行指令</label>
          <textarea v-model="draft.prompt" class="pp-textarea" rows="3" spellcheck="false" placeholder="到点交给智能体执行的指令，如：检查当前项目能否编译" />
        </div>
        <div class="sc-field">
          <label>目标（可选）</label>
          <input v-model="draft.target" class="an-input" placeholder="空 = 默认总控；可填 @专家 / 技能名" spellcheck="false" />
        </div>
        <div class="sc-field">
          <label class="an-label">启用</label>
          <input v-model="draft.enabled" type="checkbox" />
        </div>
        <div class="mem-foot">
          <button class="btn" :disabled="!!schedule.busy" @click="save">
            {{ schedule.busy === "save" ? "保存中…" : "保存任务" }}
          </button>
          <span v-if="err" class="msg" style="color: var(--danger, #f66)">{{ err }}</span>
        </div>
      </div>

      <!-- 任务列表 -->
      <div v-if="schedule.tasks.length" class="mem-list">
        <div v-for="t in schedule.tasks" :key="t.id" class="sc-task">
          <div class="sc-task-head">
            <strong>{{ t.name }}</strong>
            <span class="mem-ts"
              >[{{ t.schedule }}]{{ t.runType === "tool" ? " · tool" : "" }} · 运行 {{ t.runCount }} 次
              <template v-if="t.missedCount"> · 补跑 {{ t.missedCount }} 次</template> · {{ fmtStatus(t) }}</span
            >
          </div>
          <div class="mem-val path">{{ t.runType === "tool" ? `工具·${t.toolName || "?"}${t.toolInput ? " " + t.toolInput : ""}` : t.prompt }}</div>
          <div class="sc-actions">
            <button class="btn mini" :disabled="!!schedule.busy" @click="schedule.trigger(t.id)">
              {{ schedule.busy === `trig:${t.id}` ? "…" : "立即触发" }}
            </button>
            <button class="btn mini" :disabled="!!schedule.busy" @click="schedule.toggle(t)">
              {{ t.enabled ? "停用" : "启用" }}
            </button>
            <button class="btn mini" :disabled="!!schedule.busy" @click="editTask(t)">编辑</button>
            <button class="btn mini" :disabled="!!schedule.busy" @click="schedule.deleteTask(t.id)">删</button>
            <button class="btn mini ghost" @click="schedule.loadHistory(t.id)">历史</button>
          </div>
          <!-- 执行历史（每任务最近 20 条，Rust 落盘 agent_schedule_history.json） -->
          <div v-if="schedule.historyByTask[t.id]?.length" class="sc-history">
            <div v-for="(h, i) in schedule.historyByTask[t.id]" :key="i" class="mem-row">
              <span class="mem-ts">{{ fmtLogAt(h.at * 1000) }}</span>
              <span class="mem-key" :style="{ color: h.ok ? 'var(--ok, #6c6)' : 'var(--danger, #f66)' }">
                {{ h.ok ? "✓" : "✗" }}
              </span>
              <span class="mem-val">{{ h.summary }}</span>
            </div>
          </div>
        </div>
      </div>
      <p v-else class="mem-empty">暂无任务。新建后，开启全局授权即可到点自动执行。</p>

      <!-- 触发日志（本次运行） -->
      <div v-if="schedule.fireLog.length" style="margin-top: 8px">
        <div class="mem-head"><strong>本次触发日志</strong></div>
        <div class="mem-list">
          <div v-for="(l, i) in schedule.fireLog" :key="i" class="mem-row">
            <span class="mem-ts">{{ fmtLogAt(l.at) }}</span>
            <span class="mem-key">{{ l.name }}</span>
            <span class="mem-val">{{ l.summary }}</span>
          </div>
        </div>
      </div>

      <p class="mem-empty" style="margin-top: 6px">
        表达式：<code>every:30s</code> 每 30 秒 · <code>daily:09:30</code> 每天 09:30 ·
        <code>weekly:1,09:00</code> 每周一 09:00（day 0-6，0=周日）·
        <code>cron:0 18 * * 1-5</code> 工作日 18:00（分 时 日 月 周，支持 * */n a-b a,b）。
        执行方式：<code>prompt</code> 模型回合（默认）/ <code>tool</code> 直调工具（不走模型）。
        Webhook：POST <code>http://127.0.0.1:8797/hook/任务id</code>（被占则自动顺延到 8801）。均本地时区。
      </p>
    </div>
  </details>
</template>

<style scoped>
.sc-field {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 6px 0;
}
.sc-field label {
  width: 84px;
  flex-shrink: 0;
  font-size: 12px;
  color: var(--text-dim, #999);
}
.sc-field .an-input {
  flex: 1;
}
.sc-field textarea {
  flex: 1;
}
.sc-task {
  border: 1px solid var(--border, #333);
  border-radius: 6px;
  padding: 6px 8px;
  margin: 4px 0;
}
.sc-task-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.sc-actions {
  display: flex;
  gap: 6px;
  margin-top: 4px;
}
.sc-history {
  margin-top: 4px;
  padding: 4px 6px;
  border-left: 2px solid var(--border, #333);
  max-height: 160px;
  overflow-y: auto;
}
.pp-textarea {
  width: 100%;
  padding: 8px;
  border: 1px solid var(--border, #333);
  border-radius: 6px;
  background: var(--bg-2, #14161a);
  color: var(--text, #eee);
  font-family: ui-monospace, "Cascadia Code", Consolas, monospace;
  font-size: 13px;
  line-height: 1.5;
  resize: vertical;
  box-sizing: border-box;
}
</style>
