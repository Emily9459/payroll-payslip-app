'use strict';

let currentImport = null;

const els = {
  loginPanel: document.getElementById('loginPanel'),
  workspace: document.getElementById('workspace'),
  sessionBox: document.getElementById('sessionBox'),
  smtpNotice: document.getElementById('smtpNotice'),
  uploadForm: document.getElementById('uploadForm'),
  importButton: document.getElementById('importButton'),
  importResult: document.getElementById('importResult'),
  payslipList: document.getElementById('payslipList'),
  previewBox: document.getElementById('previewBox'),
  errorCard: document.getElementById('errorCard'),
  errorList: document.getElementById('errorList'),
  sendButton: document.getElementById('sendButton'),
  sendResult: document.getElementById('sendResult'),
  sendSummary: document.getElementById('sendSummary'),
  resultList: document.getElementById('resultList'),
  reportLink: document.getElementById('reportLink'),
  toast: document.getElementById('toast'),
};

init();

async function init() {
  try {
    const result = await api('/api/session');
    els.loginPanel.hidden = true;
    els.workspace.hidden = false;
    els.sessionBox.textContent = `${result.data.user.name || '财务'} · ${result.data.user.email || result.data.user.mobile}`;
    els.smtpNotice.textContent = result.data.smtpConfigured
      ? 'SMTP 已配置，确认发送后会真实发出邮件。'
      : 'SMTP 尚未配置，现在发送会进入模拟模式，不会真的发邮件。';
    els.smtpNotice.classList.toggle('ok', result.data.smtpConfigured);
  } catch (error) {
    els.loginPanel.hidden = false;
    els.workspace.hidden = true;
  }
}

els.uploadForm.addEventListener('submit', async event => {
  event.preventDefault();
  els.importButton.disabled = true;
  els.importButton.textContent = '检查中...';
  try {
    const addressBookFile = document.getElementById('addressBookFile').files[0];
    const payrollFile = document.getElementById('payrollFile').files[0];
    const payload = {
      period: document.getElementById('periodInput').value,
      filename: payrollFile?.name || '',
      addressBookBase64: await readFileAsBase64(addressBookFile),
      payrollBase64: await readFileAsBase64(payrollFile),
    };
    const result = await api('/api/imports', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    currentImport = result.data;
    renderImport(result.data);
    toast('检查完成');
  } catch (error) {
    toast(error.message);
  } finally {
    els.importButton.disabled = false;
    els.importButton.textContent = '上传并检查';
  }
});

els.sendButton.addEventListener('click', async () => {
  if (!currentImport) return;
  if (currentImport.summary.errors > 0) {
    toast('还有异常，不能发送');
    return;
  }
  const ok = window.confirm(`确认给 ${currentImport.summary.sendable} 位员工分别发送 ${currentImport.period}-工资条？`);
  if (!ok) return;
  els.sendButton.disabled = true;
  els.sendButton.textContent = '发送中...';
  try {
    const result = await api(`/api/imports/${currentImport.id}/send`, { method: 'POST' });
    renderSendJob(result.data);
    toast('发送完成');
  } catch (error) {
    toast(error.message);
  } finally {
    els.sendButton.disabled = false;
    els.sendButton.textContent = '确认发送';
  }
});

function renderImport(record) {
  els.importResult.hidden = false;
  document.getElementById('statContacts').textContent = record.summary.contacts;
  document.getElementById('statRows').textContent = record.summary.payrollRows;
  document.getElementById('statSendable').textContent = record.summary.sendable;
  document.getElementById('statErrors').textContent = record.summary.errors;
  els.sendButton.disabled = record.summary.errors > 0 || record.summary.sendable === 0;

  els.payslipList.innerHTML = record.payslips.length
    ? record.payslips.map(item => `
      <div class="person-row">
        <div>
          <strong>${escapeHtml(item.name)}</strong>
          <div class="meta">${escapeHtml(item.period)} · ${escapeHtml(item.email)} · 第 ${item.rowNumber} 行</div>
        </div>
        <button class="secondary-button" type="button" data-preview="${escapeAttr(item.id)}">预览</button>
      </div>
    `).join('')
    : '<div class="meta">没有读取到工资行。</div>';

  els.payslipList.querySelectorAll('[data-preview]').forEach(button => {
    button.addEventListener('click', () => previewPayslip(button.dataset.preview));
  });

  els.errorCard.hidden = record.errors.length === 0;
  els.errorList.innerHTML = record.errors.map(error => `
    <div class="error-row">
      <div>
        <strong>${escapeHtml(error.file)} 第 ${error.rowNumber || '-'} 行</strong>
        <div class="meta">${escapeHtml(error.name || '')} ${escapeHtml(error.email || '')}</div>
      </div>
      <span class="status-bad">${escapeHtml(error.message)}</span>
    </div>
  `).join('');
}

async function previewPayslip(payslipId) {
  const result = await api(`/api/imports/${currentImport.id}/payslips/${payslipId}`);
  els.previewBox.textContent = `主题：${result.data.subject}\n\n${result.data.emailText}`;
}

function renderSendJob(job) {
  els.sendResult.hidden = false;
  els.sendSummary.textContent = `${job.period}：共 ${job.total} 封，成功 ${job.sent} 封，失败 ${job.failed} 封。`;
  els.reportLink.href = `/api/send-jobs/${job.id}/report.csv`;
  els.resultList.innerHTML = job.results.map(row => `
    <div class="result-row">
      <div>
        <strong>${escapeHtml(row.name)}</strong>
        <div class="meta">${escapeHtml(row.email)} · ${escapeHtml(row.subject)}</div>
      </div>
      <span class="${row.success ? 'status-ok' : 'status-bad'}">${row.success ? '成功' : escapeHtml(row.error || '失败')}</span>
    </div>
  `).join('');
}

async function api(url, options) {
  const response = await fetch(url, options);
  const result = await response.json();
  if (!response.ok || !result.success) throw new Error(result.error || '请求失败');
  return result;
}

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    if (!file) return reject(new Error('请选择文件'));
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || '').split(',')[1] || '');
    reader.onerror = () => reject(new Error('文件读取失败'));
    reader.readAsDataURL(file);
  });
}

function toast(message) {
  els.toast.textContent = message;
  els.toast.classList.add('show');
  setTimeout(() => els.toast.classList.remove('show'), 2400);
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

function escapeAttr(value) {
  return escapeHtml(value);
}
