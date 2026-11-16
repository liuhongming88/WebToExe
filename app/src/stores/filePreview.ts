// 全局文件预览 store：聊天流路径、输入胶囊、产物列表共用同一个 Lightbox / 只读面板。
// 挂载点只有一个（MainLayout 里的 FilePreviewHost），任何组件调 show(path) 即可。
import { defineStore } from "pinia";
import { api, errMsg, type LocalFilePreview } from "../api/invoke";

export const useFilePreviewStore = defineStore("filePreview", {
  state: () => ({
    open: false,
    loading: false,
    error: "",
    /** 最近一次请求的路径：预览失败（如超大图片）时仍可用系统程序打开 */
    requestedPath: "",
    data: null as LocalFilePreview | null,
  }),
  actions: {
    /** 打开预览：图片走 Lightbox，文本/代码走只读面板，其它给出「系统打开」引导 */
    async show(path: string) {
      if (!path) return;
      this.open = true;
      this.loading = true;
      this.error = "";
      this.requestedPath = path;
      this.data = null;
      try {
        this.data = await api.previewLocalFile(path);
      } catch (e) {
        this.error = errMsg(e);
      } finally {
        this.loading = false;
      }
    },
    close() {
      this.open = false;
      this.loading = false;
      this.error = "";
      this.requestedPath = "";
      this.data = null;
    },
    /** 图片/文本预览面板里的「系统打开」：交给默认软件 */
    async openWithSystem(): Promise<string> {
      const p = this.data?.path || this.requestedPath;
      if (!p) return "";
      try {
        await api.openLocalPath(p);
        return "";
      } catch (e) {
        return errMsg(e);
      }
    },
    /** 打开所在目录（文件会在资源管理器中选中） */
    async reveal(): Promise<string> {
      const p = this.data?.path || this.requestedPath;
      if (!p) return "";
      try {
        await api.revealLocalPath(p);
        return "";
      } catch (e) {
        return errMsg(e);
      }
    },
  },
});
