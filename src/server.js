'use strict';

require('dotenv').config();

const express = require('express');
const crypto = require('node:crypto');
const path = require('node:path');
const { parseImport } = require('./payrollParser');
const { publicPayslip, renderPayslipText, buildPayslipEmail } = require('./payslipRenderer');
const { sendMail, isSmtpConfigured } = require('./mailer');
const { readStore, updateStore } = require('./store');
const {
  isFeishuConfigured,
  buildAuthorizeUrl,
  consumeState,
  exchangeCodeForUser,
  assertFinanceUser,
  normalizePhone,
} = require('./feishuAuth');

const app = express();
const sessions = new Map();
const SESSION_COOKIE = 'payroll_session';
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const DEFAULT_SEND_DELAY_MS = 2000;

app.disable('x-powered-by');
app.use(express.json({ limit: '25mb' }));
app.use(express.static(path.join(__dirname, '..', 'public')));

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
});

app.get('/health', (req, res) => {
  res.json({ ok: true, service: 'payroll-payslip-app' });
});

app.get('/auth/feishu/start', (req, res) => {
  if (!isFeishuConfigured()) {
    if (process.env.ALLOW_LOCAL_LOGIN !== 'true') {
      return res.status(503).send('飞书应用尚未配置');
    }
    const financeUser = buildEnvFinanceUser();
    if (!financeUser.email && !financeUser.mobile) return res.status(503).send('飞书应用尚未配置');
    const session = createSession({ ...financeUser, provider: 'local-dev' });
    setSessionCookie(res, session.token);
    return res.redirect('/');
  }
  return res.redirect(buildAuthorizeUrl());
});

app.get('/auth/feishu/callback', async (req, res) => {
  try {
    if (!consumeState(String(req.query.state || ''))) {
      return res.status(400).send('飞书登录状态已过期，请重新打开应用');
    }
    const user = await exchangeCodeForUser(String(req.query.code || ''));
    assertFinanceUser(user);
    const session = createSession({ ...user, provider: 'feishu' });
    setSessionCookie(res, session.token);
    return res.redirect('/');
  } catch (error) {
    return res.status(403).send(`登录失败：${escapeHtml(error.message)}`);
  }
});

app.post('/api/logout', requireSession, (req, res) => {
  sessions.delete(hashToken(req.sessionToken));
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
  res.json({ success: true });
});

app.get('/api/session', requireSession, (req, res) => {
  res.json({
    success: true,
    data: {
      user: publicUser(req.session.user),
      smtpConfigured: isSmtpConfigured(),
      feishuConfigured: isFeishuConfigured(),
    },
  });
});

app.post('/api/imports', requireSession, (req, res) => {
  try {
    const record = parseImport({
      addressBookBase64: req.body.addressBookBase64,
      payrollBase64: req.body.payrollBase64,
      period: req.body.period,
      filename: req.body.filename,
      createdBy: publicUser(req.session.user),
    });
    updateStore(data => {
      data.imports[record.id] = record;
      return data;
    });
    res.json({ success: true, data: publicImport(record) });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message });
  }
});

app.get('/api/imports/:id', requireSession, (req, res) => {
  const record = readStore().imports[req.params.id];
  if (!record) return res.status(404).json({ success: false, error: '导入记录不存在' });
  res.json({ success: true, data: publicImport(record) });
});

app.get('/api/imports/:id/payslips/:payslipId', requireSession, (req, res) => {
  const record = readStore().imports[req.params.id];
  if (!record) return res.status(404).json({ success: false, error: '导入记录不存在' });
  const payslip = record.payslips.find(item => item.id === req.params.payslipId);
  if (!payslip) return res.status(404).json({ success: false, error: '工资条不存在' });
  res.json({
    success: true,
    data: {
      payslip: publicPayslip(payslip),
      emailText: renderPayslipText(payslip),
      subject: `${payslip.period}-工资条`,
    },
  });
});

app.post('/api/imports/:id/send', requireSession, async (req, res) => {
  const store = readStore();
  const record = store.imports[req.params.id];
  if (!record) return res.status(404).json({ success: false, error: '导入记录不存在' });
  if (record.errors.length > 0) return res.status(400).json({ success: false, error: '导入数据还有异常，请修正后重新上传' });

  const job = {
    id: crypto.randomUUID(),
    importId: record.id,
    period: record.period,
    createdAt: new Date().toISOString(),
    createdBy: publicUser(req.session.user),
    status: 'running',
    total: record.payslips.length,
    sent: 0,
    failed: 0,
    results: [],
  };
  updateStore(data => {
    data.sendJobs[job.id] = job;
    return data;
  });

  for (const [index, payslip] of record.payslips.entries()) {
    const message = buildPayslipEmail(payslip, {
      fromName: process.env.MAIL_FROM_NAME || '财务部',
      fromEmail: process.env.MAIL_FROM_EMAIL || process.env.SMTP_USER,
    });
    const result = await sendMail(message);
    const row = {
      payslipId: payslip.id,
      name: payslip.name,
      email: maskEmail(payslip.email),
      subject: message.subject,
      status: result.success ? result.status : 'failed',
      success: Boolean(result.success),
      error: result.success ? '' : result.error,
      sentAt: new Date().toISOString(),
    };
    job.results.push(row);
    if (result.success) job.sent += 1;
    else job.failed += 1;
    updateStore(data => {
      data.sendJobs[job.id] = { ...job };
      return data;
    });
    if (index < record.payslips.length - 1) {
      await delay(getSendDelayMs());
    }
  }

  job.status = job.failed > 0 ? 'finished_with_errors' : 'finished';
  job.finishedAt = new Date().toISOString();
  updateStore(data => {
    data.sendJobs[job.id] = job;
    return data;
  });
  res.json({ success: true, data: publicSendJob(job) });
});

app.get('/api/send-jobs/:id', requireSession, (req, res) => {
  const job = readStore().sendJobs[req.params.id];
  if (!job) return res.status(404).json({ success: false, error: '发送任务不存在' });
  res.json({ success: true, data: publicSendJob(job) });
});

app.get('/api/send-jobs/:id/report.csv', requireSession, (req, res) => {
  const job = readStore().sendJobs[req.params.id];
  if (!job) return res.status(404).send('发送任务不存在');
  const rows = [
    ['姓名', '邮箱', '主题', '状态', '错误', '发送时间'],
    ...job.results.map(row => [row.name, row.email, row.subject, row.status, row.error, row.sentAt]),
  ];
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(job.period || '工资条')}-发送报告.csv"`);
  res.send(`\uFEFF${rows.map(row => row.map(csvCell).join(',')).join('\n')}`);
});

function requireSession(req, res, next) {
  const token = readCookie(req.headers.cookie || '', SESSION_COOKIE);
  const session = token ? sessions.get(hashToken(token)) : null;
  if (!session || session.expiresAt < Date.now()) {
    if (token) sessions.delete(hashToken(token));
    return res.status(401).json({ success: false, error: '请先登录' });
  }
  req.session = session;
  req.sessionToken = token;
  return next();
}

function createSession(user) {
  const token = crypto.randomBytes(32).toString('hex');
  const session = {
    user,
    expiresAt: Date.now() + SESSION_TTL_MS,
    createdAt: new Date().toISOString(),
  };
  sessions.set(hashToken(token), session);
  return { token, ...session };
}

function setSessionCookie(res, token) {
  const secure = String(process.env.BASE_URL || '').startsWith('https://') ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${secure}`);
}

function buildEnvFinanceUser() {
  return {
    name: process.env.PAYROLL_FINANCE_NAME || '财务',
    email: String(process.env.PAYROLL_FINANCE_EMAIL || '').trim().toLowerCase(),
    mobile: normalizePhone(process.env.PAYROLL_FINANCE_PHONE || ''),
  };
}

function publicUser(user = {}) {
  return {
    provider: user.provider || '',
    name: user.name || '',
    email: user.email || '',
    mobile: user.mobile ? `${user.mobile.slice(0, 3)}****${user.mobile.slice(-4)}` : '',
  };
}

function publicImport(record) {
  const errorNames = new Set(record.errors.filter(error => error.name).map(error => error.name));
  return {
    id: record.id,
    filename: record.filename,
    period: record.period,
    status: record.status,
    createdAt: record.createdAt,
    createdBy: record.createdBy,
    summary: record.summary,
    errors: record.errors,
    payslips: record.payslips.map(item => ({
      ...publicPayslip(item),
      sendable: !errorNames.has(item.name),
    })),
  };
}

function publicSendJob(job) {
  return {
    id: job.id,
    importId: job.importId,
    period: job.period,
    status: job.status,
    total: job.total,
    sent: job.sent,
    failed: job.failed,
    createdAt: job.createdAt,
    finishedAt: job.finishedAt || '',
    results: job.results || [],
  };
}

function getSendDelayMs() {
  const value = Number(process.env.PAYROLL_SEND_DELAY_MS || DEFAULT_SEND_DELAY_MS);
  if (!Number.isFinite(value)) return DEFAULT_SEND_DELAY_MS;
  return Math.max(0, Math.min(value, 30000));
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function readCookie(header, name) {
  return String(header || '')
    .split(';')
    .map(part => part.trim())
    .map(part => part.split('='))
    .find(([key]) => key === name)?.[1] || '';
}

function hashToken(token) {
  return crypto.createHash('sha256').update(`${process.env.SESSION_SECRET || 'payroll'}:${token}`).digest('hex');
}

function maskEmail(email) {
  const value = String(email || '');
  const [local, domain] = value.split('@');
  if (!local || !domain) return value;
  return `${local[0]}${'*'.repeat(Math.max(1, local.length - 2))}${local.slice(-1)}@${domain}`;
}

function csvCell(value) {
  return `"${String(value || '').replace(/"/g, '""')}"`;
}

function escapeHtml(value) {
  return String(value || '').replace(/[&<>"']/g, char => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[char]));
}

const port = Number(process.env.PORT || 3010);
const host = process.env.HOST || (process.env.RENDER ? '0.0.0.0' : '127.0.0.1');
app.listen(port, host, () => {
  console.log(`工资条应用已启动：http://${host}:${port}`);
});
