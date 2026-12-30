import {
  deleteSubscription,
  getSubscription,
  insertSubscription,
  listSourceRows,
  listSubscriptions,
  updateSubscription,
} from '../lib/db.js';
import { badRequest, forbidden, notFound, sendOk } from '../lib/router.js';
import { randomId } from '../lib/util.js';
import { countSourcesOf, previewSubscription, syncSubscription } from '../sources/subscribe.js';

/**
 * 书源订阅接口：站长维护一份 legado 书源清单 URL，用户订阅后自动拉取并更新。
 * 所有接口都要求登录，且订阅只对 owner 本人可见/可改（owner_id = user.id）。
 */

function describe(sub, sourceCount) {
  return {
    id: sub.id,
    name: sub.name,
    url: sub.url,
    autoUpdate: Boolean(sub.auto_update),
    lastCheck: sub.last_check || null,
    lastStatus: sub.last_status || null,
    lastError: sub.last_error || null,
    sourceCount: sourceCount ?? 0,
  };
}

/** 各订阅名下的源数量：一次取全量行再分组，避免 N 次查询 */
function countMap(ownerId) {
  const map = new Map();
  for (const row of listSourceRows(ownerId)) {
    if (!row.subscription_id) continue;
    map.set(row.subscription_id, (map.get(row.subscription_id) || 0) + 1);
  }
  return map;
}

function subWithCount(sub) {
  return describe(sub, countSourcesOf(sub));
}

/** 取订阅并校验归属；不存在 404，别人的 403 */
function ownedSubscription(user, id) {
  const sub = getSubscription(String(id || ''));
  if (!sub) throw notFound('订阅不存在');
  if (sub.owner_id !== user.id) throw forbidden('这个订阅不属于你');
  return sub;
}

function normalizeUrl(raw) {
  const url = String(raw || '').trim();
  if (!url) throw badRequest('请填写订阅地址');
  if (!/^https?:\/\//i.test(url)) throw badRequest('订阅地址需要以 http(s):// 开头');
  try {
    const parsed = new URL(url);
    return parsed.href;
  } catch {
    throw badRequest('订阅地址不是合法链接');
  }
}

function defaultName(url) {
  try {
    return `订阅 · ${new URL(url).hostname}`;
  } catch {
    return '我的订阅';
  }
}

export function registerSubscriptionRoutes(router) {
  // 列表
  router.get('/api/subscriptions', async ({ res, user }) => {
    const counts = countMap(user.id);
    const items = listSubscriptions(user.id).map((sub) => describe(sub, counts.get(sub.id) || 0));
    sendOk(res, { items });
  });

  // 新建：立刻同步一次（同步失败也保留订阅行，状态记为 error，便于用户看到原因后重试）
  router.post('/api/subscriptions', async ({ res, body, user }) => {
    const url = normalizeUrl(body?.url);
    const name = String(body?.name || '').trim() || defaultName(url);
    const autoUpdate = body?.autoUpdate === undefined ? true : Boolean(body.autoUpdate);
    const id = `sub-${randomId(6)}`;
    insertSubscription({ id, ownerId: user.id, name, url, autoUpdate });
    const sub = getSubscription(id);
    const result = await syncSubscription({ user, sub });
    const fresh = getSubscription(id) || sub;
    sendOk(res, {
      subscription: subWithCount(fresh),
      imported: result.imported,
      failed: result.failed,
      removed: result.removed || 0,
      remappedBooks: result.remappedBooks || 0,
      ...(result.ok ? {} : { error: result.error }),
    });
  });

  // 重新同步（只针对已存在的订阅，会先删旧源再重建）
  router.post('/api/subscriptions/:id/refresh', async ({ params, res, user }) => {
    const sub = ownedSubscription(user, params.id);
    const result = await syncSubscription({ user, sub });
    if (!result.ok) throw badRequest(result.error || '同步失败');
    const fresh = getSubscription(sub.id) || sub;
    sendOk(res, {
      subscription: subWithCount(fresh),
      imported: result.imported,
      failed: result.failed,
      removed: result.removed || 0,
      remappedBooks: result.remappedBooks || 0,
    });
  });

  // 只抓取 + 解码，不写库
  router.post('/api/subscriptions/:id/test', async ({ params, res, user }) => {
    const sub = ownedSubscription(user, params.id);
    try {
      const preview = await previewSubscription(sub.url);
      sendOk(res, preview);
    } catch (error) {
      sendOk(res, { ok: false, format: null, count: 0, sample: [], error: String(error?.message || error) });
    }
  });

  // 未保存地址的试抓（前端「先测试」用，body: {url}）；同样不写库
  router.post('/api/subscriptions/test', async ({ res, body }) => {
    const url = normalizeUrl(body?.url);
    try {
      const preview = await previewSubscription(url);
      sendOk(res, preview);
    } catch (error) {
      sendOk(res, { ok: false, format: null, count: 0, sample: [], error: String(error?.message || error) });
    }
  });

  // 改名字 / 开关自动更新
  router.patch('/api/subscriptions/:id', async ({ params, body, res, user }) => {
    const sub = ownedSubscription(user, params.id);
    if (body?.name === undefined && body?.autoUpdate === undefined) throw badRequest('没有要修改的字段');
    const updated = updateSubscription(sub.id, {
      name: body?.name === undefined ? undefined : String(body.name).trim() || sub.name,
      autoUpdate: body?.autoUpdate === undefined ? undefined : Boolean(body.autoUpdate),
    });
    if (!updated) throw notFound('订阅不存在');
    sendOk(res, { subscription: subWithCount(updated) });
  });

  // 删除订阅（连带删掉它导入的源）
  router.del('/api/subscriptions/:id', async ({ params, res, user }) => {
    const sub = ownedSubscription(user, params.id);
    const removedSources = countSourcesOf(sub);
    deleteSubscription(sub.id);
    sendOk(res, { deleted: true, removedSources });
  });
}
