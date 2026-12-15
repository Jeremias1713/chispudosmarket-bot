'use strict';
// API con clave para bajar la copia de seguridad (src/web/backupApi.js).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const zlib = require('node:zlib');
const express = require('express');
const { createBackupApi } = require('../src/web/backupApi');

const TOKEN = 'clave-de-prueba-larga-1234567890';
const NOW = Date.parse('2026-12-15T12:00:00Z');
const backup = () => ({
  generatedAt: 'x',
  sessions: [
    { phone: '1', history: [{ role: 'user', at: '2026-12-14T10:00:00Z' }] },
    { phone: '2', history: [{ role: 'user', at: '2026-10-01T10:00:00Z' }] },
  ],
  products: [],
  pushSubscriptions: [{ endpoint: 'secreto' }],
});

async function call(env, path, headers = {}) {
  const app = express();
  app.use('/api/v1', createBackupApi({ buildBackup: backup, env, now: () => NOW }));
  const server = app.listen(0);
  try {
    const { port } = server.address();
    return await new Promise((resolve, reject) => {
      http.get({ port, path, headers }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          let buf = Buffer.concat(chunks);
          if (res.headers['content-encoding'] === 'gzip') buf = zlib.gunzipSync(buf);
          resolve({ status: res.statusCode, body: buf.length ? JSON.parse(buf.toString()) : null });
        });
      }).on('error', reject);
    });
  } finally {
    server.close();
  }
}

test('apagada sin BACKUP_API_TOKEN', async () => {
  assert.equal((await call({}, '/api/v1/backup', { authorization: `Bearer ${TOKEN}` })).status, 404);
  assert.equal((await call({ BACKUP_API_TOKEN: 'corta' }, '/api/v1/backup', { authorization: 'Bearer corta' })).status, 404);
});

test('sin clave o con clave equivocada: 401', async () => {
  const env = { BACKUP_API_TOKEN: TOKEN };
  assert.equal((await call(env, '/api/v1/backup')).status, 401);
  assert.equal((await call(env, '/api/v1/backup', { authorization: 'Bearer otra-clave-cualquiera-xxxxxxxx' })).status, 401);
});

test('con la clave baja la copia sin las suscripciones push', async () => {
  const r = await call({ BACKUP_API_TOKEN: TOKEN }, '/api/v1/backup', { authorization: `Bearer ${TOKEN}` });
  assert.equal(r.status, 200);
  assert.equal(r.body.sessions.length, 2);
  assert.equal(r.body.pushSubscriptions, undefined);
});

test('?days filtra por actividad reciente y gzip funciona', async () => {
  const r = await call({ BACKUP_API_TOKEN: TOKEN }, '/api/v1/backup?days=30', { authorization: `Bearer ${TOKEN}`, 'accept-encoding': 'gzip' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.sessions.map((s) => s.phone), ['1']);
});
