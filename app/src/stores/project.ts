// 项目 store：当前项目、校验结果。
import { defineStore } from "pinia";
import { api, errMsg } from "../api/invoke";
import { useSkillsStore } from "./skills";

interface ProjectState {
  root: string | null;
  valid: boolean | null;
  entryFiles: string[];
  errors: string[];
  /** 系统目录选择框打开中：防止重复点击 / 代码事件连续触发时弹出多个对话框 */
  picking: boolean;
}

export const useProjectStore = defineStore("project", {
  state: (): ProjectState => ({
    root: null,
    valid: null,
    entryFiles: [],
    errors: [],
    picking: false,
  }),
  actions: {
    async pick() {
      if (this.picking) return;
      this.picking = true;
      try {
        const r = await api.pickProjectDir();
        if (r.path) {
          // rfd 返回的路径可能带 \\?\ 长路径前缀，清理后再使用/展示
          this.root = r.path.replace(/^\\\\\?\\/, "");
          await this.validate();
          void this.recordOpen();
        }
      } finally {
        this.picking = false;
      }
    },
    /** 切回历史项目：设置根目录并校验（技能恢复/预览恢复由调用方负责） */
    async open(path: string): Promise<"ok" | "invalid" | "unusable"> {
      this.root = path.replace(/^\\\\\?\\/, "");
      const state = await this.validate();
      if (state !== "unusable") void this.recordOpen();
      return state;
    },
    /** 记录到最近项目（workspace.json）；note 为空时后端保留旧状态。失败不影响主流程 */
    async recordOpen(note = "") {
      if (!this.root) return;
      try {
        await api.recordProjectOpen(this.root, useSkillsStore().current, note);
      } catch {
        // 工作区记忆落盘失败不影响主流程
      }
    },
    /**
     * 校验当前项目根。返回：
     * - "ok"       目录合法且 src/ 下已有源文件
     * - "invalid"  目录存在但缺源文件（写入 main.cpp 后会自然变 ok）
     * - "unusable" 目录不存在/不可访问（必须先重新选择）
     */
    async validate(): Promise<"ok" | "invalid" | "unusable"> {
      if (!this.root) return "unusable";
      try {
        const v = await api.validateCppProject(this.root);
        this.valid = v.ok;
        this.entryFiles = v.entry_files;
        this.errors = v.errors;
        return v.ok ? "ok" : "invalid";
      } catch (e) {
        // validate_cpp_project 在目录不存在时直接抛 PROJECT_NOT_FOUND
        this.valid = false;
        this.entryFiles = [];
        this.errors = [errMsg(e)];
        return "unusable";
      }
    },
  },
});
