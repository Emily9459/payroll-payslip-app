'use strict';

const XLSX = require('xlsx');
const crypto = require('node:crypto');

const EMAIL_RE = /^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/;
const MONEY_HEADER_RE = /(应发|实发|社保|公积金|个税|奖金|绩效|补贴|津贴|补助|扣款|金额|合计|税前|税后)/;
const NON_MONEY_HEADER_RE = /(年月|日期|周期|状态|方案|类型|姓名|工号|部门|职位|序号)/;
const FIELD_ALIASES = {
  name: ['姓名', '员工姓名', '名字', 'name'],
  email: ['邮箱', '邮箱地址', '电子邮箱', '企业邮箱', 'email', 'mail'],
  period: ['工资月份', '月份', '所属月份', '工资所属期', '期间', '算薪归属年月', 'period'],
};

function parseImport({ addressBookBase64, payrollBase64, period, filename, createdBy }) {
  const contactsResult = parseContacts(addressBookBase64);
  const payrollResult = parsePayrollRows(payrollBase64, contactsResult.contacts, period, filename);
  const errors = [
    ...contactsResult.errors.map(error => ({ ...error, file: '邮箱表' })),
    ...payrollResult.errors.map(error => ({ ...error, file: '工资表' })),
  ];
  const blockedNames = new Set(errors.filter(error => error.name).map(error => error.name));
  const sendable = payrollResult.payslips.filter(item => !blockedNames.has(item.name));

  return {
    id: crypto.randomUUID(),
    filename: filename || '',
    period: String(period || '').trim(),
    createdAt: new Date().toISOString(),
    createdBy: createdBy || null,
    status: errors.length ? 'needs_review' : 'ready',
    contacts: contactsResult.contacts,
    payslips: payrollResult.payslips,
    errors,
    summary: {
      contacts: contactsResult.contacts.length,
      payrollRows: payrollResult.payslips.length,
      sendable: sendable.length,
      errors: errors.length,
    },
  };
}

function parseContacts(base64) {
  const rows = parseWorkbook(base64, '邮箱表');
  const contacts = [];
  const errors = [];
  const seen = new Map();

  for (const row of rows) {
    const name = normalizeName(readField(row.values, FIELD_ALIASES.name));
    const email = normalizeEmail(readField(row.values, FIELD_ALIASES.email));
    if (!name) {
      errors.push({ rowNumber: row.rowNumber, message: '缺少姓名' });
      continue;
    }
    if (!email) {
      errors.push({ rowNumber: row.rowNumber, name, message: '缺少邮箱' });
      continue;
    }
    if (!EMAIL_RE.test(email)) {
      errors.push({ rowNumber: row.rowNumber, name, email, message: '邮箱格式不正确' });
      continue;
    }
    if (seen.has(name)) {
      errors.push({ rowNumber: row.rowNumber, name, email, message: `姓名重复，首次在第 ${seen.get(name)} 行` });
      continue;
    }
    seen.set(name, row.rowNumber);
    contacts.push({
      name,
      email,
      department: row.values['部门'] || '',
      rowNumber: row.rowNumber,
    });
  }
  return { contacts, errors };
}

function parsePayrollRows(base64, contacts, explicitPeriod, filename = '') {
  const rows = parseWorkbook(base64, '工资表');
  const contactsByName = new Map(contacts.map(contact => [contact.name, contact]));
  const payslips = [];
  const errors = [];
  const seen = new Map();
  const fallbackPeriod = String(explicitPeriod || '').trim();
  const fallbackName = rows.length === 1 ? nameFromFilename(filename) : '';

  for (const row of rows) {
    const name = normalizeName(readField(row.values, FIELD_ALIASES.name) || fallbackName);
    const rowPeriod = normalizePeriod(readField(row.values, FIELD_ALIASES.period) || fallbackPeriod);
    if (!name) {
      errors.push({ rowNumber: row.rowNumber, message: '缺少姓名' });
      continue;
    }
    if (!rowPeriod) {
      errors.push({ rowNumber: row.rowNumber, name, message: '缺少工资月份' });
      continue;
    }
    const contact = contactsByName.get(name);
    if (!contact) {
      errors.push({ rowNumber: row.rowNumber, name, message: '邮箱表找不到这个姓名' });
      continue;
    }
    const duplicateKey = `${name}:${rowPeriod}`;
    if (seen.has(duplicateKey)) {
      errors.push({ rowNumber: row.rowNumber, name, message: `同一姓名和月份重复，首次在第 ${seen.get(duplicateKey)} 行` });
      continue;
    }
    seen.set(duplicateKey, row.rowNumber);
    validateMoneyFields(row.values).forEach(message => {
      errors.push({ rowNumber: row.rowNumber, name, message });
    });
    payslips.push({
      id: crypto.createHash('sha1').update(`${name}:${rowPeriod}`).digest('hex').slice(0, 16),
      rowNumber: row.rowNumber,
      name,
      email: contact.email,
      department: contact.department || row.values['部门'] || '',
      period: rowPeriod,
      fields: row.values,
    });
  }

  return { payslips, errors };
}

function parseWorkbook(base64, label) {
  const cleanBase64 = String(base64 || '').replace(/^data:.*?;base64,/, '');
  const buffer = Buffer.from(cleanBase64, 'base64');
  if (!buffer.length) throw new Error(`${label}为空`);
  const workbook = XLSX.read(buffer, { type: 'buffer', cellDates: false, raw: false });
  const sheetName = workbook.SheetNames[0];
  if (!sheetName) throw new Error(`${label}没有可读取的工作表`);
  const sheet = workbook.Sheets[sheetName];
  const matrix = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '', raw: false, blankrows: false });
  const headerIndex = findHeaderRowIndex(matrix, label);
  const headers = matrix[headerIndex].map(normalizeHeader);
  const inheritedPeriod = findPeriodInPreamble(matrix.slice(0, headerIndex));
  return matrix
    .slice(headerIndex + 1)
    .map((cells, index) => ({
      rowNumber: headerIndex + index + 2,
      values: normalizeRowFromCells(headers, cells, inheritedPeriod),
    }))
    .filter(row => Object.values(row.values).some(value => String(value || '').trim()))
    .filter(row => !isSummaryRow(row.values));
}

function findHeaderRowIndex(matrix, label) {
  const required = label === '邮箱表'
    ? [FIELD_ALIASES.name, FIELD_ALIASES.email]
    : [FIELD_ALIASES.name];
  const index = matrix.findIndex(row => {
    const headers = new Set((row || []).map(normalizeHeader).filter(Boolean));
    return required.every(aliases => aliases.some(alias => headers.has(normalizeHeader(alias))));
  });
  if (index < 0) {
    throw new Error(`${label}找不到表头行，请确认包含“姓名”${label === '邮箱表' ? '和“邮箱”' : ''}`);
  }
  return index;
}

function normalizeRowFromCells(headers, cells, inheritedPeriod) {
  return headers.reduce((values, header, index) => {
    if (header) values[header] = normalizeCell(cells[index]);
    if (inheritedPeriod && !values['工资月份']) {
      values['工资月份'] = inheritedPeriod;
    }
    return values;
  }, {});
}

function findPeriodInPreamble(rows) {
  const text = rows.flat().map(value => String(value || '')).join(' ');
  const match = text.match(/算薪归属开始年月[:：]\s*(\d{4}[-/年]\d{1,2})/);
  if (!match) return '';
  return match[1].replace('/', '-').replace('年', '-').replace(/-0?(\d)$/, '-0$1');
}

function isSummaryRow(values) {
  const name = normalizeName(readField(values, FIELD_ALIASES.name));
  const serial = String(values['序号'] || '').trim();
  return ['小计', '总计', '合计'].includes(name) || ['小计', '总计', '合计'].includes(serial);
}

function normalizeHeader(value) {
  return String(value || '').replace(/\s+/g, '').trim();
}

function normalizeCell(value) {
  return String(value ?? '').replace(/\r?\n/g, ' ').trim();
}

function readField(values, aliases) {
  for (const alias of aliases) {
    const key = normalizeHeader(alias);
    if (Object.prototype.hasOwnProperty.call(values, key)) return values[key];
  }
  return '';
}

function normalizeName(value) {
  return String(value || '').replace(/\s+/g, '').trim();
}

function normalizeEmail(value) {
  return String(value || '').trim().toLowerCase();
}

function normalizePeriod(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const match = raw.match(/^(\d{4})[-/年](\d{1,2})/);
  if (!match) return raw;
  return `${match[1]}年${Number(match[2])}月`;
}

function nameFromFilename(filename) {
  const clean = String(filename || '').replace(/\.[^.]+$/, '');
  const parts = clean.split('-').map(part => part.trim()).filter(Boolean);
  const last = parts[parts.length - 1] || '';
  return /[\u4e00-\u9fa5]/.test(last) ? last : '';
}

function validateMoneyFields(values) {
  return Object.entries(values)
    .filter(([header, value]) => MONEY_HEADER_RE.test(header) && String(value || '').trim())
    .filter(([header]) => !NON_MONEY_HEADER_RE.test(header))
    .filter(([, value]) => Number.isNaN(parseMoney(value)))
    .map(([header]) => `${header} 不是有效金额`);
}

function parseMoney(value) {
  const clean = String(value || '').replace(/[,\s￥¥元]/g, '');
  return clean ? Number(clean) : NaN;
}

module.exports = {
  parseImport,
  normalizeName,
  normalizeEmail,
};
