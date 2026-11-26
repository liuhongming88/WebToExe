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
        <p class="sec">方式一（推荐）：编译仓库内置的壳工程</p>
        <ol>
          <li>确认已装 <b>JDK 17</b>（约 300MB）和 <b>Android SDK</b>（约 3GB），并设置 <code>ANDROID_HOME</code></li>
          <li>在项目根目录执行：<code>powershell -ExecutionPolicy Bypass -File toolchains\android-shell\build.ps1</code></li>
          <li>脚本会自动编译并把 <code>apk-template.apk</code> 放到 <code>%APPDATA%/WebToExeLhm/toolchains/android/</code></li>
        </ol>

        <p class="sec">方式二（不用命令行）：Android Studio 手动构建</p>
        <ol>
          <li>用 Android Studio 打开仓库里的 <code>toolchains/android-shell</code> 目录</li>
          <li>点 Build → Build APK(s)，得到 <code>app/build/outputs/apk/debug/app-debug.apk</code></li>
          <li>把它重命名为 <code>apk-template.apk</code>，放入 <code>%APPDATA%/WebToExeLhm/toolchains/android/</code></li>
        </ol>

        <p class="sec">方式三：安装到手机（可选）</p>
        <ol>
          <li>安装 <b>Platform-Tools</b>（含 adb，约 <b>15MB</b>），加入系统 PATH 后即可用「📲 一键安装到手机」</li>
        </ol>
        <p class="note">壳工程内置 assets/www/index.html 占位页，打包时平台只替换这个文件，不动任何代码。</p>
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
  width: 560px; max-height: calc(80vh / var(--ui-scale, 1)); overflow-y: auto;
  background: var(--bg-panel); border: 1px solid var(--border-color);
  border-radius: 12px; padding: 20px 24px;
  box-shadow: 0 12px 40px rgba(0, 0, 0, 0.45);
}
h3 { margin: 0 0 10px; font-size: 16px; }
.desc { color: var(--text-muted); font-size: var(--fs-13); line-height: 1.7; word-break: break-all; }
.sec { margin: 14px 0 6px; font-size: 13px; font-weight: 600; color: var(--text-main); }
ol { margin: 0; padding-left: 20px; color: var(--text-muted); font-size: var(--fs-13); line-height: 1.9; }
code {
  background: var(--bg-elevated); border: 1px solid var(--border-color);
  border-radius: 4px; padding: 1px 6px; font-size: var(--fs-12);
}
.note { margin: 12px 0 0; font-size: 12px; color: var(--text-muted); line-height: 1.7; }
.foot { display: flex; justify-content: flex-end; margin-top: 18px; }
.btn {
  padding: 7px 18px; border-radius: 8px; cursor: pointer;
  border: 1px solid var(--accent); background: var(--accent); color: #fff; font-size: 13px;
}
.btn:hover { background: var(--accent-hover); }
</style>
