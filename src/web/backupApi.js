'use strict';
// API para descargar la copia de seguridad SIN entrar al panel, pensada para
// automatizar la revision de costos por compra (un script o una tarea
// programada la baja sola, en vez de descargar el archivo a mano).
//
//   GET /api/v1/backup
//   Header: Authorization: Bearer <BACKUP_API_TOKEN>
//   Opcional: ?days=30  -> solo las conversaciones con movimiento en los
//                          ultimos N dias (el archivo completo pesa mucho).
//
// Esta APAGADA hasta que se defina BACKUP_API_TOKEN en Render (minimo 24
// caracteres). Sin esa variable responde 404, como si no existiera. No
// incluye las suscripciones push del celular (no hacen falta para revisar
// ventas y son datos del dispositivo).
const crypto = require('crypto');
const zlib = require('zlib');
const express = require('express');

const MIN_TOKEN_LENGTH = 24;
const WINDOW_MS = 60 * 1000;
const MAX_PER_WINDOW = 10;

function configuredToken(env = process.env) {
  const token = String(env.BACKUP_API_TOKEN || '').trim();
  return token.length >= MIN_TOKEN_LENGTH ? token : null;
}

function tokenMatches(given, expected) {
  const a = crypto.createHash('sha256').update(String(given || '')).digest();
  const b = crypto.createHash('sha256').update(String(expected || '')).digest();
  return crypto.timingSafeEqual(a, b);
}

function lastActivity(session) {
  const history = Array.isArray(session?.history) ? session.history : [];
  const last = history[history.length - 1];
  return Date.parse(last?.at || session?.updatedAt || session?.createdAt || '') || 0;
}

function createBackupApi({ buildBackup, env = process.env, now = () => Date.now() }) {
  const router = express.Router();
  const hits = new Map(); // ip -> { start, count }

  router.use((req, res, next) => {
    const expected = configuredToken(env);
    if (!expected) return res.status(404).json({ error: 'No encontrado' });
    const ip = req.ip || 'desconocido';
    const t = now();
    const entry = hits.get(ip);
    if (!entry || t - entry.start > WINDOW_MS) hits.set(ip, { start: t, count: 1 });
    else if (++entry.count > MAX_PER_WINDOW) return res.status(429).json({ error: 'Demasiadas consultas, espera un minuto' });
    const header = String(req.get('authorization') || '');
    const given = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!given || !tokenMatches(given, expected)) return res.status(401).json({ error: 'Clave invalida' });
    return next();
  });

  router.get('/backup', (req, res) => {
    const backup = buildBackup();
    delete backup.pushSubscriptions;
    const days = Number(req.query.days);
    if (Number.isFinite(days) && days > 0) {
      const since = now() - days * 24 * 60 * 60 * 1000;
      backup.sessions = (backup.sessions || []).filter((s) => lastActivity(s) >= since);
      backup.filter = { days };
    }
    const body = Buffer.from(JSON.stringify(backup));
    const filename = `chispudos-backup-${new Date(now()).toISOString().slice(0, 10)}.json`;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    if (/\bgzip\b/.test(String(req.get('accept-encoding') || ''))) {
      res.setHeader('Content-Encoding', 'gzip');
      return res.end(zlib.gzipSync(body));
    }
    return res.end(body);
  });

  return router;
}

module.exports = { createBackupApi, configuredToken, tokenMatches, lastActivity, MIN_TOKEN_LENGTH };
