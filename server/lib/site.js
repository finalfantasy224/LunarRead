import { getSetting, setSetting } from './db.js';

/**
 * 站点级设置的唯一读写入口。
 * 以前 /api/settings 和 /api/admin/site 各写各的，容易两边不一致；
 * 现在都走这里，顺便把默认值与取值范围收敛到一处。
 */

export const SITE_DEFAULTS = {
  siteName: '月读 LunarRead',
  announcement: '',
  allowRegistration: true,
  searchCacheTtlHours: 10,
  chapterCacheDays: 14,
};

const KEYS = {
  siteName: 'siteName',
  announcement: 'announcement',
  allowRegistration: 'allowRegistration',
  searchCacheTtlHours: 'searchCacheTtlHours',
  chapterCacheDays: 'chapterCacheDays',
};

export function readSite() {
  return {
    siteName: String(getSetting(KEYS.siteName, SITE_DEFAULTS.siteName) || SITE_DEFAULTS.siteName),
    announcement: String(getSetting(KEYS.announcement, SITE_DEFAULTS.announcement) || ''),
    allowRegistration: Boolean(getSetting(KEYS.allowRegistration, SITE_DEFAULTS.allowRegistration)),
    searchCacheTtlHours: clampNumber(getSetting(KEYS.searchCacheTtlHours, SITE_DEFAULTS.searchCacheTtlHours), 0, 168, 10),
    chapterCacheDays: clampNumber(getSetting(KEYS.chapterCacheDays, SITE_DEFAULTS.chapterCacheDays), 0, 365, 14),
  };
}

/** 只接受已知字段，其余忽略；返回更新后的完整站点设置 */
export function writeSite(patch = {}) {
  if (Object.hasOwn(patch, 'siteName')) {
    const name = String(patch.siteName || '').trim().slice(0, 40);
    setSetting(KEYS.siteName, name || SITE_DEFAULTS.siteName);
  }
  if (Object.hasOwn(patch, 'announcement')) {
    setSetting(KEYS.announcement, String(patch.announcement || '').slice(0, 500));
  }
  if (Object.hasOwn(patch, 'allowRegistration')) {
    setSetting(KEYS.allowRegistration, Boolean(patch.allowRegistration));
  }
  if (Object.hasOwn(patch, 'searchCacheTtlHours')) {
    setSetting(KEYS.searchCacheTtlHours, clampNumber(patch.searchCacheTtlHours, 0, 168, 10));
  }
  if (Object.hasOwn(patch, 'chapterCacheDays')) {
    setSetting(KEYS.chapterCacheDays, clampNumber(patch.chapterCacheDays, 0, 365, 14));
  }
  return readSite();
}

function clampNumber(value, min, max, fallback) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.round(parsed)));
}

/** 公开给未登录用户的字段 */
export function publicSite() {
  const site = readSite();
  return {
    siteName: site.siteName,
    announcement: site.announcement,
    allowRegistration: site.allowRegistration,
  };
}
