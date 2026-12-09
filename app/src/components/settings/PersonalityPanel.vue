<!-- 人格文件化（对照 OpenClaw SOUL.md / USER.md）：人格由本地纯文本文件决定，改写文件即改人格。
     注入语义：文件优先、配置兜底 —— 只要 `<roleId>.md` 存在，就用文件内容覆盖任何面板/注册表配置。
     落地：%APPDATA%/WebToExeLhm/personality/<roleId>.md（可在系统里直接改写，也可拷入拷出）。 -->
<script setup lang="ts">
import { onMounted, ref } from "vue";
import { api, errMsg } from "../../api/invoke";
import { useToastStore } from "../../stores/toast";
import type { PersonalityFileMeta } from "../../api/modules/personality";

const toast = useToastStore();

/** 已知可覆盖的角色 id（开发者模式岗位）；专家/协作成员 id 动态，说明里提示 */
const KNOWN_IDS = ["req_advisor", "coder", "fixer", "reviewer"];

/** 列表加载/操作中标记 */
const busy = ref("");
/** 操作结果提示 */
const msg = ref("");
/** 人格文件列表 */
const files = ref<PersonalityFileMeta[]>([]);
/** 当前编辑的角色 id */
const editRole = ref("");
/** 当前编辑内容 */
const editContent = ref("");
/** 新建角色的输入框 */
const newRole = ref("");

async function load() {
  try {
    const list = await api.listPersonality();
    // 防御：IPC 异常/返回非数组（如测试 Proxy 兜底 undefined）时按空列表处理，绝不让渲染崩溃
    files.value = Array.isArray(list) ? list : [];
  } catch (e) {
    msg.value = `列表加载失败：${errMsg(e)}`;
  }
}

async function open(roleId: string) {
  busy.value = `open:${roleId}`;
  msg.value = "";
  try {
    const content = await api.loadPersonality(roleId);
    editRole.value = roleId;
    editContent.value = content ?? "";
    msg.value = `已打开「${roleId}」${content ? "" : "（暂无内容，填写后保存即创建文件）"}`;
  } catch (e) {
    msg.value = `读取失败：${errMsg(e)}`;
  } finally {
    busy.value = "";
  }
}

async function save() {
  const role = editRole.value.trim();
  if (!role) {
    toast.push("请先选择或输入角色 id");
    return;
  }
  busy.value = "save";
  msg.value = "";
  try {
    await api.savePersonality(role, editContent.value);
    await load();
    msg.value = `已保存「${role}」人格文件。${editContent.value.trim() ? "下次该角色注入时生效（文件优先）。" : "内容为空，等于未覆盖（回退配置人格）。"}`;
    toast.push("人格文件已保存");
  } catch (e) {
    msg.value = `保存失败：${errMsg(e)}`;
  } finally {
    busy.value = "";
  }
}

async function remove(roleId: string) {
  busy.value = `del:${roleId}`;
  msg.value = "";
  try {
    await api.deletePersonality(roleId);
    if (editRole.value === roleId) {
      editRole.value = "";
      editContent.value = "";
    }
    await load();
    msg.value = `已删除「${roleId}」人格文件（回退配置人格）。`;
  } catch (e) {
    msg.value = `删除失败：${errMsg(e)}`;
  } finally {
    busy.value = "";
  }
}

async function createNew() {
  const role = newRole.value.trim();
  if (!role) {
    toast.push("请输入角色 id");
    return;
  }
  busy.value = "new";
  try {
    await api.savePersonality(role, "");
    newRole.value = "";
    await load();
    await open(role);
    msg.value = `已创建「${role}」人格文件，填写内容后保存。`;
  } catch (e) {
    msg.value = `创建失败：${errMsg(e)}`;
  } finally {
    busy.value = "";
  }
}

function fmtChars(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

onMounted(load);
</script>

<template>
  <details class="panel">
    <summary class="panel-head">
      <span class="caret">▸</span>
      人格文件（{{ files.length }}）
    </summary>
    <div class="mem-block">
      <p class="mem-empty" style="margin: 4px 0 8px">
        人格由本地纯文本文件决定：只要 <code>&lt;roleId&gt;.md</code> 存在，就用文件内容
        覆盖任何面板/注册表配置的人格（<strong>文件优先、配置兜底</strong>）。
        落地 <code>%APPDATA%/WebToExeLhm/personality/</code>，可在系统里直接改写。
      </p>

      <!-- 列表 -->
      <div v-if="files.length" class="mem-list">
        <div v-for="f in files" :key="f.roleId" class="mem-row">
          <span class="mem-key">{{ f.roleId }}</span>
          <span class="mem-val">{{ fmtChars(f.chars) }} 字</span>
          <button
            class="btn mini"
            :disabled="!!busy"
            @click="open(f.roleId)"
          >{{ busy === `open:${f.roleId}` ? "…" : "编辑" }}</button>
          <button
            class="btn mini danger"
            :disabled="!!busy"
            @click="remove(f.roleId)"
          >{{ busy === `del:${f.roleId}` ? "…" : "删" }}</button>
        </div>
      </div>
      <p v-else class="mem-empty">暂无人格文件：未覆盖时全部岗位/专家回退各自配置人格。</p>

      <!-- 新建 -->
      <div class="mem-row" style="margin-top: 6px">
        <input
          v-model="newRole"
          class="an-input"
          style="flex: 1"
          placeholder="角色 id（如 req_advisor / coder / fixer / reviewer / 专家 id）"
          spellcheck="false"
          @keyup.enter="createNew"
        />
        <button class="btn" :disabled="!!busy" @click="createNew">新建</button>
      </div>

      <!-- 编辑器 -->
      <div v-if="editRole" style="margin-top: 8px">
        <div class="mem-head">
          <strong>编辑「{{ editRole }}」</strong>
          <span class="mem-ts">文件优先 · 覆盖配置人格</span>
        </div>
        <textarea
          v-model="editContent"
          class="pp-textarea"
          rows="8"
          spellcheck="false"
          placeholder="写这个人格文件（纯文本）。留空 = 不覆盖，回退配置人格。"
        />
        <div class="mem-foot">
          <button class="btn" :disabled="!!busy" @click="save">
            {{ busy === "save" ? "保存中…" : "保存人格文件" }}
          </button>
          <button class="btn ghost" :disabled="!!busy" @click="editRole = ''">关闭</button>
          <span v-if="msg" class="msg">{{ msg }}</span>
        </div>
      </div>

      <p v-if="!editRole && KNOWN_IDS.length" class="mem-empty" style="margin-top: 6px">
        已知可覆盖的岗位 id：{{ KNOWN_IDS.join(" / ") }}（专家与协作成员用各自 id）
      </p>
    </div>
  </details>
</template>

<style scoped>
.pp-textarea {
  width: 100%;
  min-height: 140px;
  margin: 6px 0;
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
