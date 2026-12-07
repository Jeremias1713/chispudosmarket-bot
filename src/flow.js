// Logica de conversacion: el bot es un chatbot con IA (OpenAI). Este archivo
// decide que hacer con cada mensaje entrante: comandos globales, ubicacion
// (que se resuelve solo, sin IA, para que sea instantaneo y gratis), el
// gatillo de un producto (mensaje inicial fijo, sin pasar por la IA), y todo
// lo demas se lo pasamos al modelo (ver ./ai.js) que responde como asesor de
// ventas y decide el texto.
//
// Espera antes de contestar: el mensaje del cliente se guarda al toque
// (appendMessage), pero la respuesta se demora unos segundos (ver
// scheduleReply). Si el cliente manda varios mensajes seguidos ("hola" /
// "cuanto sale" / "el aceite" en tres mensajes), cada uno reinicia la
// espera: el bot recien contesta una vez, cuando el cliente se queda
// callado ese rato, usando todo lo que dijo mientras tanto (ya quedo
// guardado en el historial).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { sendText, sendImageByLink, sendAudioByLink, downloadMedia } = require('./whatsapp');
const { transcribeAudio } = require('./stt');
const { describeImage } = require('./vision');
const { getSession, updateSession, resetSession, appendMessage, markLastAssistantAudio } = require('./state');
const { nearestByCoords, formatAgency, findKnownCityKey } = require('./agencies');
const {
  getAssistantReply,
  applySplitPolicy,
  isClosingMessage,
  looksLikeEmptyDataRequest,
  mentionsDataFieldsAsRequest,
  stripDuplicateDataRequest,
  DATA_REQUEST_REMINDER,
  stripPostCloseQuestion,
  POST_CLOSE_REMINDER,
  buildDirectAgencyMessage,
  getDataRequestTemplate,
} = require('./ai');
const { missingOrderData, missingDataMessage, looksLikeOrderSummary, mentionsAllDataFields } = require('./orderDataGuard');

// Etapas de venta que solo se pueden alcanzar por el clasificador si ya estan
// nombre, cedula y telefono.
const NEEDS_DATA_STAGES = ['vendido', 'vendido_fecha_futura', 'esperando_guia', 'esperando_retiro'];
// El cliente acepta lo que se le propuso (por ejemplo la agencia).
const AFFIRM_RE = /^\s*(?:s[ií]+\b|ok+\b|okey\b|dale\b|listo\b|perfecto\b|claro\b|de acuerdo\b|est[aá] bien\b|me queda\b|me sirve\b|bueno\b|excelente\b|genial\b|esa\b|va\b|👍)|\bme queda bien\b|\bme sirve\b/i;
const { classifyConversation } = require('./classifier');
const { matchTrigger, findProduct } = require('./catalog');
const { detectOptOut } = require('./optOut');
const { getImage, MEDIA_DIR } = require('./library');
const { getSettings } = require('./settings');
const { generateSpeech, deleteSpeech, deleteSpeechLater } = require('./tts');
const push = require('./push');
const attention = require('./attention');
const prepay = require('./prepayShipping');
const calendar = require('./calendar');
const orderConfirm = require('./orderConfirm');
const lastNotice = require('./lastNotice');
const { SOLD_STAGES, isAllowedAutoTransition, isAllowedClassifierTransition, logisticRank, classifierStageWithoutGuide, stageForRepurchase } = require('./stageRules');
const dropanasOrderAutomation = require('./dropanasOrderAutomation');

const SPLIT_GAP_MIN_MS = parseInt(process.env.SPLIT_GAP_MIN_MS || '6000', 10);
const SPLIT_GAP_MAX_MS = parseInt(process.env.SPLIT_GAP_MAX_MS || '9500', 10);
const DEFAULT_REPLY_DELAY_MS = 8000;
// Render define RENDER_EXTERNAL_URL solo automaticamente; PUBLIC_URL es el
// override manual por si se corre en otro lado.
const PUBLIC_URL = (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/$/, '');
// SOLD_STAGES (que etapas cuentan como venta cerrada) e
// isAllowedAutoTransition (que reclasificaciones automaticas se pueden
// aplicar sin retroceder/pisar un avance logistico ya confirmado) ahora
// viven en stageRules.js, compartido con panel.js y shipping.js -- ver ese
// archivo para el detalle de cada regla. Se reexporta SOLD_STAGES aca abajo
// (module.exports) para no romper a quienes ya lo importan desde './flow'
// (server.js, remarketing.js, seguimiento.js, panel.js).

// Red de seguridad de codigo: esto paso de verdad una vez (ver
// buildDirectAgencyMessage en ai.js) — el modelo le prometio a un cliente
// "te busco la agencia mas cercana, dame un momentito" y nunca llamo a la
// herramienta ni mando la lista real, dejando al cliente esperando una
// respuesta que nunca llegaba. El prompt ya le pide explicitamente que
// nunca haga esto, pero es una instruccion probabilistica (no siempre se
// respeta), asi que esto detecta la promesa incumplida por el TEXTO que ya
// mando el bot y, si corresponde, manda la lista real como mensaje aparte
// en el mismo momento, en vez de dejar al cliente esperando.
// OJO: esta lista se amplio despues de DOS casos reales que no matcheaban
// ninguna de las frases que habia hasta ese momento:
// 1) "voy a buscar las agencias de Tealca mas cercanas... Un momento, por
//    favor" (cubria "te buscar", "dame un momento", etc, pero no "voy a
//    buscar" ni "un momento" sin "dame" adelante).
// 2) "Perfecto, entonces te busco la agencia Tealca mas cercana. Un
//    momento. 🔍" — este quedo sin mandar la agencia real NUNCA (el cliente
//    se quedo esperando sin que nada mas se le enviara), porque el regex
//    solo tenia "te buscar" (con R al final, infinitivo) y no "te busco"
//    (presente), y porque "un momento" a secas (sin "en" antes ni "por
//    favor" despues, como paso aca) tampoco matcheaba ninguna alternativa.
// Ahora "un momento" solo (en cualquier posicion) ya alcanza para
// dispararlo, y se agrego "te busco"/"buscando" en presente.
const PENDING_AGENCY_PROMISE_RE =
  /te buscar|te busco|buscando la agencia|voy a buscar|dame un moment|un momento|ya te (busco|paso|env[ií]o)|enseguida te|en breve|ahorita te/i;

function looksLikePendingAgencyPromise(text) {
  const t = String(text || '');
  if (!/agencia/i.test(t) || !PENDING_AGENCY_PROMISE_RE.test(t)) return false;
  // Si el mensaje YA trae una lista numerada (1. ... 2. ...), es porque la
  // herramienta si se llamo y la lista real ya se mando: no es una promesa
  // sin cumplir, es solo texto de acompañamiento. Solo cuenta como promesa
  // incumplida cuando NO hay ninguna lista numerada en el mensaje.
  return !/(^|\n)\s*\d+[.)]\s/.test(t);
}

// Mismo mecanismo que looksLikePendingAgencyPromise, para el otro caso real
// que se detecto: el bot le dice al cliente "te paso el formulario" (o "te
// mando el enlace/link para tus datos") para pedirle nombre/cedula/telefono,
// pero no existe ningun formulario ni enlace en el sistema — el pedido de
// datos SIEMPRE es el texto fijo de dataRequestTemplate (ver ai.js), escrito
// directo en el chat. Si el bot promete eso y no incluyo el texto real de
// pedido de datos en el mismo mensaje, se lo mandamos nosotros mismos (sin
// pasar por el modelo), igual que con la promesa de agencia.
const PENDING_FORM_PROMISE_RE =
  /formulario|el enlace|el link/i;

function looksLikePendingFormPromise(text) {
  const t = String(text || '');
  if (!PENDING_FORM_PROMISE_RE.test(t)) return false;
  // Si el mensaje YA trae el pedido de datos real (las etiquetas Nombre/
  // Cedula/Telefono vacias, ver looksLikeEmptyDataRequest), no es una
  // promesa sin cumplir: el dato real ya se mando en este mismo mensaje.
  return !looksLikeEmptyDataRequest(t);
}

// Caso real reportado por el negocio: con el pedido ya en la etapa
// "esperando_retiro" (YA LLEGO a la agencia, ver SHIPPING_STAGE_TEXT en
// ai.js), el modelo igual le contesto a un cliente que su pedido "todavia
// esta en camino" / "todavia no ha llegado". El prompt ya le dice al modelo
// la etapa real, pero como con las otras dos redes de seguridad de arriba,
// es una instruccion probabilistica que no siempre se respeta. Esto agrega
// el ultimo filtro posible: si la etapa real es esperando_retiro y la
// respuesta del bot de todos modos dice que todavia no llego, se DESCARTA
// esa respuesta entera y se manda la correccion fija en su lugar, para que
// nunca le llegue al cliente un mensaje que contradice el estado real del
// pedido (a esta altura, siempre es mentira: si esta en esperando_retiro es
// porque ya se le aviso que llego, ver maybeNotifyShipping en shipping.js y
// applyItems en seguimiento.js).
// FASE (correccion H-esperando_retiro): la lista original solo cubria un
// puñado de frases armadas a mano ("todavia no ha llegado", "esta en
// camino"...), y quedaron afuera casos reales reportados por el negocio como
// "recuerda que tu pedido tiene que llegar primero" o "debes esperar a que
// llegue para retirarlo" -- ninguna de esas dos tiene "todavia"/"aun" ni la
// palabra "camino"/"transito", asi que el regex viejo no las agarraba. Se
// generaliza a CUALQUIER frase que afirme que el pedido sigue en transito, o
// que el cliente tiene que ESPERAR A QUE LLEGUE para algo (retirarlo,
// recibirlo, etc), venga con la forma que venga.
const NOT_ARRIVED_CLAIM_RE =
  /(?:todav[ií]a|a[uú]n)\s*no\s*(?:ha\s*)?lleg|no\s*ha\s*llegado(?:\s*todav[ií]a)?|(?:sigue|todav[ií]a|esta|está)\s*en\s*(?:camino|tr[aá]nsito)|(?:tiene[s]?|ten[eé]s|hay)\s*que\s*llegar\s*primero|(?:(?:tiene[s]?|ten[eé]s|hay)\s*que|deb[eé]s)\s*esperar\s*(?:a\s*)?que\s*llegue|falta\s*(?:que|para que)\s*llegue|cuando\s*llegue\s*te\s*aviso|te\s*aviso\s*(?:cuando|apenas)\s*llegue/i;

// Si en la MISMA frase aparece una negacion clara de esa idea (por ejemplo
// "no tenes que esperar a que llegue: ya esta disponible", o "ya no hace
// falta que llegue"), NO es una contradiccion -- es al reves, le esta
// confirmando que ya llego. Sin este chequeo, una respuesta correcta como
// esa quedaria bloqueada y reemplazada por el texto fijo, mostrandole al
// cliente una respuesta peor que la que el modelo ya habia armado bien.
const ARRIVED_NEGATION_RE =
  /no\s*(?:tienes|ten[eé]s|hace falta|hay que|debes|deb[eé]s)\s*(?:que\s*)?esperar|ya\s*(?:no\s*)?(?:esta|está)\s*(?:disponible|list[oa](?:\s*para\s*retirar(?:lo|la)?)?)|ya\s*lleg[oó]|ya\s*pod[eé]s?\s*(?:pasar|retirarlo|retirarla)/i;

function looksLikeSaysNotArrivedYet(text) {
  const t = String(text || '');
  if (!NOT_ARRIVED_CLAIM_RE.test(t)) return false;
  return !ARRIVED_NEGATION_RE.test(t);
}

const ALREADY_ARRIVED_CORRECTION =
  '¡Tu pedido ya llegó a la agencia de destino y está listo para que lo retires! 📦 Recordá que Tealca atiende de lunes a viernes de 9am a 4pm.';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomGap(minMs, maxMs) {
  const min = minMs != null ? minMs : SPLIT_GAP_MIN_MS;
  const max = maxMs != null ? maxMs : SPLIT_GAP_MAX_MS;
  if (max <= min) return min;
  return min + Math.random() * (max - min);
}

function mediaUrl(filename) {
  // Sin PUBLIC_URL configurado no se puede armar un link publico: se manda
  // solo texto (WhatsApp no acepta una foto o un audio sin URL alcanzable
  // desde afuera).
  if (!PUBLIC_URL) return null;
  return `${PUBLIC_URL}/media/${filename}`;
}

// Extension de archivo segun el mime type que manda Meta para una nota de
// voz (ej. "audio/ogg; codecs=opus"). Si no lo reconoce, usa ogg (el formato
// mas comun en notas de voz de WhatsApp).
const INCOMING_AUDIO_EXT_BY_MIME = {
  ogg: 'ogg',
  opus: 'ogg',
  mpeg: 'mp3',
  mp3: 'mp3',
  mp4: 'm4a',
  aac: 'aac',
  amr: 'amr',
  wav: 'wav',
};

// Guarda en disco (junto a las fotos de la biblioteca, en data/media/) el
// audio original de una nota de voz que mando el cliente, y devuelve la URL
// publica para reproducirlo desde el panel. La transcripcion (Whisper) a
// veces sale mal por ruido, acento o un audio cortado, y el negocio necesita
// poder escuchar la nota de voz posta para confirmar que dijo el cliente, no
// solo confiar en el texto transcripto.
function saveIncomingAudio(buffer, mimeType) {
  if (!PUBLIC_URL) return null; // sin URL publica no hay como reproducirlo despues
  const subtype = String(mimeType || '').split(';')[0].split('/')[1] || '';
  const ext = INCOMING_AUDIO_EXT_BY_MIME[subtype.trim().toLowerCase()] || 'ogg';
  fs.mkdirSync(MEDIA_DIR, { recursive: true });
  const filename = `audio-in-${crypto.randomBytes(8).toString('hex')}.${ext}`;
  fs.writeFileSync(path.join(MEDIA_DIR, filename), buffer);
  return mediaUrl(filename);
}

// Mismo mecanismo que saveIncomingAudio, pero para fotos y videos que manda
// el cliente. El negocio no tenia forma de verlos: quedaban como "[image]" o
// "[video]" en el historial, sin poder abrirlos. Se guardan igual que el
// audio (junto a la biblioteca, en data/media/) y quedan disponibles para el
// panel via el campo attachment del mensaje.
const INCOMING_IMAGE_EXT_BY_MIME = { jpeg: 'jpg', jpg: 'jpg', png: 'png', webp: 'webp' };
const INCOMING_VIDEO_EXT_BY_MIME = { mp4: 'mp4', '3gpp': '3gp', '3gp': '3gp' };

function saveIncomingMedia(buffer, mimeType, kind) {
  if (!PUBLIC_URL) return null; // sin URL publica no hay como mostrarlo despues
  const subtype = String(mimeType || '').split(';')[0].split('/')[1] || '';
  const table = kind === 'video' ? INCOMING_VIDEO_EXT_BY_MIME : INCOMING_IMAGE_EXT_BY_MIME;
  const ext = table[subtype.trim().toLowerCase()] || (kind === 'video' ? 'mp4' : 'jpg');
  fs.mkdirSync(MEDIA_DIR, { recursive: true });
  const filename = `${kind}-in-${crypto.randomBytes(8).toString('hex')}.${ext}`;
  fs.writeFileSync(path.join(MEDIA_DIR, filename), buffer);
  return mediaUrl(filename);
}

// Manda el texto ya partido en mensajes cortos. El objetivo de palabras
// (maxWordsPerMessage) es solo una guia que se le da al modelo en el prompt;
// aca abajo solo se aplica el TOPE DURO (maxWordsHardCap) como red de
// seguridad, para no cortar a la mitad una explicacion de producto, del
// formulario o de una agencia que el modelo decidio extender a proposito.
// Igual respeta el maximo de mensajes por respuesta (configurables desde el
// panel, Configuracion). Devuelve las partes mandadas.
async function sendSplit(to, text) {
  const settings = getSettings();
  const parts = applySplitPolicy(text, settings);
  const gapMin = settings.splitGapMinMs ?? SPLIT_GAP_MIN_MS;
  const gapMax = settings.splitGapMaxMs ?? SPLIT_GAP_MAX_MS;

  for (let i = 0; i < parts.length; i++) {
    if (i > 0) await sleep(randomGap(gapMin, gapMax));
    await sendText(to, parts[i]);
    // Cada parte queda como su propio mensaje en el historial (y por lo
    // tanto en el panel), igual que le llega al cliente por WhatsApp. Antes
    // sendReply guardaba el texto completo de un solo saque ANTES de
    // partirlo: el panel mostraba una sola burbuja gigante aunque el
    // cliente en realidad haya recibido 2, 3 o 4 mensajes separados.
    appendMessage(to, 'assistant', parts[i]);
  }
  return parts;
}

// Ademas del texto, manda una nota de voz con la misma respuesta (si esta
// prendido en Configuracion y el servidor tiene una URL publica). Cualquier
// error aca se atrapa y se ignora: el audio es un extra, el bot ya contesto
// por texto de todas formas.
// Chats donde el ULTIMO mensaje del cliente fue una nota de voz. Sirve para
// "contestar con audio solo si el cliente habla por audio" (ver
// audioReplyOnVoice en settings.js). Es en memoria: si el servidor se
// reinicia, el siguiente audio del cliente la vuelve a marcar.
const voiceInbound = new Set();

function setVoiceInbound(phone, isVoice) {
  if (isVoice) voiceInbound.add(phone);
  else voiceInbound.delete(phone);
}

// Cuando mandar la nota de voz de respuesta:
// - audioReplyEnabled prendido: con TODAS las respuestas (modo anterior).
// - si no, y audioReplyOnVoice no esta apagado: solo si el cliente escribio
//   su ultimo mensaje como nota de voz.
function shouldSendAudio(settings, phone) {
  if (settings.audioReplyEnabled) return true;
  return settings.audioReplyOnVoice !== false && voiceInbound.has(phone);
}

async function maybeSendAudio(to, text) {
  const settings = getSettings();
  if (!shouldSendAudio(settings, to)) return;
  if (!PUBLIC_URL) return; // sin URL publica no hay como mandar el archivo

  const clean = String(text || '').trim();
  if (!clean) return;

  let speech;
  try {
    speech = await generateSpeech(clean);
    const link = mediaUrl(speech.filename);
    if (!link) return; // sin PUBLIC_URL no hay como mandarlo
    await sendAudioByLink(to, link);
    // WhatsApp descarga el mp3 despues: no se borra ya, se borra en 15 min.
    deleteSpeechLater(speech.filepath);
    speech = null;
    try { markLastAssistantAudio(to); } catch (e) { /* la marca es solo informativa */ }
  } catch (err) {
    console.warn('No se pudo mandar la nota de voz, sigo solo con texto:', err.message);
  } finally {
    if (speech) deleteSpeech(speech.filepath);
  }
}

// Guarda el mensaje en el historial, lo manda partido en texto y, si
// corresponde, tambien como nota de voz. Uso general para casi toda
// respuesta del bot (saludo por defecto sin mensaje propio, ubicacion,
// respuesta de la IA): texto que el bot arma solo, donde partirlo en varios
// mensajes cortos ayuda a que no se sienta como un bloque.
async function sendReply(to, text) {
  const parts = await sendSplit(to, text);
  await maybeSendAudio(to, text);
  return parts;
}

// Manda el texto TAL CUAL escribio el negocio en el panel, en un UNICO
// mensaje de WhatsApp, sin pasar por applySplitPolicy (nada de partirlo por
// los renglones en blanco que el negocio uso para separar visualmente cada
// seccion del mensaje). Uso para el mensaje inicial de un producto y el
// saludo de bienvenida cuando estan configurados a mano: son texto ya
// armado con su propio formato, no una respuesta libre de la IA, asi que no
// hay que tocarlos ni un poco.
// Etapas de venta cerrada en las que el pedido todavia no se despacho.
const PRE_DISPATCH_STAGES = ['vendido', 'esperando_guia'];

// Manda "🚚 Tu pedido sale ... y llegaria ... (estimado)" una sola vez por venta.
async function sendCloseDates(phone, now = new Date()) {
  const s = getSession(phone);
  if (!s?.soldAt || s.closeDatesSoldAt === s.soldAt) return false;
  const text = calendar.closeDatesText(calendar.datesForSession(s, now));
  if (!text) return false;
  updateSession(phone, { closeDatesSoldAt: s.soldAt });
  await sendRawReply(phone, text);
  return true;
}

async function sendRawReply(to, text) {
  await sendText(to, text);
  // El mensaje ya salio: si falla el guardado en el historial (disco lleno) no
  // se relanza, para que quien llama no crea que el envio fallo y lo repita.
  try {
    appendMessage(to, 'assistant', text);
  } catch (err) {
    console.error('El mensaje salio pero no se pudo guardar en el historial de', `…${String(to).slice(-4)}`, ':', err.message);
  }
  await maybeSendAudio(to, text);
}

// Manda un mensaje con una o varias fotos (de la biblioteca) mas el texto
// configurado a mano, si hay imagenes validas con URL publica; si no hay
// ninguna, o todas fallan, cae a texto solo (nunca se pierde el mensaje).
// Uso compartido por el saludo inicial y por el mensaje inicial de un
// producto: en los dos casos el texto es el que escribio el negocio en el
// panel, asi que se manda con sendRawReply (ver arriba), nunca partido.
async function sendTextOrImage(to, text, imageIds) {
  const ids = Array.isArray(imageIds) ? imageIds.filter(Boolean) : imageIds ? [imageIds] : [];
  const resolved = ids
    .map((id) => getImage(id))
    .filter(Boolean)
    .map((img) => ({ img, url: mediaUrl(img.filename) }))
    .filter((x) => x.url);

  if (!resolved.length) {
    await sendRawReply(to, text);
    return;
  }

  // WhatsApp no tiene forma de mandar varias fotos como un solo mensaje
  // "album" (eso no existe en su API para negocios, es un truco solo del
  // celular de una persona mandando a mano): cada foto siempre es un
  // mensaje aparte. Lo que si se puede controlar es el ORDEN: las fotos van
  // primero, todas al mismo tiempo (Promise.allSettled) para que lleguen
  // practicamente juntas, y SIN caption; el texto se manda aparte, DESPUES,
  // como un unico mensaje de WhatsApp (sendRawReply, sin partirlo). Antes el
  // texto iba pegado como caption de la primera foto, osea que era lo
  // PRIMERO que veia el cliente; el pedido es al reves, que las fotos
  // entren primero y el texto sea lo ultimo que lee, tal cual esta escrito.
  const results = await Promise.allSettled(resolved.map((r) => sendImageByLink(to, r.url)));
  results.forEach((res, i) => {
    if (res.status === 'fulfilled') {
      // Se guarda la URL como attachment (igual que las fotos que manda el
      // cliente) para que el panel la muestre de verdad en el chat, en vez
      // de solo el texto "[imagen]" sin nada para ver.
      appendMessage(to, 'assistant', '[imagen]', { attachment: { kind: 'image', url: resolved[i].url } });
    } else {
      console.error('No se pudo mandar una foto, sigo con las demas:', res.reason?.message);
    }
  });

  await sendRawReply(to, text);
}

// Manda, sin caption, las fotos que la IA decidio mostrar durante la charla
// (herramienta mostrar_foto en ai.js). Se llama antes de mandar la
// respuesta de texto normal.
async function sendConversationImages(to, images) {
  // Mismo motivo que en sendTextOrImage: pedirlas todas al mismo tiempo en
  // vez de una por una hace que le lleguen juntas al cliente, no en fila.
  const valid = (images || [])
    .map((img) => ({ img, url: mediaUrl(img.filename) }))
    .filter((x) => x.url);

  const results = await Promise.allSettled(valid.map((x) => sendImageByLink(to, x.url)));
  results.forEach((res, i) => {
    if (res.status === 'fulfilled') {
      // Mismo motivo que en sendTextOrImage: guardar el attachment para que
      // el panel pueda mostrar la imagen real, no solo su nombre en texto.
      appendMessage(to, 'assistant', `[imagen] ${valid[i].img.name}`, { attachment: { kind: 'image', url: valid[i].url } });
    } else {
      console.error('No se pudo mandar una foto durante la charla:', res.reason?.message);
    }
  });
}

async function sendGreeting(to) {
  const settings = getSettings();
  const businessName = settings.businessName || process.env.BUSINESS_NAME || 'nuestro negocio';
  const text = (settings.welcomeMessage && settings.welcomeMessage.trim())
    || `Hola! Bienvenido a ${businessName}. Contame, en que te puedo ayudar hoy?`;
  await sendTextOrImage(to, text, settings.welcomeImageIds);
}

// Contexto del ultimo mensaje de cada conversacion en lo que va de la espera
// (ver scheduleReply): se pisa con cada mensaje nuevo del cliente, asi que
// cuando se cumple la espera se contesta usando el mas reciente (los
// anteriores ya quedaron guardados en el historial por appendMessage).
const pendingContext = new Map(); // phone -> { type, rawText, lower, location }
const pendingTimers = new Map(); // phone -> timeout handle
// Todos los textos que el cliente mando mientras se esperaba (ver
// scheduleReply), en orden. A diferencia de pendingContext (que se pisa y
// solo guarda el ultimo mensaje), esto se va acumulando: hace falta para el
// gatillo de producto mas abajo, que si no revisaria SOLO el ultimo mensaje
// de la tanda y se perderia el gatillo cuando el cliente manda el nombre del
// producto en un mensaje y algo mas (ej. "Precio") en otro casi seguido,
// antes de que el bot llegue a contestar.
const pendingRawTexts = new Map(); // phone -> string[]

function scheduleReply(from) {
  const settings = getSettings();
  const delayMs = settings.replyDelayMs != null ? Number(settings.replyDelayMs) : DEFAULT_REPLY_DELAY_MS;

  const existing = pendingTimers.get(from);
  if (existing) clearTimeout(existing);

  const timer = setTimeout(() => {
    pendingTimers.delete(from);
    processReply(from).catch((err) => console.error('Error procesando respuesta demorada:', err));
  }, delayMs);

  pendingTimers.set(from, timer);
}

// profileName: el nombre de perfil que WhatsApp manda junto al mensaje
// (value.contacts[0].profile.name en el webhook). Se guarda en la sesion
// para que el panel pueda mostrar un nombre en vez de solo el numero.
async function handleIncomingMessage(from, message, profileName) {
  const session = getSession(from);
  const type = message.type;
  setVoiceInbound(from, type === 'audio');

  if (profileName && profileName !== session.name) {
    updateSession(from, { name: profileName });
  }

  let rawText =
    type === 'text'
      ? message.text.body.trim()
      // Boton de una PLANTILLA aprobada (ej. "Ya voy a retirarlo" de la
      // plantilla de retiro): WhatsApp lo manda con este tipo distinto
      // ("button"), no "interactive" — ese es solo para los botones que arma
      // el propio bot (ver mas abajo). Sin este caso, tocar un boton de
      // plantilla quedaba con rawText vacio y el bot contestaba el generico
      // "no pude leer eso que mandaste", como si no hubiera entendido nada.
      : type === 'button' && message.button?.text
        ? message.button.text
        : type === 'interactive' && message.interactive?.button_reply
          ? message.interactive.button_reply.title
          : type === 'interactive' && message.interactive?.list_reply
            ? message.interactive.list_reply.title
          // Un sticker (la mayoria de los "gifs" que manda la gente por
          // WhatsApp en realidad viajan como sticker animado) no se puede
          // leer, pero en la practica casi siempre es la forma que tiene el
          // cliente de decir "dale/ok/si" sin escribirlo. Se le pasa a la IA
          // como un marcador fijo en vez de dejarlo vacio (eso lo mandaria al
          // "no te entiendo, escribimelo" de mas abajo): el system prompt de
          // ai.js sabe interpretar este marcador puntual.
          : type === 'sticker'
            ? '[sticker]'
            : '';

  // Nota de voz: se baja el audio de WhatsApp y se transcribe con Whisper.
  // Si algo falla (sin credito, audio raro, sin red) se sigue como si no se
  // hubiera podido escuchar, nunca se rompe la conversacion.
  let audioTranscript = '';
  let audioUrl = null;
  if (type === 'audio' && message.audio?.id) {
    try {
      const { buffer, mimeType } = await downloadMedia(message.audio.id);
      // El audio original se guarda aparte de la transcripcion (ver mas
      // abajo, appendMessage con el attachment): si esto falla, no importa,
      // seguimos igual con la transcripcion sola.
      try {
        audioUrl = saveIncomingAudio(buffer, mimeType);
      } catch (err) {
        console.warn('No se pudo guardar el audio original de la nota de voz:', err.message);
      }
      audioTranscript = await transcribeAudio(buffer, mimeType);
    } catch (err) {
      console.warn('No se pudo transcribir la nota de voz:', err.message);
    }
    if (audioTranscript) rawText = audioTranscript;
  }

  // Foto o video: se baja de WhatsApp y se guarda igual que el audio, para
  // que el negocio lo pueda ver desde el panel (antes quedaba como
  // "[image]"/"[video]" sin forma de abrirlo). Si el cliente le puso texto
  // (caption), ese texto pasa a ser el mensaje normal (rawText), como si lo
  // hubiera escrito aparte: el bot le puede contestar igual.
  let mediaUrlIn = null;
  let imageDescription = '';
  if ((type === 'image' && message.image?.id) || (type === 'video' && message.video?.id)) {
    let buffer = null;
    let mimeType = null;
    try {
      const mediaId = type === 'image' ? message.image.id : message.video.id;
      ({ buffer, mimeType } = await downloadMedia(mediaId));
      mediaUrlIn = saveIncomingMedia(buffer, mimeType, type);
    } catch (err) {
      console.warn(`No se pudo descargar el ${type} entrante:`, err.message);
    }
    // Se "lee" el contenido de la foto con vision (ver vision.js) para que
    // el bot sepa que muestra aunque el cliente no haya escrito nada (ej.
    // manda solo una captura de un pago, o una foto de su cedula, o del
    // producto). Solo fotos, no videos (el modelo no procesa video). Si
    // falla (sin credito, imagen rara, etc.) sigue igual, sin descripcion.
    if (type === 'image' && buffer) {
      try {
        imageDescription = await describeImage(buffer, mimeType);
      } catch (err) {
        console.warn('No se pudo leer el contenido de la imagen:', err.message);
      }
    }
    const caption = (type === 'image' ? message.image?.caption : message.video?.caption) || '';
    if (caption.trim()) rawText = caption.trim();
    if (type === 'image' && imageDescription) {
      rawText = rawText
        ? `${rawText}\n[Lo que se ve en la imagen que mando: ${imageDescription}]`
        : `[Mando una imagen sin texto. Lo que se ve: ${imageDescription}]`;
    }
  }

  const lower = rawText.toLowerCase();

  // Codigo de anuncio (ej. I1C1, I2C3): el negocio lo precarga en el texto
  // del link de cada anuncio para saber despues de que anuncio salio cada
  // venta y decidir cual escalar. Solo tiene sentido buscarlo en el PRIMER
  // mensaje de la conversacion (es lo que trae el link armado, no algo que
  // el cliente escriba despues por su cuenta). Si el cliente lo borro o lo
  // cambio antes de mandar el mensaje, no hay match y listo: no es un error,
  // simplemente esa conversacion queda sin codigo.
  if (session.history.length === 0 && !session.adCode && rawText) {
    const codeMatch = rawText.trim().match(/^([A-Za-z]\d[A-Za-z]\d)(?=\s|$)/);
    if (codeMatch) updateSession(from, { adCode: codeMatch[1].toUpperCase() });
  }

  // El mensaje entrante se guarda SIEMPRE, aunque el bot este apagado o
  // pausado en esta conversacion: el panel tiene que ver la conversacion
  // completa para que alguien pueda tomarla a mano.
  if (type === 'audio') {
    const attachment = audioUrl ? { kind: 'audio', url: audioUrl } : undefined;
    appendMessage(
      from,
      'user',
      audioTranscript ? `🎤 ${audioTranscript}` : '[Nota de voz, no se pudo transcribir]',
      attachment ? { attachment } : undefined
    );
  } else if (type === 'image' || type === 'video') {
    const attachment = mediaUrlIn ? { kind: type, url: mediaUrlIn } : undefined;
    const label = type === 'video' ? '[video]' : '[imagen]';
    appendMessage(from, 'user', rawText || label, attachment ? { attachment } : undefined);
  } else if (rawText) {
    // Si el cliente toco un boton (del bot o de una plantilla), se guarda cual
    // para que el panel lo muestre como respuesta con boton.
    const tapped = type === 'interactive' && message.interactive?.button_reply
      ? { id: message.interactive.button_reply.id || '', title: message.interactive.button_reply.title || '' }
      : type === 'button' && message.button
        ? { id: message.button.payload || '', title: message.button.text || '' }
        : null;
    appendMessage(from, 'user', rawText, tapped ? { buttonReply: tapped } : undefined);
  } else if (type === 'location') {
    appendMessage(from, 'user', '[Comparti su ubicacion GPS]');
  } else {
    appendMessage(from, 'user', `[${type || 'mensaje'}]`);
  }

  // Fase 7: los botones propios del bot (confirmacion del pedido, "oc_...") se
  // atienden con textos fijos: no pasan por la IA ni por el clasificador. El id
  // llega en interactive.button_reply.id (botones del bot) o button.payload
  // (botones de plantilla).
  {
    const buttonId = message.interactive?.button_reply?.id || message.button?.payload || '';
    const lastNoticeId = lastNotice.buttonIdFrom(message);
    if (/^oc_/.test(buttonId)) {
      if (await orderConfirm.handleReply(from, buttonId)) return;
    } else if (/^pp_/.test(buttonId)) {
      // Descuento por pagar el envio por adelantado (prepayShipping.js).
      if (await prepay.handleReply(from, buttonId)) return;
    } else if (type === 'image' && await prepay.handleReceipt(from, { mediaUrl: mediaUrlIn || null })) {
      // Captura del pago del envio: la revisa una persona, no la IA.
      return;
    } else if (rawText && type === 'text' && prepay.idFromText(rawText) && await prepay.handleReply(from, rawText)) {
      return;
    } else if (lastNoticeId) {
      if (await lastNotice.handleReply(from, lastNoticeId)) return;
    } else if (rawText && type === 'text' && lastNotice.idFromText(getSession(from), rawText)) {
      // Ultimo aviso sin botones (plantilla aprobada sin ellos): contesto escribiendo.
      if (await lastNotice.handleReply(from, lastNotice.idFromText(getSession(from), rawText))) return;
    } else if (rawText && type === 'text' && await lastNotice.captureReason(from, rawText)) {
      return;
    } else if (rawText && orderConfirm.confirmByText(from, rawText)) {
      const reply = '¡Perfecto! Tu pedido queda confirmado y lo enviamos en el próximo despacho.';
      try { await sendRawReply(from, reply); } catch (err) { console.warn('orderConfirm: respuesta:', err.message); }
      return;
    }
    // Ultimo aviso que salio como plantilla sin botones y el cliente escribio
    // otra cosa: se le ofrecen los 3 botones una vez (la IA igual contesta).
    if (rawText && type === 'text') {
      try { await lastNotice.offerButtonsIfPending(from); } catch (err) { console.warn('lastNotice: botones:', err.message); }
    }
  }

  // Opt-out: si el cliente pide con palabras claras que no le escribamos mas, se
  // marca (session.optOut) y se frena TODO lo automatico de marketing
  // (outboundGuard). Se contesta una vez y no se llama a la IA en este turno.
  // Si ya estaba marcado, el flujo sigue normal: el bot igual contesta lo que
  // el cliente pregunte, el opt-out solo frena lo que el bot manda solo.
  if (rawText && detectOptOut(rawText) && !session.optOut) {
    updateSession(from, { optOut: true, optOutAt: new Date().toISOString(), optOutText: rawText.slice(0, 200), optOutSource: 'cliente' });
    const cfg = getSettings();
    if (cfg.botEnabled && !session.paused && cfg.optOutAutoReply) {
      try {
        await sendRawReply(from, cfg.optOutAutoReply);
      } catch (err) {
        console.error('No se pudo confirmar el opt-out a', `…${String(from).slice(-4)}`, err.message);
      }
    }
    return;
  }

  // OJO: antes, cuando llegaba cualquier mensaje nuevo del cliente, se
  // borraban remarketingSentAt2h/5h para que el ciclo de 2h/5h pudiera
  // volver a dispararse si la conversacion se colgaba de nuevo mas
  // adelante. En la practica eso hacia que una conversacion larga, con el
  // cliente contestando de a ratos (un "ok", un sticker, una pregunta
  // suelta) a lo largo de varios dias, terminara recibiendo el recordatorio
  // de remarketing UNA Y OTRA VEZ, ciclo tras ciclo (se detecto con datos
  // reales: hasta 5 mensajes de remarketing en una misma conversacion),
  // algo que WhatsApp puede tomar como spam y terminar bloqueando el
  // numero del negocio. Ahora cada paso (2h y 5h) se manda COMO MUCHO UNA
  // VEZ en toda la vida de la conversacion: el flag ya no se resetea aca.
  // Si el cliente arranca una conversacion realmente nueva mas adelante
  // (escribe "menu"/"inicio"/"reiniciar", ver resetSession en state.js),
  // ahi si vuelve a tener su propio ciclo de remarketing de cero.

  // Switch maestro (Configuracion, apaga TODO el bot) o pausa de esta
  // conversacion puntual (panel, boton "Bot activo" del chat): en cualquiera
  // de los dos casos un humano esta atendiendo, asi que no se contesta solo.
  if (!getSettings().botEnabled) return;
  if (session.paused) return;

  // Necesita atencion (ver attention.js): si el cliente se queja (no le
  // funciona, le llego mal, le cobraron doble, pide una persona...), el bot se
  // apaga en este chat, le avisa a Jere y le contesta UNA vez que una persona
  // lo va a atender. La IA no contesta este mensaje.
  if (rawText && !attention.isOpen(session)) {
    const complaint = attention.detectComplaint(rawText, session);
    if (complaint) {
      // Mensajes que estaban esperando respuesta tambien quedan para el humano.
      pendingContext.delete(from);
      pendingRawTexts.delete(from);
      attention.open(from, session, { reason: complaint.reason, source: 'regla', text: rawText });
      const reply = getSettings().attentionAutoReply;
      if (reply) {
        try {
          await sendRawReply(from, reply);
        } catch (err) {
          console.error('No se pudo mandar el aviso de atencion a', `…${String(from).slice(-4)}`, err.message);
        }
      }
      return;
    }
  }

  pendingContext.set(from, {
    type,
    rawText,
    lower,
    location: type === 'location' ? message.location : null,
  });

  if (rawText) {
    const list = pendingRawTexts.get(from) || [];
    list.push(rawText);
    pendingRawTexts.set(from, list);
  }

  scheduleReply(from);
}

// Texto de un resumen de cierre normalizado para compararlo con otro (sin
// tildes, minusculas, solo letras y numeros).
function normalizeCloseSummary(text) {
  return String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

// ¿Lo ultimo que dijo el negocio (bot o persona desde el panel) fue pedirle al
// cliente que confirme el envio / el retiro en agencia? Solo mira el ultimo
// mensaje que NO es del cliente y exige que sea una pregunta.
function askedToConfirmShipment(history) {
  const last = [...(history || [])].reverse().find((m) => m.role !== 'user');
  const text = String(last?.content || '');
  if (!text.includes('?')) return false;
  return /confirm|conforme|de acuerdo|est[aá]s? seguro/i.test(text) && /(envi|retir|agencia|tealca|recog)/i.test(text);
}

// Ultimo cierre que mando el bot en este chat: el guardado en la sesion o, en
// chats anteriores a este campo, el ultimo mensaje del bot que parezca un cierre.
function lastKnownCloseSummary(session, history) {
  if (session.lastCloseSummary) return session.lastCloseSummary;
  for (let i = (history || []).length - 1; i >= 0; i -= 1) {
    const m = history[i];
    if (m.role === 'assistant' && isClosingMessage(m.content) && looksLikeOrderSummary(m.content)) return m.content;
  }
  return null;
}

// Pedido NUEVO en un chat que ya tenia uno cerrado: el pedido anterior ya
// avanzo (en camino o mas), el bot manda un cierre real y su resumen es
// distinto del ultimo. Sin esto orderClosed quedaba en true para siempre y la
// segunda compra no marcaba vendido, no ponia soldAt, no subia a DroPanas ni
// contaba en las metricas.
function isRepurchaseClose({ orderClosed, closingReal, session, history, reply }) {
  if (!orderClosed || !closingReal) return false;
  const previousFinished = logisticRank(session.stage) >= 2 || ['entregado', 'devolucion', 'recomprando'].includes(session.stage);
  if (!previousFinished) return false;
  const last = lastKnownCloseSummary(session, history);
  return !last || normalizeCloseSummary(last) !== normalizeCloseSummary(reply);
}

// Patch de sesion que archiva el pedido anterior y deja el chat listo para el nuevo
// (mismos reinicios que buildGuiaPatch con isNewOrder).
function repurchasePatch(session, nowIso) {
  const card = session.card || {};
  const archived = {
    soldAt: session.soldAt || null,
    stage: session.stage,
    card: { producto: card.producto || null, productos: card.productos || null, guia: card.guia || null, guiaDropanas: card.guiaDropanas || null, dropanasId: card.dropanasId || null, agencia: card.agencia || null, monto: card.monto ?? null },
    dropanasOrder: session.dropanasOrder || null,
    closedAt: nowIso,
  };
  const patch = {
    previousOrders: [...(session.previousOrders || []), archived].slice(-20),
    card: { ...card, guia: null, guiaImageUrl: null, agencia: null, monto: null, dropanasId: null, guiaDropanas: null },
    dropanasOrder: null,
    shippingNotifiedAt: null,
    arrivalNotifiedAt: null,
    deliveredNotifiedAt: null,
    noveltyNotifiedAt: null,
    returnPendingNotifiedAt: null,
    noveltyAt: null,
    noveltyStatus: null,
    pickupReminderLastDate: null,
    pickupReminderCount: 0,
    pickupReminderGuia: null,
    pickupReminderAnchorDate: null,
    pickupReminderFailDate: null,
    pickupReminderFailCount: 0,
    soldAt: nowIso,
    orderClosed: true,
    stage: 'vendido',
    stageLocked: false,
    stageSource: 'cierre_bot',
    stageUpdatedAt: nowIso,
    stageReason: 'Recompra detectada (cierre nuevo)',
  };
  if (session.dropanasOrder?.id) {
    patch.dropanasOrderHistory = [...(session.dropanasOrderHistory || []), session.dropanasOrder].slice(-20);
  }
  return patch;
}

// Se ejecuta cuando el cliente se quedo callado el tiempo configurado
// (Configuracion, por defecto 8 segundos) despues de su ultimo mensaje.
async function processReply(from) {
  const ctx = pendingContext.get(from);
  pendingContext.delete(from);
  if (!ctx) return;

  const batchTexts = pendingRawTexts.get(from) || [];
  pendingRawTexts.delete(from);

  // Se revisa de nuevo por si algo cambio mientras se esperaba (un humano
  // tomo la conversacion desde el panel, o se apago el bot).
  const session = getSession(from);
  if (!getSettings().botEnabled) return;
  if (session.paused) return;

  const { type, rawText, lower, location } = ctx;

  if (['menu', 'inicio', 'reiniciar', 'start'].includes(lower)) {
    resetSession(from);
    return sendGreeting(from);
  }

  if (type === 'location' && location) {
    const { latitude, longitude } = location;
    const nearby = nearestByCoords(latitude, longitude, 3);
    const reply = !nearby.length
      ? 'Aun no tenemos agencias cargadas cerca de tu ubicacion.'
      : 'Estas son las agencias mas cercanas a tu ubicacion:\n\n' +
        nearby.map(formatAgency).join('\n\n');
    await sendReply(from, reply);
    return;
  }

  // Un "reaction" es solo el emoji que el cliente le pone a un mensaje
  // anterior (like, corazon, etc.), no un mensaje en si. Antes esto caia en
  // el fallback de abajo y el bot contestaba "solo puedo leer mensajes de
  // texto o ubicacion", una respuesta sin sentido para una reaccion que
  // encima confundia al cliente y quedaba la charla dando vueltas en
  // redondo (el cliente respondia algo tipo "si" a eso, y el bot volvia a
  // preguntar lo mismo de antes). Una reaccion no necesita respuesta: se
  // ignora sin contestar nada.
  if (type === 'reaction') {
    return;
  }

  if (!rawText) {
    const reply = 'No pude leer bien eso que mandaste. Me lo podes escribir o mandar de nuevo, porfa?';
    await sendReply(from, reply);
    return;
  }

  // Gatillo de producto: solo la primera vez que se detecta en la
  // conversacion (no cada vez que menciona la palabra de nuevo), y solo si
  // el producto tiene mensaje inicial cargado. Sale tal cual, sin pasar por
  // la IA: es la presentacion que el negocio escribio a mano.
  if (!session.linkedProductId) {
    // OJO: se chequea contra TODOS los mensajes de esta tanda (batchTexts),
    // no solo el ultimo (rawText). Si el cliente manda "quiero info del
    // shilajit" y enseguida, antes de que el bot conteste, otro mensaje como
    // "precio", el gatillo tiene que seguir disparando con el primero.
    const product = matchTrigger(batchTexts.length ? batchTexts.join(' ') : rawText);
    if (product && product.intro && product.intro.trim()) {
      updateSession(from, { linkedProductId: product.id });
      const intro = product.intro.trim();
      await sendTextOrImage(from, intro, product.introImageIds);
      return;
    }
  }

  try {
    // El historial para la IA incluye todo lo que el cliente mando mientras
    // se esperaba (ya quedo persistido por appendMessage en cada mensaje):
    // se relee la sesion y se usa el ultimo turno como userText, el resto
    // como historial, exactamente lo mismo que ve el panel.
    const fullHistory = [...(getSession(from).history || [])].map((m) => ({ role: m.role, content: m.content }));
    const history = fullHistory.slice(0, -1);
    const userText = fullHistory.length ? fullHistory[fullHistory.length - 1].content : rawText;
    const knownCity = session.card?.ciudad || null;
    const knownProduct = session.linkedProductId ? findProduct(session.linkedProductId)?.name || null : null;
    // OJO: antes esto se sacaba SOLO de session.stage (puesto por el
    // clasificador por IA, que corre aparte y despues de mandar la
    // respuesta). En la practica eso resulto poco confiable: hubo
    // conversaciones donde el pedido ya estaba cerrado (se mando el mensaje
    // de cierre) pero el clasificador nunca marco la etapa como "vendido",
    // asi que el bot seguia agregando la pregunta de venta de siempre. Por
    // eso se sumo un flag propio (session.orderClosed) que se prende mas
    // abajo, en el momento exacto en que el BOT genera el mensaje de cierre
    // (deteccion directa del texto, sin depender de otra IA aparte).
    // Pero ese flag SOLO se prende si el cierre lo detecto el bot mismo: un
    // pedido marcado "vendido" (o cualquier etapa de SOLD_STAGES) a mano
    // desde el panel -por ejemplo una venta cargada manualmente, o una
    // conversacion vieja de antes de este flag- nunca prende orderClosed, y
    // el bot seguia preguntando cosas como "avisame cuando estes listo para
    // hacer el pedido" a un cliente que ya habia comprado (bug real
    // reportado por el negocio). Por eso ahora se toman las DOS señales: el
    // flag de deteccion de texto, O la etapa real que ya tiene el pedido en
    // el panel.
    const orderClosed = session.orderClosed === true || SOLD_STAGES.includes(session.stage);
    // Mismo criterio que orderClosed, pero para el bloque de "pedime tu
    // nombre, cedula y telefono": se detecto que a veces el modelo lo manda
    // dos veces en la misma conversacion (por ejemplo si el cliente contesta
    // con un sticker o un mensaje corto en vez de los datos, o simplemente se
    // confunde), a pesar de que el prompt le pide pedirlo una sola vez. Este
    // flag se prende mas abajo, en el momento exacto en que el BOT manda ese
    // bloque por primera vez (deteccion directa del texto), y se usa tanto
    // para avisarle al modelo (dentro del prompt) como para, si igual lo
    // repite, sacarle el bloque duplicado antes de mandarlo (ver mas abajo).
    const dataAlreadyRequested = session.orderDataRequested === true;
    // Etapa real del pedido (automatica del clasificador, o fijada a mano
    // desde el panel: ver setStage en state.js) para que el bot sepa QUE
    // puede decir sobre el envio (ver SHIPPING_STAGE_TEXT en ai.js). Bug real
    // que esto arregla: el bot le dijo a un cliente que su pedido ya habia
    // llegado, cuando en realidad se habia armado hacia apenas 2 horas y la
    // etapa en el panel ni siquiera era "entregado". El tiempo transcurrido
    // nunca alcanza para asumir eso; ahora la unica fuente es esta etapa.
    const shippingStage = session.stage || null;
    // Nombre/cedula/telefono ya confirmados por el cliente (ver ai.js): se
    // pasan aparte del historial, igual que knownCity, para que sigan
    // valiendo aunque esos mensajes ya hayan quedado afuera de la ventana de
    // historial reciente que ve el modelo, o aunque se reabra el pedido para
    // cambiar algo. Bug real que esto arregla: un cliente ya habia dado sus
    // tres datos, cambio la cantidad de su pedido varios mensajes despues, y
    // el bot se los volvio a pedir enteros como si nunca los hubiera tenido.
    const knownCustomer = {
      nombre: session.card?.nombre || null,
      cedula: session.card?.cedula || null,
      telefono: session.card?.telefono || null,
    };
    // Fechas de despacho/llegada calculadas por codigo (Fase 7B); null si el
    // calendario no esta configurado. Si el pedido va atrasado, avisa a Jere una vez.
    const deliveryDates = calendar.datesForSession(session, new Date());
    if (deliveryDates?.late && !session.lateNotifiedAt) {
      try {
        updateSession(from, { lateNotifiedAt: new Date().toISOString() });
        push.notifyAdmin('Pedido atrasado', `${session.card?.nombre || session.name || 'Cliente'} ${session.card?.guia || ''}`.trim());
      } catch (err) {
        console.error('No se pudo avisar del pedido atrasado:', err.message);
      }
    }
    const { text: reply, images } = await getAssistantReply(history, userText, knownCity, knownProduct, orderClosed, dataAlreadyRequested, shippingStage, knownCustomer, deliveryDates, prepay.promptBlock(session));

    // Red de seguridad de codigo, ademas del aviso en el prompt: si ya se
    // habia pedido nombre/cedula/telefono antes y el modelo igual intento
    // mandar ese bloque de nuevo, lo sacamos y mandamos solo un recordatorio
    // corto en su lugar (o el resto del mensaje, si tenia algo mas aparte del
    // bloque repetido).
    let finalReply = reply;
    // Ver mentionsDataFieldsAsRequest en ai.js: ademas del formato de
    // plantilla (looksLikeEmptyDataRequest), esto tambien detecta cuando el
    // modelo repite el mismo pedido de datos pero en prosa propia, sin dos
    // puntos ni salto de linea (bug real: paso 5 horas despues de que el
    // cliente ya habia dado y confirmado sus datos, y el modelo se los pidio
    // de nuevo con otras palabras que no matcheaban el regex original).
    if (dataAlreadyRequested && (looksLikeEmptyDataRequest(reply) || mentionsDataFieldsAsRequest(reply, knownCustomer))) {
      const stripped = stripDuplicateDataRequest(reply, knownCustomer);
      finalReply = stripped === null ? DATA_REQUEST_REMINDER : stripped;
    }

    // Red de seguridad: si el modelo intenta CERRAR el pedido sin que esten
    // los tres datos (nombre, cedula, telefono) realmente en la conversacion,
    // se descarta el cierre y se pide lo que falta (ver orderDataGuard.js).
    // Ademas: un mensaje que menciona Tealca + pago + guia pero NO es un
    // resumen (por ejemplo, el bot explicando "como hay que pagar" a mitad de
    // la charla) antes marcaba la venta como cerrada sin tener los datos. Eso
    // paso de verdad (chat marcado "vendido" sin nombre, cedula ni telefono).
    // Ahora ese mensaje se deja pasar tal cual, pero NO cuenta como cierre
    // mientras falten datos (ver closeMissing en isNewClose).
    let blockedClose = false;
    let closeMissing = [];
    if (!orderClosed && isClosingMessage(reply)) {
      closeMissing = missingOrderData({
        card: session.card,
        history,
        userText,
        requestMarker: looksLikeEmptyDataRequest,
      });
      if (closeMissing.length && looksLikeOrderSummary(reply)) {
        finalReply = dataAlreadyRequested ? missingDataMessage(closeMissing) : getDataRequestTemplate();
        blockedClose = true;
      }
    }

    // Ver stripPostCloseQuestion en ai.js: con el pedido ya cerrado (turnos
    // POSTERIORES al mensaje de cierre, no el de cierre en si: por eso se usa
    // orderClosed, el flag de sesion de ANTES de este turno, no isNewClose de
    // mas abajo), el bot nunca tiene que volver a terminar su respuesta con
    // una pregunta de venta (ofrecer otra presentacion, preguntar si le
    // interesa algo, etc), aunque el prompt se lo pida explicitamente: eso ya
    // paso de verdad (cliente con pedido cerrado pregunto "que mas ofrecen" y
    // el bot, despues de contestar bien, igual cerro con "¿Te interesa
    // alguna de estas presentaciones?" como si siguiera vendiendo).
    const isRepurchase = isRepurchaseClose({
      orderClosed,
      closingReal: !blockedClose && isClosingMessage(reply) && looksLikeOrderSummary(reply) && closeMissing.length === 0,
      session,
      history,
      reply,
    });
    // En una recompra el cierre sale completo: no se le recorta la pregunta final.
    if (orderClosed && !isRepurchase) {
      const strippedClose = stripPostCloseQuestion(finalReply);
      finalReply = strippedClose === null ? POST_CLOSE_REMINDER : strippedClose;
    }

    // Ver NOT_ARRIVED_CLAIM_RE arriba: ultima red de seguridad antes de
    // mandar, para que un pedido que ya llego (o ya se entrego) nunca salga
    // diciendo que todavia falta que llegue. OJO: se vuelve a leer la etapa
    // FRESCA aca (no la que se capturo como shippingStage al arrancar este
    // turno, varios segundos/una llamada a la IA atras): la etapa pudo haber
    // cambiado MIENTRAS se generaba esta respuesta (por ejemplo, alguien en
    // el panel acaba de marcar la llegada, o de cargar la guia y avanzar el
    // pedido), y el estado logistico vigente en el momento de MANDAR el
    // mensaje es el que tiene que prevalecer, no el que habia al empezar.
    const stageAtSendTime = getSession(from).stage || null;
    if (['esperando_retiro', 'entregado'].includes(stageAtSendTime) && looksLikeSaysNotArrivedYet(finalReply)) {
      finalReply = ALREADY_ARRIVED_CORRECTION;
    }

    if (images.length) await sendConversationImages(from, images);
    await sendReply(from, finalReply);

    // Ver PENDING_AGENCY_PROMISE_RE arriba: si el bot acaba de prometer
    // buscar la agencia "en un momento" sin haberla mandado ya, se la
    // mandamos nosotros mismos (sin pasar por el modelo) para no dejar la
    // promesa sin cumplir. Preferimos knownCity (la ficha ya guardada del
    // cliente, actualizada por el clasificador), pero esa ficha se actualiza
    // DESPUES de mandar la respuesta, asi que en el PRIMER mensaje donde el
    // cliente recien dice su ciudad, knownCity todavia esta vacio: para no
    // dejar la promesa sin cumplir justo en ese primer mensaje (paso de
    // verdad), si no hay knownCity probamos reconocer la ciudad directo del
    // ultimo mensaje del cliente.
    const ciudadParaFollowUp = knownCity || findKnownCityKey(userText);
    if (ciudadParaFollowUp && looksLikePendingAgencyPromise(finalReply)) {
      const followUp = buildDirectAgencyMessage(ciudadParaFollowUp);
      if (followUp) {
        await sleep(randomGap());
        await sendReply(from, followUp);
      }
    }

    // Ver PENDING_FORM_PROMISE_RE arriba: si el bot acaba de prometer un
    // "formulario" o "enlace" para los datos del pedido sin haber mandado ya
    // el pedido de datos real, se lo mandamos nosotros mismos, salvo que ya
    // se lo hayamos pedido antes en esta conversacion (dataAlreadyRequested)
    // — en ese caso no hace falta insistir de nuevo.
    let formFollowUpSent = false;
    if (!dataAlreadyRequested && looksLikePendingFormPromise(finalReply)) {
      await sleep(randomGap());
      await sendReply(from, getDataRequestTemplate());
      formFollowUpSent = true;
    }

    // Red de seguridad: pedir los datos es una instruccion al modelo y a veces
    // no lo hace (el cliente acepta la agencia y la charla sigue sin pedirle
    // nombre, cedula y telefono). Si ya se resolvio la agencia (el cliente
    // acepto lo que el bot le propuso) o el bot explico el pago/guia sin tener
    // los datos, y todavia no se pidieron, los pedimos nosotros con la
    // plantilla fija.
    const botAskedData = looksLikeEmptyDataRequest(reply) || mentionsAllDataFields(finalReply);
    if (!dataAlreadyRequested && !botAskedData && !blockedClose && !formFollowUpSent && !orderClosed) {
      const lastBot = [...(history || [])].reverse().find((m) => m.role !== 'user');
      const agencyAccepted = lastBot && /agencia/i.test(String(lastBot.content || '')) && /\?\s*$/.test(String(lastBot.content || '').trim()) && AFFIRM_RE.test(String(userText || ''));
      if (agencyAccepted || closeMissing.length) {
        await sleep(randomGap());
        await sendReply(from, getDataRequestTemplate());
        formFollowUpSent = true;
      }
    }

    const patch = { lastAssistantText: finalReply };
    if (!dataAlreadyRequested && (looksLikeEmptyDataRequest(reply) || botAskedData || formFollowUpSent || blockedClose)) {
      patch.orderDataRequested = true;
    }
    // Cierre por confirmacion: un humano (desde el panel) o el bot pregunto
    // "¿confirmas que te lo enviemos / que lo retiras en la agencia?" y el
    // cliente contesto que si. Antes la venta SOLO se cerraba si la respuesta
    // del bot sonaba a mensaje de cierre; si el que preguntaba era una persona,
    // la IA contestaba cualquier cosa y el chat se quedaba en "Negociando" con
    // todos los datos ya cargados (caso real de Alfonso Rojas). Sigue exigiendo
    // nombre, cedula y telefono completos.
    const affirmClose = !orderClosed && !blockedClose && !isClosingMessage(reply)
      && AFFIRM_RE.test(String(userText || ''))
      && askedToConfirmShipment(history)
      && missingOrderData({ card: session.card, history, userText, requestMarker: looksLikeEmptyDataRequest }).length === 0;
    const isNewClose = !orderClosed && !blockedClose
      && ((isClosingMessage(reply) && closeMissing.length === 0) || affirmClose);
    if (isNewClose) {
      patch.orderClosed = true;
      // El cierre del pedido ES la venta: la marcamos como "vendido" en el
      // mismo momento deterministico en que se detecta el cierre (arriba),
      // en vez de esperar al clasificador por IA de mas abajo. En la
      // practica el clasificador casi nunca terminaba marcando "vendido"
      // textual: como el propio mensaje de cierre ya habla de guia/agencia,
      // saltaba directo a "esperando_retiro" (a veces hasta "entregado" sin
      // que el cliente hubiera confirmado nada), asi que ni la notificacion
      // push de venta nueva ni las metricas de conversion se disparaban
      // nunca con una venta real. No tocamos la etapa si un humano la fijo a
      // mano desde el panel (stageLocked), ni si ya esta en una etapa
      // posterior (SOLD_STAGES): no tiene sentido "retroceder" el pedido.
      if (!session.stageLocked && !SOLD_STAGES.includes(session.stage)) {
        patch.stage = 'vendido';
        patch.stageReason = 'Pedido cerrado (deteccion automatica)';
      }
      // Se guarda la fecha real de la venta (separada de updatedAt, que se
      // pisa con cualquier mensaje posterior) para que las metricas puedan
      // segmentar por dia cuando se cerro el pedido, no cuando fue el ultimo
      // mensaje de la conversacion.
      if (!session.soldAt) patch.soldAt = new Date().toISOString();
    }
    // En todo cierre (nuevo o recompra) se guarda el resumen para detectar el siguiente.
    if ((isNewClose && !affirmClose) || isRepurchase) patch.lastCloseSummary = String(reply).slice(0, 2000);
    if (isRepurchase) Object.assign(patch, repurchasePatch(session, new Date().toISOString()));
    updateSession(from, patch);
    if (isNewClose && !session.stageLocked && !SOLD_STAGES.includes(session.stage)) {
      push.notifySale(from, getSession(from));
    }
    if (isRepurchase) push.notifySale(from, getSession(from));
    // Fecha estimada de llegada: la manda el codigo (no la IA) apenas se cierra
    // la venta, una vez por venta. Sin calendario configurado no se manda nada.
    if (isNewClose || isRepurchase) {
      try { await sendCloseDates(from); } catch (err) { console.error('No se pudo mandar la fecha estimada:', err.message); }
    }
    // Descuento por pagar el envio por adelantado: se ofrece justo despues del
    // cierre y ANTES de cualquier subida a DroPanas (que espera la respuesta).
    if (isNewClose || isRepurchase) {
      try { await prepay.offerAfterClose(from); } catch (err) { console.error('prepay: oferta:', err.message); }
    }
    // Clasificacion de etapa + ficha del cliente. Corre despues de mandar la
    // respuesta para no sumarle latencia. Si falla, no rompe nada: la
    // etapa/ficha simplemente no se actualiza este turno. Si la etapa esta
    // fijada a mano desde el panel, no se toca.
    const current = getSession(from);
    // El candado (stageLocked) es SOLO de una persona que fijo la etapa a mano
    // desde el panel: con candado el clasificador sigue corriendo para la
    // FICHA (card) pero no cambia la etapa. Antes un chat con candado no se
    // clasificaba nunca mas, y DroPanas ponia ese candado en cada aviso, asi
    // que despues del primer aviso el chat no actualizaba ni la ficha.
    {
      const classification = await classifyConversation(current.history.map((m) => ({ role: m.role, content: m.content })));
      if (classification) {
        // OJO: nunca reemplazar la ficha entera por lo que devuelve el
        // clasificador. Este clasificador relee TODA la conversacion cada
        // vez y a veces, en un turno puntual (por ejemplo si el cliente mete
        // un mensaje fuera de tema), no vuelve a detectar un dato que ya
        // habia dado antes (ciudad, nombre, etc) — si se pisara la ficha
        // entera, ese dato ya confirmado se borraria solo, y el bot volveria
        // a preguntarlo como si nunca lo hubiera sabido (esto paso de
        // verdad: un cliente ya habia dado su ciudad y el bot se la volvio a
        // pedir varias veces mas adelante en la misma conversacion). Ademas,
        // la ficha tambien guarda campos que este clasificador ni conoce
        // (guia, agencia, monto, foto de la guia...) cargados desde otro
        // lado (panel, seguimiento diario): reemplazarla entera tambien
        // borraria esos. Por eso se fusiona: solo se pisa un campo si esta
        // vuelta el clasificador SI trajo un valor para el; si vino vacio,
        // se conserva lo que ya habia.
        const mergedCard = { ...(current.card || {}) };
        for (const [key, value] of Object.entries(classification.card || {})) {
          if (value !== null && value !== undefined && String(value).trim() !== '') {
            mergedCard[key] = value;
          }
        }
        const classPatch = { card: mergedCard };
        // Ver isAllowedAutoTransition en stageRules.js: el clasificador
        // relee TODA la conversacion en cada turno, asi que un mensaje
        // informal suelto (un "gracias", un sticker, charla que no tiene
        // nada que ver con el pedido) puede hacerle "perder de vista" un
        // avance logistico que ya estaba confirmado por una fuente mas
        // fuerte (guia cargada, marcado manual desde el panel, un turno
        // anterior del propio clasificador) y proponer retroceder la etapa,
        // o hasta "desvenderla" a una etapa puramente conversacional. Eso ya
        // paso de verdad. Ahora esa reclasificacion NUNCA se aplica si
        // implicaria retroceder un rango logistico ya alcanzado; "devolucion"
        // es la unica excepcion (ver esa funcion), porque es evidencia nueva
        // legitima sin importar en que etapa logistica estaba el pedido.
        // Sin guia real no hay "en_camino"/"esperando_retiro": si no, despues el
        // aviso de la guia de DroPanas no sale nunca (ver stageRules.js).
        classification.stage = classifierStageWithoutGuide({ ...current, card: mergedCard }, classification.stage);
        let stageChangeAllowed = !current.stageLocked && isAllowedClassifierTransition(current, classification.stage);
        // Necesita atencion por IA (red de seguridad de las reglas de
        // attention.js). El clasificador relee TODA la charla, asi que despues
        // de que Jere marca "Resuelto" volveria a ver el reclamo viejo: durante
        // 3 dias no reabre ni vuelve a poner la etapa por su cuenta.
        if (classification.stage === 'necesita_atencion') {
          const resolvedAt = Date.parse(current.attention?.resolvedAt || '');
          const recentlyResolved = Number.isFinite(resolvedAt) && Date.now() - resolvedAt < 3 * 24 * 60 * 60 * 1000;
          if (recentlyResolved) {
            stageChangeAllowed = false;
          } else if (!attention.isOpen(current) && !current.paused && getSettings().botEnabled) {
            const lastUser = [...(current.history || [])].reverse().find((m) => m && m.role === 'user');
            attention.open(from, current, { reason: 'ia', source: 'ia', text: classification.razon || lastUser?.content || '' });
            // open() ya puso la etapa si correspondia; no se pisa con la del clasificador.
            stageChangeAllowed = false;
          }
        }
        // El clasificador por IA tampoco puede dar por vendido un chat al que
        // todavia le faltan nombre, cedula o telefono (paso de verdad: lo
        // marco "vendido" porque el cliente "confirmo que lo quiere").
        if (stageChangeAllowed && NEEDS_DATA_STAGES.includes(classification.stage) && !SOLD_STAGES.includes(current.stage)) {
          const stillMissing = missingOrderData({ card: mergedCard, history: current.history, userText: '', requestMarker: looksLikeEmptyDataRequest });
          if (stillMissing.length) {
            stageChangeAllowed = false;
            console.log(`flow: clasificador propuso ${classification.stage} para ${from} pero faltan datos (${stillMissing.join(', ')}); no se mueve la etapa`);
          }
        }
        // Recompra: el pedido anterior termino y el cliente vuelve a querer
        // comprar. Queda en "recomprando" (visible en el panel) hasta que el
        // bot cierre la venta nueva (isRepurchaseClose la pasa a vendido).
        if (current.stage === 'recomprando') stageChangeAllowed = false;
        const rebuy = stageForRepurchase(current, classification.stage);
        if (rebuy) {
          stageChangeAllowed = false;
          Object.assign(classPatch, {
            stage: rebuy,
            stageLocked: false,
            stageSource: 'recompra',
            stageUpdatedAt: new Date().toISOString(),
            stageReason: 'El cliente quiere volver a comprar (su pedido anterior ya termino)',
          });
          try {
            const p = push.notifyAdmin('Recompra', `${current.card?.nombre || current.name || 'Un cliente'} quiere volver a comprar.`);
            if (p && p.catch) p.catch(() => {});
          } catch (err) { /* push opcional */ }
        }
        if (stageChangeAllowed) {
          classPatch.stage = classification.stage;
          classPatch.stageReason = classification.razon || null;
          // Mismo motivo que en el cierre deterministico de mas arriba: el
          // clasificador por IA es OTRO camino por el que una conversacion
          // puede pasar a una etapa de SOLD_STAGES (vendido, esperando_retiro,
          // en_camino, entregado) directamente, sin pasar nunca por el bloque
          // de isNewClose de arriba (de hecho, en la practica, la mayoria de
          // las ventas se detectan ACA, no ahi: el clasificador suele saltar
          // directo a "esperando_retiro" en vez de marcar "vendido" primero).
          // Sin esto, soldAt quedaba sin guardar para casi todas las ventas
          // reales, y las metricas por rango de fechas (Metricas > por dia)
          // las mostraba como "sin fecha" en vez de contarlas el dia que
          // pasaron de verdad.
          if (SOLD_STAGES.includes(classification.stage) && !current.soldAt) {
            classPatch.soldAt = new Date().toISOString();
          }
        }
        const updated = updateSession(from, classPatch);
        if (stageChangeAllowed && classification.stage === 'vendido' && current.stage !== 'vendido') {
          push.notifySale(from, updated);
        }
        if (stageChangeAllowed && SOLD_STAGES.includes(classification.stage) && !SOLD_STAGES.includes(current.stage)) {
          // La mayoria de las ventas se detectan aca (no en isNewClose): el bot
          // pregunta "¿confirmas?" y la venta la marca el clasificador en el
          // turno siguiente. Antes, por este camino no salian ni la fecha
          // estimada ni la oferta del descuento por pagar el envio. Solo si el
          // pedido todavia no salio (vendido / esperando guia).
          if (PRE_DISPATCH_STAGES.includes(classification.stage) && !updated.shippingNotifiedAt) {
            try { await sendCloseDates(from); } catch (err) { console.error('No se pudo mandar la fecha estimada:', err.message); }
            try { await prepay.offerAfterClose(from); } catch (err) { console.error('prepay: oferta:', err.message); }
          }
          dropanasOrderAutomation.maybeCreate(from);
        }
      }
    }
    // Se hace después de clasificar para que los pedidos con varios productos
    // ya tengan card.productos completo antes de preparar la orden DroPanas.
    if (isNewClose || isRepurchase) dropanasOrderAutomation.maybeCreate(from);
  } catch (err) {
    console.error('Error llamando a la IA (diagnostico):', {
      message: err.message,
      name: err.name,
      status: err.status,
      code: err.code,
      cause: err.cause ? String(err.cause) : undefined,
      causeCode: err.cause && err.cause.code,
      stack: err.stack,
    });
    // Se registra el motivo (panel > /api/ai-errors y push a Jere una vez por
    // hora). Al cliente se le pide repetir COMO MUCHO una vez cada 30 minutos:
    // antes le llegaba el mismo "Disculpa" a cada mensaje que mandaba.
    try { require('./aiErrors').record(err, from); } catch (e) { /* registro opcional */ }
    const s = getSession(from);
    const lastNotice = Date.parse(s?.aiErrorNoticeAt || '') || 0;
    if (Date.now() - lastNotice > 30 * 60 * 1000) {
      const reply = 'Disculpa, tuve un problema para responderte. Me repetís eso en un momento?';
      updateSession(from, { aiErrorNoticeAt: new Date().toISOString() });
      await sendText(from, reply);
      appendMessage(from, 'assistant', reply);
    }
  }
}

module.exports = {
  handleIncomingMessage,
  sendSplit,
  sendRawReply,
  sendGreeting,
  mediaUrl,
  // S5: dropanasAuto archiva el pedido anterior igual que una recompra del chat.
  repurchasePatch,
  shouldSendAudio,
  setVoiceInbound,
  SOLD_STAGES,
  // Exportados para que el simulador (simulator.js) pueda replicar la MISMA
  // red de seguridad de la promesa de agencia incumplida que corre en las
  // conversaciones reales (ver processReply mas arriba): sin esto, el
  // simulador no reproducia ese comportamiento y daba una falsa sensacion de
  // que el bot se quedaba "colgado" sin responder, cuando en produccion si
  // se manda el mensaje de seguimiento.
  looksLikePendingAgencyPromise,
  looksLikePendingFormPromise,
  looksLikeSaysNotArrivedYet,
  ALREADY_ARRIVED_CORRECTION,
};
