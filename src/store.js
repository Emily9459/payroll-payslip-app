'use strict';

const fs = require('node:fs');
const path = require('node:path');

const dataDir = path.join(__dirname, '..', 'data');
const dbPath = path.join(dataDir, 'db.json');

function ensureStore() {
  if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
  if (!fs.existsSync(dbPath)) {
    fs.writeFileSync(dbPath, JSON.stringify({
      financeIdentity: null,
      imports: {},
      sendJobs: {},
    }, null, 2));
  }
}

function readStore() {
  ensureStore();
  try {
    return JSON.parse(fs.readFileSync(dbPath, 'utf8'));
  } catch (error) {
    return { financeIdentity: null, imports: {}, sendJobs: {} };
  }
}

function writeStore(data) {
  ensureStore();
  fs.writeFileSync(dbPath, JSON.stringify(data, null, 2), 'utf8');
}

function updateStore(updater) {
  const data = readStore();
  const result = updater(data) || data;
  writeStore(result);
  return result;
}

module.exports = {
  readStore,
  writeStore,
  updateStore,
};
