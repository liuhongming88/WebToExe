// 🧮 小棒讲解：把「进位加法 / 退位减法」拆成可一步一步看的动作。
//
// 只做纯计算与步骤编排，方便单测；
// 组件负责把每步渲染成「成捆的小棒 + 散根的小棒」，孩子点「下一步」看变化。
// 约定：10 根单棒捆成 1 捆（十位）；进位 = 单棒满十捆走，退位 = 拆一捆十变 10 根。

export type StickOp = "add" | "sub";

export interface StickStep {
  /** 步骤短标题（显示在讲解卡顶部） */
  title: string;
  /** 给孩子看的一句话解释 */
  desc: string;
  /** 当前竖着的整捆（每捆 10 根） */
  tens: number;
  /** 当前散着的单根 */
  ones: number;
  /** 本步强调区域：单根 / 捆 / 十位 / 结果 */
  focus: "ones" | "bundle" | "tens" | "result" | "all";
  /** 是否已到最终结果 */
  done: boolean;
}

export interface StickPlan {
  a: number;
  b: number;
  op: StickOp;
  answer: number;
  steps: StickStep[];
}

const clampInt = (n: number): number => {
  const v = Math.floor(Number.isFinite(n) ? n : 0);
  return Math.max(0, Math.min(99, v));
};

/** 生成讲解步骤：加法演示进位，减法演示退位（不够减时拆捆）。 */
export function buildStickPlan(rawA: number, rawB: number, op: StickOp): StickPlan {
  let a = clampInt(rawA);
  let b = clampInt(rawB);
  // 减法不允许出现负数：被减数小于减数时交换，避免给孩子看「不够拿」
  if (op === "sub" && b > a) [a, b] = [b, a];
  const at = Math.floor(a / 10);
  const ao = a % 10;
  const bt = Math.floor(b / 10);
  const bo = b % 10;

  if (op === "add") {
    const onesSum = ao + bo;
    const carry = Math.floor(onesSum / 10);
    const onesLeft = onesSum % 10;
    const tensSum = at + bt + carry;
    const answer = a + b;
    const steps: StickStep[] = [
      {
        title: "1. 摆一摆",
        desc: `先摆出 ${a}（${at} 捆 + ${ao} 根），再摆出 ${b}（${bt} 捆 + ${bo} 根）。`,
        tens: at + bt,
        ones: onesSum,
        focus: "all",
        done: false,
      },
      {
        title: "2. 单根合起来",
        desc: `${ao} 根 + ${bo} 根 = ${onesSum} 根。先只看个位，别急着算十位。`,
        tens: at + bt,
        ones: onesSum,
        focus: "ones",
        done: false,
      },
      carry > 0
        ? {
            title: "3. 满十就捆起来",
            desc: `${onesSum} 根里有 10 根，捆成 1 捆送到十位（这就是进位），剩下 ${onesLeft} 根。`,
            tens: at + bt + 1,
            ones: onesLeft,
            focus: "bundle",
            done: false,
          }
        : {
            title: "3. 单根没满十",
            desc: `${onesSum} 根不到 10 根，不用进位，单根就留 ${onesLeft} 根。`,
            tens: at + bt,
            ones: onesLeft,
            focus: "ones",
            done: false,
          },
      {
        title: "4. 十位相加",
        desc: `${at} 捆 + ${bt} 捆${carry ? " + 新捆的 1 捆" : ""} = ${tensSum} 捆，也就是 ${tensSum * 10}。`,
        tens: tensSum,
        ones: onesLeft,
        focus: "tens",
        done: false,
      },
      {
        title: "5. 合起来",
        desc: `${tensSum} 捆 + ${onesLeft} 根 = ${answer}。所以 ${a} + ${b} = ${answer}。`,
        tens: tensSum,
        ones: onesLeft,
        focus: "result",
        done: true,
      },
    ];
    return { a, b, op, answer, steps };
  }

  // 减法：a >= b（上面已保证）
  const needBorrow = ao < bo;
  const answer = a - b;
  const tensAfterBorrow = needBorrow ? at - 1 : at;
  const onesAfterBorrow = needBorrow ? ao + 10 : ao;
  const onesLeft = onesAfterBorrow - bo;
  const tensLeft = tensAfterBorrow - bt;
  const steps: StickStep[] = [
    {
      title: "1. 摆一摆",
      desc: `先摆出 ${a}（${at} 捆 + ${ao} 根），要从里面拿走 ${b}（${bt} 捆 + ${bo} 根）。`,
      tens: at,
      ones: ao,
      focus: "all",
      done: false,
    },
  ];
  if (needBorrow) {
    steps.push(
      {
        title: "2. 个位不够减",
        desc: `${ao} 根不够拿走 ${bo} 根。拆开 1 捆十，变成 10 根单根，现在单根有 ${ao} + 10 = ${onesAfterBorrow} 根。`,
        tens: tensAfterBorrow,
        ones: onesAfterBorrow,
        focus: "bundle",
        done: false,
      },
      {
        title: "3. 从单根里拿走",
        desc: `从 ${onesAfterBorrow} 根里拿走 ${bo} 根，还剩 ${onesLeft} 根。`,
        tens: tensAfterBorrow,
        ones: onesLeft,
        focus: "ones",
        done: false,
      },
    );
  } else {
    steps.push(
      {
        title: "2. 单根直接拿走",
        desc: `个位够减：${ao} 根拿走 ${bo} 根，还剩 ${onesLeft} 根，不用拆捆。`,
        tens: at,
        ones: onesLeft,
        focus: "ones",
        done: false,
      },
    );
  }
  steps.push(
    {
      title: `${needBorrow ? 4 : 3}. 十位再相减`,
      desc: `${tensAfterBorrow} 捆拿走 ${bt} 捆，还剩 ${tensLeft} 捆，也就是 ${tensLeft * 10}。`,
      tens: tensLeft,
      ones: onesLeft,
      focus: "tens",
      done: false,
    },
    {
      title: `${needBorrow ? 5 : 4}. 合起来`,
      desc: `${tensLeft} 捆 + ${onesLeft} 根 = ${answer}。所以 ${a} - ${b} = ${answer}。`,
      tens: tensLeft,
      ones: onesLeft,
      focus: "result",
      done: true,
    },
  );
  return { a, b, op, answer, steps };
}

/** 面板上的快捷例题：一眼能看出进位/退位。 */
export const STICK_PRESETS: Array<{ label: string; a: number; b: number; op: StickOp }> = [
  { label: "8 + 7", a: 8, b: 7, op: "add" },
  { label: "9 + 6", a: 9, b: 6, op: "add" },
  { label: "27 + 15", a: 27, b: 15, op: "add" },
  { label: "32 − 15", a: 32, b: 15, op: "sub" },
  { label: "41 − 27", a: 41, b: 27, op: "sub" },
  { label: "52 − 38", a: 52, b: 38, op: "sub" },
];
