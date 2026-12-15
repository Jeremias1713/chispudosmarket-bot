// Panel web para ver y manejar las conversaciones del bot sin abrir WhatsApp,
// administrar el catalogo, la biblioteca de imagenes, la configuracion en
// vivo, mandar envios masivos con plantillas aprobadas y probar el bot en un
// simulador. Protegido con usuario/clave, leidos de las variables de entorno
// PANEL_USER / PANEL_PASS (ver login() mas abajo: la sesion queda guardada
// en una cookie firmada por 30 dias, para no tener que iniciar sesion de
// nuevo cada rato en el celular).
const crypto = require('crypto');
const express = require('express');
const path = require('path');
const multer = require('multer');
const axios = require('axios');
const {
  listSessions,
  listSessionsCached,
  getSession,
  updateSession,
  appendMessage,
  setPaused,
  setStage,
  unlockStage,
  markFollowUp,
  deleteSessions,
} = require('../state');
const { sendText, sendImageByLink, sendTemplate } = require('../whatsapp');
const { STAGES } = require('../classifier');
const catalog = require('../catalog');
const library = require('../library');
const agencies = require('../agencies');
const settingsStore = require('../settings');
const { stageAfterArrivalNotice } = require('../stageRules');
const broadcasts = require('../broadcasts');
const simulator = require('../simulator');
const coupons = require('../coupons');
const { mediaUrl, SOLD_STAGES } = require('../flow');
const push = require('../push');
const { previewTemplateContent, sendTemplateWithSnapshot } = require('../templateSend');
const { WHATSAPP_WINDOW_MS, lastInboundAt, isWindowOpen } = require('../whatsappWindow');
const shipping = require('../shipping');
const dropanas = require('../dropanas');
const personalizedBroadcast = require('../personalizedBroadcast');
const seguimiento = require('../seguimiento');
const { detectOrderConflict, buildGuiaPatch } = require('../orderGuard');
const { matchesConversation } = require('../conversationSearch');
const dropanasMonitor = require('../dropanasMonitor');
const dropanasGuide = require('../dropanasGuide');
const dropanasAuto = require('../dropanasAuto');
const dropanasOrderAutomation = require('../dropanasOrderAutomation');
const pickupReminders = require('../pickupReminders');

const STAGE_LABELS = {
  nuevo: 'Nuevo',
  interesado: 'Interesado',
  negociando: 'Negociando',
  escribir_mas_tarde: 'Escribir más tarde',
  vendido: 'Vendido',
  vendido_fecha_futura: 'Vendido - fecha futura',
  esperando_guia: 'Esperando guía',
  tienda_maracaibo: 'Tienda Maracaibo',
  esperando_retiro: 'Esperando retiro',
  en_camino: 'En camino',
  novedad: 'Novedad',
  pendiente_devolucion: 'Pendiente de devolución',
  entregado: 'Entregado',
  devolucion: 'Devolución',
  necesita_atencion: 'Necesita atención',
  perdido: 'Perdido',
};

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

/* ---------- login (cookie firmada, 30 dias) ---------- */
// Antes esto era HTTP Basic Auth: el navegador (sobre todo en el celular)
// olvidaba las credenciales cada rato y pedia usuario/clave de nuevo. Ahora
// es una pantalla de login propia que deja una cookie firmada (HMAC, sin
// guardar sesiones en el servidor) valida por 30 dias.
const SESSION_COOKIE = 'panel_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 dias

function sessionSecret() {
  // Si se define PANEL_SESSION_SECRET en las variables de entorno se usa esa
  // (mejor, no depende de la clave del panel); si no, se deriva de
  // PANEL_PASS para que funcione sin configuracion extra.
  return process.env.PANEL_SESSION_SECRET || `${process.env.PANEL_PASS || ''}::chispudos-panel-session`;
}

function signSession(payload) {
  const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', sessionSecret()).update(data).digest('base64url');
  return `${data}.${sig}`;
}

function verifySession(token) {
  if (!token || typeof token !== 'string') return null;
  const dot = token.lastIndexOf('.');
  if (dot === -1) return null;
  const data = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = crypto.createHmac('sha256', sessionSecret()).update(data).digest('base64url');
  try {
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const payload = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
    if (!payload.exp || Date.now() > payload.exp) return null;
    return payload;
  } catch (err) {
    return null;
  }
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const out = {};
  header.split(';').forEach((pair) => {
    const idx = pair.indexOf('=');
    if (idx === -1) return;
    const k = pair.slice(0, idx).trim();
    if (!k) return;
    out[k] = decodeURIComponent(pair.slice(idx + 1).trim());
  });
  return out;
}

function loginPageHtml(errorMsg) {
  return `<!doctype html>
<html lang="es"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Ingresar — Panel ChispudosMarket</title>
<style>
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
    background: #f4f4fb; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  .card { background: #fff; border-radius: 16px; padding: 32px 28px; width: 100%; max-width: 340px;
    box-shadow: 0 10px 30px rgba(20,20,50,.08); }
  h1 { font-size: 18px; margin: 0 0 4px; color: #1a1a2e; }
  p.sub { margin: 0 0 20px; color: #70708a; font-size: 13px; }
  label { display: block; font-size: 13px; color: #40405a; margin-bottom: 4px; margin-top: 14px; }
  input { width: 100%; padding: 10px 12px; border-radius: 10px; border: 1px solid #dcdce8; font-size: 15px; }
  input:focus { outline: 2px solid #5D5FEF; border-color: transparent; }
  button { width: 100%; margin-top: 20px; padding: 11px; border: none; border-radius: 10px;
    background: #5D5FEF; color: #fff; font-size: 15px; font-weight: 600; cursor: pointer; }
  button:hover { background: #4c4ed6; }
  .err { color: #d33; font-size: 13px; margin: 14px 0 0; }
</style></head>
<body>
  <form class="card" method="post" action="/panel/login">
    <h1>Panel ChispudosMarket</h1>
    <p class="sub">Iniciá sesión para entrar. Queda guardado en este dispositivo por 30 días.</p>
    <label for="username">Usuario</label>
    <input type="text" id="username" name="username" autocomplete="username" required autofocus>
    <label for="password">Clave</label>
    <input type="password" id="password" name="password" autocomplete="current-password" required>
    <button type="submit">Ingresar</button>
    ${errorMsg ? `<p class="err">${errorMsg}</p>` : ''}
  </form>
</body></html>`;
}

const router = express.Router();

// FASE 1 (H29): antes /panel/login no tenia ningun limite de intentos, asi
// que alguien podia probar contraseñas por fuerza bruta sin ninguna
// friccion (PANEL_USER/PANEL_PASS son las unicas credenciales que protegen
// todo el panel: conversaciones de clientes, catalogo, configuracion).
// Limite simple en memoria por IP: MAX_LOGIN_ATTEMPTS intentos fallidos
// dentro de LOGIN_WINDOW_MS bloquean esa IP por el resto de la ventana.
// Server unico (Render free/starter, sin multiples instancias detras de un
// load balancer), asi que memoria alcanza: no hace falta Redis ni nada
// externo para esto.
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const MAX_LOGIN_ATTEMPTS = 5;
const loginAttemptsByIp = new Map();

function loginRateLimit(req, res, next) {
  const ip = req.ip || req.socket?.remoteAddress || 'desconocida';
  const now = Date.now();
  const entry = loginAttemptsByIp.get(ip);
  if (entry && now < entry.blockedUntil) {
    const segundosRestantes = Math.ceil((entry.blockedUntil - now) / 1000);
    return res
      .status(429)
      .type('html')
      .send(loginPageHtml(`Demasiados intentos fallidos. Esperá ${segundosRestantes} segundos antes de volver a intentar.`));
  }
  if (entry && now >= entry.blockedUntil) {
    loginAttemptsByIp.delete(ip);
  }
  next();
}

function registerFailedLogin(req) {
  const ip = req.ip || req.socket?.remoteAddress || 'desconocida';
  const now = Date.now();
  const entry = loginAttemptsByIp.get(ip) || { count: 0, windowStart: now, blockedUntil: 0 };
  if (now - entry.windowStart > LOGIN_WINDOW_MS) {
    entry.count = 0;
    entry.windowStart = now;
  }
  entry.count += 1;
  if (entry.count >= MAX_LOGIN_ATTEMPTS) {
    entry.blockedUntil = now + LOGIN_WINDOW_MS;
  }
  loginAttemptsByIp.set(ip, entry);
}

function clearFailedLogins(req) {
  const ip = req.ip || req.socket?.remoteAddress || 'desconocida';
  loginAttemptsByIp.delete(ip);
}


router.get('/login', (_req, res) => {
  res.type('html').send(loginPageHtml());
});

router.post('/login', express.urlencoded({ extended: false }), (req, res) => {
  const user = process.env.PANEL_USER;
  const pass = process.env.PANEL_PASS;
  if (!user || !pass) {
    return res.status(503).send('El panel no esta configurado. Falta PANEL_USER / PANEL_PASS en las variables de entorno.');
  }
  const { username, password } = req.body || {};
  if (username !== user || password !== pass) {
    return res.status(401).type('html').send(loginPageHtml('Usuario o clave incorrectos.'));
  }
  const token = signSession({ u: username, exp: Date.now() + SESSION_TTL_MS });
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: true,
    sameSite: 'lax',
    maxAge: SESSION_TTL_MS,
    path: '/panel',
  });
  res.redirect('/panel/');
});

router.post('/logout', (_req, res) => {
  res.clearCookie(SESSION_COOKIE, { path: '/panel' });
  res.redirect('/panel/login');
});

function cookieAuth(req, res, next) {
  const user = process.env.PANEL_USER;
  const pass = process.env.PANEL_PASS;
  if (!user || !pass) {
    return res.status(503).send('El panel no esta configurado. Falta PANEL_USER / PANEL_PASS en las variables de entorno.');
  }

  const cookies = parseCookies(req);
  const session = verifySession(cookies[SESSION_COOKIE]);
  if (session && session.u === user) return next();

  if (req.path.startsWith('/api/')) {
    return res.status(401).json({ error: 'Sesion vencida o no iniciada. Iniciá sesión de nuevo.' });
  }
  return res.redirect('/panel/login');
}

router.use(cookieAuth);
router.use(express.static(path.join(__dirname, '..', '..', 'public', 'panel')));

/* ---------- conversaciones ---------- */

// Cuantos mensajes del cliente quedaron sin contestar: se cuenta desde el
// final del historial hacia atras mientras el rol sea 'user' (cliente). En
// cuanto hay un 'assistant' (bot) o 'human' (respuesta manual desde el panel,
// o una plantilla automatica) el conteo para ahi. Sirve para las
// conversaciones pausadas (el bot no contesta solo y a veces se olvida
// contestar a mano) pero tambien avisa si el bot se trabo en una activa.
function pendingReplyCount(history) {
  let count = 0;
  for (let i = history.length - 1; i >= 0; i -= 1) {
    if (!history[i] || history[i].role !== 'user') break;
    count += 1;
  }
  return count;
}

function toConvo(s) {
  const history = s.history || [];
  const last = history[history.length - 1];
  const inboundAt = lastInboundAt(history);
  return {
    phone: s.phone,
    name: s.name || null,
    stage: s.stage || 'nuevo',
    stageLocked: Boolean(s.stageLocked),
    stageReason: s.stageReason || null,
    paused: Boolean(s.paused),
    pausedReason: s.pausedReason || null,
    optOut: Boolean(s.optOut),
    card: s.card || {},
    lastMessage: last ? last.content : '',
    lastMessageAt: last ? last.at : s.updatedAt || s.createdAt || null,
    createdAt: s.createdAt || null,
    lastFollowUpAt: s.lastFollowUpAt || null,
    note: s.internalNote || null,
    shippingNotifiedAt: s.shippingNotifiedAt || null,
    // Ventana de 24h de WhatsApp: si esta cerrada, el panel avisa y bloquea
    // el texto libre en vez de dejar que WhatsApp lo rebote solo.
    lastInboundAt: inboundAt,
    windowOpen: inboundAt ? Date.now() - new Date(inboundAt).getTime() < WHATSAPP_WINDOW_MS : false,
    pendingReplyCount: pendingReplyCount(history),
    // Reclamo abierto (attention.js): el panel lo marca y lo lista aparte.
    attention: s.attention?.open ? { reason: s.attention.label || null, at: s.attention.at || null } : null,
  };
}

router.get('/api/stages', (_req, res) => {
  res.json(STAGES.map((id) => ({ id, label: STAGE_LABELS[id] || id })));
});

router.get('/api/conversations', (req, res) => {
  const search = String(req.query.search || '').trim();
  const scope = String(req.query.scope || '').trim();
  let sessions = listSessions();

  // La vista operativa de DroPanas muestra solamente pedidos que ya son
  // ventas cerradas. SOLD_STAGES es la misma fuente de verdad que usan el
  // flujo, las metricas y el seguimiento.
  if (scope === 'sold') {
    sessions = sessions.filter((session) => SOLD_STAGES.includes(session.stage || 'nuevo'));
  }

  if (search) {
    sessions = sessions.filter((session) => matchesConversation(session, search));
  }

  const list = sessions.map(toConvo);
  list.sort((a, b) => new Date(b.lastMessageAt || 0) - new Date(a.lastMessageAt || 0));
  res.json(list);
});

/* ---------- listado liviano (panel rapido en el celular) ---------- */
// El listado viejo (/api/conversations, arriba) devuelve TODAS las
// conversaciones completas: con ~3000 conversaciones eran 2,2 MB que el panel
// bajaba cada 4 segundos y redibujaba enteros (28.000 nodos en pantalla). En
// el celular eso era lo que dejaba todo lento. Estos endpoints devuelven solo
// lo que se ve (una pagina, con el ultimo mensaje recortado) y, en el
// refresco periodico, solo lo que cambio desde la ultima vez (`since`).
// El listado viejo se deja tal cual porque lo siguen usando otras vistas.
const LIST_PREVIEW_CHARS = 140;
const CURSOR_OVERLAP_MS = 5000;

function slimConvo(s) {
  const c = toConvo(s);
  return {
    phone: c.phone,
    name: c.name,
    stage: c.stage,
    stageLocked: c.stageLocked,
    stageReason: c.stageReason,
    paused: c.paused,
    pendingReplyCount: c.pendingReplyCount,
    lastMessage: String(c.lastMessage || '').slice(0, LIST_PREVIEW_CHARS),
    lastMessageAt: c.lastMessageAt,
    createdAt: c.createdAt,
    changedAt: s.updatedAt || c.lastMessageAt || c.createdAt || null,
  };
}

// Lista liviana ordenada, calculada una sola vez por version del archivo.
const slimIndexByCache = new WeakMap();
function slimIndex(cache) {
  let index = slimIndexByCache.get(cache);
  if (!index) {
    index = cache.list.map(slimConvo);
    index.sort((a, b) => (Date.parse(b.lastMessageAt || 0) || 0) - (Date.parse(a.lastMessageAt || 0) || 0));
    slimIndexByCache.set(cache, index);
  }
  return index;
}

function clampInt(value, fallback, min, max) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

router.get('/api/conversations/feed', (req, res) => {
  // El cursor sale de ANTES de leer, con margen: un guardado que ocurra
  // mientras se arma esta respuesta entra igual en el proximo refresco (un
  // duplicado no molesta, el panel lo reemplaza por telefono).
  const cursor = new Date(Date.now() - CURSOR_OVERLAP_MS).toISOString();
  const search = String(req.query.search || '').trim();
  const limit = clampInt(req.query.limit, 40, 1, 200);
  const offset = clampInt(req.query.offset, 0, 0, 1e9);
  const cache = listSessionsCached();
  const full = slimIndex(cache);
  let items = full;
  if (search) items = items.filter((c) => matchesConversation(cache.byPhone.get(String(c.phone)) || c, search));
  const total = items.length;
  // Total de conversaciones con mensajes del cliente sin contestar, sobre
  // TODAS las conversaciones (no solo las que coinciden con la busqueda):
  // es lo que alimenta el numerito de la pestana "Chats".
  const pendingTotal = full.reduce((n, c) => n + (c.pendingReplyCount > 0 ? 1 : 0), 0);

  const since = Date.parse(String(req.query.since || ''));
  if (Number.isFinite(since)) {
    const changed = items.filter((c) => (Date.parse(c.changedAt || 0) || 0) > since);
    return res.json({ items: changed, total, pendingTotal, cursor, delta: true });
  }
  res.json({ items: items.slice(offset, offset + limit), total, pendingTotal, hasMore: offset + limit < total, cursor });
});

// Pipeline agrupado en el servidor: antes el panel bajaba las ~3000
// conversaciones completas cada 4 segundos para armar el tablero y dibujaba
// todas las tarjetas. Ahora cada columna trae su total y solo las primeras N
// tarjetas (con "ver mas" para pedir la siguiente tanda de UNA columna).
// Los filtros de tiempo son los mismos que tenia el panel (Hoy, 24h, 3 dias,
// semana, +7 dias sin novedad, rango Desde/Hasta), usando la zona horaria
// del navegador (tz = getTimezoneOffset en minutos) para "Hoy" y el rango.
const PIPELINE_WINDOWS_MS = {
  '24h': (ms) => ms <= 24 * 60 * 60 * 1000,
  '3d': (ms) => ms <= 3 * 24 * 60 * 60 * 1000,
  '7d': (ms) => ms <= 7 * 24 * 60 * 60 * 1000,
  stale: (ms) => ms > 7 * 24 * 60 * 60 * 1000,
};
const DAY_MS = 24 * 60 * 60 * 1000;

function localDateStartMs(isoDate, tzMinutes) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(isoDate || ''));
  if (!m) return null;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) + tzMinutes * 60 * 1000;
}

function pipelineTimeFilter(query, now = Date.now()) {
  const windowId = String(query.window || '');
  const tz = clampInt(query.tz, 0, -14 * 60, 14 * 60);
  const tsOf = (c) => Date.parse(c.lastMessageAt || c.createdAt || '') || null;
  if (windowId === 'custom') {
    const fromStart = localDateStartMs(query.from, tz);
    const toStart = localDateStartMs(query.to, tz);
    if (fromStart == null && toStart == null) return () => true;
    const fromTs = fromStart == null ? -Infinity : fromStart;
    const toTs = toStart == null ? Infinity : toStart + DAY_MS - 1;
    return (c) => { const t = tsOf(c); return t != null && t >= fromTs && t <= toTs; };
  }
  if (windowId === 'hoy') {
    const localDay = (ms) => Math.floor((ms - tz * 60 * 1000) / DAY_MS);
    const today = localDay(now);
    return (c) => { const t = tsOf(c); return t != null && localDay(t) === today; };
  }
  const rule = PIPELINE_WINDOWS_MS[windowId];
  if (!rule) return () => true;
  return (c) => rule(now - (tsOf(c) ?? now));
}

router.get('/api/pipeline', (req, res) => {
  const perStage = clampInt(req.query.perStage, 25, 1, 200);
  const offset = clampInt(req.query.offset, 0, 0, 1e9);
  const onlyStage = String(req.query.stage || '').trim();
  const keep = pipelineTimeFilter(req.query);
  const buckets = new Map(STAGES.map((id) => [id, []]));
  for (const c of slimIndex(listSessionsCached())) {
    if (!keep(c)) continue;
    (buckets.get(c.stage) || buckets.get(STAGES[0])).push(c);
  }
  if (onlyStage) {
    const bucket = buckets.get(onlyStage) || [];
    return res.json({ stage: onlyStage, total: bucket.length, items: bucket.slice(offset, offset + perStage) });
  }
  res.json({
    stages: STAGES.map((id) => {
      const bucket = buckets.get(id);
      return { id, label: STAGE_LABELS[id] || id, count: bucket.length, items: bucket.slice(0, perStage) };
    }),
  });
});

// FASE 3h: limpieza manual de conversaciones viejas (ver Configuracion >
// "Limpieza de conversaciones" en el panel). Pensada para el caso real de un
// negocio con miles de conversaciones "nuevo"/"perdido" que nunca avanzaron
// y solo ensucian el listado -- pero es una accion PERMANENTE (no hay
// "restaurar" en el panel, solo la copia de seguridad completa que ya arma
// state.js antes de cada guardado), asi que:
//   - nunca se puede borrar una etapa de SOLD_STAGES (una venta real), ni
//     aunque alguien la mande en el body a proposito: es un piso de
//     seguridad que no depende de lo que pida el panel.
//   - el borrado real (DELETE) exige ademas escribir la palabra BORRAR,
//     chequeado tambien aca (no solo en el boton del panel) para que un
//     llamado directo a la API sin pasar por esa pantalla no alcance.
//   - opcionalmente se puede pedir "solo las de hace mas de N dias", para no
//     borrar por accidente conversaciones de hoy que todavia pueden avanzar
//     (se compara contra updatedAt: la ULTIMA actividad, no cuando se creo
//     la conversacion, para no borrar algo que el cliente escribio recien).
function cleanupTargetPhones(stagesInput, olderThanDaysInput) {
  const requested = (Array.isArray(stagesInput) ? stagesInput : [String(stagesInput || '')])
    .map((s) => String(s || '').trim())
    .filter(Boolean);
  const stages = requested.filter((s) => STAGES.includes(s) && !SOLD_STAGES.includes(s));
  if (!stages.length) return { stages: [], phones: [] };
  const olderThanDays = Number(olderThanDaysInput);
  const cutoff = Number.isFinite(olderThanDays) && olderThanDays > 0
    ? Date.now() - olderThanDays * 24 * 60 * 60 * 1000
    : null;
  const phones = listSessions()
    .filter((session) => stages.includes(session.stage || 'nuevo'))
    .filter((session) => {
      if (cutoff === null) return true;
      const updatedAt = session.updatedAt ? new Date(session.updatedAt).getTime() : 0;
      return updatedAt < cutoff;
    })
    .map((session) => session.phone);
  return { stages, phones };
}

router.get('/api/conversations/cleanup-preview', (req, res) => {
  const stagesInput = String(req.query.stages || '').split(',');
  const { stages, phones } = cleanupTargetPhones(stagesInput, req.query.days);
  res.json({ stages, count: phones.length });
});

router.delete('/api/conversations/cleanup', (req, res) => {
  const { stages, phones } = cleanupTargetPhones(req.body && req.body.stages, req.body && req.body.days);
  if (!stages.length) return res.status(400).json({ error: 'Elegi al menos una etapa valida (que no sea una venta cerrada).' });
  if (String((req.body && req.body.confirm) || '').trim() !== 'BORRAR') {
    return res.status(400).json({ error: 'Falta confirmar: escribi BORRAR para continuar.' });
  }
  const deleted = deleteSessions(phones);
  res.json({ ok: true, stages, deleted });
});

router.get('/api/conversations/:phone', (req, res) => {
  const phone = req.params.phone;
  // Lectura desde la cache del panel cuando la conversacion ya existe (lo
  // normal): evita re-parsear todo sessions.json cada 4 segundos solo para
  // refrescar la charla abierta. getSession() queda para el caso raro de una
  // conversacion que todavia no esta guardada (la crea, igual que antes).
  const s = listSessionsCached().byPhone.get(String(phone)) || getSession(phone);
  // FASE 3c: appendMessage (state.js) guarda el snapshot de la plantilla
  // (nombre, origen, parametros, contenido real ya sustituido, wamid, estado
  // confirmado por Meta) en el campo `template` de cada mensaje del history
  // cuando se manda una plantilla (ver broadcasts.js, personalizedBroadcast.js,
  // seguimiento.js, shipping.js). Pero este endpoint lo descartaba al armar la
  // respuesta, asi que el panel SIEMPRE mostraba el mensaje de plantilla como
  // "no se puede reconstruir el contenido" aunque el dato estuviera guardado
  // perfectamente bien. templateBubble() en app.js ya sabe leer m.template
  // tal cual esta guardado — solo hacia falta no perderlo aca.
  const messages = (s.history || []).map((m, i) => ({
    id: i,
    role: m.role,
    content: m.content,
    at: m.at || null,
    attachment: m.attachment || null,
    audioSent: Boolean(m.audioSent),
    template: m.template || null,
    interactive: m.interactive || null,
    buttonReply: m.buttonReply || null,
  }));
  const body = { conversation: toConvo({ ...s, phone }), messages };
  // Version del contenido: si el panel ya tiene exactamente esto (misma
  // version, mandada en ?v=), no hace falta volver a mandar ni redibujar la
  // charla entera cada 4 segundos. Se calcula sobre la respuesta completa, asi
  // que cualquier cambio (mensaje nuevo, tilde de leido, etapa, ventana de
  // 24h que se cierra) da otra version.
  const version = crypto.createHash('sha1').update(JSON.stringify(body)).digest('base64url');
  if (req.query?.v && String(req.query.v) === version) return res.json({ unchanged: true, version });
  res.json({ ...body, version });
});

router.post('/api/conversations/:phone/send', async (req, res) => {
  const phone = req.params.phone;
  const text = String(req.body?.text ?? '').trim();
  if (!text) return res.status(400).json({ error: 'El mensaje esta vacio' });

  if (!isWindowOpen(getSession(phone))) {
    return res.status(409).json({
      error: 'Pasaron mas de 24 horas desde el ultimo mensaje del cliente: WhatsApp ya no deja mandar texto libre. Mandale una plantilla aprobada.',
      windowClosed: true,
    });
  }

  try {
    await sendText(phone, text);
  } catch (err) {
    return res.status(502).json({ error: 'No se pudo mandar el mensaje por WhatsApp: ' + err.message });
  }

  appendMessage(phone, 'human', text);
  res.json({ ok: true });
});

// Manda una plantilla ya aprobada por Meta a UNA sola conversacion puntual
// (a diferencia de /api/broadcasts, que es para mandar a varias de una).
// Pensado para el caso de "se me cerro la ventana de 24h y necesito mandar
// la guia de envio igual": el panel ofrece este boton apenas detecta que la
// ventana esta cerrada (ver windowOpen en toConvo).
router.post('/api/conversations/:phone/send-template', async (req, res) => {
  const phone = req.params.phone;
  const templateName = String(req.body?.templateName || '').trim();
  if (!templateName) return res.status(400).json({ error: 'Falta el nombre de la plantilla' });
  const languageCode = String(req.body?.languageCode || 'es').trim() || 'es';
  // Red de seguridad de codigo (ademas del arreglo en app.js): si por lo
  // que sea llega un parametro vacio ("") desde el frontend (o de otro
  // caller de este endpoint), lo cambiamos por "-" en vez de mandarlo tal
  // cual. Ver el comentario en shipping.js: a Meta le alcanza con QUE UN
  // solo parametro llegue vacio para mandar la plantilla entera sin
  // reemplazar ninguna variable (el cliente ve los {{1}} {{2}} crudos),
  // aunque el resto de los datos hayan estado bien.
  const rawParams = Array.isArray(req.body?.params) ? req.body.params : [];
  const params = rawParams.map((p) => {
    const v = String(p ?? '').trim();
    return v || '-';
  });

  let wamid = null;
  let snapshot = null;
  try {
    // FASE 2/5 (H06/H35): antes se mandaba con sendTemplate directo y solo
    // quedaba guardado el string "[plantilla] nombre" en el historial, sin
    // el contenido real ni el wamid para poder despues saber si se
    // entrego/leyo. Ahora se usa el mismo armado que preview/prueba
    // (templateSend.sendTemplateWithSnapshot) y se guarda el snapshot.
    ({ wamid, snapshot } = await sendTemplateWithSnapshot({ to: phone, templateName, languageCode, values: params }));
  } catch (err) {
    const detail = err.response?.data?.error?.message || err.message;
    return res.status(502).json({ error: 'No se pudo mandar la plantilla: ' + detail });
  }

  appendMessage(phone, 'human', `[plantilla] ${templateName}`, {
    template: { name: templateName, origin: 'manual', params, snapshot, wamid, status: 'sent' },
  });
  // Si lo que se mando a mano es el aviso de "ya llego a la agencia", la
  // conversacion tiene que pasar a esperando_retiro como cuando lo manda el
  // bot solo. Antes quedaba en "en_camino" (y fijada, asi que la IA tampoco la
  // movia), y el chat mostraba una etapa que contradecia el aviso.
  let stage = null;
  const pickupTemplate = settingsStore.getSettings().pickupTemplateName || 'pedido_ha_llegado_a_tealca';
  if (templateName === pickupTemplate) {
    stage = stageAfterArrivalNotice(getSession(phone).stage);
    if (stage) {
      updateSession(phone, {
        stage, stageLocked: false, stageSource: 'panel_aviso_llegada', stageUpdatedAt: new Date().toISOString(),
        stageReason: 'Aviso de llegada enviado desde el chat',
        arrivalNotifiedAt: new Date().toISOString(),
      });
    }
  }
  res.json({ ok: true, ...(stage ? { stage } : {}) });
});

// Mandar una imagen a mano desde el panel (ademas del texto manual de arriba).
// Se sube el archivo, se guarda en la misma biblioteca de imagenes (carpeta
// aparte para no mezclar con las fotos de producto) y se manda por WhatsApp
// igual que las fotos automaticas del bot, para reusar el mismo mecanismo
// (sendImageByLink) que ya sabe subir el link publico a Meta.
router.post('/api/conversations/:phone/send-image', upload.single('file'), async (req, res) => {
  const phone = req.params.phone;
  if (!req.file) return res.status(400).json({ error: 'Falta la imagen' });
  if (!isWindowOpen(getSession(phone))) {
    return res.status(409).json({
      error: 'Pasaron mas de 24 horas desde el ultimo mensaje del cliente: WhatsApp ya no deja mandar nada libre. Mandale una plantilla aprobada.',
      windowClosed: true,
    });
  }
  const caption = String(req.body?.caption ?? '').trim();

  let item;
  try {
    item = library.addImage({
      buffer: req.file.buffer,
      mime: req.file.mimetype,
      name: caption || 'Enviada desde el chat',
      folder: 'Enviadas desde el chat',
    });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  const url = mediaUrl(item.filename);
  try {
    await sendImageByLink(phone, url, caption || undefined);
  } catch (err) {
    return res.status(502).json({ error: 'No se pudo mandar la imagen por WhatsApp: ' + err.message });
  }

  appendMessage(phone, 'human', caption, { attachment: { kind: 'image', url } });
  res.json({ ok: true });
});

router.post('/api/conversations/:phone/pause', (req, res) => {
  const phone = req.params.phone;
  const paused = Boolean(req.body?.paused);
  let s = setPaused(phone, paused, paused ? 'manual' : null);
  // Reactivar el bot a mano en un chat con reclamo abierto = Resuelto.
  if (!paused && s?.attention?.open) s = updateSession(phone, require('../attention').resolvePatch(s));
  res.json({ ok: true, paused: s.paused });
});

// Opt-out: el cliente pidio no recibir mas mensajes automaticos (o Meta aviso
// que dejo de recibir marketing). Se saca desde aqui, a mano.
router.post('/api/conversations/:phone/opt-out', (req, res) => {
  const phone = req.params.phone;
  const optOut = Boolean(req.body?.optOut);
  const patch = optOut
    ? { optOut: true, optOutAt: new Date().toISOString(), optOutSource: 'panel' }
    : { optOut: false, optOutAt: null, optOutSource: null, optOutText: null };
  const s = updateSession(phone, patch);
  res.json({ ok: true, optOut: Boolean(s.optOut) });
});

router.post('/api/conversations/:phone/stage', (req, res) => {
  const phone = req.params.phone;

  if (req.body?.auto) {
    unlockStage(phone);
    return res.json({ ok: true, locked: false });
  }

  const stage = String(req.body?.stage ?? '');
  if (!STAGES.includes(stage)) return res.status(400).json({ error: 'Etapa desconocida' });

  const before = getSession(phone);
  let updated = setStage(phone, stage, 'Fijada desde el panel');
  // Igual que el cierre automatico y la clasificacion por IA (ver flow.js):
  // se guarda la fecha real de la venta la primera vez que la etapa pasa a
  // CUALQUIERA de las etapas de SOLD_STAGES (no solo "vendido" textual: si
  // se fija a mano directamente en "esperando_retiro" o mas adelante,
  // tambien cuenta como el momento de la venta), para que las metricas por
  // rango de fechas (Metricas > por dia) puedan contar esta venta en el dia
  // que paso, no en el ultimo mensaje de la conversacion.
  if (SOLD_STAGES.includes(stage) && !updated.soldAt) {
    updated = updateSession(phone, { soldAt: new Date().toISOString() });
  }
  if (stage === 'vendido' && before.stage !== 'vendido') push.notifySale(phone, updated);
  // Si el pedido pasa a "en camino" (despacho) o "esperando retiro"
  // (llegada) y la guia ya estaba cargada de antes (se cargo mientras
  // estaba en otra etapa), este es el momento de avisarle al cliente solo,
  // sin esperar a que alguien entre al chat. No se espera la respuesta
  // (fire-and-forget): es un aviso best-effort, nunca debe trabar la
  // respuesta de este endpoint. IMPORTANTE: son dos avisos DISTINTOS (ver
  // shipping.js) -- "en_camino" es el aviso de despacho ("ya salio"),
  // "esperando_retiro" es el aviso de llegada ("ya podes retirarlo"). Antes
  // los dos disparaban el mismo maybeNotifyShipping, asi que marcar la
  // llegada de un pedido terminaba mandandole al cliente el texto de
  // despacho ("tu pedido ya esta en camino"), contradiciendo lo que en
  // realidad acababa de pasar.
  if (stage === 'en_camino') {
    shipping.maybeNotifyShipping(phone, updated).catch((err) => {
      console.error('Error avisando el despacho automaticamente al cambiar de etapa:', err.message);
    });
  } else if (stage === 'esperando_retiro') {
    shipping.maybeNotifyArrival(phone, updated).catch((err) => {
      console.error('Error avisando la llegada automaticamente al cambiar de etapa:', err.message);
    });
  }
  res.json({ ok: true, locked: true, stage });
});

/* ---------- notificaciones push (venta nueva, tipo Shopify) ---------- */

router.get('/api/push/public-key', (_req, res) => {
  res.json({ publicKey: push.getPublicKey() });
});

router.post('/api/push/subscribe', (req, res) => {
  const subscription = req.body?.subscription;
  if (!subscription?.endpoint) return res.status(400).json({ error: 'Suscripción inválida' });
  push.addSubscription(subscription);
  res.json({ ok: true });
});

router.post('/api/push/unsubscribe', (req, res) => {
  const endpoint = req.body?.endpoint;
  if (endpoint) push.removeSubscription(endpoint);
  res.json({ ok: true });
});

router.post('/api/push/test', async (_req, res) => {
  const result = await push.sendToAll({
    title: '🔔 Notificación de prueba',
    body: 'Si ves esto, las notificaciones de venta van a funcionar.',
    tag: 'prueba',
    url: '/panel/',
  });
  res.json({ ok: true, ...result });
});

// Boton "Enviar prueba" junto al numero de WhatsApp para avisos de venta
// (Configuracion). A diferencia de /api/push/test (que es el push del
// navegador), este manda un WhatsApp real al numero configurado, para que el
// dueño pueda confirmar de una que le esta llegando sin tener que esperar a
// la proxima venta ni mirar los logs de Render.
router.post('/api/settings/test-sale-notify', async (_req, res) => {
  const result = await push.testSaleNotifyWhatsapp();
  res.json(result);
});

// Marca que se le mando la guia de envio (seguimiento) a esta conversacion.
router.post('/api/conversations/:phone/follow-up', (req, res) => {
  const phone = req.params.phone;
  const s = markFollowUp(phone);
  res.json({ ok: true, lastFollowUpAt: s.lastFollowUpAt });
});

/* ---------- metricas ---------- */

// Conversaciones que necesitan seguimiento: interesado/negociando/necesita_atencion
// con mas de 4 horas sin novedad, o cualquiera en necesita_atencion (sin
// importar la antiguedad, esa etapa siempre merece atencion).
const STALE_STAGES = ['interesado', 'negociando', 'escribir_mas_tarde', 'necesita_atencion'];
const STALE_HOURS = 4;

// Junta un dia YYYY-MM-DD con from/to (mismo criterio que el rango manual
// del pipeline, ver public/panel/app.js filtrarPorRango): inclusive en las
// dos puntas, y si falta uno de los dos el rango queda abierto de ese lado.
function inDateRange(iso, fromTs, toTs) {
  if (!iso) return false;
  const t = new Date(iso).getTime();
  return t >= fromTs && t <= toTs;
}

// El negocio es venezolano y el servidor (Render) corre en UTC: "hoy" o un
// rango de fechas calculado con Date directo queda desfasado hasta 4 horas
// (a las 8pm hora de Venezuela ya es "manana" en UTC, asi que mensajes de la
// noche quedaban afuera de "hoy", o el dashboard mostraba el dia siguiente
// como si ya hubiera arrancado). Todo lo que agrupe o filtre por dia
// calendario tiene que pasar por esto, nunca por Date/toDateString directo.
const CARACAS_TZ = 'America/Caracas';
function caracasDateStr(date) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: CARACAS_TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}
// Venezuela usa UTC-4 fijo (sin horario de verano desde 2016), asi que el
// limite de un dia calendario ahi se puede armar sumando el offset directo.
function caracasDayRangeMs(dateStr) {
  return {
    startMs: new Date(dateStr + 'T00:00:00-04:00').getTime(),
    endMs: new Date(dateStr + 'T23:59:59.999-04:00').getTime(),
  };
}

router.get('/api/metrics', (req, res) => {
  const sessions = listSessions();
  const now = Date.now();

  const byStage = {};
  for (const id of STAGES) byStage[id] = 0;
  for (const s of sessions) {
    const stage = STAGES.includes(s.stage) ? s.stage : 'nuevo';
    byStage[stage] = (byStage[stage] || 0) + 1;
  }

  const total = sessions.length;
  // Cuenta como venta cualquiera de las etapas de SOLD_STAGES (vendido,
  // esperando_retiro, en_camino, entregado), no solo "vendido" al pie de la
  // letra: un pedido cerrado sigue siendo una venta real aunque avance a
  // "esperando_retiro" o mas alla (de hecho, en la practica esto pasa casi
  // siempre apenas se cierra: el propio mensaje de cierre ya habla de guia
  // y agencia). Antes esto solo miraba "vendido" y las ventas reales quedaban
  // afuera de la conversion y de los ingresos.
  const vendidos = SOLD_STAGES.reduce((sum, stage) => sum + (byStage[stage] || 0), 0);
  const conversionRate = total > 0 ? (vendidos / total) * 100 : null;

  // Ingresos: suma del monto cargado a mano (panel > conversacion > "Monto
  // vendido") en las conversaciones que ya cerraron el pedido (SOLD_STAGES).
  // No convierte monedas, asume que todos los montos cargados usan la misma.
  let revenue = 0;
  for (const s of sessions) {
    if (SOLD_STAGES.includes(s.stage) && s.card?.monto != null) {
      const monto = Number(s.card.monto);
      if (!Number.isNaN(monto)) revenue += monto;
    }
  }

  const today = caracasDateStr(new Date());
  let messagesToday = 0;
  for (const s of sessions) {
    for (const m of s.history || []) {
      if (m.at && caracasDateStr(new Date(m.at)) === today) messagesToday++;
    }
  }

  const locationCounts = new Map();
  for (const s of sessions) {
    const ciudad = String(s.card?.ciudad || '').trim();
    if (!ciudad) continue;
    const key = ciudad.toLowerCase();
    const entry = locationCounts.get(key) || { ciudad, count: 0 };
    entry.count++;
    locationCounts.set(key, entry);
  }
  const topLocations = [...locationCounts.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, 8);

  // Productos mas vendidos: se agrupan por el texto libre de card.producto
  // (lo que anoto el bot/vendedor), contando conversaciones en cualquier
  // etapa de SOLD_STAGES (pedido ya cerrado).
  const productStats = new Map();
  for (const s of sessions) {
    if (!SOLD_STAGES.includes(s.stage)) continue;
    const producto = String(s.card?.producto || '').trim();
    if (!producto) continue;
    const key = producto.toLowerCase();
    const entry = productStats.get(key) || { producto, count: 0, revenue: 0 };
    entry.count++;
    const monto = Number(s.card?.monto);
    if (s.card?.monto != null && !Number.isNaN(monto)) entry.revenue += monto;
    productStats.set(key, entry);
  }
  const topProducts = [...productStats.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, 10);

  // Codigo de anuncio (I1C1, I2C3...): se agrupa TODA conversacion que tenga
  // uno cargado (no solo las vendidas, a diferencia de topProducts de arriba)
  // para poder calcular una tasa de conversion por codigo — es justamente lo
  // que hace falta para decidir cual anuncio escalar y cual no. Ver flow.js
  // para donde se captura el codigo (una sola vez, del primer mensaje).
  const adCodeStats = new Map();
  for (const s of sessions) {
    const codigo = String(s.adCode || '').trim().toUpperCase();
    if (!codigo) continue;
    const entry = adCodeStats.get(codigo) || { codigo, count: 0, sales: 0 };
    entry.count++;
    if (SOLD_STAGES.includes(s.stage)) entry.sales++;
    adCodeStats.set(codigo, entry);
  }
  const topAdCodes = [...adCodeStats.values()]
    .map((e) => ({ ...e, conversionRate: e.count > 0 ? (e.sales / e.count) * 100 : null }))
    .sort((a, b) => b.sales - a.sales || b.count - a.count);

  const staleAttention = sessions
    .map((s) => {
      const history = s.history || [];
      const last = history[history.length - 1];
      const lastMessageAt = last ? last.at : s.updatedAt || s.createdAt || null;
      const hoursSinceLastMessage = lastMessageAt ? (now - new Date(lastMessageAt).getTime()) / 3600000 : null;
      return {
        phone: s.phone,
        name: s.name || null,
        stage: s.stage || 'nuevo',
        lastMessageAt,
        hoursSinceLastMessage,
        lastFollowUpAt: s.lastFollowUpAt || null,
      };
    })
    .filter((c) => {
      if (c.stage === 'necesita_atencion') return true;
      if (!STALE_STAGES.includes(c.stage)) return false;
      return c.hoursSinceLastMessage != null && c.hoursSinceLastMessage > STALE_HOURS;
    })
    .sort((a, b) => {
      if (a.stage === 'necesita_atencion' && b.stage !== 'necesita_atencion') return -1;
      if (b.stage === 'necesita_atencion' && a.stage !== 'necesita_atencion') return 1;
      return (b.hoursSinceLastMessage || 0) - (a.hoursSinceLastMessage || 0);
    });

  // Metricas segmentadas por rango de fechas (Metricas > "Por dia"), para
  // poder comparar un dia/semana contra otro en vez de ver siempre el
  // acumulado historico. byStage/total de arriba quedan igual (son una
  // FOTO del estado actual, no tiene sentido filtrarlos por fecha); esto de
  // aca es aparte: nuevas conversaciones, ventas e ingresos que pasaron dentro
  // del rango pedido.
  const { from, to } = req.query;
  let range = null;
  if (from || to) {
    const fromTs = from ? caracasDayRangeMs(from).startMs : -Infinity;
    const toTs = to ? caracasDayRangeMs(to).endMs : Infinity;

    const newConversations = sessions.filter((s) => inDateRange(s.createdAt, fromTs, toTs)).length;

    let rangeRevenue = 0;
    let rangeSales = 0;
    let undatedSales = 0;
    const rangeProductStats = new Map();
    for (const s of sessions) {
      if (!SOLD_STAGES.includes(s.stage)) continue;
      // OJO (bug ya corregido): esto antes caia a s.updatedAt cuando no
      // habia soldAt, pero updatedAt se pisa con CUALQUIER mensaje nuevo de
      // la conversacion (el cliente dice "gracias" tres dias despues de
      // comprar, o se le edita una nota) asi que una venta vieja terminaba
      // contando como "vendida hoy" no bien alguien le escribia de nuevo.
      // Ahora solo se cuenta si soldAt esta guardado de verdad: las ventas
      // de antes de que existiera este campo quedan afuera de los rangos
      // por fecha (siguen contando en el total historico de arriba), no se
      // inventa una fecha que no se sabe.
      if (!s.soldAt) {
        undatedSales++;
        continue;
      }
      if (!inDateRange(s.soldAt, fromTs, toTs)) continue;
      rangeSales++;
      const monto = Number(s.card?.monto);
      const montoValido = s.card?.monto != null && !Number.isNaN(monto);
      if (montoValido) rangeRevenue += monto;
      const producto = String(s.card?.producto || '').trim();
      if (producto) {
        const key = producto.toLowerCase();
        const entry = rangeProductStats.get(key) || { producto, count: 0, revenue: 0 };
        entry.count++;
        if (montoValido) entry.revenue += monto;
        rangeProductStats.set(key, entry);
      }
    }

    let rangeMessages = 0;
    for (const s of sessions) {
      for (const m of s.history || []) {
        if (inDateRange(m.at, fromTs, toTs)) rangeMessages++;
      }
    }

    // Mismo codigo de anuncio que el bloque de arriba, pero acotado al rango:
    // conversaciones NUEVAS del rango (por createdAt) vs cuantas de esas
    // (o de cualquier otra, si la venta se cerro despues) se vendieron
    // tambien dentro del rango (por soldAt).
    const rangeAdCodeStats = new Map();
    for (const s of sessions) {
      const codigo = String(s.adCode || '').trim().toUpperCase();
      if (!codigo || !inDateRange(s.createdAt, fromTs, toTs)) continue;
      const entry = rangeAdCodeStats.get(codigo) || { codigo, count: 0, sales: 0 };
      entry.count++;
      rangeAdCodeStats.set(codigo, entry);
    }
    for (const s of sessions) {
      const codigo = String(s.adCode || '').trim().toUpperCase();
      if (!codigo || !SOLD_STAGES.includes(s.stage) || !s.soldAt) continue;
      if (!inDateRange(s.soldAt, fromTs, toTs)) continue;
      const entry = rangeAdCodeStats.get(codigo) || { codigo, count: 0, sales: 0 };
      entry.sales++;
      rangeAdCodeStats.set(codigo, entry);
    }
    const rangeTopAdCodes = [...rangeAdCodeStats.values()]
      .map((e) => ({ ...e, conversionRate: e.count > 0 ? (e.sales / e.count) * 100 : null }))
      .sort((a, b) => b.sales - a.sales || b.count - a.count);

    range = {
      from: from || null,
      to: to || null,
      newConversations,
      sales: rangeSales,
      revenue: rangeRevenue,
      conversionRate: newConversations > 0 ? (rangeSales / newConversations) * 100 : null,
      messages: rangeMessages,
      // Ventas cerradas ANTES de que existiera el campo soldAt: no se sabe
      // que dia fue, asi que no se pueden ubicar en ningun rango. Se avisa
      // la cantidad para que no parezca que "faltan" ventas sin explicacion.
      undatedSales,
      topProducts: [...rangeProductStats.values()].sort((a, b) => b.count - a.count).slice(0, 10),
      topAdCodes: rangeTopAdCodes,
    };
  }

  res.json({ byStage, total, conversionRate, messagesToday, topLocations, topProducts, topAdCodes, staleAttention, revenue, range });
});

// Guarda el monto vendido de una conversacion (cargado a mano desde el
// panel). Vive dentro de card para reusar el mismo objeto que ya guarda
// nombre/ciudad/telefono/producto/notas.
router.post('/api/conversations/:phone/amount', (req, res) => {
  const phone = req.params.phone;
  const raw = req.body?.monto;
  const monto = raw === '' || raw == null ? null : Number(raw);
  if (monto != null && Number.isNaN(monto)) return res.status(400).json({ error: 'Monto invalido' });

  const s = getSession(phone);
  const card = { ...(s.card || {}), monto };
  const updated = updateSession(phone, { card });
  res.json({ ok: true, card: updated.card });
});

// Guarda el numero de guia de envio de un pedido (a mano, desde el panel), y
// opcionalmente la FOTO de esa guia (la mayoria de las agencias piden mostrar
// la foto del comprobante ademas del numero para poder retirar el pedido).
// En cuanto queda cargada, dispara el aviso automatico al cliente con ambas
// cosas (plantilla o texto libre segun la ventana de 24h — ver shipping.js):
// esta es la funcion que reemplaza tener que entrar al chat a avisarle a mano.
router.post('/api/conversations/:phone/guia', upload.single('imagen'), async (req, res) => {
  const phone = req.params.phone;
  const guia = String(req.body?.guia ?? '').trim();

  const s = getSession(phone);

  // FASE 3 (H08, solucion intermedia): si esta conversacion ya tiene un
  // pedido con guia distinta YA avisado al cliente, guardar esta guia nueva
  // encima seria mezclar dos compras del mismo cliente en una sola ficha.
  // Se corta ANTES de subir ninguna imagen ni tocar la sesion, y se le pide
  // al operador que confirme explicitamente que es un pedido nuevo
  // (mandando confirmNewOrder=true) en vez de sobrescribir en silencio.
  if (req.body?.guia !== undefined && String(req.body?.confirmNewOrder) !== 'true') {
    const conflicto = detectOrderConflict(s, guia);
    if (conflicto) return res.status(409).json(conflicto);
  }

  // Agencia de destino: se carga a mano aca porque este flujo (guia por
  // chat, una por una) no tiene un Excel del que sacarla sola, a diferencia
  // del seguimiento diario de Dropanas. Se usa como variable de la plantilla
  // "guia_del_pedido" cuando la ventana de 24h ya esta cerrada.
  let uploadedGuiaImageUrl;
  if (req.file) {
    let item;
    try {
      item = library.addImage({
        buffer: req.file.buffer,
        mime: req.file.mimetype,
        name: `Guia de envio - ${phone}`,
        folder: 'Guias de envio',
      });
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
    uploadedGuiaImageUrl = mediaUrl(item.filename);
  } else if (String(req.body?.autoFetchImage) === 'true' && req.body?.dropanasId && guia) {
    try {
      const captured = await dropanasGuide.capture({
        orderId: req.body.dropanasId,
        expectedTracking: guia,
      });
      uploadedGuiaImageUrl = mediaUrl(captured.filename);
      if (!uploadedGuiaImageUrl) throw new Error('Falta configurar PUBLIC_URL para que WhatsApp pueda leer la imagen de la guia');
    } catch (err) {
      return res.status(400).json({ error: `No se pudo descargar la etiqueta original de Dropanas: ${err.message}` });
    }
  }

  // Registrar una guia valida es una accion logistica explicita (despacho
  // real, no una reclasificacion de IA): ver buildGuiaPatch en orderGuard.js
  // -- decide si corresponde avanzar a "en_camino" (avanza aunque la etapa
  // se haya fijado a mano, esto es lo que antes quedaba bloqueado por
  // stageLocked; nunca retrocede esperando_retiro/entregado salvo que sea un
  // pedido nuevo confirmado) y, si isNewOrder=true, reinicia los datos y
  // marcas TECNICOS del pedido anterior (foto, agencia, monto, avisos ya
  // mandados) sin tocar los datos personales del cliente ni el historial.
  // Mismo helper que usa la confirmacion en lote de Dropanas mas abajo, para
  // no tener dos reglas distintas para el mismo comportamiento.
  const isNewOrder = req.body?.guia !== undefined && String(req.body?.confirmNewOrder) === 'true';
  const patch = buildGuiaPatch({
    session: s,
    guia: req.body?.guia !== undefined ? guia : undefined,
    agencia: req.body?.agencia !== undefined ? req.body.agencia : undefined,
    guiaImageUrl: uploadedGuiaImageUrl,
    isNewOrder,
  });
  const card = patch.card;
  const updated = updateSession(phone, patch);

  let notice = { sent: false, reason: 'sin_guia' };
  if (card.guia) {
    notice = await shipping.maybeNotifyShipping(phone, updated);
  }
  res.json({ ok: true, card: updated.card, notice });
});

/* ---------- guias por lote (export de Dropanas) ---------- */

// Integración oficial de solo lectura. La primera consulta crea una
// referencia y devuelve cero acciones, aunque haya cientos de pedidos: así
// nunca se avisa en bloque a clientes antiguos al activar la función.
// Vista previa (NO manda nada) de a quien le toca hoy el recordatorio diario
// de retiro, con la confirmacion de DroPanas de cada pedido.
function item_day(due, session) {
  return due.find((d) => d.session === session)?.day ?? null;
}

// Vista previa del ultimo aviso. Si esta apagado, se calcula como si estuviera
// prendido, para ver a quien le llegaria antes de activarlo. No manda nada.
async function lastNoticePreview(now = new Date()) {
  const lastNotice = require('../lastNotice');
  const settings = settingsStore.getSettings();
  const prendido = settings.lastNoticeEnabled === true;
  const r = await lastNotice.plan(now, { settings: { ...settings, lastNoticeEnabled: true } });
  return {
    prendido,
    modo: settings.reminderScheduleMode === 'deadline' ? 'deadline' : 'fixed',
    tope: r.cap, enviadosHoy: r.sentToday, enEspera: r.waiting,
    saldrian: r.due.map(({ session, day }) => ({
      phone: session.phone,
      nombre: session.card?.nombre || session.name || null,
      dia: day,
      plantilla: settings.lastNoticeTemplateName || null,
      params: lastNotice.noticeParams(session),
    })),
  };
}

router.get('/api/pickup-reminders/preview', async (_req, res) => {
  try {
    const { date, due, skipped, apiOk } = await pickupReminders.plan(new Date(), { ignoreDecided: true });
    const motivos = {};
    for (const item of skipped) {
      const key = item.confirmation === 'otro_estado' ? `DroPanas: ${item.estado || 'otro estado'}` : item.confirmation || 'sin_confirmacion';
      motivos[key] = (motivos[key] || 0) + 1;
    }
    res.json({
      fecha: date,
      dropanasRespondio: apiOk,
      recordara: due.map(({ session, confirmation, order }) => ({
        phone: session.phone,
        nombre: session.card?.nombre || session.name || null,
        guia: session.card?.guia || null,
        guiaReal: order?.guia || null,
        confirmacion: confirmation || 'aviso_reciente_del_bot',
        dia: item_day(due, session),
        plantilla: due.find((d) => d.session === session)?.templateName || null,
        params: due.find((d) => d.session === session)?.params || [],
      })),
      noRecordara: skipped.length,
      motivos,
      ultimoAviso: await lastNoticePreview(),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/api/dropanas-api/status', (_req, res) => {
  res.json({
    ...dropanasMonitor.status(),
    guideDownload: dropanasGuide.status(),
    automaticSend: dropanasAuto.status(),
  });
});

// Cola de ventas listas (o bloqueadas con una explicación concreta) para
// crear órdenes reales. La creación siempre queda pendiente de aprobación;
// esta interfaz nunca aprueba pedidos por sí sola.
router.get('/api/dropanas-orders', async (_req, res) => {
  try {
    res.json({ config: dropanasOrderAutomation.settings(), drafts: await dropanasOrderAutomation.listDrafts() });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/api/dropanas-orders/config', (req, res) => {
  try {
    res.json({ ok: true, config: dropanasOrderAutomation.saveConfig(req.body || {}) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Oficinas Tealca del catalogo real de DroPanas (busqueda para el panel).
router.get('/api/dropanas-orders/offices', async (req, res) => {
  try {
    const all = req.query.all === '1';
    res.json(await dropanasOrderAutomation.searchOffices(String(req.query.q || ''), all ? 3000 : 25, { force: req.query.refresh === '1' }));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Borrador de UN chat + configuracion minima, para el boton "Enviar a DroPanas"
// dentro del chat del cliente.
router.get('/api/dropanas-orders/:phone([A-Za-z0-9.]+)', async (req, res) => {
  try {
    const config = dropanasOrderAutomation.settings();
    res.json({ config: { uploadEnabled: config.uploadEnabled, mappings: config.mappings.filter((m) => m.enabled) }, draft: await dropanasOrderAutomation.draftForPhone(req.params.phone) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Correccion manual de los datos del pedido de esta venta (oficina, nombre,
// cedula, telefono, productos). No sube nada: solo deja el borrador listo.
router.post('/api/dropanas-orders/:phone/edit', async (req, res) => {
  try {
    res.json({ ok: true, draft: await dropanasOrderAutomation.saveDraftEdit(req.params.phone, req.body || {}) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/api/dropanas-orders/:phone/create', async (req, res) => {
  try {
    res.json(await dropanasOrderAutomation.createForPhone(req.params.phone, { automatic: false }));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Vista de control para el panel. A diferencia de /sync, este endpoint NO
// consulta ni modifica DroPanas: solo presenta el estado local que dejaron
// los webhooks ya recibidos. Asi puede mantenerse abierto con seguridad.
router.get('/api/dropanas-api/dashboard', (_req, res) => {
  try {
    const status = dropanasMonitor.status();
    const pending = dropanasMonitor.listPending();
    const orderRows = pending
      .filter((change) => change.order)
      .map((change) => ({
        ...change.order,
        _pendingKey: change.key,
        _changeKind: change.kind,
        _detectedAt: change.detectedAt,
      }));
    res.json({
      ok: true,
      status,
      guideDownload: dropanasGuide.status(),
      automaticSend: dropanasAuto.status(),
      guideRows: dropanas.matchRows(orderRows.filter((row) => row.guia)),
      trackingItems: seguimiento.buildPreview(orderRows),
      novelties: pending.filter((change) => change.novelty).map((change) => ({
        key: change.key,
        kind: change.kind,
        id: change.novelty.id,
        orderId: change.novelty.orderId,
        status: change.novelty.status,
        type: change.novelty.type,
        detectedAt: change.detectedAt,
      })),
      allCandidates: dropanas.listAllCandidates(),
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Recupera teléfono/nombre desde el PDF oficial para webhooks cuyo endpoint
// de detalle responde 403. No envía mensajes ni confirma filas.
router.post('/api/dropanas-api/enrich-guides', async (_req, res) => {
  try {
    res.json({ ok: true, ...(await dropanasMonitor.enrichPendingGuides()) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/api/dropanas-api/sync', async (_req, res) => {
  try {
    const sync = await dropanasMonitor.sync();
    const pending = dropanasMonitor.listPending();
    const orderRows = pending
      .filter((change) => change.order)
      .map((change) => ({ ...change.order, _pendingKey: change.key, _changeKind: change.kind }));
    res.json({
      ok: true,
      sync,
      guideRows: dropanas.matchRows(orderRows.filter((row) => row.guia)),
      trackingItems: seguimiento.buildPreview(orderRows),
      novelties: pending.filter((change) => change.novelty).map((change) => ({
        key: change.key,
        kind: change.kind,
        id: change.novelty.id,
        orderId: change.novelty.orderId,
        status: change.novelty.status,
        type: change.novelty.type,
        detectedAt: change.detectedAt,
      })),
      allCandidates: dropanas.listAllCandidates(),
    });
  } catch (err) {
    res.status(400).json({ error: err.message, status: dropanasMonitor.status() });
  }
});

router.post('/api/dropanas-api/ack', (req, res) => {
  const keys = Array.isArray(req.body?.keys) ? req.body.keys : [];
  res.json({ ok: true, ...dropanasMonitor.acknowledge(keys) });
});

// Analiza el Excel que se exporta desde Dropanas (con los numeros de guia ya
// generados) y propone a que conversacion corresponde cada uno, cruzando por
// nombre del cliente (ese export no trae telefono). No manda nada todavia:
// solo arma la lista para que el negocio la revise en el panel antes de
// confirmar (ver dropanas.js para el detalle del cruce por nombre).
router.post('/api/dropanas/preview', upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Falta el archivo' });
  try {
    const rows = dropanas.matchExport(req.file.buffer);
    // Se manda tambien la lista completa de conversaciones elegibles para que
    // el panel pueda ofrecer un desplegable manual en las filas "sin_match"
    // (ver listAllCandidates en dropanas.js).
    res.json({ ok: true, rows, allCandidates: dropanas.listAllCandidates() });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Modo de prueba: manda la plantilla de guia (con estos datos puntuales) a
// un numero cualquiera que se escriba en el panel, SIN tocar ninguna
// conversacion real ni guardar nada — para poder ver como va a quedar el
// mensaje antes de confirmar el envio real a los clientes de una fila.
router.post('/api/dropanas/test-send', upload.single('imagen'), async (req, res) => {
  const testPhone = String(req.body?.testPhone || '').trim();
  if (!testPhone) return res.status(400).json({ error: 'Falta el numero de prueba' });
  try {
    const datos = {
      nombre: req.body?.nombre,
      producto: req.body?.producto,
      guia: req.body?.guia,
      agencia: req.body?.agencia,
      monto: req.body?.monto,
    };
    if (req.file) {
      const item = library.addImage({
        buffer: req.file.buffer,
        mime: req.file.mimetype,
        name: `Prueba de guia - ${testPhone}`,
        folder: 'Guias de envio',
      });
      datos.guiaImageUrl = mediaUrl(item.filename);
    } else if (req.body?.dropanasId && datos.guia) {
      const captured = await dropanasGuide.capture({
        orderId: req.body.dropanasId,
        expectedTracking: datos.guia,
      });
      datos.guiaImageUrl = mediaUrl(captured.filename);
      if (!datos.guiaImageUrl) throw new Error('Falta configurar PUBLIC_URL para que WhatsApp pueda leer la imagen de la guia');
    }
    const result = await shipping.testSend(testPhone, datos);
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Espera entre cada envio del lote. No hace falta por limite tecnico de
// WhatsApp (el limite real es de decenas de mensajes por segundo): es solo
// para que la tanda salga de forma mas espaciada/natural.
const BULK_GUIA_DELAY_MS = 1200;
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Confirma en bloque: para cada {phone, guia} que el negocio reviso y aprobo
// en el panel (ya sea una coincidencia automatica o una elegida a mano entre
// los candidatos ambiguos), guarda la guia y dispara el aviso automatico —
// exactamente el mismo mecanismo que cargarla una por una desde el chat (ver
// POST /api/conversations/:phone/guia), pero mandado uno por uno con una
// pausa chica entre cada uno en vez de todos de golpe.
router.post('/api/dropanas/confirm', async (req, res) => {
  const items = Array.isArray(req.body?.items) ? req.body.items : [];
  if (!items.length) return res.status(400).json({ error: 'No hay nada para confirmar' });

  const results = [];
  for (const item of items) {
    const phone = String(item?.phone || '').trim();
    const guia = String(item?.guia || '').trim();
    if (!phone || !guia) {
      results.push({ phone, guia, ok: false, error: 'Faltan datos' });
      continue;
    }
    try {
      const s = getSession(phone);
      if (!item?.confirmNewOrder && s.stage !== 'esperando_guia') {
        results.push({ phone, guia, ok: false, error: `No se envió: el cliente está en ${s.stage || 'sin etapa'}, no en Esperando guía.` });
        if (items.length > 1) await sleep(BULK_GUIA_DELAY_MS);
        continue;
      }

      // FASE 3 (H08, solucion intermedia): mismo chequeo que la carga de
      // guia una por una — si ya hay un pedido distinto avisado con exito,
      // no se sobrescribe en silencio. En el lote, un conflicto no frena a
      // los demas items: se marca ese resultado como conflicto y se sigue
      // con el resto.
      if (!item?.confirmNewOrder) {
        const conflicto = detectOrderConflict(s, guia);
        if (conflicto) {
          results.push({ phone, guia, ok: false, ...conflicto });
          if (items.length > 1) await sleep(BULK_GUIA_DELAY_MS);
          continue;
        }
      }

      // Mismo helper que la carga de guia una por una (ver POST
      // /api/conversations/:phone/guia y buildGuiaPatch en orderGuard.js):
      // avanza a "en_camino" aunque la etapa se haya fijado a mano, y con
      // confirmNewOrder reinicia los datos/marcas tecnicos del pedido
      // anterior en vez de arrastrarlos en silencio.
      const isNewOrder = Boolean(item?.confirmNewOrder);
      const patch = buildGuiaPatch({ session: s, guia, isNewOrder });
      const updated = updateSession(phone, patch);
      const notice = await shipping.maybeNotifyShipping(phone, updated);
      results.push({ phone, guia, ok: true, notice });
      // Una lectura pendiente solo se confirma cuando WhatsApp aceptó el
      // mensaje. Si Meta lo rechaza, queda visible para poder reintentarlo.
      if (item?.pendingKey && notice?.sent) dropanasMonitor.acknowledge([item.pendingKey]);
    } catch (err) {
      results.push({ phone, guia, ok: false, error: err.message });
    }
    if (items.length > 1) await sleep(BULK_GUIA_DELAY_MS);
  }

  res.json({ ok: true, results });
});

/* ---------- seguimiento diario (mismo Excel de Dropanas, actualiza etapas + avisa retiro) ---------- */

// Analiza el mismo Excel de Dropanas (guia, cliente, ciudad, producto,
// estado pedido, total venta, bodega destino) y arma una fila por pedido con
// la etapa nueva propuesta (si corresponde) y, si el estado es "En oficina",
// las variables ya calculadas de la plantilla de retiro. No cambia ni manda
// nada todavia: el negocio lo revisa en el panel y confirma.
router.post('/api/seguimiento/preview', upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Falta el archivo' });
  try {
    const rows = dropanas.parseExportBuffer(req.file.buffer);
    const items = seguimiento.buildPreview(rows);
    res.json({ ok: true, items });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Confirma en bloque: por cada fila que el negocio reviso y marco, actualiza
// la etapa (si corresponde) y manda la plantilla de retiro (si corresponde),
// una por una con una pausa chica entre cada una.
router.post('/api/seguimiento/confirm', async (req, res) => {
  const items = Array.isArray(req.body?.items) ? req.body.items : [];
  if (!items.length) return res.status(400).json({ error: 'No hay nada para confirmar' });
  const results = await seguimiento.applyItems(items);
  const acknowledged = items
    .filter((item, index) => results[index]?.ok && item?.pendingKey)
    .map((item) => item.pendingKey);
  if (acknowledged.length) dropanasMonitor.acknowledge(acknowledged);
  res.json({ ok: true, results });
});

// Modo de prueba (mismo mecanismo que el de guias por lote): manda la
// plantilla de "ya podes retirarlo" a un numero cualquiera, sin tocar
// ninguna conversacion ni guardar nada.
router.post('/api/seguimiento/test-send', async (req, res) => {
  const testPhone = String(req.body?.testPhone || '').trim();
  if (!testPhone) return res.status(400).json({ error: 'Falta el numero de prueba' });
  try {
    const result = await seguimiento.testSend(testPhone, {
      nombre: req.body?.nombre,
      producto: req.body?.producto,
      guia: req.body?.guia,
      monto: req.body?.monto,
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Nota interna del negocio sobre este cliente (tags, recordatorios, lo que
// sea). No la toca el bot ni el clasificador: es aparte de "notas" dentro de
// card, que es lo que la IA infiere sola de la conversacion.
router.post('/api/conversations/:phone/note', (req, res) => {
  const phone = req.params.phone;
  const note = String(req.body?.note ?? '').trim();
  const updated = updateSession(phone, { internalNote: note || null });
  res.json({ ok: true, note: updated.internalNote || null });
});

/* ---------- catalogo ---------- */

router.get('/api/products', (_req, res) => {
  res.json(catalog.listProducts());
});

router.post('/api/products', (req, res) => {
  const product = catalog.createProduct(sanitizeProductInput(req.body));
  res.json(product);
});

router.post('/api/products/:id', (req, res) => {
  const product = catalog.updateProduct(req.params.id, sanitizeProductInput(req.body));
  if (!product) return res.status(404).json({ error: 'No existe ese producto' });
  res.json(product);
});

router.delete('/api/products/:id', (req, res) => {
  const ok = catalog.deleteProduct(req.params.id);
  if (!ok) return res.status(404).json({ error: 'No existe ese producto' });
  res.json({ ok: true });
});

function sanitizeProductInput(body) {
  const patch = {};
  if (body.name != null) patch.name = String(body.name).trim();
  if (body.sku != null) patch.sku = String(body.sku).trim();
  if (body.price != null) patch.price = Number(body.price) || 0;
  if (body.quantityPrices !== undefined) {
    patch.quantityPrices = Array.isArray(body.quantityPrices) ? body.quantityPrices : [];
  }
  if (body.currency != null) patch.currency = String(body.currency).trim() || 'Bs';
  if (body.description != null) patch.description = String(body.description);
  if (body.active != null) patch.active = Boolean(body.active);
  if (body.prompt != null) patch.prompt = String(body.prompt);
  if (body.intro != null) patch.intro = String(body.intro);
  if (body.upsell != null) patch.upsell = String(body.upsell);
  if (body.remarketingEnabled != null) patch.remarketingEnabled = Boolean(body.remarketingEnabled);
  if (body.remarketing5hEnabled != null) patch.remarketing5hEnabled = Boolean(body.remarketing5hEnabled);
  // Guardia de calidad: la prende solo el webhook de Meta; se apaga a mano aqui.
  if (body.qualityGuardActive != null) patch.qualityGuardActive = Boolean(body.qualityGuardActive);
  if (body.optOutAutoReply != null) patch.optOutAutoReply = String(body.optOutAutoReply);
  if (body.remarketing2h != null) patch.remarketing2h = String(body.remarketing2h);
  if (body.remarketing5h != null) patch.remarketing5h = String(body.remarketing5h);
  if (body.introImageIds !== undefined) {
    patch.introImageIds = Array.isArray(body.introImageIds)
      ? body.introImageIds
      : String(body.introImageIds || '').split(',').map((t) => t.trim()).filter(Boolean);
  }
  if (body.triggers != null) {
    patch.triggers = Array.isArray(body.triggers)
      ? body.triggers
      : String(body.triggers).split(',').map((t) => t.trim()).filter(Boolean);
  }
  // FASE 3g: id/bodega de DroPanas para este producto (ver
  // dropanasOrderAutomation.js). Vacio/invalido se guarda como null: sin
  // esto, el producto simplemente no participa de la creacion automatica de
  // pedidos hasta que se cargue aca o en el mapeo manual del panel.
  if (body.dropanasProductId !== undefined) {
    const id = Number(body.dropanasProductId);
    patch.dropanasProductId = Number.isInteger(id) && id > 0 ? id : null;
  }
  if (body.dropanasWarehouseId !== undefined) {
    const id = Number(body.dropanasWarehouseId);
    patch.dropanasWarehouseId = Number.isInteger(id) && id > 0 ? id : null;
  }
  // Descuento por pagar el envio por adelantado, propio de este producto.
  if (body.prepayDiscountType !== undefined) {
    const type = ['percent', 'amount', 'none'].includes(body.prepayDiscountType) ? body.prepayDiscountType : '';
    const value = Number(body.prepayDiscountValue);
    patch.prepayDiscountType = type;
    patch.prepayDiscountValue = null;
    if (type === 'percent' || type === 'amount') {
      const ok = Number.isFinite(value) && value > 0 && (type === 'amount' || value <= 90);
      if (ok) patch.prepayDiscountValue = Math.round(value * 100) / 100;
      else patch.prepayDiscountType = '';
    }
  }
  return patch;
}

/* ---------- cupones ---------- */

router.get('/api/coupons', (_req, res) => {
  res.json(coupons.listCoupons());
});

router.post('/api/coupons', (req, res) => {
  const coupon = coupons.createCoupon(sanitizeCouponInput(req.body));
  res.json(coupon);
});

router.post('/api/coupons/:id', (req, res) => {
  const coupon = coupons.updateCoupon(req.params.id, sanitizeCouponInput(req.body));
  if (!coupon) return res.status(404).json({ error: 'No existe ese cupon' });
  res.json(coupon);
});

router.delete('/api/coupons/:id', (req, res) => {
  const ok = coupons.deleteCoupon(req.params.id);
  if (!ok) return res.status(404).json({ error: 'No existe ese cupon' });
  res.json({ ok: true });
});

function sanitizeCouponInput(body) {
  const patch = {};
  if (body.code != null) patch.code = String(body.code).trim().toUpperCase();
  if (body.discountPercent != null) patch.discountPercent = Number(body.discountPercent) || 0;
  if (body.description != null) patch.description = String(body.description);
  if (body.active != null) patch.active = Boolean(body.active);
  return patch;
}

/* ---------- biblioteca de imagenes ---------- */

router.get('/api/library', (_req, res) => {
  res.json(library.listImages());
});

router.get('/api/library/folders', (_req, res) => {
  res.json(library.listFolders());
});

router.post('/api/library', upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Falta el archivo' });
  try {
    const item = library.addImage({
      buffer: req.file.buffer,
      mime: req.file.mimetype,
      name: req.body?.name || req.file.originalname,
      folder: req.body?.folder || null,
    });
    res.json(item);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Renombrar una imagen y/o moverla de carpeta.
router.post('/api/library/:id', (req, res) => {
  const patch = {};
  if (req.body?.name != null) {
    const name = String(req.body.name).trim();
    if (!name) return res.status(400).json({ error: 'El nombre no puede quedar vacio' });
    patch.name = name;
  }
  if (req.body?.folder !== undefined) {
    patch.folder = req.body.folder ? String(req.body.folder).trim().slice(0, 60) || null : null;
  }
  const item = library.updateImage(req.params.id, patch);
  if (!item) return res.status(404).json({ error: 'No existe esa imagen' });
  res.json(item);
});

router.delete('/api/library/:id', (req, res) => {
  const ok = library.deleteImage(req.params.id);
  if (!ok) return res.status(404).json({ error: 'No existe esa imagen' });
  res.json({ ok: true });
});

/* ---------- cobertura de agencias (Excel) ---------- */

router.get('/api/agencies/meta', (_req, res) => {
  res.json(agencies.getMeta());
});

router.post('/api/agencies/import', upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Falta el archivo' });
  try {
    const meta = agencies.importFromWorkbookBuffer(req.file.buffer);
    res.json({ ok: true, ...meta });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/* ---------- configuracion ---------- */

// Fallos recientes de la IA (OpenAI): motivo y cuantos, sin entrar a Render.
router.get('/api/ai-errors', (_req, res) => {
  res.json(require('../aiErrors').summary());
});

router.get('/api/settings', (_req, res) => {
  res.json(settingsStore.getSettings());
});

// FASE 1 (H13): antes, un valor negativo o invalido en estos campos (por
// ejemplo escribir "-5" en "palabras por mensaje", o un campo vacio que
// llega como "" y Number("") = 0, o un typo que llega como texto) se
// guardaba tal cual en settings.json sin ningun chequeo. Segun el campo,
// eso rompia el bot de formas confusas y silenciosas: maxWordsPerMessage
// negativo podia colgar chunkByWords en un loop infinito (ver ai.js),
// remarketingHourStart/End fuera de 0-23 rompia la comparacion de horario,
// etc. Ahora se valida ANTES de guardar nada: si algun campo numerico no
// pasa su chequeo, la respuesta es 400 con un mensaje claro (nombra el
// campo y por que), y NINGUN campo de la tanda se guarda (todo o nada, para
// no dejar la configuracion a medio actualizar).
const NUMERIC_SETTINGS_RULES = {
  openaiTemperature: { min: 0, max: 2 },
  openaiHistoryN: { min: 1, integer: true },
  replyDelayMs: { min: 0, integer: true },
  maxWordsPerMessage: { min: 1, integer: true },
  maxWordsHardCap: { min: 1, integer: true },
  maxMessageParts: { min: 1, integer: true },
  splitMinWords: { min: 0, integer: true },
  splitGapMinMs: { min: 0, integer: true },
  splitGapMaxMs: { min: 0, integer: true },
  remarketingHourStart: { min: 0, max: 23, integer: true },
  remarketingHourEnd: { min: 0, max: 23, integer: true },
  maxAutoSendsPerDay: { min: 1, max: 10, integer: true },
  autoSendHourStart: { min: 0, max: 23, integer: true },
  autoSendHourEnd: { min: 1, max: 24, integer: true },
};

// Devuelve { patch, errors }: patch trae listos para guardar los campos
// numericos que pasaron su validacion; errors trae un mensaje claro por
// cada campo presente en el body que NO paso (fuera de rango, no es un
// numero, no es entero cuando tiene que serlo). Exportada aparte para poder
// probarla directo sin tener que armar un request HTTP real.
function validateNumericSettings(body) {
  const patch = {};
  const errors = [];
  for (const [field, rule] of Object.entries(NUMERIC_SETTINGS_RULES)) {
    if (body[field] == null || body[field] === '') continue;
    const n = Number(body[field]);
    if (!Number.isFinite(n)) {
      errors.push(`"${field}" tiene que ser un numero (recibido: ${JSON.stringify(body[field])}).`);
      continue;
    }
    if (rule.integer && !Number.isInteger(n)) {
      errors.push(`"${field}" tiene que ser un numero entero (recibido: ${n}).`);
      continue;
    }
    if (rule.min != null && n < rule.min) {
      errors.push(`"${field}" no puede ser menor que ${rule.min} (recibido: ${n}).`);
      continue;
    }
    if (rule.max != null && n > rule.max) {
      errors.push(`"${field}" no puede ser mayor que ${rule.max} (recibido: ${n}).`);
      continue;
    }
    patch[field] = n;
  }
  return { patch, errors };
}

// FASE 7: ajustes nuevos (todos con su propio interruptor, apagados por
// defecto). Se validan aca porque la ruta de abajo solo guarda campos conocidos.
// Un campo que llega vacio/null se guarda como null (= "Jere todavia no lo cargo"),
// asi el calendario y la fecha limite siguen apagados hasta que haya dato real.
const FASE7_BOOLS = [
  'orderConfirmEnabled', 'calendarEnabled', 'dispatchOnSaturday', 'tealcaStorageBusinessDays',
  'quickPickupCouponEnabled', 'lastNoticeEnabled', 'prepayEnabled',
];
const FASE7_NUMS = {
  orderConfirmDelayMin: { min: 0, max: 240 },
  orderConfirmNearCutoffDelayMin: { min: 0, max: 240 },
  orderConfirmReminderAfterH: { min: 1, max: 48 },
  orderConfirmExpireAfterH: { min: 1, max: 72 },
  dispatchCutoffHour: { min: 0, max: 23, nullable: true },
  dispatchCutoffMinute: { min: 0, max: 59 },
  tealcaStorageDays: { min: 1, max: 60, nullable: true },
  quickPickupHours: { min: 1, max: 720 },
  quickPickupDiscountPercent: { min: 1, max: 90 },
  quickPickupCouponValidDays: { min: 1, max: 365 },
  prepayDiscountPercent: { min: 0, max: 50 },
  prepayOfferExpireMin: { min: 5, max: 1440 },
  prepayPaymentExpireH: { min: 1, max: 72 },
  lastNoticeHour: { min: 0, max: 23 },
  lastNoticeDailyCap: { min: 1, max: 500 },
};
const FASE7_TEXTS = ['pickupDeadlineTemplateName', 'pickupDeadlineTemplateLanguage', 'lastNoticeTemplateName', 'lastNoticeTemplateLanguage', 'pickupReminderTemplateName', 'pickupReminderTemplateLanguage', 'prepayShippingAmount', 'prepayPaymentInfo'];

function validateFase7Settings(body) {
  const patch = {};
  const errors = [];
  for (const f of FASE7_BOOLS) {
    if (body[f] === undefined) continue;
    patch[f] = body[f] === null && f === 'dispatchOnSaturday' ? null : Boolean(body[f]);
  }
  for (const [f, rule] of Object.entries(FASE7_NUMS)) {
    if (body[f] === undefined) continue;
    if ((body[f] === null || body[f] === '') && rule.nullable) { patch[f] = null; continue; }
    const n = Number(body[f]);
    if (!Number.isInteger(n) || n < rule.min || n > rule.max) {
      errors.push(`"${f}" tiene que ser un entero entre ${rule.min} y ${rule.max} (recibido: ${JSON.stringify(body[f])}).`);
      continue;
    }
    patch[f] = n;
  }
  for (const f of FASE7_TEXTS) {
    if (body[f] === undefined) continue;
    const t = String(body[f] || '').trim();
    patch[f] = t || (f.endsWith('Language') ? 'es' : null);
  }
  if (body.holidays !== undefined) {
    const list = Array.isArray(body.holidays) ? body.holidays : String(body.holidays || '').split(/[\s,;]+/);
    const clean = list.map((t) => String(t).trim()).filter(Boolean);
    const bad = clean.filter((d) => !/^\d{4}-\d{2}-\d{2}$/.test(d));
    if (bad.length) errors.push(`"holidays": fechas con formato invalido (usa AAAA-MM-DD): ${bad.join(', ')}.`);
    else patch.holidays = [...new Set(clean)].sort();
  }
  if (body.reminderScheduleMode !== undefined) {
    if (['fixed', 'deadline'].includes(body.reminderScheduleMode)) patch.reminderScheduleMode = body.reminderScheduleMode;
    else errors.push('"reminderScheduleMode" tiene que ser "fixed" o "deadline".');
  }
  if (body.transitDaysDefault !== undefined) {
    const min = Number(body.transitDaysDefault?.min);
    const max = Number(body.transitDaysDefault?.max);
    if (!Number.isInteger(min) || !Number.isInteger(max) || min < 1 || max < min) errors.push('"transitDaysDefault" necesita min >= 1 y max >= min.');
    else patch.transitDaysDefault = { min, max };
  }
  return { patch, errors };
}

// Vista previa (y, solo con confirm:true, guardado) de los dias de transito
// reales por region, calculados con los pedidos que ya llegaron.
router.post('/api/calendar/recalculate-transit', (req, res) => {
  const transitStats = require('../transitStats');
  const settings = settingsStore.getSettings();
  const result = transitStats.compute(listSessions(), settings);
  if (req.body?.confirm === true) {
    settingsStore.updateSettings({ transitDaysByRegion: result.suggested });
    return res.json({ ok: true, saved: true, ...result });
  }
  res.json({ ok: true, saved: false, ...result });
});

// Fase 7A: pedidos que todavia esperan la confirmacion del cliente.
router.get('/api/order-confirm/unconfirmed', (_req, res) => {
  const orderConfirm = require('../orderConfirm');
  const rows = listSessions()
    .filter((s) => s.orderConfirm && s.orderConfirm.status !== 'confirmed' && orderConfirm.isGated(s))
    .map((s) => ({ phone: s.phone, name: s.name || s.card?.nombre || '', status: s.orderConfirm.status, sentAt: s.orderConfirm.sentAt || null, scheduledFor: s.orderConfirm.scheduledFor || null }));
  res.json({ unconfirmed: rows });
});

// "Marcar confirmado por telefono": el pedido se sube igual que si el cliente tocara el boton.
router.post('/api/order-confirm/:phone/confirm', (req, res) => {
  const phone = String(req.params.phone);
  if (!getSession(phone)?.soldAt) return res.status(404).json({ error: 'No hay una venta para ese telefono.' });
  const changed = require('../orderConfirm').confirm(phone, 'panel_telefono');
  res.json({ ok: true, changed });
});

// Fase 7E: reporte de devoluciones (solo lectura). ?from=AAAA-MM-DD&to=AAAA-MM-DD&format=csv
router.get('/api/reports/returns', (req, res) => {
  const ymd = /^\d{4}-\d{2}-\d{2}$/;
  const from = ymd.test(String(req.query.from || '')) ? String(req.query.from) : undefined;
  const to = ymd.test(String(req.query.to || '')) ? String(req.query.to) : undefined;
  const returnsReport = require('../returnsReport');
  const report = returnsReport.compute(listSessions(), { from, to });
  if (req.query.format === 'csv') {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="devoluciones.csv"');
    return res.send(returnsReport.toCsv(report));
  }
  res.json(report);
});

// Pago del envio por adelantado (prepayShipping.js): pagos por confirmar.
router.get('/api/prepay/pending', (_req, res) => {
  res.json({ rows: require('../prepayShipping').pending(listSessions()) });
});

router.post('/api/prepay/:phone/decide', async (req, res) => {
  try {
    const r = await require('../prepayShipping').decide(String(req.params.phone), req.body?.paid === true);
    if (!r.ok) return res.status(400).json({ error: r.error });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Necesita atencion: lista aparte y boton "Resuelto" (attention.js).
router.get('/api/attention', (_req, res) => {
  res.json({ rows: require('../attention').list(listSessions()) });
});

router.post('/api/attention/:phone/resolve', (req, res) => {
  const phone = String(req.params.phone);
  const s = getSession(phone);
  if (!s?.stage) return res.status(404).json({ error: 'No existe esa conversacion.' });
  const reactivate = req.body?.reactivate !== false;
  const saved = updateSession(phone, require('../attention').resolvePatch(s, { reactivate }));
  res.json({ ok: true, paused: Boolean(saved.paused), stage: saved.stage });
});

// S8: sincronizacion DroPanas (reconciliador). La primera correccion la
// aprueba Jere y sale en silencio (cero mensajes).
router.get('/api/dropanas/reconcile/status', (_req, res) => {
  try {
    const state = dropanasMonitor.loadState();
    const status = dropanasMonitor.status();
    res.json({
      enabled: settingsStore.getSettings().dropanasReconcileEnabled === true,
      lastReconcile: state.lastReconcile || null,
      lastReconcileDry: state.lastReconcileDry || null,
      firstApprovalPending: !state.lastReconcile,
      unknownStatuses: state.unknownStatuses || {},
      expired: status.expired,
      expiredReasons: status.expiredReasons,
      recentExpired: status.recentExpired,
      nextRetryAt: status.nextRetryAt,
      pending: status.pending,
      log: require('../dropanasReconciler').readLog(100),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/api/dropanas/reconcile/preview', async (_req, res) => {
  try {
    const result = await require('../dropanasReconciler').run({ mode: 'dry' });
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/api/dropanas/reconcile/apply', async (req, res) => {
  try {
    const first = !dropanasMonitor.loadState().lastReconcile;
    // La primera vez siempre en silencio, diga lo que diga el body.
    const silent = first || req.body?.silent !== false;
    const result = await require('../dropanasReconciler').run({ mode: 'live', silent });
    if (first) settingsStore.updateSettings({ dropanasReconcileEnabled: true });
    res.json({ ok: true, first, silent, ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/api/dropanas/reconcile/enabled', (req, res) => {
  const enabled = req.body?.enabled === true;
  settingsStore.updateSettings({ dropanasReconcileEnabled: enabled });
  res.json({ ok: true, enabled });
});

// Fase 7D: lista "Llamar hoy" y marca "Contactado hoy" (con ella el ultimo aviso no se manda ese dia).
router.get('/api/last-notice/call-today', (_req, res) => {
  res.json({ rows: require('../lastNotice').callToday(listSessions()) });
});
router.post('/api/last-notice/:phone/contacted', (req, res) => {
  const phone = String(req.params.phone);
  if (!getSession(phone)?.stage) return res.status(404).json({ error: 'No existe esa conversacion.' });
  const s = require('../lastNotice').setPhoneContact(phone, req.body?.note);
  res.json({ ok: true, phoneContactAt: s.phoneContactAt });
});

router.post('/api/settings', (req, res) => {
  const body = req.body || {};
  const f7 = validateFase7Settings(body);
  if (f7.errors.length) return res.status(400).json({ error: 'Configuracion invalida: ' + f7.errors.join(' ') });
  // FASE 1 (H13): se valida primero; si algo no pasa, se corta aca con 400
  // y no se toca settings.json (ni siquiera los campos de texto de abajo).
  const { patch: numericPatch, errors } = validateNumericSettings(body);
  if (errors.length) {
    return res.status(400).json({ error: 'Configuracion invalida: ' + errors.join(' ') });
  }
  const patch = { ...numericPatch, ...f7.patch };
  // El descuento por pagar el envio no se puede prender sin el monto y los datos de pago.
  if (f7.patch.prepayEnabled === true) {
    const cur = settingsStore.getSettings();
    const amount = 'prepayShippingAmount' in f7.patch ? f7.patch.prepayShippingAmount : cur.prepayShippingAmount;
    const info = 'prepayPaymentInfo' in f7.patch ? f7.patch.prepayPaymentInfo : cur.prepayPaymentInfo;
    if (!String(amount || '').trim() || !String(info || '').trim()) {
      return res.status(400).json({ error: 'Para prender el descuento primero guarda el monto del envío y los datos de pago móvil.' });
    }
  }
  // Fase 7A: al prender la confirmacion se guarda desde cuando rige; las ventas
  // anteriores no se bloquean (ver orderConfirm.isGated).
  if (f7.patch.orderConfirmEnabled === true && !settingsStore.getSettings().orderConfirmActivatedAt) {
    patch.orderConfirmActivatedAt = new Date().toISOString();
  }
  // Pago del envio por adelantado: solo se ofrece en ventas cerradas despues de prenderlo.
  if (f7.patch.prepayEnabled === true && !settingsStore.getSettings().prepayActivatedAt) {
    patch.prepayActivatedAt = new Date().toISOString();
  }
  const fields = [
    'businessName',
    'welcomeMessage',
    'knowledgeBase',
    'openaiModel',
    'dataRequestTemplate',
    'shippingTemplateName',
    'shippingTemplateLanguage',
    'shippingFreeText',
    'pickupTemplateName',
    'pickupTemplateLanguage',
    'deliveredTemplateName',
    'deliveredTemplateLanguage',
    'noveltyTemplateName',
    'noveltyTemplateLanguage',
    'returnPendingTemplateName',
    'returnPendingTemplateLanguage',
  ];
  for (const f of fields) if (body[f] != null) patch[f] = String(body[f]);
  if (body.welcomeImageIds !== undefined) {
    patch.welcomeImageIds = Array.isArray(body.welcomeImageIds)
      ? body.welcomeImageIds
      : String(body.welcomeImageIds || '').split(',').map((t) => t.trim()).filter(Boolean);
  }
  // FASE 1 (H13): los campos numericos de arriba (openaiTemperature,
  // openaiHistoryN, replyDelayMs, maxWordsPerMessage, maxWordsHardCap,
  // maxMessageParts, splitMinWords, splitGapMinMs, splitGapMaxMs,
  // remarketingHourStart, remarketingHourEnd) ya quedaron en numericPatch,
  // validados, mas arriba: no se vuelven a asignar aca sin chequeo.
  if (body.botEnabled != null) patch.botEnabled = Boolean(body.botEnabled);
  if (body.splitRepliesEnabled != null) patch.splitRepliesEnabled = Boolean(body.splitRepliesEnabled);
  if (body.audioReplyEnabled != null) patch.audioReplyEnabled = Boolean(body.audioReplyEnabled);
  if (body.remarketingEnabled != null) patch.remarketingEnabled = Boolean(body.remarketingEnabled);
  // BUG YA CORREGIDO: este campo se agrego en el panel (index.html/app.js) y
  // en los defaults (settings.js) pero se quedo afuera de esta lista de
  // campos que esta ruta realmente persiste, asi que el numero JAMAS se
  // guardaba en settings.json por mas que el usuario lo cargara y tocara
  // "Guardar" — por eso el aviso de venta por WhatsApp nunca funcionaba
  // (ni el envio real en una venta, ni el boton de prueba), sin ningun
  // error visible: el numero que se probaba siempre terminaba vacio.
  if (body.saleNotifyPhone != null) patch.saleNotifyPhone = String(body.saleNotifyPhone).replace(/\D/g, '');
  res.json(settingsStore.updateSettings(patch));
});

router.post('/api/bot/toggle', (req, res) => {
  const enabled = Boolean(req.body?.enabled);
  const s = settingsStore.updateSettings({ botEnabled: enabled });
  res.json({ ok: true, botEnabled: s.botEnabled });
});

/* ---------- envios masivos ---------- */

// Intenta traer las plantillas ya aprobadas desde Meta. Si no esta
// configurado WHATSAPP_BUSINESS_ACCOUNT_ID, el panel simplemente deja
// escribir el nombre de la plantilla a mano (como ya hacia broadcast.js).
router.get('/api/templates', async (_req, res) => {
  const wabaId = process.env.WHATSAPP_BUSINESS_ACCOUNT_ID;
  const token = process.env.WHATSAPP_TOKEN;
  if (!wabaId || !token) return res.json({ available: false, templates: [] });

  try {
    const apiVersion = process.env.WHATSAPP_API_VERSION || 'v20.0';
    const { data } = await axios.get(`https://graph.facebook.com/${apiVersion}/${wabaId}/message_templates`, {
      headers: { Authorization: `Bearer ${token}` },
      params: { limit: 100 },
      timeout: 10000,
    });
    const templates = (data.data || [])
      .filter((t) => t.status === 'APPROVED')
      // FASE 2 (H17): antes se descartaba `components` (header/body/footer/
      // botones tal cual esta aprobado en Meta), asi que el panel no tenia
      // forma de mostrar ni previsualizar el contenido real de una
      // plantilla, solo su nombre. Ahora se manda completo.
      .map((t) => ({ name: t.name, language: t.language, category: t.category, components: t.components || [] }));
    res.json({ available: true, templates });
  } catch (err) {
    res.json({ available: false, templates: [], error: err.message });
  }
});

// FASE 2 (H06/H17): previsualiza el contenido de una plantilla (texto con
// variables ya reemplazadas, header, footer, botones) SIN mandar nada.
// Usa exactamente la misma funcion (templateSend.previewTemplateContent)
// que usa el envio real, para que la vista previa nunca pueda mostrar algo
// distinto de lo que se termina mandando.
router.post('/api/templates/:name/preview', async (req, res) => {
  const templateName = req.params.name;
  const languageCode = req.body?.languageCode || 'es';
  const values = Array.isArray(req.body?.values) ? req.body.values.map(String) : [];
  const headerImageUrl = req.body?.headerImageUrl || null;

  const snapshot = await previewTemplateContent({ templateName, languageCode, values, headerImageUrl });
  if (!snapshot) {
    return res.status(404).json({ error: 'No se pudo encontrar/reconstruir esa plantilla aprobada en Meta.' });
  }
  res.json({ snapshot });
});

// FASE 2 (H17): "probar en mi numero" generico para cualquier plantilla,
// mandandola de verdad a un solo numero (no queda en el historial de
// ningun cliente ni en ningun run de broadcast, es solo una prueba).
router.post('/api/templates/:name/test-send', async (req, res) => {
  const templateName = req.params.name;
  const languageCode = req.body?.languageCode || 'es';
  const values = Array.isArray(req.body?.values) ? req.body.values.map(String) : [];
  const headerImageUrl = req.body?.headerImageUrl || null;
  const phone = String(req.body?.phone || '').replace(/\D/g, '');
  if (!phone) return res.status(400).json({ error: 'Falta el numero de telefono de prueba.' });

  try {
    const { wamid, snapshot } = await sendTemplateWithSnapshot({ to: phone, templateName, languageCode, values, headerImageUrl });
    res.json({ ok: true, wamid, snapshot });
  } catch (err) {
    res.status(502).json({ ok: false, error: err.response?.data?.error?.message || err.message });
  }
});

router.get('/api/broadcasts', (_req, res) => {
  res.json(broadcasts.listRuns());
});

router.post('/api/broadcasts', async (req, res) => {
  const templateName = String(req.body?.templateName || '').trim();
  if (!templateName) return res.status(400).json({ error: 'Falta el nombre de la plantilla' });

  const params = Array.isArray(req.body?.params) ? req.body.params : [];
  const target = req.body?.target || { scope: 'all' };
  const languageCode = req.body?.languageCode || 'es';
  const headerImageUrl = req.body?.headerImageUrl || null;

  const targets = broadcasts.resolveTargets(target);
  if (!targets.length) return res.status(400).json({ error: 'No hay conversaciones que coincidan con ese filtro' });

  const run = await broadcasts.startRun({ templateName, languageCode, params, target, headerImageUrl });
  res.json(run);
});

/* ---------- envio masivo PERSONALIZADO (variables distintas por cliente) ---------- */

// A diferencia de /api/broadcasts (que manda las mismas variables a todo el
// mundo), esto lee un Excel con una fila por cliente (telefono, nombre,
// apellido, monto...) y cada uno recibe la plantilla con SUS propios datos.
// No manda nada todavia: solo analiza el Excel y devuelve la lista para que
// el negocio la revise en el panel antes de confirmar.
router.post('/api/broadcasts/personalized/preview', upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Falta el archivo' });
  try {
    const { rows, camposDetectados } = personalizedBroadcast.parsePersonalizedList(req.file.buffer);
    res.json({ ok: true, rows, camposDetectados });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Confirma en bloque: manda la plantilla a cada fila valida del Excel ya
// revisado, con sus propias variables en el orden indicado (order), una por
// una con una pausa chica entre cada envio (ver personalizedBroadcast.js).
router.post('/api/broadcasts/personalized/send', async (req, res) => {
  const templateName = String(req.body?.templateName || '').trim();
  if (!templateName) return res.status(400).json({ error: 'Falta el nombre de la plantilla' });
  const order = Array.isArray(req.body?.order) ? req.body.order : [];
  if (!order.length) return res.status(400).json({ error: 'Falta indicar el orden de las variables de la plantilla' });
  const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
  if (!rows.length) return res.status(400).json({ error: 'No hay filas para mandar' });
  const languageCode = String(req.body?.languageCode || 'es').trim() || 'es';

  const results = await personalizedBroadcast.sendPersonalized({ templateName, languageCode, order, rows });
  res.json({ ok: true, results });
});

/* ---------- simulador ---------- */

router.get('/api/simulator', (_req, res) => {
  res.json(simulator.getState());
});

router.post('/api/simulator/reset', (_req, res) => {
  res.json(simulator.reset());
});

router.post('/api/simulator/message', async (req, res) => {
  const text = String(req.body?.text || '').trim();
  if (!text) return res.status(400).json({ error: 'El mensaje esta vacio' });
  try {
    const result = await simulator.sendMessage(text);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/api/simulator/location', async (req, res) => {
  const { lat, lng } = req.body || {};
  if (lat == null || lng == null) return res.status(400).json({ error: 'Faltan lat/lng' });
  const result = await simulator.sendLocation(Number(lat), Number(lng));
  res.json(result);
});

/* ---------- copia de seguridad ---------- */

// Junta lo que no esta en el codigo (y por lo tanto se puede perder si el
// servicio se reinicia sin disco persistente): conversaciones, catalogo,
// cupones y configuracion. Se descarga como un solo JSON desde el panel.
function buildBackup() {
  const safe = (fn, fallback) => {
    try {
      return fn();
    } catch (err) {
      return fallback;
    }
  };
  return {
    generatedAt: new Date().toISOString(),
    sessions: listSessions(),
    products: catalog.listProducts(),
    coupons: coupons.listCoupons(),
    settings: settingsStore.getSettings(),
    library: safe(() => library.listImages(), []),
    agencies: safe(() => agencies.loadAgencies(), []),
    broadcasts: safe(() => broadcasts.listRuns(), []),
    pushSubscriptions: safe(() => push.listSubscriptions(), []),
  };
}

router.get('/api/backup', (_req, res) => {
  const backup = buildBackup();
  const filename = `chispudos-backup-${new Date().toISOString().slice(0, 10)}.json`;
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.json(backup);
});

// Igual que el backup pero en CSV, pensado para abrir en Excel/Sheets: una
// fila por conversacion con lo que sirve para llevar cuentas o declarar.
router.get('/api/export.csv', (_req, res) => {
  const sessions = listSessions();
  const header = [
    'Telefono',
    'Nombre',
    'Etapa',
    'Producto',
    'Ciudad',
    'Monto vendido',
    'Nota interna',
    'Ultimo mensaje',
    'Creado',
  ];
  const csvEscape = (value) => {
    const str = String(value ?? '');
    return /[",\n;]/.test(str) ? '"' + str.replace(/"/g, '""') + '"' : str;
  };
  const rows = sessions.map((s) => {
    const history = s.history || [];
    const last = history[history.length - 1];
    return [
      s.phone,
      s.name || '',
      STAGE_LABELS[s.stage] || s.stage || '',
      s.card?.producto || '',
      s.card?.ciudad || '',
      s.card?.monto != null ? s.card.monto : '',
      s.internalNote || '',
      (last ? last.at : s.updatedAt) || '',
      s.createdAt || '',
    ];
  });
  const csv = [header, ...rows].map((row) => row.map(csvEscape).join(',')).join('\r\n');
  const filename = `chispudos-ventas-${new Date().toISOString().slice(0, 10)}.csv`;
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  // BOM al inicio para que Excel muestre bien las tildes/eñes.
  res.send('\uFEFF' + csv);
});

// FASE 1 (H13): expuesta aparte (sin cambiar lo que exporta este modulo
// para el resto del bot, que sigue siendo el router) para poder probar la
// validacion de settings numericos directo, sin armar un request HTTP real.
router.validateNumericSettings = validateNumericSettings;
// Mismo contenido que "Descargar copia" del panel, para la API con clave (backupApi.js).
router.buildBackup = buildBackup;
// FASE 1 (H29): idem para probar el limite de intentos de /panel/login sin
// tener que mandarle 5 requests HTTP reales con credenciales falsas.
router._testLoginRateLimit = { loginRateLimit, registerFailedLogin, clearFailedLogins, loginAttemptsByIp };

module.exports = router;
