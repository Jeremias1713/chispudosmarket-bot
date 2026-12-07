'use strict';

const axios = require('axios');
const crypto = require('crypto');
const { getSession, updateSession, listSessions } = require('./state');
const settingsStore = require('./settings');
const dropanasApi = require('./dropanasApi');
const { SOLD_STAGES } = require('./stageRules');
const agencies = require('./agencies');
const catalog = require('./catalog');
const fs = require('fs');
const path = require('path');
const { DATA_DIR } = require('./dataDir');

const CACHE_MS = 5 * 60 * 1000;
// Etapas que normalmente significan que el pedido ya salió por DroPanas.
// OJO: el clasificador por IA a veces salta directo a estas etapas en una
// venta recién cerrada (ver flow.js), así que la etapa sola NO bloquea: solo
// genera un aviso. Lo que sí bloquea es tener una guía cargada.
const DISPATCHED_STAGES = ['tienda_maracaibo', 'esperando_retiro', 'en_camino', 'novedad', 'pendiente_devolucion', 'entregado'];
// Un intento que quedó en "subiendo" más de este tiempo se considera cortado
// (por ejemplo, el servicio se reinició a mitad del envío).
const STALE_UPLOAD_MS = 2 * 60 * 1000;
// Ningún frasco se vende por debajo de esto: un precio menor casi siempre es
// un monto mal escrito (por ejemplo "51.900" leído como 51,9).
const MIN_UNIT_PRICE_VES = 1000;
// Reintentos del modo automático: cada cuánto y cuántas veces como máximo.
const AUTO_RETRY_MS = 10 * 60 * 1000;
const AUTO_RETRY_MAX = 5;
let cache = null;
let cachePromise = null;
// Catalogo de oficinas Tealca: cambia muy poco y la consulta es lenta, asi que
// va aparte, con cache larga y una copia guardada en disco para cuando
// DroPanas tarda o falla (los IDs de oficina siguen siendo validos).
const OFFICE_CACHE_MS = 6 * 60 * 60 * 1000;
const OFFICE_FAIL_RETRY_MS = 60 * 1000;
const OFFICE_TIMEOUT_MS = 60 * 1000;
const OFFICE_FILE = path.join(DATA_DIR, 'dropanas-oficinas.json');
let officeCache = null;
let officePromise = null;
// Sube con cada guardado de configuración: una validación que empezó con la
// configuración vieja no puede dejar su resultado guardado en caché.
let configVersion = 0;
// Caché de estados/ciudades de DroPanas. Solo guarda respuestas buenas y por
// un tiempo limitado: un error (por ejemplo un 403 de hoy) nunca queda fijo.
const geoCache = new Map();
const locks = new Set();
let autoRetryTimer = null;

function fold(value) {
  return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function defaultMappings() {
  return [
    { id: 'turkesterone', label: 'Turkesterone', aliases: ['turkesterone'], productId: 20702, warehouseId: 1, prices: { 1: 39900 }, enabled: true },
    { id: 'shilajit', label: 'Shilajit Viking', aliases: ['shilajit', 'shilajit viking'], productId: 20343, warehouseId: 1, prices: { 1: 36900, 2: 51900 }, enabled: true },
    { id: 'shilajit-resina', label: 'Shilajit Resina', aliases: ['shilajit resina', 'shilajit de resina', 'resina shilajit'], productId: 20448, warehouseId: 1, prices: { 1: 36900, 2: 51900 }, enabled: true },
  ];
}

// La subida AUTOMATICA de pedidos a DroPanas esta bloqueada por defecto: cada
// pedido lo envia una persona con el boton "Enviar a DroPanas" del chat (o de
// la pestaña Subir pedidos), despues de revisar y corregir los datos. Solo se
// puede volver a habilitar a proposito con DROPANAS_AUTO_CREATE_ALLOWED=1.
function autoCreateAllowed() {
  return process.env.DROPANAS_AUTO_CREATE_ALLOWED === '1';
}

function settings() {
  const current = settingsStore.getSettings();
  const defaults = defaultMappings();
  const stored = Array.isArray(current.dropanasOrderMappings) ? current.dropanasOrderMappings : [];
  // Migración puntual: si ya se había guardado la configuración anterior,
  // incorpora Resina sin borrar precios o alias personalizados del operador.
  const resin = defaults.find((row) => row.id === 'shilajit-resina');
  const mappings = stored.length
    ? [...stored, ...(stored.some((row) => row.id === resin.id || Number(row.productId) === resin.productId) ? [] : [resin])]
    : defaults;
  return {
    uploadEnabled: Boolean(current.dropanasOrderUploadEnabled),
    autoCreateEnabled: autoCreateAllowed() && Boolean(current.dropanasOrderAutoCreateEnabled),
    autoCreateLocked: !autoCreateAllowed(),
    activatedAt: current.dropanasOrderActivatedAt || null,
    mappings,
  };
}

// FASE 3g: antes, el ÚNICO lugar donde un producto podía quedar vinculado a
// DroPanas era esta tabla de mapeo manual (3 productos hardcodeados de
// arranque, o los que el operador cargara a mano, duplicando nombre/precio
// que YA estaban cargados en el catálogo normal del bot, ver catalog.js).
// Cualquier producto real que no estuviera en esa lista separada quedaba
// SIEMPRE bloqueado ("no tiene un mapeo único a DroPanas"), sin importar que
// el catálogo tuviera el producto perfectamente cargado.
//
// Ahora, cualquier producto ACTIVO del catálogo que ya tenga cargado su
// dropanasProductId (ver catalog.js/blankProduct) se suma solo como un
// mapeo mas, usando el nombre y los precios que ya están en el catálogo.
// No se guarda nada nuevo en la configuración de este módulo: se calcula al
// vuelo cada vez, así que un cambio de precio en el catálogo se refleja acá
// sin tocar nada más. Si el operador YA definió a mano un mapeo con el
// MISMO id de producto DroPanas (tabla de "Subir pedidos" del panel), ese
// mapeo manual gana -- se respetan los alias/precios que haya ajustado.
//
// Esto se calcula aparte de settings() (y no se mezcla en config.mappings)
// para no ensuciar la tabla editable del panel: esos mapeos "del catálogo"
// no son filas para editar ahí, se editan en el catálogo de productos de
// siempre.
function catalogMappings(existingProductIds) {
  return catalog.listProducts()
    .filter((p) => p.active !== false)
    .filter((p) => {
      const id = Number(p.dropanasProductId);
      return Number.isInteger(id) && id > 0 && !existingProductIds.has(id);
    })
    .map((p) => {
      const prices = {};
      const basePrice = Number(p.price);
      if (Number.isFinite(basePrice) && basePrice > 0) prices[1] = basePrice;
      for (const row of catalog.normalizeQuantityPrices(p.quantityPrices)) prices[row.quantity] = row.total;
      const warehouseId = Number(p.dropanasWarehouseId);
      return {
        id: `catalogo-${p.id}`,
        label: p.name,
        aliases: [p.name],
        productId: Number(p.dropanasProductId),
        warehouseId: Number.isInteger(warehouseId) && warehouseId > 0 ? warehouseId : 1,
        prices,
        enabled: true,
      };
    });
}

// Mapeos manuales + los que salen solos del catálogo -- esta es la lista
// completa que se usa de verdad para encontrar a qué producto de DroPanas
// corresponde cada línea de un pedido (findMapping) y para saber qué
// productos/bodegas validar contra la API (snapshot). config.mappings (lo
// que devuelve settings(), y lo que edita el panel) sigue siendo SOLO la
// tabla manual, a propósito.
function matchableMappings(config = settings()) {
  const manual = Array.isArray(config?.mappings) ? config.mappings : [];
  const existingProductIds = new Set(
    manual.map((row) => Number(row.productId)).filter((id) => Number.isInteger(id) && id > 0)
  );
  return [...manual, ...catalogMappings(existingProductIds)];
}

function normalizeMapping(row, index) {
  const productId = Number(row?.productId);
  const warehouseId = Number(row?.warehouseId || 1);
  const prices = {};
  for (const [quantity, total] of Object.entries(row?.prices || {})) {
    const q = Number(quantity);
    const value = Number(total);
    if (Number.isInteger(q) && q > 0 && Number.isFinite(value) && value > 0) prices[q] = value;
  }
  return {
    id: String(row?.id || `producto-${index + 1}`).trim(),
    label: String(row?.label || '').trim(),
    aliases: [...new Set((Array.isArray(row?.aliases) ? row.aliases : String(row?.aliases || '').split(','))
      .map((item) => String(item || '').trim()).filter(Boolean))],
    productId: Number.isInteger(productId) && productId > 0 ? productId : null,
    warehouseId: Number.isInteger(warehouseId) && warehouseId > 0 ? warehouseId : 1,
    prices,
    enabled: row?.enabled !== false,
  };
}

function validateConfig(input) {
  const mappings = (Array.isArray(input?.mappings) ? input.mappings : []).map(normalizeMapping);
  const errors = [];
  if (!mappings.length) errors.push('Agrega al menos un producto.');
  for (const row of mappings) {
    if (!row.label) errors.push('Cada producto necesita un nombre visible.');
    if (!row.productId) errors.push(`${row.label || row.id}: falta el ID de producto DroPanas.`);
    if (!row.aliases.length) errors.push(`${row.label || row.id}: agrega al menos un alias.`);
    if (!Object.keys(row.prices).length) errors.push(`${row.label || row.id}: agrega al menos un precio por cantidad.`);
  }
  return { mappings, errors };
}

function saveConfig(input) {
  const { mappings, errors } = validateConfig(input);
  if (errors.length) throw new Error(errors.join(' '));
  const previous = settings();
  const uploadEnabled = Boolean(input.uploadEnabled);
  const autoCreateEnabled = autoCreateAllowed() && uploadEnabled && Boolean(input.autoCreateEnabled);
  let activatedAt = previous.activatedAt;
  if (autoCreateEnabled && !previous.autoCreateEnabled) activatedAt = new Date().toISOString();
  if (!autoCreateEnabled) activatedAt = null;
  settingsStore.updateSettings({
    dropanasOrderUploadEnabled: uploadEnabled,
    dropanasOrderAutoCreateEnabled: autoCreateEnabled,
    dropanasOrderActivatedAt: activatedAt,
    dropanasOrderMappings: mappings,
  });
  configVersion += 1;
  cache = null;
  cachePromise = null;
  officeCache = null;
  geoCache.clear();
  return settings();
}

function splitName(fullName) {
  const parts = String(fullName || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length < 2) return null;
  return { nombre: parts.slice(0, -1).join(' '), apellido: parts.at(-1) };
}

function localPhone(value) {
  let digits = String(value || '').replace(/\D/g, '');
  if (digits.startsWith('58') && digits.length === 12) digits = `0${digits.slice(2)}`;
  if (digits.length === 10 && digits.startsWith('4')) digits = `0${digits}`;
  return /^0(?:412|414|416|422|424|426)\d{7}$/.test(digits) ? digits : null;
}

function findMapping(productName, mappings) {
  const value = fold(productName);
  if (!value) return null;
  const matches = mappings.filter((row) => row.enabled).map((row) => {
    const score = Math.max(0, ...[row.label, ...(row.aliases || [])]
      .map((alias) => {
      const normalized = fold(alias);
      if (!normalized) return 0;
      if (value === normalized) return 10000 + normalized.length;
      if (value.includes(normalized)) return normalized.length;
      if (normalized.includes(value)) return Math.max(1, value.length - 1);
      return 0;
    }));
    return { row, score };
  }).filter((candidate) => candidate.score > 0).sort((a, b) => b.score - a.score);
  if (!matches.length || (matches[1] && matches[0].score === matches[1].score)) return null;
  return matches[0].row;
}

// Devuelve los productos DISTINTOS (por ID de DroPanas) que se nombran dentro
// de un texto. Sirve para detectar un combo escrito en una sola línea
// ("Turkesterone + Shilajit Viking"), que antes se subía como un solo
// producto. Si un alias está contenido en otro más largo que también aparece
// ("shilajit" dentro de "shilajit resina"), cuenta solo el más largo.
function mentionedProducts(productName, mappings) {
  const text = ` ${fold(productName)} `;
  if (!text.trim()) return [];
  const found = [];
  for (const row of mappings.filter((item) => item.enabled)) {
    const aliases = [row.label, ...(row.aliases || [])].map(fold).filter(Boolean);
    const hit = aliases.filter((alias) => text.includes(` ${alias} `)).sort((a, b) => b.length - a.length)[0];
    if (hit) found.push({ row, alias: hit });
  }
  const kept = found.filter((item) => !found.some((other) => other !== item
    && other.alias.length > item.alias.length && ` ${other.alias} `.includes(` ${item.alias} `)));
  const byProduct = new Map();
  for (const item of kept) byProduct.set(Number(item.row.productId), item.row);
  return [...byProduct.values()];
}

// Tipo de documento a partir de la cédula tal como la dio el cliente.
// Sin prefijo se asume venezolano (V). Solo se aceptan V y E; cualquier otro
// prefijo (J, G, P...) se devuelve como null para que se revise a mano.
function documentType(rawCedula) {
  const match = String(rawCedula || '').trim().match(/^([A-Za-z])(?=[\s.\-]*\d)/);
  if (!match) return 'V';
  const type = match[1].toUpperCase();
  return type === 'V' || type === 'E' ? type : null;
}

function referenceFor(phone, soldAt) {
  if (!soldAt || Number.isNaN(new Date(soldAt).getTime())) return null;
  const stamp = String(soldAt).replace(/\D/g, '').slice(0, 14);
  return `CHISPUDOS-${String(phone).slice(-10)}-${stamp}`.slice(0, 80);
}

// dropanasOrder guardado en la sesión, separado en "el de ESTA venta" y "el
// de una venta anterior". Cada venta tiene su propia referencia (teléfono +
// fecha de cierre), así que un pedido de una compra vieja ya no bloquea ni
// presta su clave a una compra nueva del mismo cliente.
function splitStoredOrder(stored, reference) {
  if (!stored) return { current: null, previous: null };
  const sameSale = !stored.externalReference || (reference && stored.externalReference === reference);
  return sameSale ? { current: stored, previous: null } : { current: null, previous: stored };
}

// "Agencia: X" en cualquier linea, con o sin negritas, viñetas o guiones.
const LABELED_AGENCY = /(?:^|\n)[\s>*•\-]*\**\s*(?:agencia|oficina)(?:\s+de\s+retiro|\s+tealca)?\s*\**\s*:\s*\**\s*([^\n]+)/gi;

// Frases que el bot escribe despues de "agencia"/"oficina" y que NO son el
// nombre de una sucursal ("mas cercana", "dentro de los 5 dias habiles",
// "al momento de retirar", "cuando llegues a ...").
const NOT_AN_AGENCY = /^(?:(?:la )?mas (?:cercan|convenient|proxim)\w*|dentro|al momento|cuando|que|para|donde|hasta|durante|antes|despues|en|y|o|por|con|sin|si|tu|tus|su|sus|mi|mis|ese|esa|este|esta|elegida|seleccionada|de tu|de su|a tu|mas conveniente|indicada|correspondiente|a retirar|a buscar|pagar)\b/;

function cleanAgency(raw) {
  const text = String(raw || '')
    .replace(/\*+/g, '')
    .replace(/["“”]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/[\s:;,.!?-]+$/, '')
    .replace(/^\d+[.)]\s*/, '')
    .trim();
  const folded = fold(text);
  if (folded.length < 3 || folded.length > 70) return null;
  const core = folded.replace(/^(?:(?:oficina|agencia|sucursal|tealca|de|la|el)\s+)+/, '');
  if (NOT_AN_AGENCY.test(folded) || NOT_AN_AGENCY.test(core)) return null;
  // "Tealca" o "agencia" a secas no dicen cual sucursal.
  if (!folded.replace(/\b(?:oficina|agencia|sucursal|tealca|de|la|el)\b/g, '').trim()) return null;
  // Plazos y pasos del retiro, no lugares (salvo que parezca una direccion).
  if (/\b(?:dias?|habiles|retirar|retiro|pagar|pago|plazo|semanas?|horas?|confirmas?)\b/.test(folded)
    && !/\b(?:av|avenida|calle|cc|centro comercial|local|sector|urb|urbanizacion)\b/.test(folded)) return null;
  return text;
}

function historyOrderFacts(history = []) {
  let quantity = null;
  let total = null;
  let agency = null;
  const messages = Array.isArray(history) ? history : [];
  let previousAssistant = '';
  for (const message of messages) {
    const content = String(message?.content || '');
    const normalized = fold(content);
    if (message?.role === 'user') {
      const numeric = normalized.match(/\b([1-9]|[12]\d)\s*(?:frascos?|potes?|unidades?)\b/);
      const word = normalized.match(/\b(un|una|uno|dos|tres|cuatro|cinco)\s*(?:frascos?|potes?|unidades?)?\b/);
      const values = { un: 1, una: 1, uno: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5 };
      if (numeric) quantity = Number(numeric[1]);
      else if (word && (/frasco|pote|unidad|combo|llevo|quiero|necesito/.test(normalized))) quantity = values[word[1]];
      else if (/cuantos?|cantidad|frascos?|potes?/.test(fold(previousAssistant))) {
        const short = normalized.match(/^(?:solo\s+)?(1|2|3|un|una|uno|dos|tres)(?:\s+para\s+probar)?$/);
        if (short) quantity = Number(short[1]) || values[short[1]];
      }
    }
    const moneyMatches = [...content.matchAll(/(\d{1,3}(?:[.,]\d{3})+|\d{4,6})\s*(?:Bs\.?|bol[ií]vares)/gi)];
    if (message?.role !== 'user' && moneyMatches.length) {
      const raw = moneyMatches.at(-1)[1];
      total = Number(raw.replace(/[.,](?=\d{3}(?:\D|$))/g, '').replace(',', '.')) || total;
    }
    if (message?.role !== 'user') {
      // 1) Lo mas confiable: el campo del resumen del pedido ("Agencia: X",
      //    "**Agencia:** X", "Oficina de retiro: X").
      const labeled = [...content.matchAll(LABELED_AGENCY)]
        .map((found) => cleanAgency(found[1]))
        .filter(Boolean);
      if (labeled.length) {
        agency = labeled.at(-1);
      } else {
        // 2) Frases como "retirar en la agencia de X". Solo cuentan si lo que
        //    sigue es de verdad un nombre de sucursal: antes "retirar y pagar
        //    en la agencia dentro de los 5 dias habiles" pisaba la agencia
        //    confirmada con "dentro de los 5 dias habiles".
        const isAgencyConfirmation = !/(^|\n)\s*\d+[.)]\s/.test(content)
          && /reserv|apart|retir|retiro|envi|entreg|resumen|pedido/i.test(content);
        const match = content.match(/(?:retirar|retiro)\s+en\s+(?:la\s+)?agencia\s+(?:de\s+)?([^\n.!?]+)/i)
          || (isAgencyConfirmation
            ? content.match(/(?:para|en)\s+(?:la\s+)?agencia(?:\s+tealca)?\s+(?:de\s+)?([^\n.!?,;]+)/i)
            : null);
        const candidate = match ? cleanAgency(match[1]) : null;
        if (candidate) agency = candidate;
      }
      previousAssistant = content;
    }
  }
  return { quantity, total, agency };
}

function baseDraft(phone, session, config = settings()) {
  const card = session.card || {};
  const order = session.currentOrder || {};
  const historyFacts = historyOrderFacts(session.history);
  const mappingPool = matchableMappings(config);
  const reference = referenceFor(phone, session.soldAt);
  // Correcciones hechas a mano en el panel. Solo valen para ESTA venta (misma
  // referencia): una recompra del mismo cliente no hereda datos viejos.
  const edit = session.dropanasOrderEdit && reference && session.dropanasOrderEdit.reference === reference
    ? session.dropanasOrderEdit : null;
  const name = edit?.nombre && edit?.apellido ? `${edit.nombre} ${edit.apellido}` : card.nombre || session.name || '';
  const identity = edit?.nombre && edit?.apellido ? { nombre: edit.nombre, apellido: edit.apellido } : splitName(name);
  const rawCedula = edit?.cedula != null ? edit.cedula : card.cedula;
  const rawPhone = edit?.telefono || card.telefono || phone;
  const structuredItems = Array.isArray(order.items) && order.items.length
    ? order.items
    : Array.isArray(card.productos) && card.productos.length ? card.productos : null;
  const rawItems = edit?.items?.length ? edit.items : structuredItems || [{
    product: order.product || card.producto || '',
    quantity: order.quantity || historyFacts.quantity,
    total: order.total ?? card.monto,
  }];
  const { current, previous } = splitStoredOrder(session.dropanasOrder || null, reference);
  const items = rawItems.map((row) => {
    const edited = row?.mappingId ? mappingPool.find((m) => m.id === row.mappingId && m.enabled) || null : null;
    const productName = edited ? edited.label : String(row?.product || row?.producto || row?.nombre || '').trim();
    const mapping = edited || findMapping(productName, mappingPool);
    const quantity = Number(row?.quantity ?? row?.cantidad ?? 0);
    const explicitTotal = Number(row?.total ?? row?.monto);
    const mappedTotal = Number(mapping?.prices?.[quantity] || 0);
    const total = Number.isFinite(explicitTotal) && explicitTotal > 0 ? explicitTotal : mappedTotal;
    const mentioned = mentionedProducts(productName, mappingPool);
    return { productName, mapping, quantity, total, mentioned };
  });
  const productName = items.map((item) => item.productName).filter(Boolean).join(' + ');
  const mapping = items.length === 1 ? items[0].mapping : null;
  const quantity = items.length === 1 ? items[0].quantity : items.reduce((sum, item) => sum + (Number(item.quantity) || 0), 0);
  const total = items.reduce((sum, item) => sum + (Number(item.total) || 0), 0);
  const agency = String(edit?.officeLabel || order.agency || card.agenciaConfirmadaEnChat || card.agencia || historyFacts.agency || '').trim();
  const issues = [];
  if (session.orderClosed !== true && !SOLD_STAGES.includes(session.stage || '')) {
    issues.push('La compra todavía no está confirmada.');
  }
  if (!session.soldAt || Number.isNaN(new Date(session.soldAt).getTime())) {
    issues.push('Falta una fecha válida de cierre de la venta.');
  }
  if (!identity) issues.push('Falta nombre y apellido.');
  if (!String(rawCedula || '').replace(/\D/g, '').match(/^\d{6,9}$/)) issues.push('Falta una cédula válida.');
  const docType = edit?.documentType || documentType(rawCedula);
  if (!docType) issues.push('La cédula tiene un prefijo que DroPanas no recibe (solo V o E). Revísala en la ficha.');
  if (!localPhone(rawPhone)) issues.push('Falta un teléfono venezolano válido.');
  if (!items.length) issues.push('El pedido no contiene productos.');
  for (const item of items) {
    const label = item.productName || 'Producto sin nombre';
    if (!item.mapping) issues.push(`${label}: no tiene un mapeo único a DroPanas.`);
    if (!Number.isInteger(item.quantity) || item.quantity < 1) issues.push(`${label}: falta confirmar la cantidad.`);
    if (!item.total) issues.push(`${label}: falta configurar el precio para esa cantidad.`);
    if (item.mentioned.length > 1) {
      issues.push(`${label}: parece un combo de varios productos (${item.mentioned.map((row) => row.label).join(' + ')}). Cárgalo como productos separados antes de subirlo.`);
    }
    if (item.total && Number.isInteger(item.quantity) && item.quantity > 0) {
      const unit = item.total / item.quantity;
      if (unit < MIN_UNIT_PRICE_VES) {
        issues.push(`${label}: el precio por unidad (${unit} Bs) es demasiado bajo; revisa el monto (¿se escribió con punto de miles?).`);
      } else if (Math.abs(Math.round(unit * 100) / 100 * item.quantity - item.total) > 0.005) {
        issues.push(`${label}: el total ${item.total} Bs no se puede repartir en partes iguales entre ${item.quantity} unidades.`);
      }
    }
  }
  // El monto cargado a mano en la ficha es lo que se acordó con el cliente.
  // Si no coincide con lo que se va a cobrar contra entrega, no se sube.
  // Si el monto se corrigio a mano en el panel, manda lo corregido.
  const agreed = edit?.items?.length || card.monto == null || card.monto === '' ? null : Number(card.monto);
  if (agreed != null && Number.isFinite(agreed) && agreed > 0 && total > 0 && Math.abs(agreed - total) >= 1) {
    issues.push(`El monto de la ficha (${agreed} Bs) no coincide con el total que se cobraría (${total} Bs). Corrige el monto o la tabla de precios.`);
  }
  const warehouses = new Set(items.map((item) => item.mapping?.warehouseId).filter(Boolean));
  if (warehouses.size > 1) issues.push('Todos los productos del pedido deben salir de la misma bodega.');
  if (!agency) issues.push('Falta confirmar una oficina de retiro.');
  // Notas para revisar antes de subir. Van aparte de warnings para que el
  // borrador base siga sin advertencias de DroPanas.
  const attemptNotes = [];
  if (current?.id) {
    issues.push(`Ya fue subido como pedido #${current.id}.`);
  } else if (String(card.guia || '').trim()) {
    // Protección contra duplicados: una venta con guía ya existe en DroPanas
    // (aunque se haya cargado a mano, fuera de esta bandeja).
    issues.push(`Esta venta ya tiene guía (${String(card.guia).trim()}): el pedido ya existe en DroPanas.`);
  } else if (DISPATCHED_STAGES.includes(session.stage || '')) {
    attemptNotes.push(`Esta venta figura en etapa "${session.stage}" sin guía cargada. Si ya la cargaste a mano en DroPanas, NO la subas de nuevo.`);
  }
  if (current?.id && current.warning) attemptNotes.push(current.warning);
  if (current && !current.id) {
    const startedAt = new Date(current.attemptedAt || 0).getTime();
    if (current.status === 'subiendo' && Date.now() - startedAt < STALE_UPLOAD_MS) {
      issues.push('Este pedido se está subiendo en este momento.');
    } else if (current.status === 'subiendo') {
      attemptNotes.push('Un intento anterior quedó cortado sin respuesta de DroPanas. Revisa en DroPanas que el pedido no exista antes de reintentar (se reenvía con la misma clave para evitar duplicados).');
    } else if (current.status === 'error' && current.error) {
      attemptNotes.push(current.requestMaybeSent
        ? `El intento anterior falló después de enviarse (${current.error}). Revisa en DroPanas que el pedido no exista antes de reintentar (se reenvía con la misma clave para evitar duplicados).`
        : `El intento anterior no se pudo subir: ${current.error}`);
    }
  }
  // Envio pagado por adelantado (prepayShipping): el producto sube con descuento.
  const prepayItemDiscounts = require('./prepayShipping').discountLinesFor(session, items);
  const prepayDiscountBs = prepayItemDiscounts ? Math.round(prepayItemDiscounts.reduce((a, b) => a + b, 0) * 100) / 100 : 0;
  if (prepayDiscountBs > 0) attemptNotes.push(`Envío pagado por adelantado: el producto se sube con ${prepayDiscountBs} Bs de descuento (el cliente paga menos al retirar). Revisa quién paga el flete en DroPanas.`);
  return {
    phone, name, identity, cedula: String(rawCedula || '').replace(/\D/g, ''),
    prepayItemDiscounts: prepayDiscountBs > 0 ? prepayItemDiscounts : null,
    prepayDiscountBs,
    documentType: docType,
    customerPhone: localPhone(rawPhone), productName, mapping, items,
    quantity, total, agency, soldAt: session.soldAt || null, reference,
    officeId: edit?.officeId ?? null, edited: Boolean(edit),
    current, previous, attemptNotes, issues,
  };
}

// Explica un error de DroPanas con lo que haga falta para saber de donde
// viene: el codigo de la API (ej. CROSS_MODE_OPERATION_FORBIDDEN) si responde
// JSON, o un bloqueo de firewall si vuelve una pagina HTML (por ejemplo
// Cloudflare), que no es un problema de permisos de la clave.
function describeApiError(error) {
  const response = error?.response;
  if (!response) return error?.code || error?.message || 'error';
  const data = response.data;
  const type = String(response.headers?.['content-type'] || '');
  const parts = [String(response.status)];
  if (data && typeof data === 'object') {
    const inner = typeof data.error === 'object' && data.error ? data.error : {};
    const code = inner.code || data.code || (typeof data.error === 'string' ? data.error : null);
    const message = inner.message || data.message;
    if (code) parts.push(String(code));
    if (message) parts.push(String(message).slice(0, 160));
    // Errores de validacion (422): "campo: detalle" de cada campo rechazado.
    const fields = data.errors && typeof data.errors === 'object' ? data.errors : inner.errors;
    if (fields && typeof fields === 'object') {
      const detail = Object.entries(fields).slice(0, 4)
        .map(([field, value]) => `${field}: ${[].concat(value).join(', ')}`)
        .join('; ');
      if (detail) parts.push(detail.slice(0, 300));
    }
  } else if (/html/i.test(type) || /^\s*</.test(String(data || ''))) {
    const firewall = response.headers?.['cf-ray'] ? 'firewall de Cloudflare' : 'firewall';
    parts.push(`respuesta HTML (${firewall}), no es un error de permisos de la API`);
  } else if (data) {
    parts.push(String(data).replace(/\s+/g, ' ').slice(0, 120));
  }
  return parts.join(' — ');
}

async function apiGet(endpoint, config, params) {
  const body = await apiGetBody(endpoint, config, params);
  return body?.data ?? body;
}

// Igual que apiGet pero devuelve la respuesta entera (con links/meta de la paginacion).
async function apiGetBody(endpoint, config, params) {
  let response;
  try {
    response = await axios.get(`${config.baseUrl}/${endpoint}`, {
      headers: dropanasApi.requestHeaders(config.token), params,
      timeout: config.timeoutMs, validateStatus: (status) => status >= 200 && status < 300,
    });
  } catch (error) {
    throw new Error(`GET /${endpoint}: ${describeApiError(error)}`);
  }
  const mode = String(response.headers['x-dropanas-mode'] || '').toLowerCase();
  if (mode !== config.tokenMode) throw new Error(`Modo DroPanas inesperado: ${mode || 'sin identificar'}`);
  return response.data;
}

// Bug real: GET /oficinas viene paginado (data + links + meta, como el resto de
// la API de DroPanas) y antes solo se leia la PRIMERA pagina, asi que muchas
// oficinas Tealca (por ejemplo la de la Av. Michelena en Maracay) nunca
// aparecian en "Subir pedidos". Ahora se recorren todas las paginas.
const OFFICE_MAX_PAGES = 60;

async function fetchAllOffices(config) {
  const byId = new Map();
  for (let page = 1; page <= OFFICE_MAX_PAGES; page += 1) {
    const body = await apiGetBody('oficinas', config, { carrier: 'tealca', per_page: 100, page });
    const data = Array.isArray(body?.data) ? body.data : Array.isArray(body) ? body : [];
    for (const row of data) if (row && row.id != null && !byId.has(String(row.id))) byId.set(String(row.id), row);
    const meta = body?.meta || {};
    const lastPage = Number(meta.last_page);
    const more = Number.isFinite(lastPage) && lastPage > 0 ? page < lastPage : Boolean(body?.links?.next);
    if (!more || !data.length) break;
  }
  return [...byId.values()];
}

function readSavedOffices() {
  try {
    const saved = JSON.parse(fs.readFileSync(OFFICE_FILE, 'utf8'));
    return Array.isArray(saved?.rows) && saved.rows.length ? saved : null;
  } catch (_error) {
    return null;
  }
}

function saveOffices(rows) {
  try {
    fs.writeFileSync(OFFICE_FILE, JSON.stringify({ savedAt: new Date().toISOString(), rows }));
  } catch (_error) {
    // Solo es respaldo: si no se puede escribir, se sigue con la cache en memoria.
  }
}

// Lee las oficinas Tealca de DroPanas (timeout largo + 1 reintento). Si falla,
// usa la ultima copia buena guardada en disco.
async function officeCatalog(config = dropanasApi.configFromEnv(), { force = false } = {}) {
  if (!force && officeCache && Date.now() - officeCache.at < officeCache.ttl) return officeCache.value;
  if (officePromise) return officePromise;
  officePromise = (async () => {
    const slowConfig = { ...config, timeoutMs: Math.max(Number(config.timeoutMs) || 0, OFFICE_TIMEOUT_MS) };
    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const rows = await fetchAllOffices(slowConfig);
        if (rows.length) {
          saveOffices(rows);
          const value = { rows, warning: null, source: 'dropanas' };
          officeCache = { at: Date.now(), ttl: OFFICE_CACHE_MS, value };
          return value;
        }
        lastError = new Error('GET /oficinas: DroPanas devolvió la lista vacía');
      } catch (error) {
        lastError = error;
      }
    }
    const saved = readSavedOffices();
    const value = saved
      ? { rows: saved.rows, warning: null, source: 'copia', savedAt: saved.savedAt, liveError: lastError.message }
      : { rows: [], warning: lastError.message, source: 'ninguna' };
    officeCache = { at: Date.now(), ttl: saved ? 10 * 60 * 1000 : OFFICE_FAIL_RETRY_MS, value };
    return value;
  })();
  try {
    return await officePromise;
  } finally {
    officePromise = null;
  }
}

async function snapshot(config = dropanasApi.configFromEnv()) {
  dropanasApi.assertReadOnlyEnabled(config);
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.value;
  if (cachePromise) return cachePromise;
  const version = configVersion;
  cachePromise = (async () => {
    const pool = matchableMappings(settings());
    const productIds = [...new Set(pool.filter((m) => m.enabled).map((m) => Number(m.productId)).filter(Boolean))];
    const warehouseIds = [...new Set(pool.filter((m) => m.enabled).map((m) => Number(m.warehouseId)).filter(Boolean))];
    const productPromise = (async () => {
      try {
        return {
          rows: await Promise.all(productIds.map(async (id) => apiGet(`productos/${id}`, config))),
          warning: null,
        };
      } catch (detailError) {
        try {
          const catalog = await dropanasApi.fetchAll('productos', { config });
          return { rows: catalog.rows.filter((row) => productIds.includes(Number(row?.id))), warning: null };
        } catch (catalogError) {
          return {
            rows: [],
            warning: `DroPanas no permite validar el catálogo con esta clave (${detailError.message}; GET /productos: ${describeApiError(catalogError)}). Los IDs configurados se comprobarán al crear el pedido pendiente.`,
          };
        }
      }
    })();
    const [productResult, officeResult, inventoryResults] = await Promise.all([
      productPromise,
      officeCatalog(config),
      Promise.all(warehouseIds.map(async (id) => {
        try {
          return { warehouseId: id, rows: await apiGet(`bodegas/${id}/inventario`, config), warning: null };
        } catch (error) {
          return { warehouseId: id, rows: null, warning: error.message };
        }
      })),
    ]);
    const value = {
      products: productResult.rows,
      productWarning: productResult.warning,
      offices: Array.isArray(officeResult.rows) ? officeResult.rows : [],
      officeWarning: officeResult.warning,
      inventories: inventoryResults,
    };
    // Si las oficinas fallaron sin copia guardada, no se congela ese fallo 5 min.
    const at = value.offices.length ? Date.now() : Date.now() - CACHE_MS + OFFICE_FAIL_RETRY_MS;
    if (version === configVersion) cache = { at, value };
    return value;
  })();
  try {
    return await cachePromise;
  } finally {
    cachePromise = null;
  }
}

function resolveOffice(label, offices) {
  const query = fold(label);
  if (!query) return null;
  const matches = offices.filter((office) => {
    const name = fold(office.nombre);
    const address = fold(office.direccion);
    return (name && (query.includes(name) || name.includes(query))) || (address && query.length > 8 && address.includes(query));
  });
  return matches.length === 1 ? matches[0] : null;
}

function cachedGeo(key, load) {
  const hit = geoCache.get(key);
  if (hit && (!hit.at || Date.now() - hit.at < CACHE_MS)) return hit.promise;
  const entry = { at: null, promise: null };
  entry.promise = load().then((value) => {
    entry.at = Date.now();
    return value;
  }, (error) => {
    // Nunca dejar un error guardado: el próximo intento vuelve a consultar.
    if (geoCache.get(key) === entry) geoCache.delete(key);
    throw error;
  });
  geoCache.set(key, entry);
  return entry.promise;
}

async function apiGeoOffice(label, config) {
  const localMatches = agencies.searchByText(label, 10);
  if (localMatches.length !== 1) return null;
  const local = localMatches[0];
  const stateName = agencies.resolveStateForCity(`${local.name} ${local.address}`) || local.region;
  if (!stateName) return null;
  const states = await cachedGeo('estados', () => apiGet('geo/estados', config));
  const state = (Array.isArray(states) ? states : []).find((row) => fold(row.nombre) === fold(stateName));
  if (!state) return null;
  const stateId = Number(state.id);
  const cities = await cachedGeo(`ciudades-${stateId}`, () => apiGet(`geo/estados/${stateId}/ciudades`, config));
  const cityQuery = fold(local.name);
  const cityMatches = (Array.isArray(cities) ? cities : []).filter((row) => {
    const name = fold(row.nombre);
    return name && (name === cityQuery || name.includes(cityQuery) || cityQuery.includes(name));
  });
  if (cityMatches.length !== 1) return null;
  return {
    id: null,
    state_id: stateId,
    city_id: Number(cityMatches[0].id),
    nombre: local.name,
    direccion: local.address || local.name,
    assignedByDropanas: true,
  };
}

async function prepareDraft(phone, session = getSession(phone)) {
  const draft = baseDraft(phone, session);
  draft.warnings = [...(draft.attemptNotes || [])];
  if (draft.current?.id) return draft;
  let live = null;
  try {
    live = await snapshot();
  } catch (error) {
    if (!draft.items.some((item) => !item.mapping) && draft.agency) draft.issues.push(`No se pudo validar con DroPanas: ${error.message}`);
    return draft;
  }
  // Oficinas Tealca que probablemente eligio el cliente (segun el chat), para
  // poder corregirla en el panel con un clic.
  draft.officeSuggestions = suggestOffices(draft, session, live.offices);
  if (draft.items.some((item) => !item.mapping) || !draft.agency) return draft;
  try {
    if (live.productWarning) draft.warnings.push(live.productWarning);
    const officialItems = draft.items.map((item) => {
      const product = live.products.find((row) => Number(row?.id) === Number(item.mapping.productId));
      if (!product && !live.productWarning) draft.issues.push(`${item.mapping.label}: el producto ${item.mapping.productId} ya no existe en DroPanas.`);
      const inventory = live.inventories.find((row) => Number(row.warehouseId) === Number(item.mapping.warehouseId));
      let stock = null;
      if (Array.isArray(inventory?.rows)) {
        stock = inventory.rows.filter((row) => Number(row?.producto?.id) === Number(item.mapping.productId))
          .reduce((sum, row) => sum + Number(row.cantidad || 0), 0);
        if (stock < item.quantity) draft.issues.push(`${item.mapping.label}: inventario insuficiente; quedan ${stock}.`);
      } else {
        const warning = 'DroPanas no permite consultar el inventario con esta clave; el stock se comprobará al aprobar el pedido.';
        if (!draft.warnings.includes(warning)) draft.warnings.push(warning);
      }
      return { ...item, product, stock };
    });
    const localOfficeMatches = agencies.searchByText(draft.agency, 10);
    let office = null;
    if (draft.officeId != null) {
      office = live.offices.find((row) => String(row?.id) === String(draft.officeId)) || null;
      if (!office && !live.officeWarning) draft.issues.push('La oficina elegida ya no aparece en el catálogo de Tealca de DroPanas. Elige otra.');
      if (!office && live.officeWarning) draft.issues.push('No se pudo confirmar la oficina elegida porque DroPanas no respondió. Intenta de nuevo en unos minutos.');
    } else {
      office = resolveOffice(draft.agency, live.offices);
    }
    if (!office && draft.officeId == null && live.officeWarning) {
      try {
        office = await apiGeoOffice(draft.agency, dropanasApi.configFromEnv());
      } catch (error) {
        draft.warnings.push(`DroPanas no permitió validar la oficina (${live.officeWarning}; ${error.message}).`);
      }
    }
    if (draft.officeId != null) {
      // Ya se explico arriba si falta.
    } else if (!office && live.officeWarning && localOfficeMatches.length === 1) {
      draft.issues.push('La oficina sí existe en tu catálogo de Tealca, pero DroPanas bloqueó la consulta de su ID interno. Hace falta habilitar lectura de oficinas/ciudades en la API para subirla con seguridad.');
      draft.localOffice = localOfficeMatches[0];
    } else if (!office) {
      draft.issues.push('La oficina mencionada no coincide de forma única con el catálogo de Tealca.');
    }
    else if (office.assignedByDropanas) {
      draft.warnings.push('DroPanas no permite leer oficinas con esta clave: se enviará la ciudad confirmada y DroPanas asignará la oficina al despachar. Revísala antes de aprobar.');
    }
    draft.official = { items: officialItems, office };
  } catch (error) {
    draft.issues.push(`No se pudo validar con DroPanas: ${error.message}`);
  }
  return draft;
}

function officeView(office) {
  return {
    id: office.id, nombre: office.nombre || '', ciudad: office.ciudad || '', estado: office.estado || '',
    direccion: office.direccion || '',
  };
}

// Puntua cada oficina Tealca del catalogo real segun lo que dijo el cliente:
// la agencia que quedo en el resumen, la ciudad de la ficha y lo que escribio
// en el chat (por ejemplo "Coro"). Devuelve las mas probables primero.
function suggestOffices(draft, session, offices, limit = 5) {
  if (!Array.isArray(offices) || !offices.length) return [];
  const history = Array.isArray(session?.history) ? session.history.slice(-60) : [];
  const agency = ` ${fold(draft?.agency)} `;
  const city = ` ${fold(session?.card?.ciudad)} `;
  const userChat = ` ${fold(history.filter((m) => m?.role === 'user').map((m) => m.content).join(' '))} `;
  const botChat = ` ${fold(history.filter((m) => m?.role !== 'user').map((m) => m.content).join(' '))} `;
  const has = (text, needle) => Boolean(needle) && needle.length >= 3 && text.includes(` ${needle} `);
  return offices.map((office) => {
    const name = fold(office?.nombre).replace(/\b(?:tealca|oficina|agencia)\b/g, ' ').replace(/\s+/g, ' ').trim();
    const place = fold(office?.ciudad);
    const state = fold(office?.estado);
    let score = 0;
    if (has(agency, name)) score += 10; else if (has(agency, place)) score += 6;
    if (has(city, place)) score += 5; else if (has(city, state)) score += 1;
    if (has(userChat, name)) score += 4; else if (has(userChat, place)) score += 3;
    if (has(botChat, name)) score += 2;
    return { office, score };
  }).filter((row) => row.score > 0 && row.office?.id != null)
    .sort((a, b) => b.score - a.score || String(a.office.nombre).localeCompare(String(b.office.nombre)))
    .slice(0, limit)
    .map((row) => ({ ...officeView(row.office), score: row.score }));
}

// Busqueda libre en el catalogo real de oficinas Tealca (para el panel).
// Sin texto devuelve TODAS (para la lista desplegable), ordenadas por estado y nombre.
async function searchOffices(query, limit = 20, { force = false } = {}) {
  dropanasApi.assertReadOnlyEnabled(dropanasApi.configFromEnv());
  const result = await officeCatalog(dropanasApi.configFromEnv(), { force });
  const words = fold(query).split(' ').filter(Boolean);
  const rows = result.rows.filter((office) => {
    const text = fold(`${office?.nombre} ${office?.ciudad} ${office?.estado} ${office?.direccion}`);
    return words.every((word) => text.includes(word));
  }).map(officeView)
    .sort((a, b) => a.estado.localeCompare(b.estado, 'es') || a.nombre.localeCompare(b.nombre, 'es'));
  return {
    offices: rows.slice(0, limit),
    total: rows.length,
    warning: result.warning || null,
    source: result.source,
    savedAt: result.savedAt || null,
  };
}

function resetOfficeCache() {
  officeCache = null;
  officePromise = null;
}

// Guarda las correcciones hechas a mano en el panel para ESTA venta.
async function saveDraftEdit(phone, body = {}) {
  if (!sessionExists(phone)) throw new Error('No existe una conversación con ese teléfono.');
  const session = getSession(phone);
  const reference = referenceFor(phone, session.soldAt);
  if (!reference) throw new Error('Esta venta no tiene fecha de cierre; no se puede editar el pedido.');
  const clean = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
  const edit = { reference, updatedAt: new Date().toISOString() };
  const nombre = clean(body.nombre, 50);
  const apellido = clean(body.apellido, 50);
  if (nombre || apellido) {
    if (!nombre || !apellido) throw new Error('Escribe nombre y apellido.');
    edit.nombre = nombre;
    edit.apellido = apellido;
  }
  if (body.cedula != null && String(body.cedula).trim()) {
    const digits = String(body.cedula).replace(/\D/g, '');
    if (!/^\d{6,9}$/.test(digits)) throw new Error('La cédula debe tener entre 6 y 9 números.');
    edit.cedula = digits;
  }
  if (body.documentType) {
    const type = String(body.documentType).toUpperCase();
    if (!['V', 'E'].includes(type)) throw new Error('El tipo de documento debe ser V o E.');
    edit.documentType = type;
  }
  if (body.telefono != null && String(body.telefono).trim()) {
    const local = localPhone(body.telefono);
    if (!local) throw new Error('El teléfono debe ser un celular venezolano (0412, 0414, 0416, 0424, 0426 o 0422).');
    edit.telefono = local;
  }
  if (Array.isArray(body.items) && body.items.length) {
    const pool = matchableMappings(settings());
    edit.items = body.items.slice(0, 10).map((row) => {
      const mapping = pool.find((m) => m.id === row?.mappingId && m.enabled);
      if (!mapping) throw new Error('Elige un producto válido de la lista.');
      const quantity = Number(row.quantity);
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > 99) throw new Error('La cantidad debe ser un número entero entre 1 y 99.');
      const total = Number(String(row.total ?? '').replace(/[^\d.]/g, ''));
      if (!Number.isFinite(total) || total <= 0) throw new Error('Escribe el total en bolívares de cada producto.');
      return { mappingId: mapping.id, quantity, total };
    });
  }
  if (body.officeId != null && String(body.officeId).trim()) {
    const live = await snapshot();
    const office = live.offices.find((row) => String(row?.id) === String(body.officeId));
    if (!office) {
      throw new Error(live.officeWarning
        ? 'DroPanas no respondió para confirmar la oficina. Intenta de nuevo en unos minutos.'
        : 'Esa oficina no está en el catálogo de Tealca de DroPanas.');
    }
    edit.officeId = office.id;
    edit.officeLabel = office.nombre || office.ciudad || String(office.id);
  }
  updateSession(phone, { dropanasOrderEdit: edit });
  return prepareDraft(phone, getSession(phone));
}

// Borrador de UN solo chat (para el boton "Enviar a DroPanas" del chat).
async function draftForPhone(phone) {
  if (!sessionExists(phone)) throw new Error('No existe una conversación con ese teléfono.');
  return prepareDraft(phone, getSession(phone));
}

async function listDrafts() {
  const rows = listSessions().filter((session) => SOLD_STAGES.includes(session.stage || '') || session.orderClosed === true);
  const drafts = await Promise.all(rows.map((session) => prepareDraft(session.phone, session)));
  return drafts.sort((a, b) => new Date(b.soldAt || 0) - new Date(a.soldAt || 0));
}

function externalReference(draft) {
  const reference = referenceFor(draft.phone, draft.soldAt);
  if (!reference) throw new Error('No se puede identificar el pedido sin una fecha válida de cierre.');
  return reference;
}

// DroPanas exige que la Idempotency-Key sea un UUID v4. Se arma a partir
// de la referencia de la venta, asi un reintento de la MISMA venta manda
// siempre la misma clave (y DroPanas no la duplica), pero con formato UUID v4.
function deterministicIdempotencyKey(reference) {
  const h = crypto.createHash('sha256').update(String(reference)).digest('hex');
  const variant = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

// Precio unitario que sube a DroPanas, con el descuento por envio pagado por
// adelantado (en Bs por linea; los borradores viejos traen un %).
function unitPriceAfterPrepay(item, index, draft) {
  const lineDisc = Array.isArray(draft.prepayItemDiscounts) ? Number(draft.prepayItemDiscounts[index]) || 0 : null;
  const lineTotal = lineDisc != null
    ? Math.max(0, item.total - lineDisc)
    : item.total * (1 - (Number(draft.prepayDiscountPercent) || 0) / 100);
  return Math.round((lineTotal / item.quantity) * 100) / 100;
}

function prepayNoteDiscount(draft) {
  if (Number(draft.prepayDiscountBs) > 0) return `${Number(draft.prepayDiscountBs)} Bs`;
  if (Number(draft.prepayDiscountPercent) > 0) return `${Number(draft.prepayDiscountPercent)}%`;
  return '';
}

function buildPayload(draft, reference) {
  const office = draft.official.office;
  const payload = {
    external_reference: reference,
    cliente: { ...draft.identity, telefono: draft.customerPhone, documento: { tipo: draft.documentType || 'V', numero: draft.cedula } },
    direccion: {
      state_id: Number(office.state_id), city_id: Number(office.city_id),
      direccion: office.direccion || office.nombre, referencia: `Retiro en oficina Tealca ${office.nombre}`,
    },
    productos: draft.items.map((item, i) => ({
      producto_id: Number(item.mapping.productId),
      cantidad: item.quantity,
      // Envio pagado por adelantado: el cliente paga el producto con descuento al retirar.
      precio_venta_ves: unitPriceAfterPrepay(item, i, draft),
    })),
    bodega_origen_id: Number(draft.items[0].mapping.warehouseId),
    tipo_entrega: 'oficina', shipping_type_id: 3,
    tipo_pago: 'con_recaudo', requiere_aprobacion: true,
    nota_cliente: prepayNoteDiscount(draft)
      ? `Pedido creado por ChispudosMarket. ENVIO PAGADO POR ADELANTADO (pago movil); producto con ${prepayNoteDiscount(draft)} de descuento. Revisar antes de aprobar.`
      : 'Pedido creado por ChispudosMarket. Revisar antes de aprobar.',
  };
  if (office.id != null) payload.oficina_id = Number(office.id);
  return payload;
}

function sessionExists(phone) {
  return listSessions().some((session) => String(session.phone) === String(phone));
}

// Guarda el estado del pedido de ESTA venta. Si en la sesión había un pedido
// ya creado de una venta anterior, se mueve al historial en vez de borrarlo.
function saveOrderState(phone, reference, next) {
  const session = getSession(phone);
  const stored = session.dropanasOrder || null;
  const { previous } = splitStoredOrder(stored, reference);
  const patch = { dropanasOrder: next };
  if (previous?.id) patch.dropanasOrderHistory = [...(session.dropanasOrderHistory || []), previous].slice(-20);
  updateSession(phone, patch);
}

async function createForPhone(phone, { automatic = false } = {}) {
  if (locks.has(phone)) throw new Error('Ese pedido ya se está procesando.');
  // No crear conversaciones fantasma por un teléfono que no existe.
  if (!sessionExists(phone)) throw new Error('No existe una conversación con ese teléfono.');
  locks.add(phone);
  let draft = null;
  let reference = null;
  let idempotencyKey = null;
  let requestSent = false;
  let autoAttempts = null;
  try {
    const config = settings();
    if (!config.uploadEnabled) throw new Error('La subida de pedidos está desactivada en el panel.');
    if (automatic && !config.autoCreateEnabled) return { skipped: true, reason: 'automatico_desactivado' };
    const session = getSession(phone);
    // Fase 7A: la subida automatica espera la confirmacion del cliente (la manual del panel no).
    if (automatic && !require('./orderConfirm').gate(session).ok) return { skipped: true, reason: 'esperando_confirmacion' };
    // Oferta de pagar el envio por adelantado abierta: se espera la respuesta o el pago.
    if (automatic && !require('./prepayShipping').gate(session).ok) return { skipped: true, reason: 'esperando_pago_envio' };
    reference = referenceFor(phone, session.soldAt);
    const before = splitStoredOrder(session.dropanasOrder || null, reference).current || {};
    if (automatic) autoAttempts = (Number(before.autoAttempts) || 0) + 1;
    draft = await prepareDraft(phone, session);
    if (draft.current?.id) return { ok: true, duplicate: true, order: draft.current };
    if (draft.issues.length) throw new Error(draft.issues.join(' '));
    reference = externalReference(draft);
    // La clave depende SOLO de la referencia de esta venta: dos procesos o
    // reintentos de la misma venta mandan exactamente la misma clave, y una
    // venta nueva del mismo cliente nunca reutiliza la de una venta vieja.
    idempotencyKey = deterministicIdempotencyKey(reference);
    const persisted = draft.current || {};
    saveOrderState(phone, reference, {
      ...persisted, status: 'subiendo', idempotencyKey, externalReference: reference, soldAt: draft.soldAt,
      attemptedAt: new Date().toISOString(), lastAttemptAutomatic: Boolean(automatic),
      ...(autoAttempts ? { autoAttempts } : {}), error: null, requestMaybeSent: false,
    });
    const apiConfig = dropanasApi.configFromEnv();
    dropanasApi.assertReadOnlyEnabled(apiConfig);
    if (apiConfig.tokenMode !== 'live') {
      throw new Error('La creación de pedidos exige la API de producción de DroPanas.');
    }
    requestSent = true;
    const response = await axios.post(`${apiConfig.baseUrl}/ordenes`, buildPayload(draft, reference), {
      headers: {
        ...dropanasApi.requestHeaders(apiConfig.token),
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey,
      },
      timeout: apiConfig.timeoutMs, validateStatus: (status) => status >= 200 && status < 300,
    });
    const created = response.data?.data ?? response.data;
    if (created?.id == null) {
      throw new Error('DroPanas respondió OK pero sin número de pedido.');
    }
    // DroPanas YA creó la orden: su número se guarda siempre, primero. Lo
    // que no cuadre queda como aviso para revisar, nunca como "no subido"
    // (eso haría que se pudiera volver a subir y duplicarlo).
    const anomalies = [];
    const mode = String(response.headers?.['x-dropanas-mode'] || '').toLowerCase();
    if (mode !== 'live') anomalies.push(`DroPanas respondió en modo ${mode || 'desconocido'}.`);
    if (created.estado_aprobacion !== 'pendiente_aprobacion') {
      anomalies.push(`DroPanas dejó el pedido en estado "${created.estado_aprobacion || 'sin estado'}" en vez de pendiente de aprobación; revísalo en DroPanas.`);
    }
    const order = {
      id: created.id, status: created.estado_aprobacion || 'desconocido', externalReference: reference,
      idempotencyKey, soldAt: draft.soldAt, createdAt: new Date().toISOString(), automatic: Boolean(automatic),
      ...(anomalies.length ? { warning: anomalies.join(' ') } : {}),
    };
    saveOrderState(phone, reference, order);
    return { ok: true, order, warning: order.warning || null };
  } catch (error) {
    const session = getSession(phone);
    const { current } = splitStoredOrder(session.dropanasOrder || null, reference);
    const status = Number(error.response?.status) || null;
    // 400/422: DroPanas reviso el pedido y lo rechazo, asi que NO se creo.
    // Se guarda el motivo exacto y se puede reintentar sin miedo a duplicar.
    const rejected = requestSent && (status === 400 || status === 422);
    if (requestSent && error.response) error.message = `POST /ordenes: ${describeApiError(error)}`;
    if (reference && !current?.id) {
      saveOrderState(phone, reference, {
        ...(current || {}), externalReference: reference, soldAt: session.soldAt || null,
        ...(idempotencyKey ? { idempotencyKey } : {}),
        ...(autoAttempts ? { autoAttempts } : {}),
        lastAttemptAutomatic: Boolean(automatic),
        status: 'error', error: error.message, failedAt: new Date().toISOString(),
        // Si el pedido llegó a enviarse, pudo haberse creado igual (por
        // ejemplo, un tiempo de espera agotado): se avisa y no se reintenta solo.
        requestMaybeSent: rejected ? false : Boolean(requestSent || current?.requestMaybeSent),
        ...(rejected ? { rejectedByDropanas: true } : {}),
      });
    }
    throw error;
  } finally {
    locks.delete(phone);
  }
}

function maybeCreate(phone) {
  const config = settings();
  if (!config.uploadEnabled || !config.autoCreateEnabled || !config.activatedAt) return;
  const session = getSession(phone);
  if (!session.soldAt || new Date(session.soldAt) < new Date(config.activatedAt)) return;
  // Fase 7A: con la confirmacion activa, primero se le pregunta al cliente; la subida sale al confirmar.
  // Pago del envio por adelantado: prepayShipping vuelve a llamar a maybeCreate al resolverse.
  if (!require('./prepayShipping').gate(session).ok) return;
  const confirmation = require('./orderConfirm');
  if (!confirmation.gate(session).ok) { confirmation.scheduleForClose(phone); return; }
  setImmediate(() => createForPhone(phone, { automatic: true }).catch((error) => {
    console.error(`Pedido DroPanas no creado para ${phone}:`, error.message);
  }));
}

// Reintento del modo automático. Antes, si al cerrar la venta faltaba un
// dato (por ejemplo la cédula), el intento automático fallaba una vez y no
// se volvía a intentar aunque el cliente mandara el dato después. Ahora, cada
// AUTO_RETRY_MS se revisan las ventas cuyo intento automático falló y, si ya
// no les falta nada, se reintentan (máximo AUTO_RETRY_MAX veces). Nunca se
// reintenta solo un pedido que pudo haber llegado a DroPanas.
async function retryAutomatic() {
  const config = settings();
  if (!config.uploadEnabled || !config.autoCreateEnabled || !config.activatedAt) return { retried: 0, results: [] };
  const results = [];
  for (const session of listSessions()) {
    if (!session.soldAt || new Date(session.soldAt) < new Date(config.activatedAt)) continue;
    const draft = baseDraft(session.phone, session, config);
    const current = draft.current;
    if (!current || current.id || !current.lastAttemptAutomatic) continue;
    if (current.status !== 'error' || current.requestMaybeSent) continue;
    if ((Number(current.autoAttempts) || 0) >= AUTO_RETRY_MAX) continue;
    if (draft.issues.length) continue;
    try {
      results.push({ phone: session.phone, ...(await createForPhone(session.phone, { automatic: true })) });
    } catch (error) {
      results.push({ phone: session.phone, ok: false, error: error.message });
    }
  }
  return { retried: results.length, results };
}

function startAutoRetry() {
  if (autoRetryTimer) return false;
  autoRetryTimer = setInterval(() => {
    retryAutomatic().catch((error) => console.error('Reintento de pedidos DroPanas:', error.message));
  }, AUTO_RETRY_MS);
  autoRetryTimer.unref?.();
  return true;
}

function stopAutoRetry() {
  if (autoRetryTimer) clearInterval(autoRetryTimer);
  autoRetryTimer = null;
}

module.exports = { defaultMappings, settings, matchableMappings, validateConfig, saveConfig, baseDraft, prepareDraft, draftForPhone, listDrafts, createForPhone, maybeCreate, splitName, localPhone, findMapping, resolveOffice, historyOrderFacts, cleanAgency, describeApiError, suggestOffices, searchOffices, officeCatalog, resetOfficeCache, saveDraftEdit, buildPayload, externalReference, deterministicIdempotencyKey,
  mentionedProducts, documentType, retryAutomatic, startAutoRetry, stopAutoRetry, AUTO_RETRY_MAX };
