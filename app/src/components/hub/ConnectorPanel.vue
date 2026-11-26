<!-- V9.1 内置连接器面板：GitHub / S3 兼容对象存储。
     设计口径：连接器不是平行子系统，而是「插件通道 + DPAPI 保险箱」的内置预设：
     保存凭据 → 后端生成固定 id 的平台原生 api 插件 → 主脑照旧用 invoke_plugin(callApi) 调用。
     前端只负责采集表单；凭据明文永不回传（留空 = 沿用已保存值）。 -->
<template>
  <div class="cn">
    <div class="cn-hint">
      连接器复用平台的插件通道与 DPAPI 密钥保险箱：保存后生成固定插件
      <code>connector-github</code> / <code>connector-s3</code>，主脑可经
      <code>invoke_plugin(pluginId, "callApi", …)</code> 直接调用。
      凭据只在插件进程启动时注入内存，不写 plugin.json、不进日志、不回显。
    </div>

    <div v-if="loading" class="cn-empty">正在读取连接器…</div>
    <div v-else-if="loadErr" class="cn-msg err">{{ loadErr }}</div>

    <div v-else class="cn-list">
      <div v-for="p in presets" :key="p.id" class="cn-card">
        <div class="cn-head">
          <span class="cn-ico">{{ p.icon }}</span>
          <div class="cn-title-wrap">
            <div class="cn-title">{{ p.name }}</div>
            <div class="cn-sub">{{ p.summary }}</div>
          </div>
          <span
            class="cn-state"
            :class="{ on: stOf(p.id)?.hasCredential, warn: stOf(p.id)?.installed && !stOf(p.id)?.enabled }"
            :title="stOf(p.id)?.installed ? `插件 ${p.pluginId}` : '尚未生成插件'"
          >
            {{
              stOf(p.id)?.hasCredential
                ? stOf(p.id)?.enabled
                  ? "已接入"
                  : "已停用"
                : "未配置"
            }}
          </span>
        </div>

        <div class="cn-fields">
          <label v-for="f in p.fields" :key="f.key" class="cn-field">
            <span class="cn-label">
              {{ f.label }}<i v-if="f.required">*</i>
            </span>
            <input
              v-model="drafts[p.id][f.key]"
              :type="f.secret ? 'password' : 'text'"
              :placeholder="f.placeholder"
              :disabled="busy === p.id"
              autocomplete="off"
              spellcheck="false"
            />
          </label>
        </div>
        <div class="cn-tip">留空 = 沿用保险箱里已保存的值（换某一项时不用重填全部）。</div>

        <div class="cn-actions">
          <button class="cn-btn primary" type="button" :disabled="busy === p.id" @click="save(p)">
            {{ busy === p.id ? "保存中…" : stOf(p.id)?.installed ? "更新凭据" : "保存并接入" }}
          </button>
          <button
            class="cn-btn"
            type="button"
            :disabled="busy === p.id || !stOf(p.id)?.installed"
            title="真实调用一次 callApi(action=test)，不伪造结果"
            @click="test(p)"
          >
            {{ busy === p.id ? "请稍候…" : "测试连接" }}
          </button>
          <button class="cn-btn ghost" type="button" @click="api.openUrl(p.homepage)">
            获取凭据 / 文档
          </button>
        </div>

        <div class="cn-usage">
          <code>invoke_plugin("{{ p.pluginId }}", "callApi", {{ usageExample(p) }})</code>
          <span>可用动作：{{ p.actions.join(" / ") }}</span>
        </div>

        <div v-if="msg[p.id]" class="cn-msg" :class="msgOk[p.id] ? 'ok' : 'err'">
          {{ msg[p.id] }}
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { onMounted, reactive, ref } from "vue";
import { api, errMsg, type CallPluginResult, type ConnectorPreset, type ConnectorStatus } from "../../api/invoke";
import { usePluginStore } from "../../stores/pluginStore";

const pluginStore = usePluginStore();
const presets = ref<ConnectorPreset[]>([]);
const statuses = ref<ConnectorStatus[]>([]);
const drafts = reactive<Record<string, Record<string, string>>>({});
const busy = ref("");
const loading = ref(false);
const loadErr = ref("");
const msg = reactive<Record<string, string>>({});
const msgOk = reactive<Record<string, boolean>>({});

function stOf(id: string): ConnectorStatus | undefined {
  return statuses.value.find((s) => s.id === id);
}

/** 用法示例只展示结构，不写死真实凭据/路径。 */
function usageExample(p: ConnectorPreset): string {
  if (p.id === "github") return `{"action": "push", "cwd": "D:/proj", "repo": "owner/repo"}`;
  return `{"action": "upload", "path": "D:/proj/dist/app.exe", "key": "releases/app.exe"}`;
}

async function refreshStatus() {
  const list = await api.connectorStatus();
  statuses.value = Array.isArray(list) ? list : [];
}

async function load() {
  loading.value = true;
  loadErr.value = "";
  try {
    const [ps, ss] = await Promise.all([api.connectorPresets(), api.connectorStatus()]);
    presets.value = Array.isArray(ps) ? ps : [];
    statuses.value = Array.isArray(ss) ? ss : [];
    for (const p of presets.value) {
      if (!drafts[p.id]) {
        drafts[p.id] = {};
        for (const f of p.fields) drafts[p.id][f.key] = "";
      }
    }
  } catch (e) {
    loadErr.value = `读取连接器失败：${errMsg(e)}`;
  } finally {
    loading.value = false;
  }
}

async function save(p: ConnectorPreset) {
  busy.value = p.id;
  msg[p.id] = "正在加密保存凭据并生成插件…";
  msgOk[p.id] = true;
  try {
    const info = await api.connectorSave(p.id, drafts[p.id] || {});
    for (const f of p.fields) drafts[p.id][f.key] = "";
    await Promise.all([refreshStatus(), pluginStore.fetchPlugins()]);
    msgOk[p.id] = true;
    msg[p.id] = `✓ 已接入为插件「${info.name}」（${p.pluginId}），凭据已入 DPAPI 保险箱`;
  } catch (e) {
    msgOk[p.id] = false;
    msg[p.id] = `✗ ${errMsg(e)}`;
  } finally {
    busy.value = "";
  }
}

async function test(p: ConnectorPreset) {
  busy.value = p.id;
  msg[p.id] = "正在测试连接（真实请求，不伪造结果）…";
  msgOk[p.id] = true;
  try {
    const r: CallPluginResult = await api.callPluginMethod({
      pluginId: p.pluginId,
      method: "callApi",
      params: { action: "test" },
      id: Date.now(),
    });
    const payload = (r?.result ?? null) as
      | { ok?: boolean; error?: string; login?: string; bucket?: string }
      | null;
    if (r?.ok && payload?.ok !== false) {
      const detail = payload?.login
        ? `GitHub 账号 ${payload.login}`
        : payload?.bucket
          ? `Bucket ${payload.bucket} 可访问`
          : "连通正常";
      msgOk[p.id] = true;
      msg[p.id] = `✓ ${detail}`;
    } else {
      msgOk[p.id] = false;
      msg[p.id] = `✗ ${payload?.error || r?.error?.message || "连接失败"}`;
    }
  } catch (e) {
    msgOk[p.id] = false;
    msg[p.id] = `✗ ${errMsg(e)}`;
  } finally {
    busy.value = "";
  }
}

onMounted(load);
</script>

<style scoped>
.cn {
  color: var(--text-main);
}
.cn-hint {
  font-size: var(--fs-12);
  line-height: 1.65;
  color: var(--text-muted);
  padding: 9px 11px;
  border: 1px solid var(--border-color);
  border-radius: 9px;
  background: var(--bg-panel);
}
.cn-hint code,
.cn-usage code {
  font-size: var(--fs-12);
  padding: 1px 4px;
  border-radius: 4px;
  background: var(--bg-elevated);
  border: 1px solid var(--border-color);
}
.cn-empty {
  margin-top: 10px;
  font-size: var(--fs-12);
  color: var(--text-muted);
}
.cn-list {
  margin-top: 10px;
  display: grid;
  gap: 10px;
}
.cn-card {
  padding: 11px 12px;
  border-radius: 10px;
  border: 1px solid var(--border-color);
  background: var(--bg-panel);
}
.cn-head {
  display: flex;
  gap: 9px;
  align-items: flex-start;
}
.cn-ico {
  font-size: 20px;
  line-height: 1.2;
}
.cn-title-wrap {
  flex: 1;
  min-width: 0;
}
.cn-title {
  font-size: 13px;
  font-weight: 700;
}
.cn-sub {
  margin-top: 3px;
  font-size: var(--fs-12);
  line-height: 1.55;
  color: var(--text-muted);
}
.cn-state {
  flex: none;
  font-size: var(--fs-12);
  padding: 2px 7px;
  border-radius: 999px;
  border: 1px solid var(--border-color);
  color: var(--text-muted);
}
.cn-state.on {
  color: #16a34a;
  border-color: rgba(22, 163, 74, 0.4);
}
.cn-state.warn {
  color: #d97706;
  border-color: rgba(217, 119, 6, 0.4);
}
.cn-fields {
  margin-top: 9px;
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 8px;
}
.cn-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.cn-label {
  font-size: var(--fs-12);
  color: var(--text-muted);
}
.cn-label i {
  font-style: normal;
  color: #e5484d;
  margin-left: 2px;
}
.cn-field input {
  height: 29px;
  padding: 0 9px;
  border-radius: 7px;
  outline: none;
  font-size: var(--fs-12);
  border: 1px solid var(--border-color);
  background: var(--bg-elevated);
  color: var(--text-main);
}
.cn-field input:focus {
  border-color: var(--accent);
}
.cn-tip {
  margin-top: 6px;
  font-size: var(--fs-12);
  color: var(--text-muted);
}
.cn-actions {
  margin-top: 9px;
  display: flex;
  flex-wrap: wrap;
  gap: 7px;
}
.cn-btn {
  height: 29px;
  padding: 0 11px;
  border-radius: 7px;
  cursor: pointer;
  font-size: var(--fs-12);
  border: 1px solid var(--border-color);
  background: var(--bg-elevated);
  color: var(--text-main);
}
.cn-btn:hover:not(:disabled) {
  border-color: var(--accent);
}
.cn-btn.primary {
  background: var(--accent);
  border-color: var(--accent);
  color: #fff;
}
.cn-btn.ghost {
  color: var(--text-muted);
}
.cn-btn:disabled {
  opacity: 0.55;
  cursor: default;
}
.cn-usage {
  margin-top: 8px;
  display: flex;
  flex-direction: column;
  gap: 3px;
  font-size: var(--fs-12);
  color: var(--text-muted);
  word-break: break-all;
}
.cn-msg {
  margin-top: 8px;
  font-size: var(--fs-12);
  line-height: 1.55;
  white-space: pre-wrap;
}
.cn-msg.ok {
  color: #16a34a;
}
.cn-msg.err {
  color: #e5484d;
}
</style>
