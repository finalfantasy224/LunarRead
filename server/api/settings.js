import { forbidden, sendOk } from '../lib/router.js';
import { publicSite, readSite, writeSite } from '../lib/site.js';

/**
 * 兼容入口：早期前端只认识 /api/settings。
 * 现在读写都委托给 lib/site.js，与 /api/admin/site 共用同一份存储与校验。
 */
export function registerSettingsRoutes(router) {
  router.get('/api/settings', async ({ res }) => {
    const site = readSite();
    sendOk(res, {
      allowRegistration: site.allowRegistration,
      siteName: site.siteName,
      announcement: site.announcement,
      searchCacheTtlHours: site.searchCacheTtlHours,
      chapterCacheDays: site.chapterCacheDays,
      version: '0.1.0',
    });
  });

  router.put('/api/settings', async ({ body, res, user }) => {
    if (user.role !== 'admin') throw forbidden('只有管理员可以修改站点设置');
    // 旧接口只允许改注册开关，其它字段请走 /api/admin/site
    const site = writeSite({ allowRegistration: body?.allowRegistration });
    sendOk(res, { allowRegistration: site.allowRegistration });
  });

  // 公开读取站点名与公告（登录页、外壳都会用到）
  router.get('/api/site', async ({ res }) => sendOk(res, publicSite()), { public: true });
}
