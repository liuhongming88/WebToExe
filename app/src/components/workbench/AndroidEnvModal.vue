<script setup lang="ts">
// 安卓环境引导弹窗：构建类型为 html_apk 且后端返回 MISSING_ANDROID_ENV 时弹出。
// 与其它弹窗同理：打开前先隐藏右侧网页，避免原生 Webview 图层盖住 HTML 弹窗。
import { ref, watch } from "vue";
import { useBuildStore } from "../../stores/build";
import { useWebchatStore } from "../../stores/webchat";

const build = useBuildStore();
const webchat = useWebchatStore();
const open = ref(false);

watch(
  () => build.done,
  (d) => {
    if (d && !d.ok && d.code === "MISSING_ANDROID_ENV") {
      open.value = true;
      void webchat.setOverlay(true);
    }
  },
);

function close() {
  open.value = false;
  void webchat.setOverlay(false);
}
</script>

<template>
  <div v-if="open" class="mask" @click.self="close">
    <div class="modal">
      <h3>📱 安卓打包环境未就绪</h3>
      <p class="desc">{{ build.done?.error || "未找到安卓 WebView 壳模板" }}</p>

      <div class="steps">
        <p class="sec">方式一（推荐 · 骨架打包）：放入预置壳模板</p>
        <ol>
          <li>准备平台约定的 WebView 壳模板 <code>apk-template.apk</code></li>
          <li>把它放到 <code>%APPDATA%/WebToExe/toolchains/android/</code> 目录下</li>
          <li>重新点「保存并构建」即可（zip 替换打包，无需安装 SDK）</li>
        </ol>

        <p class="sec">方式二（完整方案）：安装 Android 构建环境</p>
        <ol>
          <li>安装 <b>JDK 17</b>（约 <b>300MB</b> 磁盘）</li>
          <li>安装 <b>Android SDK</b>（cmdline-tools + platform-tools + build-tools，约 <b>3GB</b> 磁盘）</li>
          <li>安装 APK 到手机还需 <b>Platform-Tools</b>（含 adb，约 <b>15MB</b>），加入系统 PATH 后可用「📲 一键安装到手机」</li>
        </ol>
      </div>

      <div class="foot">
        <button class="btn" @click="close">我知道了</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.mask {
  position: fixed; inset: 0; z-index: 900;
  background: rgba(0, 0, 0, 0.55);
  display: flex; align-items: center; justify-content: center;
}
.modal {
  width: 560px; max-height: 80vh; overflow-y: auto;
  background: var(--bg-panel); border: 1px solid var(--border-color);
  border-radius: 12px; padding: 20px 24px;
  box-shadow: 0 12px 40px rgba(0, 0, 0, 0.45);
}
h3 { margin: 0 0 10px; font-size: 16px; }
.desc { color: var(--text-muted); font-size: 12.5px; line-height: 1.7; word-break: break-all; }
.sec { margin: 14px 0 6px; font-size: 13px; font-weight: 600; color: var(--text-main); }
ol { margin: 0; padding-left: 20px; color: var(--text-muted); font-size: 12.5px; line-height: 1.9; }
code {
  background: var(--bg-elevated); border: 1px solid var(--border-color);
  border-radius: 4px; padding: 1px 6px; font-size: 11.5px;
}
.foot { display: flex; justify-content: flex-end; margin-top: 18px; }
.btn {
  padding: 7px 18px; border-radius: 8px; cursor: pointer;
  border: 1px solid var(--accent); background: var(--accent); color: #fff; font-size: 13px;
}
.btn:hover { background: var(--accent-hover); }
</style>
