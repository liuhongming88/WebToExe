// 第三方扩展环境（OpenCV / FFmpeg）配置状态：供 SettingsView 引导中心与 EnvGuideModal 共用。
import { defineStore } from "pinia";
import { api, errMsg, type ExtEnvInfo } from "../api/invoke";

export const useEnvsStore = defineStore("envs", {
  state: () => ({
    /** 扩展环境列表（不含 Qt，Qt 走 qt_env.json） */
    list: [] as ExtEnvInfo[],
    loaded: false,
    busy: "",
    msg: "",
  }),
  actions: {
    async refresh() {
      try {
        this.list = await api.getExtEnvs();
      } catch {
        this.list = [];
      }
      this.loaded = true;
    },
    /** 保存配置：成功返回 { root, corrected? }，失败返回错误信息 */
    async save(lib: string, root: string): Promise<{ ok: boolean; msg: string; corrected?: string | null }> {
      if (this.busy) return { ok: false, msg: "正在保存中…" };
      this.busy = lib;
      try {
        const r = await api.saveExtEnv(lib, root);
        await this.refresh();
        return { ok: true, msg: `已配置：${r.root}`, corrected: r.corrected };
      } catch (e) {
        return { ok: false, msg: errMsg(e) };
      } finally {
        this.busy = "";
      }
    },
  },
});
