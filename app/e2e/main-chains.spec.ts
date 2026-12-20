import { test, expect, type Page } from "@playwright/test";

/**
 * 5 条主链：壳层挂载 / 路由往返 / 档位切换 / 控制坞菜单 / 坞常驻动作。
 *
 * 覆盖的是**接线层**：组件树能不能挂起来、点击能不能走到 store 与路由。
 * 纯函数与契约已在 3262 个 vitest 用例里，但「组件挂载失败 → 整页白屏」
 * 这类问题只有真浏览器能抓到。
 *
 * 浏览器预览没有 `__TAURI_INTERNALS__`，平台走 DESKTOP=false 降级分支，
 * 所有 IPC 都被 isTauriReady 拦下 —— 所以这里断言的是 UI 骨架与状态流转，
 * 不断言任何后端产物（那属于真机冒烟）。
 */

/** 等壳层挂载：标题栏出现即说明 App/MainLayout 整棵树没在 setup 阶段炸掉 */
async function bootShell(page: Page) {
  await page.goto("/");
  await expect(page.locator(".tb")).toBeVisible();
}

test.describe("主链", () => {
  test("1. 启动：标题栏与左栏品牌区挂载，无白屏", async ({ page }) => {
    await bootShell(page);
    await expect(page.locator(".tb-name")).toHaveText("WebToExeLhm");
    await expect(page.locator(".rail-brand-main")).toHaveText("WebToExeLhm");
    // 主题令牌已生效：<html data-theme> 必须是 dark/light 之一（否则是首帧闪白的根因）
    const theme = await page.evaluate(() => document.documentElement.dataset.theme);
    expect(["dark", "light"]).toContain(theme);
  });

  test("2. 路由往返：工作台 → 全局设置 → 返回工作台", async ({ page }) => {
    await bootShell(page);
    await page.locator('button.rail-btn.bottom[title="全局设置"]').click();
    await expect(page).toHaveURL(/#\/settings$/);
    await expect(page.getByRole("heading", { name: "全局设置" })).toBeVisible();
    await page.locator('a.sh-home[title="返回工作台"]').click();
    await expect(page.locator(".rail-brand-main")).toBeVisible();
  });

  test("3. 档位切换：专业 → 开发者，中栏换成 API 终端", async ({ page }) => {
    await bootShell(page);
    await page.locator('[role="tab"][title^="开发者模式"]').click();
    await expect(page.locator(".dev")).toBeVisible();
    // 终端自己的标题栏在，说明 DevTerminal 整棵子树挂起来了
    await expect(page.locator(".dev .dev-head")).toBeVisible();
    await page.locator('[role="tab"][title^="专业模式"]').click();
    await expect(page.locator(".dev")).toBeHidden();
  });

  test("4. 控制坞「更多」菜单：打开出现快捷指令分组，再点收起", async ({ page }) => {
    await bootShell(page);
    const more = page.locator('button[title^="更多："]');
    await more.click();
    const pop = page.locator(".dk-pop.wide");
    await expect(pop).toBeVisible();
    await expect(pop.getByText("快捷指令", { exact: true })).toBeVisible();
    await more.click();
    await expect(pop).toBeHidden();
  });

  test("5. 坞常驻动作：圆桌辩论开关切换，状态回写到按钮提示", async ({ page }) => {
    await bootShell(page);
    const debate = page.locator('[aria-label="圆桌辩论"]');
    await expect(debate).toBeVisible();
    const before = await debate.getAttribute("title");
    await debate.click();
    await expect(debate).not.toHaveAttribute("title", before ?? "");
    await debate.click();
    await expect(debate).toHaveAttribute("title", before ?? "");
  });
});
