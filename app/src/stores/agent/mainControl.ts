// agent store 的「主脑互斥锁 + 插件唤醒」action 簇。
// 工厂返回方法对象，主 store actions 里 `...createMainControlActions()` 展开。
// 纯 state 操作，无外部 store 依赖（最干净簇，验证工厂模式在纯 state 簇上的适用性）。
/** 本簇用到的 store 上下文（仅声明所需成员，避免依赖 agent.ts 类型造成循环） */
export interface MainControlCtx {
  mainTabId: string | null;
  wokenPlugins: { id: string; name: string }[];
}

export function createMainControlActions() {
  return {
    /**
     * 尝试获取主脑互斥锁（过渡方案 V6.2.0）：仅当当前无任何 Tab 运行主脑时成功。
     * @returns true = 拿到锁（调用方应开始主脑调度）；false = 已有其他 Tab 在运行。
     */
    tryAcquireMain(this: MainControlCtx, tabId: string): boolean {
      if (this.mainTabId !== null && this.mainTabId !== tabId) {
        // 已有其他 Tab 在运行主脑 → 拒绝，调用方负责弹窗提示
        return false;
      }
      this.mainTabId = tabId;
      return true;
    },

    /** 释放主脑互斥锁：主脑结束（成功或失败）时调用，允许其他 Tab 启动。 */
    releaseMain(this: MainControlCtx, tabId: string): void {
      if (this.mainTabId === tabId) this.mainTabId = null;
    },

    /** V6.3 插件唤醒：主脑按需加载某插件全文后，前端呼吸灯点亮该插件。
     *  去重按 id；最新唤醒的排最前；无 name 时回退显示 id。 */
    wakePlugin(this: MainControlCtx, pluginId: string, name?: string): void {
      const display = (name || pluginId || "未知插件").trim();
      const idx = this.wokenPlugins.findIndex((p) => p.id === pluginId);
      if (idx >= 0) this.wokenPlugins.splice(idx, 1);
      this.wokenPlugins.unshift({ id: pluginId, name: display });
    },

    /** 清除唤醒指示（任务结束 / 用户手动关闭）。 */
    clearWokenPlugins(this: MainControlCtx): void {
      this.wokenPlugins = [];
    },
  };
}
