// 👦 儿童模式（极简模式）：把平台变成「自然语言版 Scratch」。
// 开启后隐藏执行日志 / 代码预览等硬核面板，主界面只剩大输入框 + 游戏大厅。
// 同时自动锁定 kid_game_ui 技能：孩子做出来的必须是高颜值 H5 小游戏（套 WebView 壳成 exe），
// 绝不弹控制台黑框，也绝不走 C++/APK 链路。
import { defineStore } from "pinia";
import { useSkillsStore } from "./skills";

/** 进入儿童模式前的大人技能，退出时还原 */
const LS_PREV_SKILL = "webtoexe.kidmode.prevSkill";
/** 儿童模式强制使用的内置技能（马卡龙果冻风 H5 小游戏） */
const KID_SKILL = "kid_game_ui";

export const useKidmodeStore = defineStore("kidmode", {
  state: () => ({
    // 冷启动固定进入专业模式：不恢复上次的儿童/开发者模式
    enabled: false,
  }),
  actions: {
    async toggle(): Promise<void> {
      await this.set(!this.enabled);
    },
    async set(on: boolean): Promise<void> {
      this.enabled = on;
      // 运行时窗口图标由 MainLayout 统一监听三模式状态后切换
      const skills = useSkillsStore();
      await skills.ensure();
      if (on) {
        // 锁定儿童游戏技能并记住之前的技能；本来就在用时无需记忆
        if (skills.current !== KID_SKILL && skills.list.some((s) => s.name === KID_SKILL)) {
          localStorage.setItem(LS_PREV_SKILL, skills.current);
        } else {
          // 已在儿童游戏技能：清掉上次遗留的记忆，避免退出时还原成上一个会话的旧技能
          localStorage.removeItem(LS_PREV_SKILL);
        }
        // select 会切到手动模式：儿童模式绝不走自动识别，避免孩子做出控制台黑框 / APK
        if (skills.list.some((s) => s.name === KID_SKILL))
          await skills.select(KID_SKILL, false);
      } else {
        const prev = localStorage.getItem(LS_PREV_SKILL);
        localStorage.removeItem(LS_PREV_SKILL);
        if (prev && prev !== skills.current && skills.list.some((s) => s.name === prev)) {
          await skills.select(prev, false);
        } else {
          // 没有需要还原的技能：退回默认的「✨ 自动识别」
          skills.selectAuto();
        }
      }
    },
  },
});
