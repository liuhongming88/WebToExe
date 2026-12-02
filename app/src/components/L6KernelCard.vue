<script setup lang="ts">
import { onMounted, ref } from "vue";
import { api, errMsg } from "../api/invoke";

/** 一条账本记录（与后端 TaskRecord 对齐） */
interface LedgerRow {
  taskId: string;
  ts: number;
  score: number;
  bucket: string;
  tier: string;
  rounds: number;
  tokens: number;
  costCents: number;
  ok: boolean;
  stopReason: string;
  l6Enabled?: boolean;
}

interface LedgerSummary {
  tasks: number;
  okTasks: number;
  rounds: number;
  tokens: number;
  costCents: number;
}

const enabled = ref(false);
const maxRounds = ref(40);
const frontMaxTurns = ref(6);
const configPath = ref("");
const ledgerPath = ref("");
const rows = ref<LedgerRow[]>([]);
const summary = ref<LedgerSummary>({ tasks: 0, okTasks: 0, rounds: 0, tokens: 0, costCents: 0 });
const busy = ref(false);
const msg = ref("");
const msgErr = ref(false);

async function refresh() {
  try {
    const l = await api.kernelLimits();
    // 后端未就绪 / mock 缺字段时返回 undefined 是合法的：先兜底再取值，
    // 绝不把 `Cannot read properties of undefined (reading 'enabled')` 甩到面板上。
    if (!l || typeof l !== "object") {
      msg.value = "L6 内核配置暂不可读（后端未就绪）";
      msgErr.value = true;
      enabled.value = false;
      return;
    }
    enabled.value = Boolean(l.enabled);
    maxRounds.value = Number(l.maxRounds) || 40;
    frontMaxTurns.value = Number(l.frontMaxTurns) || 6;
    configPath.value = l.configPath ?? "";
    ledgerPath.value = l.ledgerPath ?? "";
    const ledger = await api.kernelLedgerRecent(5);
    rows.value = Array.isArray(ledger) ? ledger : [];
    const s = await api.kernelLedgerSummary(24);
    if (s && typeof s === "object") summary.value = s;
  } catch (e) {
    msg.value = errMsg(e);
    msgErr.value = true;
  }
}

async function toggle() {
  busy.value = true;
  msg.value = "";
  msgErr.value = false;
  try {
    const l = await api.kernelSetEnabled(!enabled.value);
    if (!l || typeof l !== "object") throw new Error("L6 内核开关无返回");
    enabled.value = Boolean(l.enabled);
    msg.value = l.enabled
      ? `已开启：本轮起主脑自愈上限 ${l.maxRounds ?? maxRounds.value} 轮，前端工具循环 ${l.frontMaxTurns ?? frontMaxTurns.value} 轮；同错 2/3/4/5 次依次换策略→升档→拆任务→上报。`
      : "已关闭：回到旧的 8 轮 + 同错 2 次熔断口径。";
  } catch (e) {
    msg.value = errMsg(e);
    msgErr.value = true;
  } finally {
    busy.value = false;
    await refresh();
  }
}

function timeText(ts: number): string {
  if (!ts) return "-";
  const d = new Date(ts * 1000);
  return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(
    d.getHours(),
  ).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

const stopLabel: Record<string, string> = {
  finished: "完成",
  giveUp: "上报",
  budgetExhausted: "预算耗尽",
  canceled: "取消",
  error: "出错",
};

onMounted(refresh);
</script>

<template>
  <div class="card">
    <div class="head">
      <span class="name">L6 循环内核（任务级预算 + 反思升级）</span>
      <span class="state" :class="enabled ? 'on' : 'off'">{{ enabled ? "已开启" : "关闭" }}</span>
    </div>

    <div class="hint">
      主脑自愈轮次上限 <b>{{ maxRounds }}</b> 轮 · 前端工具循环 <b>{{ frontMaxTurns }}</b> 轮。
      关闭时仍会持续记账（只统计、不判停）；开启后按预算判停、按阶梯升级，预算花完或需要拍板才上报。
    </div>
    <div class="hint mono">配置：{{ configPath || "（未定位到 %APPDATA%）" }}</div>

    <div class="actions">
      <button class="btn" :class="{ primary: !enabled }" :disabled="busy" @click="toggle">
        {{ busy ? "处理中…" : enabled ? "关闭 L6 预算内核" : "开启 L6 预算内核（实验）" }}
      </button>
    </div>
    <div v-if="msg" class="hint" :class="{ err: msgErr }">{{ msg }}</div>

    <div class="ledger-head">近 24 小时消耗 <span class="mono">{{ ledgerPath ? "tasks.jsonl" : "" }}</span></div>
    <div class="summary">
      <div class="sum-item"><b>{{ summary.tasks }}</b><span>任务</span></div>
      <div class="sum-item"><b>{{ summary.okTasks }}</b><span>成功</span></div>
      <div class="sum-item"><b>{{ summary.rounds }}</b><span>轮次</span></div>
      <div class="sum-item"><b>{{ summary.tokens }}</b><span>Tokens</span></div>
      <div class="sum-item"><b>{{ (summary.costCents / 100).toFixed(2) }}</b><span>元</span></div>
    </div>

    <div v-if="!rows.length" class="hint">
      暂无记录：每个任务结束/上报都会写一条；L6 关闭时也会记账，只是不做预算判停。
    </div>
    <table v-else class="ledger">
      <thead>
        <tr><th>时间</th><th>难度</th><th>轮次</th><th>Tokens</th><th>金额</th><th>结果</th></tr>
      </thead>
      <tbody>
        <tr v-for="(r, i) in rows" :key="i">
          <td>{{ timeText(r.ts) }}</td>
          <td>{{ r.score }} · {{ r.bucket }}</td>
          <td>{{ r.rounds }}</td>
          <td>{{ r.tokens }}</td>
          <td>{{ ((r.costCents ?? 0) / 100).toFixed(2) }} 元</td>
          <td :class="r.ok ? 'ok' : 'bad'">
            {{ stopLabel[r.stopReason] ?? r.stopReason }}
            <span v-if="!r.l6Enabled" class="tag">仅记账</span>
          </td>
        </tr>
      </tbody>
    </table>
    <div class="hint">
      Token 维度取决于上游是否回传 usage；网页 AI 通道不返回 usage 时记 0，但轮次/金额仍按本地口径记账。
    </div>
  </div>
</template>

<style scoped>
.card { background: var(--bg-panel); border: 1px solid var(--border-color); border-radius: 10px; padding: 16px; }
.head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.name { font-size: 14px; font-weight: 600; }
.state { font-size: var(--fs-12); padding: 3px 9px; border-radius: 20px; white-space: nowrap; }
.state.on { background: #14301f; color: #67d19a; }
.state.off { background: var(--surface-2); color: #9aa4b8; }
.hint { margin-top: 10px; font-size: 12px; line-height: 1.7; color: var(--t2); }
.hint.err { color: #f06a6a; }
.hint.mono { font-family: ui-monospace, Consolas, monospace; font-size: var(--fs-12); word-break: break-all; }
.actions { margin-top: 12px; display: flex; gap: 8px; }
.btn { padding: 8px 16px; border-radius: 7px; border: 1px solid var(--border-color); background: var(--bg-elevated); color: var(--text-main); cursor: pointer; font-size: 13px; }
.btn.primary { background: #2f6fed; border-color: #2f6fed; }
.btn:disabled { opacity: 0.6; cursor: default; }
.ledger-head { margin-top: 16px; font-size: 12px; font-weight: 600; color: var(--text-main); }
.summary {
  margin-top: 8px; display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 8px;
}
.sum-item {
  display: flex; flex-direction: column; align-items: center; gap: 2px;
  padding: 8px 4px; border-radius: 8px; background: var(--bg-elevated);
  border: 1px solid var(--border-color);
}
.sum-item b { font-size: 15px; color: var(--text-main); font-variant-numeric: tabular-nums; }
.sum-item span { font-size: var(--fs-12); color: var(--text-muted); }
.tag {
  margin-left: 6px; padding: 1px 5px; border-radius: 4px;
  font-size: var(--fs-12); color: var(--text-muted); background: var(--bg-elevated);
  border: 1px solid var(--border-color);
}
.ledger { margin-top: 8px; width: 100%; border-collapse: collapse; font-size: 12px; }
.ledger th { text-align: left; font-weight: 500; color: var(--t2); padding: 6px 8px; border-bottom: 1px solid var(--border-color); }
.ledger td { padding: 6px 8px; border-bottom: 1px dashed var(--border-color); color: #b9c2d8; }
.ledger td.ok { color: #67d19a; }
.ledger td.bad { color: #f0a35a; }
</style>
