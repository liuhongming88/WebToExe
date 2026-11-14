import { createPinia } from "pinia";

/** 全局唯一 Pinia 实例：main.ts 挂载与 router.ts 守卫共用同一实例，
    否则守卫里 useWebchatStore() 拿不到 active pinia。 */
export const pinia = createPinia();
