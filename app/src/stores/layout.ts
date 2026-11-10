// 中栏「动态智能分屏」开关：代码预览 / 日志 / 构建产物由左侧工具栏控制显隐。
// 只存纯 UI 偏好（localStorage 持久化），不承载业务数据。
import { defineStore } from "pinia";

const LS_CODE = "webtoexe.layout.showCode";
const LS_LOG = "webtoexe.layout.showLog";
const LS_ARTIFACTS = "webtoexe.layout.showArtifacts";

function readBool(key: string, fallback: boolean): boolean {
  const v = localStorage.getItem(key);
  return v === null ? fallback : v === "1";
}

export const useLayoutStore = defineStore("layout", {
  state: () => {
    const codeOn = readBool(LS_CODE, true);
    const logOn = readBool(LS_LOG, true);
    // 两个面板都被关掉时右栏只剩一片空白（异常持久化状态），回落默认全开，避免「右侧栏消失」
    const blankRight = !codeOn && !logOn;
    return {
      /** 是否显示代码预览（默认开） */
      showCode: blankRight ? true : codeOn,
      /** 是否显示执行日志（默认开，占下半区一半高度） */
      showLog: blankRight ? true : logOn,
      /** 是否显示构建产物（默认关，开启后与代码预览上下分屏） */
      showArtifacts: readBool(LS_ARTIFACTS, false),
    };
  },
  actions: {
    toggleCode() {
      this.showCode = !this.showCode;
    },
    toggleLog() {
      this.showLog = !this.showLog;
    },
    toggleArtifacts() {
      this.showArtifacts = !this.showArtifacts;
    },
  },
});

/** 分屏开关持久化：组件里任意方式修改状态都会被 $subscribe 捕获并落盘 */
export function watchLayoutPersist() {
  const store = useLayoutStore();
  store.$subscribe((_mutation, state) => {
    localStorage.setItem(LS_CODE, state.showCode ? "1" : "0");
    localStorage.setItem(LS_LOG, state.showLog ? "1" : "0");
    localStorage.setItem(LS_ARTIFACTS, state.showArtifacts ? "1" : "0");
  });
}
