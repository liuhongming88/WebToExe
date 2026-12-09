<!-- 用户级主动执行（对照 OpenClaw cron/hooks/webhook）：定时任务 + webhook 本地触发 + 主动推送。
     显式授权门：全局开关开启前必须过 security.request 确认（计划任务/服务持久化是安全红线）。 -->
<script setup lang="ts">
import { onMounted, ref } from "vue";
import { useScheduleStore } from "../../stores/schedule";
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
    enabled: true,
    lastRunAt: 0,
    lastStatus: "",
    runCount: 0,
  };
  draft.value = { name: "", schedule: "every:30m", prompt: "", target: "", enabled: true };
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
  };
}

function cancel() {
  editing.value = null;
  err.value = "";
}

async function save() {
  if (!editing.value) return;
  if (!draft.value.name.trim() || !draft.value.prompt.trim()) {
    err.value = "任务名与执行指令必填";
    return;
  }
  if (!/^(every:\d+[smhd]|daily:\d{1,2}:\d{2})$/.test(draft.value.schedule.trim())) {
    err.value = "调度表达式不合法：用 every:30s / every:5m / every:1h / daily:HH:MM（本地时区）";
    return;
  }
  const task: ScheduleTask = {
    ...editing.value,
    name: draft.value.name.trim(),
    schedule: draft.value.schedule.trim(),
    prompt: draft.value.prompt.trim(),
    target: draft.value.target.trim(),
    enabled: draft.value.enabled,
  };
  if (!task.id) task.id = `t_${Date.now().toString(36)}`;
  const ok = await schedule.saveTask(task);
  if (ok) editing.value = null;
}

function fmtStatus(t: ScheduleTask): string {
  if (!t.lastStatus) return "未运行";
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
          {{ schedule.enabledGlobal ? "调度器与 Webhook(127.0.0.1:8792) 已授权" : "默认关闭：定时/Webhook 均不触发" }}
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
          <input v-model="draft.schedule" class="an-input" spellcheck="false" placeholder="every:30s / every:5m / every:1h / daily:09:30（本地时区）" />
        </div>
        <div class="sc-field">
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
            <span class="mem-ts">[{{ t.schedule }}] · 运行 {{ t.runCount }} 次 · {{ fmtStatus(t) }}</span>
          </div>
          <div class="mem-val path">{{ t.prompt }}</div>
          <div class="sc-actions">
            <button class="btn mini" :disabled="!!schedule.busy" @click="schedule.trigger(t.id)">
              {{ schedule.busy === `trig:${t.id}` ? "…" : "立即触发" }}
            </button>
            <button class="btn mini" :disabled="!!schedule.busy" @click="schedule.toggle(t)">
              {{ t.enabled ? "停用" : "启用" }}
            </button>
            <button class="btn mini" :disabled="!!schedule.busy" @click="editTask(t)">编辑</button>
            <button class="btn mini danger" :disabled="!!schedule.busy" @click="schedule.deleteTask(t.id)">删</button>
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
        表达式：<code>every:30s</code> 每 30 秒 · <code>every:5m</code> 每 5 分钟 ·
        <code>daily:09:30</code> 每天 09:30（本地时区）。Webhook：POST <code>http://127.0.0.1:8792/hook/任务id</code>。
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
