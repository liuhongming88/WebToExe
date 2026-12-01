// 开发者网关流式增量「心跳」。
//
// 背景（V9.0.0 真机定位）：toolLoop 的单轮守门员原本是「固定 150 秒绝对超时」，
// 一旦模型流式生成一个完整 HTML 大屏（>150s）就会被当成「无响应」杀掉，
// 表现为用户看到的「点了没任何反应」。而实际上模型一直在吐字、只是还没生成完。
//
// 这类判定必须区分「静默卡死」与「持续在输出」：
//  - 每收到一段 dev-stream 增量就记一次时间戳（本模块）；
//  - 守门员只以「最近一次活动」为起点算静默时长，只要还在吐字就续命；
//  - 再加一个总时长硬上限兜底，防止极端情况下无限续命。
//
// 放在独立模块里，避免 toolLoop ↔ devmode 的循环依赖。
let lastAt = 0;

/** 收到一段流式增量时调用（devmode 的 onDevStream 回调里）。 */
export function markDevStreamBeat(): void {
  lastAt = Date.now();
}

/** 最近一次流式增量时间戳（ms，0 表示本轮从未收到增量）。 */
export function lastDevStreamBeatAt(): number {
  return lastAt;
}

/**
 * 重置心跳（新一轮任务 / 清空终端时调用）。
 * 否则看门狗会读到上一个任务残留的旧时间戳，把「本轮卡死」误判为「仍在输出」。
 */
export function resetDevStreamBeat(): void {
  lastAt = 0;
}
