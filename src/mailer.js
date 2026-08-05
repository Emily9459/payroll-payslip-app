'use strict';

const net = require('node:net');
const tls = require('node:tls');

function isSmtpConfigured(env = process.env) {
  return Boolean(env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASS);
}

async function sendMail(message, env = process.env) {
  if (!isSmtpConfigured(env)) {
    return {
      success: true,
      status: 'mock',
      message: 'SMTP 未配置，已模拟发送',
      preview: {
        to: message.to,
        subject: message.subject,
      },
    };
  }

  let client;
  try {
    const secure = env.SMTP_SECURE ? env.SMTP_SECURE !== 'false' : String(env.SMTP_PORT || '465') === '465';
    client = new SmtpConnection({
      host: env.SMTP_HOST,
      port: Number(env.SMTP_PORT || 465),
      secure,
      timeoutMs: Number(env.SMTP_TIMEOUT_MS || 12000),
    });
    const fromEmail = normalizeAddress(message.fromEmail || env.MAIL_FROM_EMAIL || env.SMTP_USER);
    const to = normalizeAddressList(message.to);
    if (!fromEmail) throw new Error('发件人邮箱为空或格式不正确');
    if (!to.length) throw new Error('收件人邮箱为空或格式不正确');

    await client.connect();
    await client.ehlo();
    if (!secure && Number(env.SMTP_PORT || 465) === 587) {
      await client.startTls();
      await client.ehlo();
    }
    await client.authLogin(env.SMTP_USER, env.SMTP_PASS);
    await client.mailFrom(fromEmail);
    for (const address of to) await client.rcptTo(address);
    await client.data(buildMimeMessage({
      fromEmail,
      fromName: message.fromName || env.MAIL_FROM_NAME || '财务部',
      to,
      subject: message.subject,
      text: message.text,
    }));
    await client.quit();
    return { success: true, status: 'sent', provider: 'smtp', to };
  } catch (error) {
    if (client) client.close();
    return { success: false, status: 'failed', provider: 'smtp', error: describeError(error) };
  }
}

class SmtpConnection {
  constructor({ host, port, secure, timeoutMs }) {
    this.host = host;
    this.port = port;
    this.secure = secure;
    this.timeoutMs = timeoutMs;
    this.socket = null;
    this.buffer = '';
  }

  connect() {
    return new Promise((resolve, reject) => {
      const onError = error => reject(error);
      const onConnect = async () => {
        try {
          await this.readResponse([220], '连接 SMTP');
          resolve();
        } catch (error) {
          reject(error);
        }
      };
      this.socket = this.secure
        ? tls.connect(this.port, this.host, { servername: this.host }, onConnect)
        : net.connect(this.port, this.host, onConnect);
      this.socket.setEncoding('utf8');
      this.socket.setTimeout(this.timeoutMs, () => {
        this.close();
        reject(new Error('SMTP 连接超时'));
      });
      this.socket.on('data', chunk => {
        this.buffer += chunk;
      });
      this.socket.once('error', onError);
    });
  }

  async ehlo() {
    await this.command('EHLO payroll.local', [250], 'EHLO');
  }

  async startTls() {
    await this.command('STARTTLS', [220], 'STARTTLS');
    this.socket = tls.connect({ socket: this.socket, servername: this.host });
    this.socket.setEncoding('utf8');
    this.socket.on('data', chunk => {
      this.buffer += chunk;
    });
    await new Promise((resolve, reject) => {
      this.socket.once('secureConnect', resolve);
      this.socket.once('error', reject);
    });
  }

  async authLogin(user, pass) {
    await this.command('AUTH LOGIN', [334], 'AUTH LOGIN');
    await this.command(Buffer.from(user).toString('base64'), [334], 'SMTP 用户名');
    await this.command(Buffer.from(pass).toString('base64'), [235], 'SMTP 授权码');
  }

  async mailFrom(address) {
    await this.command(`MAIL FROM:<${address}>`, [250], 'MAIL FROM');
  }

  async rcptTo(address) {
    await this.command(`RCPT TO:<${address}>`, [250, 251], `RCPT TO ${address}`);
  }

  async data(message) {
    await this.command('DATA', [354], 'DATA');
    await this.command(`${dotStuff(message)}\r\n.`, [250], '发送正文');
  }

  async quit() {
    try {
      await this.command('QUIT', [221], 'QUIT');
    } finally {
      this.close();
    }
  }

  command(command, expected, label) {
    return new Promise((resolve, reject) => {
      this.socket.write(`${command}\r\n`, 'utf8', async error => {
        if (error) return reject(error);
        try {
          resolve(await this.readResponse(expected, label));
        } catch (readError) {
          reject(readError);
        }
      });
    });
  }

  readResponse(expected, label) {
    return new Promise((resolve, reject) => {
      const startedAt = Date.now();
      const tick = () => {
        const response = this.consumeResponse();
        if (response) {
          const code = Number(response.slice(0, 3));
          if (expected.includes(code)) return resolve(response);
          const error = new Error(`${label}失败：${response}`);
          error.response = response;
          return reject(error);
        }
        if (Date.now() - startedAt > this.timeoutMs) return reject(new Error(`${label}超时`));
        setTimeout(tick, 20);
      };
      tick();
    });
  }

  consumeResponse() {
    const lines = this.buffer.split(/\r?\n/);
    let endIndex = -1;
    for (let i = 0; i < lines.length; i += 1) {
      if (/^\d{3} /.test(lines[i])) {
        endIndex = i;
        break;
      }
    }
    if (endIndex < 0) return '';
    const responseLines = lines.slice(0, endIndex + 1);
    this.buffer = lines.slice(endIndex + 1).join('\r\n');
    return responseLines.join('\n');
  }

  close() {
    if (this.socket) this.socket.destroy();
  }
}

function buildMimeMessage({ fromEmail, fromName, to, subject, text }) {
  const headers = [
    `From: ${formatAddress(fromEmail, fromName)}`,
    `To: ${to.map(address => formatAddress(address)).join(', ')}`,
    `Subject: ${encodeHeader(subject || '工资条')}`,
    `Date: ${new Date().toUTCString()}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
  ];
  return `${headers.join('\r\n')}\r\n\r\n${foldBase64(Buffer.from(text || '', 'utf8').toString('base64'))}`;
}

function normalizeAddressList(value) {
  return (Array.isArray(value) ? value : [value]).map(normalizeAddress).filter(Boolean);
}

function normalizeAddress(value) {
  const clean = String(value || '').replace(/[\r\n]+/g, ' ').trim();
  const match = clean.match(/<([^<>]+)>/);
  const email = (match ? match[1] : clean).replace(/^['"]|['"]$/g, '').trim().toLowerCase();
  return /^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(email) ? email : '';
}

function formatAddress(email, name = '') {
  return name ? `${encodeHeader(name)} <${email}>` : email;
}

function encodeHeader(value) {
  const clean = String(value || '').replace(/[\r\n]+/g, ' ').trim();
  return /^[\x00-\x7F]*$/.test(clean) ? clean : `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
}

function foldBase64(value) {
  return value.replace(/.{1,76}/g, '$&\r\n').trimEnd();
}

function dotStuff(message) {
  return message.replace(/\r?\n\./g, '\r\n..').replace(/\r?\n/g, '\r\n');
}

function describeError(error) {
  return [error.message, error.code, error.response].filter(Boolean).join('；') || '未知邮件错误';
}

module.exports = {
  isSmtpConfigured,
  sendMail,
};
