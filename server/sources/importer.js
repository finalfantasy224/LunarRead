import crypto from 'node:crypto';
import { getSourceRow, insertUserSource, updateSourceSpec } from '../lib/db.js';
import { badRequest } from '../lib/router.js';
import { randomId } from '../lib/util.js';

/**
 * Legado 书源入库器。
 * 从 api/sources.js 的导入逻辑抽出来，供「手动导入」和「订阅拉取」两条链路复用。
 * 订阅导入使用「稳定 id」（由 bookSourceUrl 派生）：
 * 同一份订阅刷新后 id 不变，书架里的书不会变成孤儿。
 */

/** 把请求体里的 payload 规整成数组：支持 JSON 字符串、单对象、数组、{sources|bookSources} 包裹 */
export function parseLegadoPayload(payload) {
  let value = payload;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      throw badRequest('书源不是合法 JSON');
    }
  }
  if (!value) throw badRequest('没有收到书源内容');
  let list = Array.isArray(value) ? value : [value];
  if (!Array.isArray(value)) {
    const wrapped = value.sources || value.bookSources;
    if (Array.isArray(wrapped)) list = wrapped;
  }
  list = list.filter((item) => item && typeof item === 'object');
  if (list.length === 0) throw badRequest('书源列表为空');
  if (list.length > 200) throw badRequest('一次最多导入 200 个书源');
  return list;
}

/** 校验并整理单个 legado 书源；不合法时抛中文原因（由调用方收集到 failed） */
export function prepareLegadoSource(raw) {
  const name = String(raw?.bookSourceName || '').trim();
  if (!name) throw new Error('缺少 bookSourceName');
  if (!raw?.searchUrl && !raw?.ruleSearch?.bookList) throw new Error('缺少 searchUrl / ruleSearch');
  if (!raw?.ruleToc?.chapterList && !raw?.ruleContent?.content) throw new Error('缺少目录或正文规则');
  if (raw.enabled === false) throw new Error('该书源标记为已停用');

  const url = String(raw.bookSourceUrl || '').trim();
  const spec = {
    ...raw,
    capabilities: raw.ruleContent?.content ? ['search', 'detail', 'chapter'] : ['search', 'detail'],
    note: `Legado 书源 · ${url || '未知站点'}`,
  };
  const lang = raw.bookSourceLanguage === 'zh' || !raw.bookSourceLanguage ? 'zh' : raw.bookSourceLanguage;
  return { name, url, lang, spec };
}

/** 由站点地址派生稳定 id：同一订阅里同一站点刷新后不变 */
export function buildSourceId({ subscriptionId, url, name }) {
  const key = String(url || name || '').trim().toLowerCase();
  const hash = crypto.createHash('sha1').update(key).digest('hex').slice(0, 10);
  if (!subscriptionId) return `legado-${hash}`;
  const short = String(subscriptionId).replace(/^sub-?/, '').slice(0, 6) || 'sub';
  return `legado-${short}-${hash}`;
}

/** 单条入库（已存在则更新内容，保留启用状态） */
function upsertOne({ user, prepared, id, subscriptionId }) {
  const existing = getSourceRow(id);
  if (existing && existing.owner_id === user.id) {
    updateSourceSpec(id, { name: prepared.name, spec: prepared.spec, lang: prepared.lang });
  } else {
    insertUserSource({
      id,
      ownerId: user.id,
      kind: 'legado',
      name: prepared.name,
      lang: prepared.lang,
      spec: prepared.spec,
      subscriptionId,
    });
  }
  return { id, name: prepared.name, updated: Boolean(existing) };
}

/**
 * 导入一份 legado 书源数据。
 * - 手动导入：每次生成随机 id（与旧行为一致）
 * - 订阅导入：按 bookSourceUrl 生成稳定 id，重复导入会就地更新
 * @returns {{ imported: {id:string,name:string}[], failed: {name:string,error:string}[] }}
 */
export function importLegadoPayload({ user, payload, subscriptionId = null }) {
  if (!user?.id) throw badRequest('未登录');
  const list = parseLegadoPayload(payload);
  const imported = [];
  const failed = [];
  for (const [index, raw] of list.entries()) {
    try {
      const prepared = prepareLegadoSource(raw);
      const id = subscriptionId
        ? buildSourceId({ subscriptionId, url: prepared.url, name: prepared.name })
        : `legado-${randomId(6)}`;
      imported.push(upsertOne({ user, prepared, id, subscriptionId }));
    } catch (error) {
      const name = String(raw?.bookSourceName || '').trim();
      failed.push({ name: name || `第 ${index + 1} 条`, error: String(error?.message || error) });
    }
  }
  return { imported, failed };
}

export { upsertOne };
