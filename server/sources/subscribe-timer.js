import { listSubscriptionsDue } from '../lib/db.js';
import { syncSubscription } from './subscribe.js';

/**
 * 订阅自动更新定时器：每 interval 扫一遍「到期该更新」的订阅（listSubscriptionsDue(6) 的含义是
 * 6 小时内没检查过的都算到期），逐个串行同步，单个失败不影响其它。
 * 串行而不是并发：订阅地址可能同一个站点，并发抓取既慢又容易被反爬。
 */

let timer = null;
let running = false;

/** 跑一轮检查；同一次执行内防重入（定时器可能在上一次还没跑完时又触发） */
export async function runSubscriptionSweep() {
  if (running) {
    console.log('[subscriptions] 上一轮检查还没结束，跳过本次');
    return { skipped: true, checked: 0 };
  }
  running = true;
  let checked = 0;
  try {
    const due = listSubscriptionsDue(6);
    if (due.length === 0) return { skipped: false, checked: 0 };
    console.log(`[subscriptions] 待更新订阅 ${due.length} 个`);
    for (const sub of due) {
      checked += 1;
      try {
        const result = await syncSubscription({ user: { id: sub.owner_id }, sub });
        if (result.ok) {
          console.log(
            `[subscriptions] ${sub.name} 同步完成：导入 ${result.imported.length} 个，失败 ${result.failed.length} 个，替换旧源 ${result.removed} 个`,
          );
        } else {
          console.log(`[subscriptions] ${sub.name} 同步失败：${result.error}`);
        }
      } catch (error) {
        console.log(`[subscriptions] ${sub.name} 同步异常：${error?.message || error}`);
      }
    }
    return { skipped: false, checked };
  } catch (error) {
    console.log(`[subscriptions] 本轮检查出错：${error?.message || error}`);
    return { skipped: false, checked };
  } finally {
    running = false;
  }
}

/** 启动定时器（默认 30 分钟一轮）；重复调用会先停掉旧的 */
export function startSubscriptionTimer({ intervalMs = 30 * 60 * 1000 } = {}) {
  stopSubscriptionTimer();
  timer = setInterval(() => {
    runSubscriptionSweep().catch((error) => console.log(`[subscriptions] 定时任务异常：${error?.message || error}`));
  }, intervalMs);
  // 不要因为这个定时器阻止进程退出
  timer.unref?.();
  console.log(`[subscriptions] 自动更新已启动，间隔 ${Math.round(intervalMs / 1000)}s`);
  return timer;
}

export function stopSubscriptionTimer() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}
