'use strict';

const HIDDEN_HEADERS = new Set(['邮箱', '邮箱地址', '电子邮箱', '企业邮箱', 'email', 'mail']);

function buildPayslipEmail(payslip, options = {}) {
  return {
    fromName: options.fromName || '财务部',
    fromEmail: options.fromEmail || options.smtpUser || '',
    to: [payslip.email],
    subject: `${payslip.period}-工资条`,
    text: renderPayslipText(payslip),
  };
}

function renderPayslipText(payslip) {
  return [
    `${payslip.name}，你好：`,
    '',
    `以下是你 ${payslip.period} 的工资条，请查收。`,
    '',
    '工资明细',
    ...Object.entries(payslip.fields || {})
      .filter(([header, value]) => !HIDDEN_HEADERS.has(String(header || '').trim()) && String(value || '').trim())
      .map(([header, value]) => `${header}：${value}`),
    '',
    '如有疑问，请联系财务。',
  ].join('\n');
}

function publicPayslip(payslip) {
  return {
    id: payslip.id,
    rowNumber: payslip.rowNumber,
    name: payslip.name,
    email: maskEmail(payslip.email),
    period: payslip.period,
    department: payslip.department || '',
    fields: payslip.fields || {},
  };
}

function maskEmail(email) {
  const value = String(email || '');
  const [local, domain] = value.split('@');
  if (!local || !domain) return value;
  if (local.length <= 2) return `${local[0] || '*'}*@${domain}`;
  return `${local[0]}${'*'.repeat(local.length - 2)}${local[local.length - 1]}@${domain}`;
}

module.exports = {
  buildPayslipEmail,
  renderPayslipText,
  publicPayslip,
};
