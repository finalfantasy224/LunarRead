import { createSourceCtx, sourceRowFor } from '../sources/index.js';
import { importLegadoPayload } from '../sources/importer.js';
import {
  deleteSourceRow,
  getSourceRow,
  insertUserSource,
  listSourceRows,
  updateSourceRow,
} from '../lib/db.js';
import { badRequest, forbidden, notFound, sendOk } from '../lib/router.js';
import { randomId } from '../lib/util.js';

function describe(row) {
  let capabilities = [];
  let note = '';
  try {
    const spec = JSON.parse(row.spec_json || '{}');
    capabilities = spec.capabilities || [];
    note = spec.note || '';
  } catch {
    /* 坏 spec 忽略 */
  }
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    builtin: Boolean(row.builtin),
    enabled: Boolean(row.enabled),
    lang: row.lang,
    capabilities,
    note,
    // 由订阅导入的源带上订阅 id，前端据此打「订阅」徽章
    subscriptionId: row.subscription_id || null,
    // 健康度：最近耗时、成功率、最近失败原因（前端书源页据此标「慢 / 不稳」）
    health: describeHealth(row),
  };
}

function describeHealth(row) {
  const okCount = Number(row.ok_count) || 0;
  const failCount = Number(row.fail_count) || 0;
  const total = okCount + failCount;
  return {
    lastMs: Number.isFinite(row.last_ms) ? row.last_ms : null,
    okCount,
    failCount,
    successRate: total > 0 ? okCount / total : null,
    lastOkAt: row.last_ok_at || null,
    lastErrorAt: row.last_error_at || null,
    lastError: row.last_error || null,
  };
}

export function registerSourceRoutes(router) {
  router.get('/api/sources', async ({ res, user }) => {
    const rows = listSourceRows(user.id);
    sendOk(res, { items: rows.map(describe) });
  });

  router.post('/api/sources/import', async ({ res, body, user }) => {
    const kind = body?.kind === 'opds' ? 'opds' : 'legado';
    const imported = [];
    const failed = [];

    if (kind === 'opds') {
      const url = String(body?.url || '').trim();
      const name = String(body?.name || '').trim() || '我的 OPDS 目录';
      if (!/^https?:\/\//i.test(url)) throw badRequest('OPDS 地址需要以 http(s):// 开头');
      const id = `opds-${randomId(6)}`;
      insertUserSource({
        id,
        ownerId: user.id,
        kind: 'opds',
        name,
        lang: null,
        spec: { url, capabilities: ['search', 'detail', 'explore'] },
      });
      imported.push({ id, name });
      return sendOk(res, { imported, failed });
    }

    // legado 解析与入库统一走 importer，订阅拉取复用同一套规则
    const result = importLegadoPayload({ user, payload: body?.payload });
    sendOk(res, { imported: result.imported, failed: result.failed });
  });

  router.patch('/api/sources/:id', async ({ params, body, res, user }) => {
    const row = sourceRowFor(user, params.id);
    if (!row) throw notFound('书源不存在');
    const updated = updateSourceRow(row.id, {
      name: body?.name === undefined ? undefined : String(body.name).trim() || row.name,
      enabled: body?.enabled,
    });
    sendOk(res, { source: describe(updated) });
  });

  router.del('/api/sources/:id', async ({ params, res, user }) => {
    const row = sourceRowFor(user, params.id);
    if (!row) throw notFound('书源不存在');
    if (row.builtin) throw forbidden('内置书源不能删除，只能停用');
    deleteSourceRow(row.id);
    sendOk(res, {});
  });

  router.get('/api/sources/:id/raw', async ({ params, res, user }) => {
    const row = sourceRowFor(user, params.id);
    if (!row) throw notFound('书源不存在');
    let spec = {};
    try {
      spec = JSON.parse(row.spec_json || '{}');
    } catch {
      spec = {};
    }
    sendOk(res, { source: describe(row), spec });
  });

  router.post('/api/sources/:id/test', async ({ params, res, user }) => {
    const row = sourceRowFor(user, params.id);
    if (!row) throw notFound('书源不存在');
    const { adapterForRow } = await import('../sources/index.js');
    try {
      const adapter = await adapterForRow(row);
      if (!adapter) throw new Error('该类型书源无法加载');
      const ctx = createSourceCtx(row.id, { limit: 3 });
      const started = Date.now();
      let sample = null;
      if (typeof adapter.test === 'function') {
        const result = await adapter.test({ ctx });
        if (result && result.ok === false) throw new Error(result.message || '测试未通过');
        sample = result?.sample || null;
      } else {
        const cards = await adapter.search({ q: 'test', limit: 1, ctx });
        if (!Array.isArray(cards)) throw new Error('搜索没有返回列表');
        sample = cards[0] ? { title: cards[0].title, author: cards[0].author } : null;
      }
      sendOk(res, { ok: true, message: `可用（${Date.now() - started}ms）`, sample });
    } catch (error) {
      sendOk(res, { ok: false, message: String(error?.message || error), sample: null });
    }
  });

  router.get('/api/sources/:id', async ({ params, res, user }) => {
    const row = sourceRowFor(user, params.id);
    if (!row) throw notFound('书源不存在');
    sendOk(res, { source: describe(row) });
  });

  // 供调试：列出全部行的原始信息（不含 spec 细节）
  router.get('/api/sources-debug', async ({ res }) => {
    sendOk(res, { rows: listSourceRows(0).map((row) => ({ id: row.id, kind: row.kind, enabled: row.enabled })) });
  });
}

export { describe as describeSource, getSourceRow };
