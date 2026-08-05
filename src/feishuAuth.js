'use strict';

const crypto = require('node:crypto');
const { readStore, updateStore } = require('./store');

const states = new Map();

function isFeishuConfigured(env = process.env) {
  return Boolean(env.FEISHU_APP_ID && env.FEISHU_APP_SECRET);
}

function buildAuthorizeUrl(env = process.env) {
  const state = crypto.randomBytes(24).toString('hex');
  states.set(state, { expiresAt: Date.now() + 10 * 60 * 1000 });
  const redirectUri = `${env.BASE_URL || `http://localhost:${env.PORT || 3010}`}/auth/feishu/callback`;
  const url = new URL('https://accounts.feishu.cn/open-apis/authen/v1/authorize');
  url.searchParams.set('app_id', env.FEISHU_APP_ID);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('state', state);
  const scope = String(env.FEISHU_SCOPE || '').trim();
  if (scope) url.searchParams.set('scope', scope);
  return url.toString();
}

function consumeState(state) {
  const record = states.get(state);
  states.delete(state);
  return Boolean(record && record.expiresAt > Date.now());
}

async function exchangeCodeForUser(code, env = process.env) {
  const redirectUri = `${env.BASE_URL || `http://localhost:${env.PORT || 3010}`}/auth/feishu/callback`;
  const tokenResponse = await fetch('https://open.feishu.cn/open-apis/authen/v2/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({
      grant_type: 'authorization_code',
      client_id: env.FEISHU_APP_ID,
      client_secret: env.FEISHU_APP_SECRET,
      code,
      redirect_uri: redirectUri,
    }),
  });
  const tokenResult = await tokenResponse.json();
  if (!tokenResponse.ok || tokenResult.code !== 0) {
    throw new Error(tokenResult.error_description || tokenResult.msg || tokenResult.error || '获取飞书 user_access_token 失败');
  }
  const accessToken = getUserAccessToken(tokenResult);
  if (!accessToken) {
    throw new Error(`飞书没有返回 user_access_token（返回字段：${describeResponseKeys(tokenResult)}）`);
  }

  const userResponse = await fetch('https://open.feishu.cn/open-apis/authen/v1/user_info', {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json; charset=utf-8',
    },
  });
  const userResult = await userResponse.json();
  if (!userResponse.ok || userResult.code !== 0) {
    throw new Error(userResult.msg || '获取飞书用户信息失败');
  }
  return normalizeFeishuUser(userResult.data || {});
}

function getUserAccessToken(tokenResult = {}) {
  return tokenResult.access_token
    || tokenResult.user_access_token
    || tokenResult.data?.access_token
    || tokenResult.data?.user_access_token
    || '';
}

function describeResponseKeys(value) {
  const topKeys = Object.keys(value || {});
  const dataKeys = value && value.data && typeof value.data === 'object'
    ? Object.keys(value.data).map(key => `data.${key}`)
    : [];
  return [...topKeys, ...dataKeys].filter(Boolean).join(', ') || '空响应';
}

function normalizeFeishuUser(user) {
  return {
    openId: String(user.open_id || user.openId || user.sub || '').trim(),
    userId: String(user.user_id || user.userId || '').trim(),
    unionId: String(user.union_id || user.unionId || '').trim(),
    name: String(user.name || user.en_name || '').trim(),
    email: String(user.email || '').trim().toLowerCase(),
    mobile: normalizePhone(user.mobile || user.phone || ''),
  };
}

function normalizePhone(value) {
  return String(value || '').replace(/\D/g, '').replace(/^86/, '');
}

function assertFinanceUser(user, env = process.env) {
  const store = readStore();
  const saved = store.financeIdentity || {};
  const allowedEmail = String(env.PAYROLL_FINANCE_EMAIL || '').trim().toLowerCase();
  const allowedPhone = normalizePhone(env.PAYROLL_FINANCE_PHONE || '');
  const allowedIds = parseAllowedIds(env.PAYROLL_FINANCE_FEISHU_IDS || env.PAYROLL_FINANCE_FEISHU_ID || '');
  const userEmail = String(user.email || '').trim().toLowerCase();
  const userPhone = normalizePhone(user.mobile || '');

  const matchesSavedId = Boolean(
    (saved.openId && user.openId && saved.openId === user.openId)
    || (saved.userId && user.userId && saved.userId === user.userId)
    || (saved.unionId && user.unionId && saved.unionId === user.unionId)
  );
  const matchesProvidedIdentity = Boolean(
    (allowedEmail && userEmail && allowedEmail === userEmail)
    || (allowedPhone && userPhone && allowedPhone === userPhone)
    || idSetHasAny(allowedIds, user.openId, user.userId, user.unionId)
  );

  if (!matchesSavedId && !matchesProvidedIdentity) {
    const hint = userEmail || userPhone || user.name || '未知用户';
    throw new Error(`当前飞书账号不在工资条应用白名单：${hint}`);
  }

  if (!saved.openId && !saved.userId && !saved.unionId) {
    updateStore(data => {
      data.financeIdentity = {
        openId: user.openId,
        userId: user.userId,
        unionId: user.unionId,
        name: user.name,
        email: user.email,
        mobile: user.mobile,
        boundAt: new Date().toISOString(),
      };
      return data;
    });
  }
}

function parseAllowedIds(value) {
  return new Set(
    String(value || '')
      .split(/[,\n;，；\s]+/)
      .map(item => item.trim())
      .filter(Boolean),
  );
}

function idSetHasAny(set, ...values) {
  return values.some(value => value && set.has(String(value).trim()));
}

module.exports = {
  isFeishuConfigured,
  buildAuthorizeUrl,
  consumeState,
  exchangeCodeForUser,
  assertFinanceUser,
  normalizePhone,
};
