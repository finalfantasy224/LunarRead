import { getSetting, setSetting } from '../lib/db.js';
import { forbidden, sendOk } from '../lib/router.js';

export function registerSettingsRoutes(router) {
  router.get('/api/settings', async ({ res }) => {
    sendOk(res, {
      allowRegistration: Boolean(getSetting('allowRegistration', true)),
      version: '0.1.0',
    });
  });

  router.put('/api/settings', async ({ body, res, user }) => {
    if (user.role !== 'admin') throw forbidden('只有管理员可以修改站点设置');
    if (body && Object.hasOwn(body, 'allowRegistration')) {
      setSetting('allowRegistration', Boolean(body.allowRegistration));
    }
    sendOk(res, { allowRegistration: Boolean(getSetting('allowRegistration', true)) });
  });
}
