/* ============================================================
   Panel del bot — JS vanilla, sin frameworks ni build step.
   Todo el estado en vivo llega por polling cada 4s.
   ============================================================ */

const $ = (id) => document.getElementById(id)
const POLL_MS = 4000

const state = {
  selectedPhone: null,
  activeView: 'view-convos',
  stages: [],
  pipelineWindow: '',
  pipelineFrom: '',
  pipelineTo: '',
  metricsWindow: '',
  metricsFrom: '',
  metricsTo: '',
  chatPhone: null,
  libFolder: '',
  libSearch: '',
}

/* ---------- utilidades ---------- */

async function api(path, options) {
  const res = await fetch('/panel/api' + path, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  })
  if (res.status === 401) {
    // Sesion vencida o nunca iniciada (cookie de login, ver panel.js): se
    // manda a la pantalla de login en vez de dejar la pantalla rota
    // mostrando errores de red por todos lados.
    window.location.href = '/panel/login'
    throw new Error('Sesion vencida')
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}))
    const err = new Error(body.error || res.statusText)
    err.windowClosed = Boolean(body.windowClosed)
    throw err
  }
  return res.json()
}

$('logoutBtn')?.addEventListener('click', async () => {
  try { await fetch('/panel/logout', { method: 'POST' }) } catch { /* igual redirige */ }
  window.location.href = '/panel/login'
})

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c])
}

function showError(err) {
  // Si algo fallo, la proxima lectura de la charla tiene que redibujar todo
  // (aunque el servidor no haya cambiado) para deshacer lo que se toco a mano.
  if (typeof chatVersion !== 'undefined') chatVersion.v = null
  alert('No se pudo guardar: ' + err.message)
}

function displayName(convo) {
  return convo.name || `+${convo.phone}`
}

function subtitle(convo) {
  return `+${convo.phone}`
}

function initials(convo) {
  const words = (convo.name ?? '').trim().split(/\s+/).filter((w) => /^[a-záéíóúñ]/i.test(w))
  if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase()
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase()
  return String(convo.phone || '??').replace(/\D/g, '').slice(-2)
}

function fmtTime(ts) {
  if (!ts) return ''
  const date = new Date(ts)
  const isToday = new Date().toDateString() === date.toDateString()
  return isToday
    ? date.toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit' })
    : date.toLocaleDateString('es', { day: '2-digit', month: '2-digit' })
}

function timeInStage(ts) {
  if (!ts) return ''
  const mins = Math.floor((Date.now() - new Date(ts).getTime()) / 60000)
  if (mins < 1) return 'recién'
  if (mins < 60) return `hace ${mins} min`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `hace ${hours} h`
  return `hace ${Math.floor(hours / 24)} d`
}

async function loadStages() {
  try {
    state.stages = await api('/stages')
  } catch {
    state.stages = []
  }
}

function stageLabel(id) {
  return state.stages.find((s) => s.id === id)?.label ?? id
}

function stageBadge(convo) {
  if (!convo.stage) return ''
  const pin = convo.stageLocked ? ' 📌' : ''
  const title = convo.stageLocked ? 'Etapa fijada a mano' : (convo.stageReason || 'Etapa asignada por la IA')
  return `<span class="badge" data-stage="${esc(convo.stage)}" title="${esc(title)}">${esc(stageLabel(convo.stage))}${pin}</span>`
}

function convoTags(convo) {
  const tags = []
  if (convo.paused) {
    tags.push('<span class="badge badge-warning">Tomaste el control</span>')
  }
  return tags
}

function emptyState(icon, title, desc) {
  return `<div class="empty-state">
    <div class="icon">${icon}</div>
    <div class="title">${esc(title)}</div>
    <div class="desc">${esc(desc)}</div>
  </div>`
}

/* ---------- navegación por pestañas ---------- */

function showView(viewId) {
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('is-active', v.id === viewId))
  state.activeView = viewId
  document.querySelector('.app-shell').dataset.view = viewId
  document.querySelectorAll('.tab').forEach((t) => {
    t.setAttribute('aria-selected', String(t.dataset.view === viewId))
  })
  const tab = document.querySelector(`.tab[data-view="${viewId}"]`)
  $('viewTitle').textContent = tab?.dataset.label ?? ''
  syncMoreTab(viewId)
  if (viewId !== 'view-convos') closeChatMobile()
  if (viewId === 'view-convos') pollConversations()
  if (viewId === 'view-pipeline') pollPipeline()
  if (viewId === 'view-metrics') pollMetrics()
  if (viewId === 'view-products') pollProducts()
  if (viewId === 'view-library') pollLibrary()
  if (viewId === 'view-dropanas-auto') loadDropanasAutomation()
  if (viewId === 'view-broadcast') loadBroadcastView()
  if (viewId === 'view-sim') pollSimulator()
  if (viewId === 'view-coupons') pollCoupons()
  if (viewId === 'view-config') loadSettings()
}

document.querySelectorAll('.tab[data-view]').forEach((tab) => {
  tab.addEventListener('click', () => showView(tab.dataset.view))
})

/* ---------- celular: menu "Más" y ficha de la charla ---------- */

const mobileQuery = window.matchMedia('(max-width: 768px)')

function buildMoreSheet() {
  const grid = $('moreSheetGrid')
  if (!grid) return
  grid.innerHTML = [...document.querySelectorAll('.rail-nav .tab[data-view]:not([data-mobile="primary"])')]
    .map((t) => `<button type="button" class="more-item" data-view="${esc(t.dataset.view)}">${t.querySelector('svg')?.outerHTML || ''}<span>${esc(t.dataset.label)}</span></button>`)
    .join('')
}
function openMoreSheet() {
  buildMoreSheet()
  $('moreSheet').hidden = false
  document.querySelectorAll('.more-item').forEach((b) => b.classList.toggle('is-on', b.dataset.view === state.activeView))
}
function closeMoreSheet() { $('moreSheet').hidden = true }
$('moreTab')?.addEventListener('click', openMoreSheet)
$('moreSheet')?.addEventListener('click', (e) => {
  if (e.target.closest('[data-close]')) return closeMoreSheet()
  const item = e.target.closest('.more-item')
  if (item) { closeMoreSheet(); showView(item.dataset.view) }
})
$('moreLogout')?.addEventListener('click', () => $('logoutBtn')?.click())

// "Más" se marca como activo cuando la seccion abierta es una de las que
// viven adentro de ese menu.
function syncMoreTab(viewId) {
  const tab = document.querySelector(`.rail-nav .tab[data-view="${viewId}"]`)
  $('moreTab')?.classList.toggle('is-current', Boolean(tab && tab.dataset.mobile !== 'primary'))
}

// La etapa vive en el encabezado de la charla en PC; en el celular no entra,
// asi que pasa a la ficha (se mueve el mismo elemento, no una copia).
function placeStagePicker() {
  const picker = document.querySelector('.stage-picker')
  if (!picker) return
  if (mobileQuery.matches) {
    $('chatToolsStage')?.appendChild(picker)
  } else {
    const header = $('chatHeader')
    const toggle = header?.querySelector('.switch')
    if (header && picker.parentElement !== header) header.insertBefore(picker, toggle)
  }
}
mobileQuery.addEventListener?.('change', placeStagePicker)
placeStagePicker()

$('chatToolsToggle')?.addEventListener('click', () => {
  const open = $('chatPanel').classList.toggle('tools-open')
  $('chatToolsToggle').setAttribute('aria-expanded', String(open))
})

/* ---------- centro de automatización DroPanas ---------- */

let dropanasAutomationData = null
let dropanasOrders = []
let dropanasOrderFilter = 'active'
let dropanasOrderData = { config: null, drafts: [] }

function mappingPricesText(prices) {
  return Object.entries(prices || {}).map(([quantity, total]) => `${quantity}=${total}`).join(', ')
}

function mappingRow(mapping = {}) {
  return `<div class="dp-order-mapping" data-id="${esc(mapping.id || '')}">
    <label>Nombre visible<input class="do-map-label" value="${esc(mapping.label || '')}" placeholder="Shilajit Viking"></label>
    <label>Alias del bot<input class="do-map-aliases" value="${esc((mapping.aliases || []).join(', '))}" placeholder="shilajit, shilajit viking"></label>
    <label>ID DroPanas<input class="do-map-product" type="number" min="1" value="${esc(mapping.productId || '')}" placeholder="20343"></label>
    <label>Bodega<input class="do-map-warehouse" type="number" min="1" value="${esc(mapping.warehouseId || 1)}"></label>
    <label>Precios por cantidad<input class="do-map-prices" value="${esc(mappingPricesText(mapping.prices))}" placeholder="1=36900, 2=51900"></label>
    <label class="dp-order-map-enabled"><input class="do-map-enabled" type="checkbox" ${mapping.enabled !== false ? 'checked' : ''}> Activo</label>
    <button class="btn do-map-remove" type="button">Quitar</button>
  </div>`
}

function parseMappingPrices(value) {
  const prices = {}
  String(value || '').split(/[,\n]+/).forEach((part) => {
    const [quantity, total] = part.split('=').map((item) => Number(String(item || '').trim()))
    if (Number.isInteger(quantity) && quantity > 0 && Number.isFinite(total) && total > 0) prices[quantity] = total
  })
  return prices
}

function renderOrderConfig(config) {
  $('do_uploadEnabled').checked = Boolean(config?.uploadEnabled)
  $('do_autoEnabled').checked = Boolean(config?.autoCreateEnabled)
  $('do_autoEnabled').disabled = !config?.uploadEnabled || Boolean(config?.autoCreateLocked)
  if (config?.autoCreateLocked) {
    const autoLabel = $('do_autoEnabled').closest('label')
    if (autoLabel && autoLabel.lastChild) autoLabel.lastChild.textContent = ' Subida automática bloqueada: cada pedido se envía a mano con el botón "Enviar a DroPanas" del chat'
  }
  $('do_mappings').innerHTML = (config?.mappings || []).map(mappingRow).join('')
  $('do_activationWarning').hidden = !config?.autoCreateEnabled
}

function orderDraftRow(draft) {
  const created = draft.current?.id
  const ready = !created && !(draft.issues || []).length
  const canUpload = ready && Boolean(dropanasOrderData.config?.uploadEnabled)
  const badge = created
    ? `<span class="badge">Subido #${esc(draft.current.id)}</span>`
    : ready ? '<span class="badge">Listo para subir</span>' : '<span class="badge badge-warning">Requiere revisión</span>'
  const itemDetail = (draft.items || []).map((item) => {
    const label = item.mapping?.label || item.productName || 'Producto pendiente'
    const amount = item.total ? ` · ${Number(item.total).toLocaleString('es-VE')} Bs` : ''
    return `${item.quantity || '?'} × ${label}${amount}`
  }).join(' + ')
  const detail = [itemDetail || draft.productName || 'Producto pendiente', draft.total ? `Total ${Number(draft.total).toLocaleString('es-VE')} Bs` : null, draft.agency || null].filter(Boolean).join(' · ')
  const issues = (draft.issues || []).filter((issue) => !created || !issue.startsWith('Ya fue subido'))
  const warnings = draft.warnings || []
  const hasGuide = issues.some((issue) => issue.startsWith('Esta venta ya tiene guía'))
  const editable = !created && !hasGuide
  const suggestion = (draft.officeSuggestions || [])[0]
  const officeProblem = issues.some((issue) => /oficina/i.test(issue))
  const suggestionLine = editable && suggestion && officeProblem
    ? `<small class="dp-order-suggestion">📍 Oficina que se cree que es: <strong>${esc(suggestion.nombre)}</strong>${suggestion.ciudad ? ` (${esc(suggestion.ciudad)})` : ''}
        <button class="btn btn-small do-use-office" data-phone="${esc(draft.phone)}" data-office="${esc(suggestion.id)}" type="button">Usar esta</button></small>`
    : ''
  return `<div class="dp-order-draft" data-phone="${esc(draft.phone)}">
    <div class="dp-auto-event-body">
      <div class="dp-auto-event-title"><strong>${esc(draft.name || `+${draft.phone}`)}</strong>${badge}${draft.edited ? '<span class="badge">Editado</span>' : ''}</div>
      <div class="dp-auto-event-meta">${esc(detail)}</div>
      ${issues.length ? `<small class="is-missing">${issues.map(esc).join(' ')}</small>` : '<small>Se creará pendiente de aprobación.</small>'}
      ${warnings.length ? `<small class="is-warning">${warnings.map(esc).join(' ')}</small>` : ''}
      ${suggestionLine}
      ${editable ? orderEditForm(draft) : ''}
    </div>
    <div class="dp-order-draft-actions">
      <button class="btn do-open-chat" data-phone="${esc(draft.phone)}" type="button">Ver chat</button>
      ${editable ? `<button class="btn do-edit-order" data-phone="${esc(draft.phone)}" type="button">Editar datos</button>` : ''}
      ${canUpload ? `<button class="btn btn-primary do-create-order" data-phone="${esc(draft.phone)}" data-careful="${warnings.length ? '1' : ''}" type="button">${draft.current && !draft.current.id && draft.current.status ? 'Reintentar subida' : 'Subir pedido'}</button>` : ''}
    </div>
  </div>`
}

// Formulario para corregir a mano los datos del pedido (oculto hasta que se
// toca "Editar datos"). La oficina se elige del catalogo real de Tealca.
function orderEditForm(draft, opts = {}) {
  const mappings = (opts.mappings || dropanasOrderData.config?.mappings || []).filter((m) => m.enabled)
  const items = (draft.items || []).length ? draft.items : [{}]
  const itemRow = (item) => `<div class="dp-edit-item">
      <select class="do-edit-product">${mappings.map((m) => `<option value="${esc(m.id)}"${item.mapping?.id === m.id ? ' selected' : ''}>${esc(m.label)}</option>`).join('')}</select>
      <input class="do-edit-qty" type="number" min="1" max="99" value="${esc(item.quantity || 1)}" title="Cantidad">
      <input class="do-edit-total" type="number" min="1" step="0.01" value="${esc(item.total || '')}" placeholder="Total Bs" title="Total en Bs">
      <button class="btn btn-small do-edit-remove" type="button" title="Quitar este producto">✕</button>
    </div>`
  const suggestions = draft.officeSuggestions || []
  // En el chat no se adivina la oficina: solo queda elegida si el cliente ya
  // la dejo clara (coincide con una sola) o si se eligio a mano. Si no, hay
  // que escogerla de la lista.
  const selectedId = opts.explicitOffice
    ? (draft.officeId ?? draft.official?.office?.id ?? '')
    : (draft.officeId ?? suggestions[0]?.id ?? '')
  const agencyNote = opts.explicitOffice
    ? `<small class="dp-edit-agency">El cliente dijo: <strong>${esc(draft.agency || 'sin agencia')}</strong>${selectedId === '' ? ' — elige la oficina Tealca de la lista.' : ''}</small>`
    : ''
  return `<div class="dp-order-edit"${opts.visible ? '' : ' hidden'}>
    <div class="dp-edit-grid">
      <label>Nombre<input class="do-edit-nombre" value="${esc(draft.identity?.nombre || '')}"></label>
      <label>Apellido<input class="do-edit-apellido" value="${esc(draft.identity?.apellido || '')}"></label>
      <label>Documento<span class="dp-edit-doc"><select class="do-edit-doctype"><option${draft.documentType === 'E' ? '' : ' selected'}>V</option><option${draft.documentType === 'E' ? ' selected' : ''}>E</option></select>
        <input class="do-edit-cedula" value="${esc(draft.cedula || '')}" inputmode="numeric"></span></label>
      <label>Teléfono<input class="do-edit-telefono" value="${esc(draft.customerPhone || '')}" placeholder="04141234567" inputmode="numeric"></label>
    </div>
    <div class="dp-edit-items"><span class="dp-edit-label">Productos (cantidad y total en Bs)</span>${items.map(itemRow).join('')}
      <button class="btn btn-small do-edit-add" type="button">+ Producto</button></div>
    ${agencyNote}
    <label class="dp-edit-office">Oficina Tealca
      <select class="do-edit-office" data-selected="${esc(selectedId)}" data-suggested="${esc(JSON.stringify(suggestions.map((o) => o.id)))}">${officeSelectOptions(suggestions, selectedId)}</select>
      <input class="do-edit-office-search" placeholder="Filtrar la lista (ej: Coro, Falcón)…">
      <small class="do-edit-office-msg"></small>
    </label>
    <div class="dp-edit-actions">
      ${opts.actions || `<button class="btn btn-primary do-save-edit" data-phone="${esc(draft.phone)}" type="button">Guardar cambios</button>`}
      <small class="do-edit-msg"></small>
    </div>
  </div>`
}

// Agregar / quitar lineas de producto en cualquier formulario de pedido.
document.addEventListener('click', (event) => {
  const remove = event.target.closest?.('.do-edit-remove')
  if (remove) {
    const rows = remove.closest('.dp-edit-items')?.querySelectorAll('.dp-edit-item') || []
    if (rows.length > 1) remove.closest('.dp-edit-item').remove()
    return
  }
  const add = event.target.closest?.('.do-edit-add')
  if (add) {
    const box = add.closest('.dp-edit-items')
    const last = [...box.querySelectorAll('.dp-edit-item')].at(-1)
    if (!last) return
    const clone = last.cloneNode(true)
    clone.querySelector('.do-edit-qty').value = '1'
    clone.querySelector('.do-edit-total').value = ''
    box.insertBefore(clone, add)
  }
})

// Lista completa de oficinas Tealca (se pide una vez y se reutiliza).
let tealcaOffices = null
let tealcaOfficesPromise = null

function loadTealcaOffices(refresh = false) {
  if (tealcaOffices && !refresh) return Promise.resolve(tealcaOffices)
  if (tealcaOfficesPromise && !refresh) return tealcaOfficesPromise
  tealcaOfficesPromise = api(`/dropanas-orders/offices?all=1${refresh ? '&refresh=1' : ''}`)
    .then((result) => {
      if ((result.offices || []).length) tealcaOffices = result
      return result
    })
    .finally(() => { tealcaOfficesPromise = null })
  return tealcaOfficesPromise
}

// Opciones del desplegable: primero las sugeridas (⭐) y luego todas las
// oficinas agrupadas por estado. `filter` reduce la lista por texto.
function officeSelectOptions(suggestions, selectedId, all = [], filter = '') {
  const fold = (text) => String(text || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  const words = fold(filter).split(/\s+/).filter(Boolean)
  const matches = (o) => words.every((w) => fold(`${o.nombre} ${o.ciudad} ${o.estado} ${o.direccion}`).includes(w))
  const option = (o, star) => `<option value="${esc(o.id)}"${String(o.id) === String(selectedId) ? ' selected' : ''}>${star ? '⭐ ' : ''}${esc(o.nombre)}${o.ciudad ? ` · ${esc(o.ciudad)}` : ''}</option>`
  const parts = [`<option value="">${all.length ? '— Elige una oficina —' : 'Cargando oficinas…'}</option>`]
  const sugg = suggestions.filter(matches)
  if (sugg.length) parts.push(`<optgroup label="Sugeridas por el chat">${sugg.map((o) => option(o, true)).join('')}</optgroup>`)
  const groups = new Map()
  for (const o of all.filter(matches)) {
    const key = o.estado || 'Otros'
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(o)
  }
  for (const [estado, list] of groups) parts.push(`<optgroup label="${esc(estado)}">${list.map((o) => option(o, false)).join('')}</optgroup>`)
  return parts.join('')
}

async function fillOfficeSelect(form, refresh = false) {
  const select = form.querySelector('.do-edit-office')
  const message = form.querySelector('.do-edit-office-msg')
  if (!select) return
  let suggestions = []
  try { suggestions = JSON.parse(select.dataset.suggested || '[]') } catch (_) { suggestions = [] }
  try {
    const result = await loadTealcaOffices(refresh)
    const all = result.offices || []
    const byId = new Map(all.map((o) => [String(o.id), o]))
    const suggested = suggestions.map((id) => byId.get(String(id))).filter(Boolean)
    const current = select.value || select.dataset.selected || ''
    const filter = form.querySelector('.do-edit-office-search')?.value || ''
    select.innerHTML = officeSelectOptions(suggested, current, all, filter)
    if (!all.length) {
      message.innerHTML = `No se pudo cargar la lista de oficinas (${esc(result.warning || 'DroPanas no respondió')}). <button class="btn btn-small do-reload-offices" type="button">Reintentar</button>`
      message.querySelector('.do-reload-offices')?.addEventListener('click', () => { message.textContent = 'Cargando…'; fillOfficeSelect(form, true) })
    } else {
      message.textContent = `${all.length} oficinas Tealca${result.source === 'copia' ? ' (copia guardada: DroPanas no respondió ahora)' : ''}.`
    }
  } catch (err) {
    message.textContent = err.message
  }
}

function collectOrderEdit(container) {
  const value = (selector) => container.querySelector(selector)?.value?.trim() || ''
  const body = {
    nombre: value('.do-edit-nombre'),
    apellido: value('.do-edit-apellido'),
    documentType: value('.do-edit-doctype'),
    cedula: value('.do-edit-cedula'),
    telefono: value('.do-edit-telefono'),
    items: [...container.querySelectorAll('.dp-edit-item')].map((row) => ({
      mappingId: row.querySelector('.do-edit-product')?.value,
      quantity: Number(row.querySelector('.do-edit-qty')?.value),
      total: Number(row.querySelector('.do-edit-total')?.value),
    })),
  }
  const officeId = value('.do-edit-office')
  if (officeId) body.officeId = officeId
  return body
}

async function saveOrderEdit(phone, body, message) {
  if (message) message.textContent = 'Guardando…'
  try {
    await api(`/dropanas-orders/${encodeURIComponent(phone)}/edit`, { method: 'POST', body: JSON.stringify(body) })
    await loadDropanasOrderQueue()
  } catch (err) {
    if (message) message.textContent = err.message
    else showError(err)
  }
}

function renderOrderQueue(data) {
  dropanasOrderData = data || { config: null, drafts: [] }
  renderOrderConfig(dropanasOrderData.config || {})
  const drafts = dropanasOrderData.drafts || []
  const ready = drafts.filter((draft) => !draft.current?.id && !(draft.issues || []).length).length
  $('do_queueTotal').textContent = `${ready} listo${ready === 1 ? '' : 's'}`
  $('do_queue').innerHTML = drafts.length ? drafts.map(orderDraftRow).join('') : emptyState('📦', 'Todavía no hay ventas cerradas', 'Las ventas nuevas aparecerán aquí para validación.')
  document.querySelectorAll('.do-open-chat').forEach((button) => button.addEventListener('click', () => {
    showView('view-convos')
    selectConversation(button.dataset.phone)
  }))
  document.querySelectorAll('.do-edit-order').forEach((button) => button.addEventListener('click', () => {
    const form = button.closest('.dp-order-draft')?.querySelector('.dp-order-edit')
    if (!form) return
    form.hidden = !form.hidden
    if (!form.hidden && !form.dataset.loaded) {
      form.dataset.loaded = '1'
      fillOfficeSelect(form)
    }
  }))
  document.querySelectorAll('.do-use-office').forEach((button) => button.addEventListener('click', () => {
    button.disabled = true
    saveOrderEdit(button.dataset.phone, { officeId: button.dataset.office }).finally(() => { button.disabled = false })
  }))
  document.querySelectorAll('.do-save-edit').forEach((button) => button.addEventListener('click', () => {
    const form = button.closest('.dp-order-edit')
    button.disabled = true
    saveOrderEdit(button.dataset.phone, collectOrderEdit(form), form.querySelector('.do-edit-msg')).finally(() => { button.disabled = false })
  }))
  document.querySelectorAll('.do-edit-office-search').forEach((input) => {
    let timer = null
    input.addEventListener('input', () => {
      clearTimeout(timer)
      timer = setTimeout(() => fillOfficeSelect(input.closest('.dp-order-edit')), 200)
    })
  })
  document.querySelectorAll('.do-create-order').forEach((button) => button.addEventListener('click', async () => {
    const question = button.dataset.careful
      ? 'Este pedido tiene avisos (en naranja). Antes de seguir, revisa en DroPanas que no se haya creado ya. ¿Subirlo de todas formas?'
      : 'Se creará este pedido real en DroPanas y quedará pendiente de tu aprobación. ¿Continuar?'
    if (!confirm(question)) return
    button.disabled = true
    try {
      const result = await api(`/dropanas-orders/${encodeURIComponent(button.dataset.phone)}/create`, { method: 'POST', body: '{}' })
      alert(result.warning
        ? `Pedido #${result.order.id} creado en DroPanas, pero revísalo: ${result.warning}`
        : `Pedido #${result.order.id} creado pendiente de aprobación.`)
      await loadDropanasOrderQueue()
    } catch (err) {
      showError(err)
    } finally {
      button.disabled = false
    }
  }))
}

/* ---------- boton "Enviar a DroPanas" dentro del chat ---------- */
// Nada se sube solo: la persona revisa/corrige los datos del pedido aca mismo
// y aprieta el boton. El pedido llega a DroPanas pendiente de aprobacion.
let dropanasBarPhone = null
let dropanasBarName = ''

// El formulario del pedido se abre en un panel lateral (en el celular, a
// pantalla completa) con su propio scroll y los botones siempre a la vista.
// Antes se desplegaba dentro de la ficha del chat y tapaba los mensajes.
function ensureDropanasDrawer() {
  let drawer = $('dropanasDrawer')
  if (drawer) return drawer
  drawer = document.createElement('div')
  drawer.id = 'dropanasDrawer'
  drawer.className = 'dp-drawer'
  drawer.hidden = true
  drawer.innerHTML = `<div class="dp-drawer-backdrop" data-dp-close></div>
    <aside class="dp-drawer-sheet" role="dialog" aria-modal="true" aria-labelledby="dpDrawerTitle">
      <header class="dp-drawer-head">
        <div class="dp-drawer-titles">
          <h3 id="dpDrawerTitle">📦 Enviar a DroPanas</h3>
          <span class="dp-drawer-sub" id="dpDrawerSub"></span>
        </div>
        <button class="dp-drawer-close" type="button" aria-label="Cerrar" data-dp-close>✕</button>
      </header>
      <div class="dp-drawer-body"><div class="dp-chat-order" id="dropanasPanel"></div></div>
    </aside>`
  document.body.appendChild(drawer)
  drawer.addEventListener('click', (event) => {
    if (event.target.closest('[data-dp-close]')) closeDropanasDrawer()
  })
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !drawer.hidden) closeDropanasDrawer()
  })
  return drawer
}

function openDropanasDrawer() {
  const drawer = ensureDropanasDrawer()
  $('dpDrawerSub').textContent = [dropanasBarName, state.selectedPhone ? `…${String(state.selectedPhone).slice(-4)}` : ''].filter(Boolean).join(' · ')
  drawer.hidden = false
  document.body.classList.add('dp-drawer-open')
  loadChatOrder()
}

function closeDropanasDrawer() {
  const drawer = $('dropanasDrawer')
  if (!drawer) return
  drawer.hidden = true
  document.body.classList.remove('dp-drawer-open')
}

function ensureDropanasBar() {
  let bar = $('dropanasBar')
  if (bar) return bar
  ensureDropanasDrawer()
  bar = document.createElement('div')
  bar.id = 'dropanasBar'
  bar.className = 'followup-bar dropanas-bar'
  bar.innerHTML = `<span class="followup-info">Pedido en DroPanas</span>
    <button class="btn btn-primary" id="dropanasOpenBtn" type="button">📦 Enviar a DroPanas</button>`
  $('chatTools').insertBefore(bar, $('memoryCard'))
  $('dropanasOpenBtn').addEventListener('click', openDropanasDrawer)
  return bar
}

function renderDropanasBar(conversation) {
  ensureDropanasBar()
  dropanasBarName = conversation.card?.nombre || conversation.name || ''
  if (dropanasBarPhone !== conversation.phone) {
    dropanasBarPhone = conversation.phone
    closeDropanasDrawer()
    $('dropanasPanel').innerHTML = ''
  }
}

async function loadChatOrder() {
  const phone = state.selectedPhone
  const panel = $('dropanasPanel')
  if (!phone) return
  panel.innerHTML = '<small>Cargando el pedido…</small>'
  try {
    renderChatOrder(phone, await api(`/dropanas-orders/${encodeURIComponent(phone)}`))
  } catch (err) {
    panel.innerHTML = `<small class="is-missing">${esc(err.message)}</small>`
  }
}

function renderChatOrder(phone, data) {
  const panel = $('dropanasPanel')
  const draft = data.draft
  const config = data.config || {}
  const created = draft.current?.id
  const hasGuide = (draft.issues || []).some((issue) => issue.startsWith('Esta venta ya tiene guía'))
  const issues = (draft.issues || []).filter((issue) => !created || !issue.startsWith('Ya fue subido'))
  const warnings = draft.warnings || []
  const itemDetail = (draft.items || []).map((item) => `${item.quantity || '?'} × ${item.mapping?.label || item.productName || 'Producto pendiente'}${item.total ? ` · ${Number(item.total).toLocaleString('es-VE')} Bs` : ''}`).join(' + ')
  let body = created
    ? `<span class="badge">Subido #${esc(draft.current.id)}</span> <small>Ya está en DroPanas (${esc(draft.current.status || 'pendiente de aprobación')}). Aprobarlo se hace allá.</small>`
    : ''
  if (!created && !config.uploadEnabled) body += '<small class="is-missing">La subida de pedidos está desactivada en la pestaña "Subir pedidos".</small>'
  if (itemDetail && created) body += `<div class="dp-auto-event-meta">${esc(itemDetail)}</div>`
  if (issues.length && !created) body += `<small class="is-missing">${issues.map(esc).join(' ')}</small>`
  if (warnings.length) body += `<small class="is-warning">${warnings.map(esc).join(' ')}</small>`
  if (!created && !hasGuide) {
    const actions = `<button class="btn do-chat-save" type="button">Guardar cambios</button>
      <button class="btn btn-primary do-chat-send" type="button"${config.uploadEnabled ? '' : ' disabled'}>Enviar a DroPanas</button>`
    body += orderEditForm(draft, { mappings: config.mappings || [], explicitOffice: true, visible: true, actions })
  }
  panel.innerHTML = body
  const form = panel.querySelector('.dp-order-edit')
  if (!form) return
  fillOfficeSelect(form)
  const msg = form.querySelector('.do-edit-msg')
  const save = async () => {
    const edit = collectOrderEdit(form)
    if (!edit.officeId && !draft.official?.office) throw new Error('Elige la oficina Tealca de la lista.')
    const result = await api(`/dropanas-orders/${encodeURIComponent(phone)}/edit`, { method: 'POST', body: JSON.stringify(edit) })
    return result.draft
  }
  form.querySelector('.do-chat-save').addEventListener('click', async (event) => {
    event.target.disabled = true
    msg.textContent = 'Guardando…'
    try {
      renderChatOrder(phone, { config, draft: await save() })
    } catch (err) {
      msg.textContent = err.message
    } finally {
      event.target.disabled = false
    }
  })
  form.querySelector('.do-chat-send').addEventListener('click', async (event) => {
    const button = event.target
    button.disabled = true
    msg.textContent = 'Revisando…'
    try {
      const saved = await save()
      if ((saved.issues || []).length) {
        renderChatOrder(phone, { config, draft: saved })
        return
      }
      const careful = (saved.warnings || []).length
      const question = careful
        ? 'Este pedido tiene avisos (en naranja). Antes de seguir, revisa en DroPanas que no se haya creado ya. ¿Enviarlo de todas formas?'
        : 'Se creará este pedido real en DroPanas y quedará pendiente de tu aprobación. ¿Enviarlo?'
      if (!confirm(question)) { msg.textContent = ''; return }
      msg.textContent = 'Enviando a DroPanas…'
      const result = await api(`/dropanas-orders/${encodeURIComponent(phone)}/create`, { method: 'POST', body: '{}' })
      alert(result.warning
        ? `Pedido #${result.order.id} creado en DroPanas, pero revísalo: ${result.warning}`
        : `Pedido #${result.order.id} creado pendiente de aprobación.`)
      await loadChatOrder()
    } catch (err) {
      msg.textContent = err.message
    } finally {
      button.disabled = false
    }
  })
}

async function loadDropanasOrderQueue() {
  try {
    renderOrderQueue(await api('/dropanas-orders'))
  } catch (err) {
    $('do_queue').innerHTML = emptyState('!', 'No se pudo validar la cola', err.message)
  }
}

function collectOrderMappings() {
  return [...document.querySelectorAll('.dp-order-mapping')].map((row, index) => ({
    id: row.dataset.id || `producto-${index + 1}`,
    label: row.querySelector('.do-map-label').value.trim(),
    aliases: row.querySelector('.do-map-aliases').value.split(',').map((item) => item.trim()).filter(Boolean),
    productId: Number(row.querySelector('.do-map-product').value),
    warehouseId: Number(row.querySelector('.do-map-warehouse').value),
    prices: parseMappingPrices(row.querySelector('.do-map-prices').value),
    enabled: row.querySelector('.do-map-enabled').checked,
  }))
}

function automationDate(value) {
  if (!value) return 'Todavía no llegó ningún evento real'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? 'Fecha no disponible' : date.toLocaleString('es-VE', {
    day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
  })
}

function pendingAutomationRow(row) {
  const exact = row.matchType === 'exacto' && row.phone
  const badge = exact
    ? '<span class="badge">Cliente identificado</span>'
    : '<span class="badge badge-warning">Requiere revisión</span>'
  const detected = row._detectedAt ? automationDate(row._detectedAt) : 'Evento recibido'
  return `<div class="dp-auto-pending-row">
    <div class="dp-auto-event-icon">${row.guia ? '🏷️' : '📦'}</div>
    <div class="dp-auto-event-body">
      <div class="dp-auto-event-title">
        <strong>${esc(row.cliente || 'Pedido sin nombre')}</strong>
        ${badge}
      </div>
      <div class="dp-auto-event-meta">
        Guía ${esc(row.guia || 'pendiente')} · ${esc(String(row.carrier || 'transportadora').toUpperCase())}
        ${row.producto ? ` · ${esc(row.producto)}` : ''}
      </div>
      ${row.reviewReason ? `<small class="is-warn">${esc(row.reviewReason)}</small>` : ''}
      <small>${esc(detected)}</small>
    </div>
    <button class="btn da-review-one" type="button">Revisar</button>
  </div>`
}

function dropanasOrderMatchesFilter(convo) {
  if (dropanasOrderFilter === 'all') return true
  if (dropanasOrderFilter === 'active') return convo.stage !== 'entregado'
  if (dropanasOrderFilter === 'pending') return ['vendido', 'vendido_fecha_futura', 'esperando_guia'].includes(convo.stage)
  return convo.stage === dropanasOrderFilter
}

function dropanasOrderMatchesSearch(convo, query) {
  if (!query) return true
  const card = convo.card || {}
  return [convo.name, convo.phone, card.nombre, card.producto, card.guia, card.agencia, convo.lastMessage]
    .filter(Boolean)
    .some((value) => String(value).toLocaleLowerCase('es').includes(query))
}

function dropanasOrderRow(convo) {
  const card = convo.card || {}
  const guide = card.guia ? `Guía ${esc(card.guia)}` : 'Sin guía registrada'
  const product = card.producto || 'Producto sin registrar'
  const location = card.agencia || card.ciudad || ''
  return `<button class="dp-auto-order-row" type="button" data-phone="${esc(convo.phone)}">
    <span class="avatar">${esc(initials(convo))}</span>
    <span class="dp-auto-order-main">
      <span class="dp-auto-order-name">${esc(displayName(convo))}</span>
      <span class="dp-auto-order-detail">${esc(product)}${location ? ` · ${esc(location)}` : ''}</span>
      <span class="dp-auto-order-phone">+${esc(convo.phone)}</span>
    </span>
    <span class="dp-auto-order-shipping">
      ${stageBadge(convo)}
      <small class="${card.guia ? '' : 'is-missing'}">${guide}</small>
    </span>
    <span class="dp-auto-order-activity">
      <small>Última actividad</small>
      <strong>${esc(timeInStage(convo.lastMessageAt) || 'sin fecha')}</strong>
    </span>
    <span class="dp-auto-order-open" aria-hidden="true">›</span>
  </button>`
}

function renderDropanasOrders() {
  const counts = {
    all: dropanasOrders.length,
    active: dropanasOrders.filter((c) => c.stage !== 'entregado').length,
    pending: dropanasOrders.filter((c) => ['vendido', 'vendido_fecha_futura', 'esperando_guia'].includes(c.stage)).length,
    en_camino: dropanasOrders.filter((c) => c.stage === 'en_camino').length,
    esperando_retiro: dropanasOrders.filter((c) => c.stage === 'esperando_retiro').length,
    tienda_maracaibo: dropanasOrders.filter((c) => c.stage === 'tienda_maracaibo').length,
    entregado: dropanasOrders.filter((c) => c.stage === 'entregado').length,
  }
  Object.entries(counts).forEach(([key, value]) => {
    const el = $(`da_count_${key}`)
    if (el) el.textContent = String(value)
  })
  $('da_ordersTotal').textContent = `${counts.active} activo${counts.active === 1 ? '' : 's'}`

  const query = String($('da_ordersSearch')?.value || '').trim().toLocaleLowerCase('es')
  const visible = dropanasOrders
    .filter(dropanasOrderMatchesFilter)
    .filter((convo) => dropanasOrderMatchesSearch(convo, query))
  const list = $('da_ordersList')
  list.innerHTML = visible.length
    ? visible.map(dropanasOrderRow).join('')
    : emptyState('📦', 'No hay pedidos en este filtro', query ? 'Probá con otra búsqueda.' : 'Cuando un pedido llegue a esta etapa aparecerá aquí.')

  list.querySelectorAll('.dp-auto-order-row').forEach((row) => {
    row.addEventListener('click', () => {
      showView('view-convos')
      selectConversation(row.dataset.phone)
    })
  })
}

async function loadDropanasOrders() {
  try {
    dropanasOrders = await api('/conversations?scope=sold')
    renderDropanasOrders()
  } catch (err) {
    $('da_ordersList').innerHTML = emptyState('!', 'No se pudieron cargar los pedidos', err.message)
  }
}

function renderDropanasAutomation(data) {
  dropanasAutomationData = data
  const status = data.status || {}
  const automatic = data.automaticSend || {}
  const guideDownload = data.guideDownload || {}
  const rows = data.guideRows || []
  const tracking = data.trackingItems || []
  const novelties = data.novelties || []
  const totalPending = Math.max(Number(status.pending || 0), rows.length + novelties.length)

  $('da_connection').textContent = status.enabled ? 'Conectado' : 'Configuración incompleta'
  $('da_connection').className = status.enabled ? 'is-good' : 'is-warn'
  $('da_connectionHelp').textContent = status.tokenMode === 'live'
    ? 'Producción · lectura segura'
    : status.tokenMode === 'sandbox' ? 'Sandbox' : 'Revisá las variables de Render'

  $('da_webhook').textContent = status.lastWebhookAt ? 'Evento recibido' : 'Esperando evento'
  $('da_webhook').className = status.lastWebhookAt ? 'is-good' : ''
  $('da_webhookHelp').textContent = automationDate(status.lastWebhookAt)
  $('da_pending').textContent = String(totalPending)
  $('da_pending').className = totalPending ? 'is-warn' : 'is-good'
  $('da_mode').textContent = automatic.enabled ? 'Automático' : 'Modo revisión'
  $('da_mode').className = automatic.enabled ? 'is-good' : ''
  $('da_modeHelp').textContent = automatic.enabled ? 'Envía coincidencias exactas' : 'No envía sin confirmación'
  $('da_flowBadge').textContent = automatic.enabled ? 'AUTOMÁTICO' : 'SEGURO'

  $('da_modeNote').innerHTML = automatic.enabled
    ? `<strong>Envío automático activo</strong><span>Guías reales validadas: ${Number(automatic.validatedGuideCount || 0)}. También avisará “ya llegó” solo con teléfono exacto y pedidos que estén En camino.</span>`
    : automatic.realGuideValidated
      ? `<strong>Validación real completada</strong><span>${Number(automatic.validatedGuideCount || 0)} guía(s) se enviaron correctamente. Falta activar el modo automático en Render.</span>`
      : '<strong>Modo revisión activo</strong><span>La activación automática se hará después de comprobar una guía real.</span>'

  const warnings = [status.lastError, status.lastWarning]
    .filter(Boolean)
    .map((message) => esc(message))
  const alert = $('da_alert')
  alert.hidden = !warnings.length
  alert.innerHTML = warnings.length ? `<strong>Atención</strong><span>${warnings.join('<br>')}</span>` : ''

  const list = $('da_pendingList')
  if (rows.length) {
    list.innerHTML = rows.map(pendingAutomationRow).join('')
  } else if (tracking.length || novelties.length) {
    list.innerHTML = `<div class="empty-state"><div class="icon">📍</div><div class="title">${tracking.length + novelties.length} cambio(s) logístico(s) pendiente(s)</div><div class="desc">Abrí Envíos masivos para revisar el seguimiento.</div></div>`
  } else {
    list.innerHTML = emptyState('✓', 'Todo al día', 'Las próximas guías aparecerán acá automáticamente para que puedas revisarlas.')
  }

  $('da_reviewAll').hidden = !(rows.length || tracking.length || novelties.length)
  $('da_updated').textContent = `Actualizado ${new Date().toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit' })} · Descarga oficial ${guideDownload.enabled ? 'lista' : 'pendiente de configuración'}`
  document.querySelectorAll('.da-review-one').forEach((button) => {
    button.addEventListener('click', openDropanasReview)
  })
}

async function loadDropanasAutomation() {
  const refresh = $('da_refresh')
  if (refresh) refresh.disabled = true
  try {
    await api('/dropanas-api/enrich-guides', { method: 'POST', body: '{}' })
    const [dashboard] = await Promise.all([
      api('/dropanas-api/dashboard'),
      loadDropanasOrders(),
      loadDropanasOrderQueue(),
    ])
    renderDropanasAutomation(dashboard)
  } catch (err) {
    $('da_pendingList').innerHTML = emptyState('!', 'No se pudo consultar DroPanas', err.message)
    $('da_connection').textContent = 'Sin conexión'
    $('da_connection').className = 'is-danger'
  } finally {
    if (refresh) refresh.disabled = false
  }
}

function openDropanasReview() {
  if (dropanasAutomationData) {
    dpRows = dropanasAutomationData.guideRows || []
    dpAllCandidates = dropanasAutomationData.allCandidates || []
    sgItems = dropanasAutomationData.trackingItems || []
  }
  showView('view-broadcast')
  renderDpResults()
  renderSgResults()
  $('dp_msg').textContent = dpRows.length
    ? `${dpRows.length} guía(s) recibida(s) por webhook; revisá antes de enviar`
    : 'No hay guías nuevas pendientes'
  $('sg_msg').textContent = sgItems.length
    ? `${sgItems.length} cambio(s) logístico(s) pendiente(s) de revisión`
    : 'No hay cambios logísticos pendientes'
  $('dp_results')?.scrollIntoView({ behavior: 'smooth', block: 'center' })
}

$('da_refresh')?.addEventListener('click', loadDropanasAutomation)
$('da_reviewAll')?.addEventListener('click', openDropanasReview)
$('do_uploadEnabled')?.addEventListener('change', () => {
  $('do_autoEnabled').disabled = !$('do_uploadEnabled').checked
  if (!$('do_uploadEnabled').checked) $('do_autoEnabled').checked = false
})
$('do_addMapping')?.addEventListener('click', () => {
  $('do_mappings').insertAdjacentHTML('beforeend', mappingRow({ enabled: true, warehouseId: 1, prices: {} }))
})
$('do_mappings')?.addEventListener('click', (event) => {
  const button = event.target.closest('.do-map-remove')
  if (button) button.closest('.dp-order-mapping').remove()
})
$('do_saveConfig')?.addEventListener('click', async () => {
  const button = $('do_saveConfig')
  button.disabled = true
  $('do_configMessage').textContent = 'Guardando…'
  try {
    const body = {
      uploadEnabled: $('do_uploadEnabled').checked,
      autoCreateEnabled: $('do_autoEnabled').checked,
      mappings: collectOrderMappings(),
    }
    const result = await api('/dropanas-orders/config', { method: 'POST', body: JSON.stringify(body) })
    renderOrderConfig(result.config)
    $('do_configMessage').textContent = result.config.autoCreateEnabled
      ? 'Guardado. Solo se subirán automáticamente ventas nuevas desde este momento.'
      : 'Configuración guardada.'
    await loadDropanasOrderQueue()
  } catch (err) {
    $('do_configMessage').textContent = err.message
  } finally {
    button.disabled = false
  }
})
$('da_ordersSearch')?.addEventListener('input', renderDropanasOrders)
$('da_orderFilters')?.addEventListener('click', (event) => {
  const button = event.target.closest('.dp-auto-filter')
  if (!button) return
  dropanasOrderFilter = button.dataset.filter
  document.querySelectorAll('.dp-auto-filter').forEach((item) => item.classList.toggle('is-active', item === button))
  renderDropanasOrders()
})

/* ---------- reloj ---------- */

function tickClock() {
  const el = $('clock')
  if (el) el.textContent = new Date().toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit' })
}
setInterval(tickClock, 1000)
tickClock()

/* ---------- lista de conversaciones ---------- */

function convoInner(convo) {
  const tags = [stageBadge(convo), ...convoTags(convo)].filter(Boolean)
  const pending = Number(convo.pendingReplyCount || 0)
  const pendingBadge = pending > 0
    ? `<span class="pending-badge" title="${pending} mensaje${pending === 1 ? '' : 's'} del cliente sin responder">${pending > 9 ? '9+' : pending}</span>`
    : ''
  return `<span class="avatar">${esc(initials(convo))}</span>
    <div class="convo-item-body">
      <div class="convo-item-top">
        <span class="convo-item-name">${esc(displayName(convo))}</span>
        <span class="convo-item-time">${fmtTime(convo.lastMessageAt)}</span>
      </div>
      <div class="convo-item-last">${esc(convo.lastMessage || 'Sin mensajes')}</div>
      ${tags.length ? `<div class="convo-item-tags">${tags.join('')}</div>` : ''}
    </div>
    ${pendingBadge}`
}

// El listado ya no baja las miles de conversaciones enteras cada 4 segundos
// (eran >2 MB por refresco y ~28.000 nodos redibujados: en el celular dejaba
// todo trabado). Ahora:
//   - arranca con una pagina de LIST_PAGE y va pidiendo mas al llegar abajo;
//   - el refresco periodico pide SOLO lo que cambio desde el ultimo cursor;
//   - el DOM se actualiza fila por fila: solo se reescribe una fila si su
//     contenido cambio, y solo se mueve si cambio de lugar.
const LIST_PAGE = 40
const convoList = {
  byPhone: new Map(),
  order: [],
  nodes: new Map(),
  sigs: new Map(),
  total: 0,
  hasMore: false,
  cursor: null,
  search: '',
  loadingMore: false,
  generation: 0,
}

function convoSig(convo) {
  return [convo.name, convo.stage, convo.paused, convo.pendingReplyCount, convo.lastMessage, convo.lastMessageAt].join('\u0001')
}

function sortConvoOrder() {
  const ts = (c) => Date.parse(c.lastMessageAt || 0) || 0
  convoList.order = [...convoList.byPhone.values()].sort((a, b) => ts(b) - ts(a)).map((c) => c.phone)
}

function renderConvoList() {
  const box = $('convoList')
  const { order, byPhone, nodes, sigs } = convoList
  if (!order.length) {
    nodes.clear()
    sigs.clear()
    box.innerHTML = convoList.search
      ? emptyState('🔎', 'Sin resultados', 'No hay conversaciones que coincidan con esa búsqueda.')
      : emptyState('💬', 'Sin conversaciones todavía', 'En cuanto alguien le escriba al bot, va a aparecer acá.')
    return
  }
  box.querySelector(':scope > .empty-state')?.remove()

  const keep = new Set(order)
  for (const [phone, el] of nodes) {
    if (!keep.has(phone)) { el.remove(); nodes.delete(phone); sigs.delete(phone) }
  }

  let cursorNode = box.firstElementChild
  for (const phone of order) {
    const convo = byPhone.get(phone)
    let el = nodes.get(phone)
    const sig = convoSig(convo)
    if (!el) {
      el = document.createElement('div')
      el.className = 'convo-item'
      el.dataset.phone = phone
      nodes.set(phone, el)
    }
    if (sigs.get(phone) !== sig) {
      el.innerHTML = convoInner(convo)
      sigs.set(phone, sig)
    }
    el.classList.toggle('is-selected', phone === state.selectedPhone)
    if (el !== cursorNode) box.insertBefore(el, cursorNode)
    else cursorNode = cursorNode.nextElementSibling
  }

  let more = $('convoMore')
  if (!more) {
    more = document.createElement('div')
    more.id = 'convoMore'
    more.className = 'convo-more'
    listObserver?.observe(more)
  }
  more.textContent = convoList.hasMore ? 'Cargando más…' : `${convoList.total} conversaciones`
  box.appendChild(more)
}

function mergeConvos(items, { onlyVisibleRange } = {}) {
  const ts = (c) => Date.parse(c.lastMessageAt || 0) || 0
  const lastPhone = convoList.order[convoList.order.length - 1]
  const floor = onlyVisibleRange && convoList.hasMore && lastPhone ? ts(convoList.byPhone.get(lastPhone)) : -Infinity
  for (const item of items) {
    // Un cambio en una conversacion vieja que todavia no se cargo (por
    // ejemplo, se le cambio la etapa) no se mete al final de la lista:
    // aparece sola cuando se llegue a esa parte con "cargar mas".
    if (!convoList.byPhone.has(item.phone) && ts(item) < floor) continue
    convoList.byPhone.set(item.phone, item)
  }
  sortConvoOrder()
}

// Numerito sobre la pestana "Chats" con el total de conversaciones que
// tienen mensajes del cliente sin responder (ver pendingReplyCount en el
// backend). Se actualiza con cada refresco del listado, asi que en cuanto
// se contesta una desaparece sola.
function updateChatsPendingBadge(count) {
  const el = $('chatsPendingBadge')
  if (!el) return
  const n = Number(count || 0)
  el.hidden = n <= 0
  el.textContent = n > 99 ? '99+' : String(n)
}

async function loadConvoFirstPage() {
  const generation = ++convoList.generation
  const search = $('convoSearch').value.trim()
  let data
  try {
    data = await api(`/conversations/feed?limit=${LIST_PAGE}` + (search ? `&search=${encodeURIComponent(search)}` : ''))
  } catch {
    return
  }
  if (generation !== convoList.generation) return
  convoList.search = search
  convoList.byPhone = new Map()
  convoList.total = data.total
  convoList.hasMore = data.hasMore
  convoList.cursor = data.cursor
  mergeConvos(data.items)
  $('convoList').scrollTop = 0
  renderConvoList()
  updateChatsPendingBadge(data.pendingTotal)
}

async function loadMoreConvos() {
  if (!convoList.hasMore || convoList.loadingMore) return
  convoList.loadingMore = true
  const generation = convoList.generation
  try {
    const search = convoList.search
    const data = await api(`/conversations/feed?limit=${LIST_PAGE}&offset=${convoList.byPhone.size}` + (search ? `&search=${encodeURIComponent(search)}` : ''))
    if (generation !== convoList.generation) return
    convoList.total = data.total
    convoList.hasMore = data.hasMore
    mergeConvos(data.items)
    renderConvoList()
    updateChatsPendingBadge(data.pendingTotal)
  } catch {
    /* se reintenta al volver a llegar abajo */
  } finally {
    convoList.loadingMore = false
  }
}

// Mantiene el nombre de antes: lo llaman varias acciones (cambiar etapa,
// pausar el bot, mandar un mensaje) para refrescar el listado.
async function pollConversations() {
  if (!convoList.cursor || $('convoSearch').value.trim() !== convoList.search) return loadConvoFirstPage()
  const generation = convoList.generation
  const search = convoList.search
  let data
  try {
    data = await api(`/conversations/feed?since=${encodeURIComponent(convoList.cursor)}` + (search ? `&search=${encodeURIComponent(search)}` : ''))
  } catch {
    return
  }
  if (generation !== convoList.generation) return
  convoList.cursor = data.cursor
  convoList.total = data.total
  if (data.items.length) {
    mergeConvos(data.items, { onlyVisibleRange: true })
    renderConvoList()
  } else {
    const more = $('convoMore')
    if (more && !convoList.hasMore) more.textContent = `${convoList.total} conversaciones`
  }
  updateChatsPendingBadge(data.pendingTotal)
}

const listObserver = 'IntersectionObserver' in window
  ? new IntersectionObserver((entries) => {
    if (entries.some((e) => e.isIntersecting)) loadMoreConvos()
  }, { root: $('convoList'), rootMargin: '400px 0px' })
  : null
if (!listObserver) {
  $('convoList').addEventListener('scroll', () => {
    const box = $('convoList')
    if (box.scrollHeight - box.scrollTop - box.clientHeight < 400) loadMoreConvos()
  }, { passive: true })
}

// Un solo listener para toda la lista (antes uno por fila, recreado cada 4s).
$('convoList').addEventListener('click', (e) => {
  const item = e.target.closest('.convo-item')
  if (item) selectConversation(item.dataset.phone)
})

let searchTimer = null
$('convoSearch').addEventListener('input', () => {
  clearTimeout(searchTimer)
  searchTimer = setTimeout(loadConvoFirstPage, 250)
})

function selectConversation(phone) {
  state.selectedPhone = phone
  convoList.nodes.forEach((el, p) => el.classList.toggle('is-selected', p === phone))
  document.getElementById('convoLayout')?.classList.add('show-chat')
  document.querySelector('.app-shell')?.classList.add('chat-open')
  loadChat()
}

function closeChatMobile() {
  document.getElementById('convoLayout')?.classList.remove('show-chat')
  document.querySelector('.app-shell')?.classList.remove('chat-open')
  $('chatPanel')?.classList.remove('tools-open')
}

$('chatBack').addEventListener('click', () => {
  closeChatMobile()
  if (history.state?.chat) history.back()
})

// En el celular, el boton "atras" del telefono cierra la charla y vuelve a
// la lista (como en WhatsApp) en vez de salir del panel.
document.getElementById('convoList').addEventListener('click', () => {
  if (window.matchMedia('(max-width: 768px)').matches && !history.state?.chat) {
    history.pushState({ chat: true }, '')
  }
})
window.addEventListener('popstate', () => {
  if (document.querySelector('.app-shell')?.classList.contains('chat-open')) closeChatMobile()
})

/* ---------- ficha del cliente ---------- */

const MEMORY_FIELDS = [
  ['nombre', 'Nombre'],
  ['ciudad', 'Ciudad'],
  ['telefono', 'Teléfono'],
  ['cedula', 'Cédula'],
  ['producto', 'Producto'],
  ['notas', 'Notas'],
]

function renderMemory(convo) {
  const box = $('memoryCard')
  const card = convo.card || {}
  const cargados = MEMORY_FIELDS.filter(([col]) => card[col])

  if (!cargados.length) {
    box.hidden = true
    return
  }
  box.hidden = false
  box.innerHTML = '<span class="memory-title">El bot recuerda</span>' +
    cargados.map(([col, label]) => `
      <span class="memory-chip">
        <b>${esc(label)}:</b> ${esc(card[col])}
      </span>`).join('')
}

/* ---------- historial de mensajes ---------- */

const ROLE_LABEL = { user: 'Cliente', assistant: 'Bot', human: 'Vos' }

// FASE 2/5 (H06/H17/H35): burbuja especial para mensajes de plantilla.
// Muestra el contenido REAL guardado al momento del envio (m.template.
// snapshot: header/body/footer/botones), quien origino el envio, y el
// estado real confirmado por Meta (nunca "entregado"/"leido" inventado: si
// no hay status guardado, no se muestra ninguno). Para plantillas de antes
// de esta funcionalidad (sin m.template), se avisa que no se puede
// reconstruir el contenido exacto en vez de mostrar solo el string crudo
// "[plantilla] nombre" sin ninguna explicacion.
//
// IMPORTANTE: esto es una representacion fiel de los datos que el bot
// guardo al mandar, NO una captura exacta de como se vio en el WhatsApp del
// cliente (Meta puede renderizar tipografia/emoji distinto).
const ORIGEN_LABEL = { manual: 'Enviado a mano desde el panel', bot: 'Enviado automaticamente por el bot', broadcast: 'Enviado en un lote', seguimiento: 'Enviado por seguimiento/recordatorio' }
const ESTADO_LABEL = { sent: 'Aceptado por Meta', delivered: 'Entregado', read: 'Leído', failed: 'Fallo el envio' }

function templateBubble(m) {
  const t = m.template
  if (!t) {
    // Historial viejo: solo queda el string "[plantilla] nombre" sin nada
    // estructurado. No se inventa contenido ni estado.
    return `<span class="bubble-text">${esc(m.content).replace(/\n/g, '<br>')}</span>` +
      `<div class="tpl-unknown-note">No se puede reconstruir el contenido exacto de este envio (es de antes de guardar esta informacion).</div>`
  }
  const s = t.snapshot
  const header = s?.headerImageUrl ? `<div class="bubble-img"><img src="${esc(s.headerImageUrl)}" alt="encabezado"></div>` : ''
  const headerTxt = s?.headerText ? `<div class="tpl-header-text">${esc(s.headerText)}</div>` : ''
  const body = s?.bodyText
    ? `<span class="bubble-text">${esc(s.bodyText).replace(/\n/g, '<br>')}</span>`
    : `<span class="bubble-text">${esc(m.content)}</span><div class="tpl-unknown-note">No se pudo reconstruir el texto exacto de esta plantilla (no se encontro en Meta al momento de mandarla).</div>`
  const footer = s?.footerText ? `<div class="tpl-footer">${esc(s.footerText)}</div>` : ''
  const buttons = Array.isArray(s?.buttons) && s.buttons.length
    ? `<div class="tpl-buttons">${s.buttons.map((b) => `<span class="tpl-btn">${esc(b.text || '')}</span>`).join('')}</div>`
    : ''
  const estado = t.status
    ? `<span class="tpl-status tpl-status-${esc(t.status)}">${esc(ESTADO_LABEL[t.status] || t.status)}</span>`
    : ''
  const motivo = t.status === 'failed' && t.failReason ? `<div class="tpl-fail-reason">Motivo: ${esc(t.failReason)}</div>` : ''
  const origen = t.origin ? `<div class="tpl-origin">${esc(ORIGEN_LABEL[t.origin] || t.origin)}</div>` : ''
  return header + headerTxt + body + footer + buttons + motivo + origen +
    `<div class="tpl-status-row">${estado}</div>` +
    `<span class="bubble-meta">${ROLE_LABEL[m.role] ?? m.role} · ${fmtTime(m.at)}</span>`
}

// Mensaje con botones que mando el bot (confirmar pedido, ultimo aviso,
// descuento por pagar el envio...): se muestran los botones tal cual los vio
// el cliente y el estado real que informo WhatsApp (enviado/entregado/leido).
function buttonsBlock(m) {
  const it = m.interactive
  if (!it || !Array.isArray(it.buttons) || !it.buttons.length) return ''
  const chips = it.buttons.map((b) => `<span class="tpl-btn">${esc(b.title || '')}</span>`).join('')
  const estado = it.status
    ? `<span class="tpl-status tpl-status-${esc(it.status)}">${esc(ESTADO_LABEL[it.status] || it.status)}</span>`
    : ''
  const motivo = it.status === 'failed' && it.failReason ? `<div class="tpl-fail-reason">Motivo: ${esc(it.failReason)}</div>` : ''
  return `<div class="bubble-btns-label">🔘 Mensaje con botones</div>` +
    `<div class="tpl-buttons">${chips}</div>` + motivo +
    (estado ? `<div class="tpl-status-row">${estado}</div>` : '')
}

function bubbleInner(m) {
  if (typeof m.content === 'string' && m.content.startsWith('[plantilla')) return templateBubble(m)
  // Nota de voz: ademas de la transcripcion (bubble-text), si se guardo el
  // audio original se muestra un reproductor arriba del texto. La
  // transcripcion puede salir mal (ruido, acento, audio cortado) y el
  // negocio necesita poder escuchar la nota de voz posta, no solo confiar
  // en el texto.
  const audio = m.attachment?.kind === 'audio' && m.attachment.url
    ? `<audio class="bubble-audio" controls preload="none" src="${esc(m.attachment.url)}"></audio>`
    : ''
  // Imagen: la manda a mano el negocio desde el panel, o la manda el
  // cliente por WhatsApp (ver saveIncomingMedia en flow.js) — en los dos
  // casos se guarda igual, asi que se muestra igual.
  const img = m.attachment?.kind === 'image' && m.attachment.url
    ? `<div class="bubble-img"><img src="${esc(m.attachment.url)}" alt="imagen"></div>`
    : ''
  // Video que mando el cliente (WhatsApp no deja mandar videos a mano desde
  // el panel, solo fotos, asi que este solo sale del lado del cliente).
  const video = m.attachment?.kind === 'video' && m.attachment.url
    ? `<video class="bubble-video" controls preload="none" src="${esc(m.attachment.url)}"></video>`
    : ''
  return audio + img + video +
    `<span class="bubble-text">${esc(m.content).replace(/\n/g, '<br>')}</span>` +
    buttonsBlock(m) +
    (m.buttonReply ? `<span class="bubble-tap">👆 Respondió tocando el botón</span>` : '') +
    (m.audioSent ? '<span class="bubble-voice">🔊 Se envió también como nota de voz</span>' : '') +
    `<span class="bubble-meta">${ROLE_LABEL[m.role] ?? m.role} · ${fmtTime(m.at)}</span>`
}

// Se guarda el telefono de la ultima charla renderizada para distinguir
// "se abrio una charla nueva" (ahi si hay que arrancar viendo lo mas
// reciente) de "el polling volvio a pedir la misma charla que ya estaba
// abierta" (ahi no hay que moverle el scroll a quien esta leyendo mensajes
// viejos para arriba).
let lastRenderedChatPhone = null

function renderMessages(messages, forceScrollBottom) {
  const box = $('chatMessages')
  if (!messages.length) {
    box.innerHTML = emptyState('💬', 'Sin mensajes', 'Esta conversación todavía no tiene historial.')
    renderedMessageSigs = []
    return
  }
  // El polling (cada 4s) vuelve a llamar a esto para la charla abierta, aunque
  // el negocio este revisando mensajes viejos scrolleado para arriba: antes
  // esto lo mandaba de nuevo al final cada vez, sin dejarlo leer tranquilo.
  // Ahora solo se sigue bajando solo si ya estaba pegado abajo del todo, o si
  // forceScrollBottom pide arrancar abajo (recien se abrio esta charla).
  const wasNearBottom = forceScrollBottom || box.scrollHeight - box.scrollTop - box.clientHeight < 80
  // Solo se agregan los mensajes nuevos al final si lo anterior no cambio
  // (lo normal: llego un mensaje). Redibujar todo cada vez reiniciaba los
  // audios que se estaban escuchando y recargaba las imagenes.
  const sigs = messages.map((m) => `${m.role}|${m.at}|${m.content}|${m.template?.status || ''}|${m.attachment?.url || ''}|${m.audioSent ? 'a' : ''}|${m.interactive?.status || ''}`)
  const prev = renderedMessageSigs
  const samePrefix = !forceScrollBottom && prev.length && prev.length <= sigs.length
    && prev.every((sig, i) => sig === sigs[i]) && box.querySelector(':scope > .bubble')
  if (samePrefix) {
    if (sigs.length > prev.length) {
      box.insertAdjacentHTML('beforeend', messages.slice(prev.length)
        .map((m) => `<div class="bubble bubble-${m.role} is-new">${bubbleInner(m)}</div>`).join(''))
    }
  } else {
    box.innerHTML = messages.map((m) => `<div class="bubble bubble-${m.role}">${bubbleInner(m)}</div>`).join('')
  }
  renderedMessageSigs = sigs
  if (wasNearBottom) box.scrollTop = box.scrollHeight
}
let renderedMessageSigs = []

/* ---------- etapa ---------- */

async function setStage(body) {
  try {
    await api('/conversations/' + encodeURIComponent(state.selectedPhone) + '/stage', {
      method: 'POST',
      body: JSON.stringify(body),
    })
  } catch (err) {
    showError(err)
  }
  loadChat()
  pollConversations()
}

function renderStagePicker(convo) {
  const select = $('chatStage')
  if (select.options.length !== state.stages.length) {
    select.innerHTML = state.stages.map((s) => `<option value="${esc(s.id)}">${esc(s.label)}</option>`).join('')
  }
  if (document.activeElement !== select) select.value = convo.stage ?? ''
  select.title = convo.stageReason || 'Etapa del pipeline'
  select.onchange = () => setStage({ stage: select.value })

  const autoBtn = $('chatStageAuto')
  autoBtn.hidden = !convo.stageLocked
  autoBtn.onclick = () => setStage({ auto: true })
}

/* ---------- abrir un chat ---------- */

// Version de la charla abierta que ya esta dibujada (ver panel.js): el
// refresco de cada 4s la manda y, si nada cambio, el servidor contesta
// "unchanged" sin mandar el historial de nuevo ni redibujar nada.
let chatVersion = { phone: null, v: null }

async function loadChat() {
  if (!state.selectedPhone) return
  const phone = state.selectedPhone
  const known = chatVersion.phone === phone && chatVersion.v ? '?v=' + encodeURIComponent(chatVersion.v) : ''
  let data
  try {
    data = await api('/conversations/' + encodeURIComponent(phone) + known)
  } catch {
    return
  }
  if (phone !== state.selectedPhone) return
  if (data.unchanged) return
  const { conversation, messages } = data
  if (conversation.phone !== state.selectedPhone) return
  chatVersion = { phone, v: data.version || null }

  $('chatHeader').hidden = false
  $('chatComposer').hidden = false
  $('chatTitle').textContent = displayName(conversation)
  $('chatAvatar').textContent = initials(conversation)
  $('chatSub').textContent = subtitle(conversation)

  const toggle = $('chatBotToggle')
  toggle.checked = !conversation.paused
  toggle.onchange = async () => {
    try {
      await api('/conversations/' + encodeURIComponent(state.selectedPhone) + '/pause', {
        method: 'POST',
        body: JSON.stringify({ paused: !toggle.checked }),
      })
    } catch (err) {
      showError(err)
    }
    loadChat()
    pollConversations()
  }

  renderStagePicker(conversation)
  renderFollowUp(conversation)
  renderAmount(conversation)
  renderGuia(conversation)
  renderNote(conversation)
  renderDropanasBar(conversation)
  renderMemory(conversation)
  renderWindowStatus(conversation)
  renderOptOut(conversation)
  const isNewChat = lastRenderedChatPhone !== conversation.phone
  lastRenderedChatPhone = conversation.phone
  renderMessages(messages, isNewChat)
}

/* ---------- ventana de 24h de WhatsApp ---------- */
// Pasadas las 24h desde el ULTIMO mensaje del cliente, Meta ya no deja mandar
// texto libre (solo plantillas aprobadas): se avisa ANTES de que se intente
// escribir y rebote, se apaga el composer normal, y se ofrece mandar una
// plantilla puntual a esta conversación en su lugar.
let templatesCache = null
async function ensureTemplatesLoaded() {
  if (templatesCache) return templatesCache
  try {
    const { templates } = await api('/templates')
    templatesCache = templates || []
  } catch {
    templatesCache = []
  }
  $('wcTemplateList').innerHTML = templatesCache.map((t) => `<option value="${esc(t.name)}"></option>`).join('')
  return templatesCache
}

// Opt-out: el cliente pidio no recibir mas mensajes automaticos (o Meta aviso
// que dejo de recibir marketing). Insignia en el encabezado + boton para quitarla.
function renderOptOut(convo) {
  let btn = document.getElementById('chatOptOutBtn')
  if (!btn) {
    btn = document.createElement('button')
    btn.id = 'chatOptOutBtn'
    btn.type = 'button'
    btn.className = 'btn chat-optout'
    $('chatSub').insertAdjacentElement('afterend', btn)
  }
  const on = Boolean(convo.optOut)
  btn.textContent = on ? 'No escribir (activo) · quitar' : 'Marcar: no escribir'
  btn.classList.toggle('is-on', on)
  btn.title = on
    ? 'Este cliente pidió no recibir mensajes automáticos (remarketing, recordatorios, masivos). Tocá para quitarlo.'
    : 'Frena remarketing, recordatorios y masivos para este cliente.'
  btn.onclick = async () => {
    try {
      await api('/conversations/' + encodeURIComponent(state.selectedPhone) + '/opt-out', {
        method: 'POST',
        body: JSON.stringify({ optOut: !on }),
      })
    } catch (err) {
      showError(err)
    }
    loadChat()
  }
}

function renderWindowStatus(convo) {
  const closed = convo.windowOpen === false
  $('windowClosedBar').hidden = !closed
  $('chatInput').disabled = closed
  $('chatSend').disabled = closed
  $('chatImageFile').disabled = closed
  $('chatInput').placeholder = closed
    ? 'Ventana de 24h cerrada: mandá una plantilla arriba'
    : 'Escribir mensaje manual…'
  if (closed) ensureTemplatesLoaded()
}

$('wcSend').addEventListener('click', async () => {
  const templateName = $('wcTemplate').value.trim()
  if (!templateName || !state.selectedPhone) return
  // BUG YA CORREGIDO: antes esto hacia .filter(Boolean), que borraba
  // cualquier parametro que hubiera quedado vacio (ej. si todavia no se
  // sabia el numero de guia y se dejaba ese campo en blanco entre las
  // comas). Eso corria TODOS los parametros siguientes un lugar hacia la
  // izquierda, asi que a partir de ahi cada variable de la plantilla le
  // llegaba al cliente con el dato de la variable siguiente (o de plano le
  // faltaba una al final). Meta, encima, no avisa ese error: si a una
  // plantilla le falta UN solo parametro respecto a los que espera, manda
  // el mensaje igual pero SIN reemplazar NINGUNA variable (el cliente ve
  // literalmente "Hola {{1}}, tu pedido de {{2}}..."). Por eso a unos
  // clientes les llegaba bien (cuando se habian llenado los 4 campos) y a
  // otros mal (cuando se habia dejado alguno en blanco). Ahora un campo
  // vacio entre comas se manda como "-" (mismo respaldo que ya se usa en
  // shipping.js/seguimiento.js) en vez de desaparecer, para que la posicion
  // de cada variable nunca se corra.
  const rawParams = $('wcParams').value.trim()
  const params = rawParams ? rawParams.split(',').map((s) => s.trim() || '-') : []

  $('wcSend').disabled = true
  try {
    await api('/conversations/' + encodeURIComponent(state.selectedPhone) + '/send-template', {
      method: 'POST',
      body: JSON.stringify({ templateName, params }),
    })
    $('wcTemplate').value = ''
    $('wcParams').value = ''
    await loadChat()
  } catch (err) {
    alert('No se pudo mandar la plantilla: ' + err.message)
  } finally {
    $('wcSend').disabled = false
  }
})

// FASE 2 (H06/H17): previsualizar y "probar en mi numero", reusando el
// MISMO endpoint de armado (POST /templates/:name/preview) que despues usa
// el envio real -- nunca puede mostrar algo distinto de lo que se termina
// mandando con "Enviar plantilla" de arriba.
function renderTplPreview(snapshot) {
  const box = $('wcPreviewBox')
  if (!snapshot) {
    box.hidden = false
    box.innerHTML = '<div class="tpl-unknown-note">No se pudo encontrar esa plantilla aprobada en Meta para previsualizarla.</div>'
    return
  }
  const header = snapshot.headerImageUrl ? `<div class="bubble-img"><img src="${esc(snapshot.headerImageUrl)}" alt="encabezado"></div>` : ''
  const headerTxt = snapshot.headerText ? `<div class="tpl-header-text">${esc(snapshot.headerText)}</div>` : ''
  const body = snapshot.bodyText ? `<span class="bubble-text">${esc(snapshot.bodyText).replace(/\n/g, '<br>')}</span>` : ''
  const footer = snapshot.footerText ? `<div class="tpl-footer">${esc(snapshot.footerText)}</div>` : ''
  const buttons = Array.isArray(snapshot.buttons) && snapshot.buttons.length
    ? `<div class="tpl-buttons">${snapshot.buttons.map((b) => `<span class="tpl-btn">${esc(b.text || '')}</span>`).join('')}</div>`
    : ''
  box.hidden = false
  box.innerHTML = `<div class="bubble bubble-human">${header}${headerTxt}${body}${footer}${buttons}</div>` +
    '<div class="tpl-unknown-note">Vista previa fiel al contenido: no es una captura exacta del WhatsApp del cliente.</div>'
}

$('wcPreview').addEventListener('click', async () => {
  const templateName = $('wcTemplate').value.trim()
  if (!templateName) return
  const rawParams = $('wcParams').value.trim()
  const params = rawParams ? rawParams.split(',').map((s) => s.trim() || '-') : []
  $('wcPreview').disabled = true
  try {
    const { snapshot } = await api('/templates/' + encodeURIComponent(templateName) + '/preview', {
      method: 'POST',
      body: JSON.stringify({ values: params }),
    })
    renderTplPreview(snapshot)
  } catch (err) {
    renderTplPreview(null)
  } finally {
    $('wcPreview').disabled = false
  }
})

$('wcTestSend').addEventListener('click', async () => {
  const templateName = $('wcTemplate').value.trim()
  const phone = $('wcTestPhone').value.trim()
  if (!templateName || !phone) { alert('Falta el nombre de la plantilla o tu número para la prueba.'); return }
  const rawParams = $('wcParams').value.trim()
  const params = rawParams ? rawParams.split(',').map((s) => s.trim() || '-') : []
  $('wcTestSend').disabled = true
  try {
    const { snapshot } = await api('/templates/' + encodeURIComponent(templateName) + '/test-send', {
      method: 'POST',
      body: JSON.stringify({ phone, values: params }),
    })
    renderTplPreview(snapshot)
    alert('Prueba mandada a ' + phone + '. Este envío NO queda guardado en ninguna conversación real.')
  } catch (err) {
    alert('No se pudo mandar la prueba: ' + err.message)
  } finally {
    $('wcTestSend').disabled = false
  }
})

/* ---------- guía enviada (seguimiento) ---------- */

async function markFollowUpSent(phone) {
  try {
    await api('/conversations/' + encodeURIComponent(phone) + '/follow-up', { method: 'POST' })
  } catch (err) {
    showError(err)
    return
  }
  if (phone === state.selectedPhone) loadChat()
  if (state.activeView === 'view-metrics') pollMetrics()
}

function followUpLabel(ts) {
  return ts ? `Última guía enviada: ${timeInStage(ts)}` : 'Última guía enviada: nunca'
}

function renderFollowUp(convo) {
  const bar = $('followupBar')
  bar.hidden = false
  $('followupInfo').textContent = followUpLabel(convo.lastFollowUpAt)
  $('followupBtn').onclick = () => markFollowUpSent(convo.phone)
}

/* ---------- monto vendido (ingresos) ---------- */

function renderAmount(convo) {
  $('amountBar').hidden = false
  // El polling cada 4s vuelve a llamar a esto: si el campo esta enfocado
  // (la persona esta escribiendo un monto todavia sin guardar), no le
  // pisamos lo que esta tipeando.
  if (document.activeElement !== $('amountInput')) {
    $('amountInput').value = convo.card?.monto ?? ''
  }
  $('amountSaveBtn').onclick = () => saveAmount(convo.phone)
}

async function saveAmount(phone) {
  const monto = $('amountInput').value
  $('amountInput').blur()
  try {
    await api('/conversations/' + encodeURIComponent(phone) + '/amount', {
      method: 'POST',
      body: JSON.stringify({ monto }),
    })
  } catch (err) {
    showError(err)
    return
  }
  if (state.activeView === 'view-metrics') pollMetrics()
}

/* ---------- guia de envio (aviso automatico al cliente) ---------- */

function renderGuia(convo) {
  $('guiaBar').hidden = false
  // Mismo cuidado que con el monto: no pisar lo que la persona esta
  // escribiendo si el polling llega mientras el campo esta enfocado.
  if (document.activeElement !== $('guiaInput')) {
    $('guiaInput').value = convo.card?.guia || ''
  }
  if (document.activeElement !== $('guiaAgenciaInput')) {
    $('guiaAgenciaInput').value = convo.card?.agencia || ''
  }
  // Es un link a la MISMA foto ya guardada (no una copia aparte), asi que
  // verla aca no gasta espacio de mas: es la misma imagen que se le mando o
  // se le va a mandar al cliente.
  $('guiaImageName').innerHTML = convo.card?.guiaImageUrl
    ? `✅ <a href="${esc(convo.card.guiaImageUrl)}" target="_blank" rel="noopener">ver foto</a>`
    : ''
  $('guiaImageFile').value = ''
  $('guiaStatus').textContent = convo.shippingNotifiedAt
    ? `Avisado ${timeInStage(convo.shippingNotifiedAt)}`
    : ''
  $('guiaSaveBtn').onclick = () => saveGuia(convo.phone)
}

$('guiaImageFile').addEventListener('change', () => {
  const file = $('guiaImageFile').files[0]
  $('guiaImageName').textContent = file ? file.name : ''
})

// FASE 3 (H08, solucion intermedia): si el servidor responde 409 es porque
// esta conversacion ya tiene un pedido distinto avisado con exito y esta
// guia nueva parece ser de OTRA compra (ver src/orderGuard.js). Se le
// muestra al operador el aviso con los datos del pedido anterior y, si
// confirma que de verdad es un pedido nuevo, se reintenta una sola vez
// mandando confirmNewOrder=true.
async function saveGuia(phone, confirmNewOrder) {
  const guia = $('guiaInput').value.trim()
  const agencia = $('guiaAgenciaInput').value.trim()
  const file = $('guiaImageFile').files[0]
  $('guiaInput').blur()
  $('guiaAgenciaInput').blur()
  $('guiaSaveBtn').disabled = true

  const form = new FormData()
  form.append('guia', guia)
  form.append('agencia', agencia)
  if (file) form.append('imagen', file)
  if (confirmNewOrder) form.append('confirmNewOrder', 'true')

  let result
  try {
    const res = await fetch('/panel/api/conversations/' + encodeURIComponent(phone) + '/guia', {
      method: 'POST',
      body: form,
    })
    if (res.status === 401) { window.location.href = '/panel/login'; return }
    if (res.status === 409) {
      const conflicto = await res.json().catch(() => ({}))
      $('guiaSaveBtn').disabled = false
      const anterior = conflicto.pedidoAnterior || {}
      const detalle = `Guía anterior: ${anterior.guia || '?'}${anterior.producto ? ' — ' + anterior.producto : ''}${anterior.monto != null ? ' — ' + anterior.monto + 'Bs' : ''}.`
      const confirmar = window.confirm(
        (conflicto.message || 'Esta conversación ya tiene otro pedido con guía distinta ya avisado.') +
        '\n' + detalle +
        '\n\n¿Confirmás que ES un pedido nuevo y querés guardar esta guía igual?'
      )
      if (confirmar) return saveGuia(phone, true)
      return
    }
    if (!res.ok) {
      const body = await res.json().catch(() => ({}))
      throw new Error(body.error || res.statusText)
    }
    result = await res.json()
  } catch (err) {
    showError(err)
    $('guiaSaveBtn').disabled = false
    return
  }
  $('guiaSaveBtn').disabled = false
  $('guiaImageFile').value = ''
  const notice = result?.notice
  if (notice?.sent) {
    let msg = notice.viaTemplate ? 'Avisado con plantilla ✅' : 'Avisado ✅'
    if (notice.imageSent) msg += ' (con foto)'
    if (notice.imageSkipped) msg += ' — ⚠️ falta cargar la foto de la guía: la plantilla la exige y Meta puede rechazar el envío sin ella'
    $('guiaStatus').textContent = msg
  } else if (notice?.reason === 'sin_plantilla') {
    $('guiaStatus').textContent = 'No se pudo avisar: falta elegir la plantilla en Configuración → Plantillas'
  } else if (notice?.reason === 'error') {
    $('guiaStatus').textContent = 'No se pudo avisar: ' + (notice.error || 'error desconocido')
  } else if (notice?.reason === 'ya_avisado') {
    $('guiaStatus').textContent = 'Ya se le había avisado antes'
  }
  if (phone === state.selectedPhone) loadChat()
}

/* ---------- nota interna del cliente ---------- */

function renderNote(convo) {
  $('noteBar').hidden = false
  // Mismo cuidado que con el monto: no pisar lo que la persona esta
  // escribiendo si el polling llega mientras el campo esta enfocado.
  if (document.activeElement !== $('noteInput')) {
    $('noteInput').value = convo.note || ''
  }
  $('noteSaveBtn').onclick = () => saveNote(convo.phone)
}

async function saveNote(phone) {
  const note = $('noteInput').value
  $('noteInput').blur()
  try {
    await api('/conversations/' + encodeURIComponent(phone) + '/note', {
      method: 'POST',
      body: JSON.stringify({ note }),
    })
  } catch (err) {
    showError(err)
  }
}

async function sendManual() {
  const input = $('chatInput')
  const text = input.value.trim()
  if (!text || !state.selectedPhone) return

  $('chatSend').disabled = true
  try {
    await api('/conversations/' + encodeURIComponent(state.selectedPhone) + '/send', {
      method: 'POST',
      body: JSON.stringify({ text }),
    })
    input.value = ''
    await loadChat()
    await pollConversations()
  } catch (err) {
    alert('No se pudo enviar: ' + err.message)
  } finally {
    $('chatSend').disabled = false
  }
}

$('chatSend').addEventListener('click', sendManual)
$('chatInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') sendManual() })

// Enviar una imagen a mano desde el chat (boton 📎 del composer). El texto
// que haya en chatInput en ese momento se manda como caption de la imagen.
$('chatImageFile').addEventListener('change', async (e) => {
  const file = e.target.files && e.target.files[0]
  e.target.value = ''
  if (!file || !state.selectedPhone) return

  const input = $('chatInput')
  const caption = input.value.trim()
  const formData = new FormData()
  formData.append('file', file)
  if (caption) formData.append('caption', caption)

  $('chatSend').disabled = true
  try {
    const res = await fetch('/panel/api/conversations/' + encodeURIComponent(state.selectedPhone) + '/send-image', {
      method: 'POST',
      body: formData,
    })
    if (!res.ok) {
      const body = await res.json().catch(() => ({}))
      throw new Error(body.error || res.statusText)
    }
    input.value = ''
    await loadChat()
    await pollConversations()
  } catch (err) {
    alert('No se pudo enviar la imagen: ' + err.message)
  } finally {
    $('chatSend').disabled = false
  }
})

/* ---------- pipeline (kanban) ---------- */

function pipelineCard(convo) {
  const tags = convoTags(convo)
  const pin = convo.stageLocked ? '<span class="kcard-pin" title="Etapa fijada a mano: la IA no la mueve">📌</span>' : ''
  return `<article class="kcard" draggable="true" data-phone="${esc(convo.phone)}" title="${esc(convo.stageReason || '')}">
    <div class="kcard-top">
      <span class="avatar avatar-sm">${esc(initials(convo))}</span>
      <div class="kcard-ident">
        <div class="kcard-name">${esc(displayName(convo))}</div>
        <div class="kcard-time">${esc(timeInStage(convo.lastMessageAt ?? convo.createdAt))}</div>
      </div>
      ${pin}
    </div>
    <div class="kcard-last">${esc(convo.lastMessage || 'Sin mensajes')}</div>
    ${tags.length ? `<div class="kcard-tags">${tags.join('')}</div>` : ''}
  </article>`
}

const PIPELINE_WINDOWS = {
  '24h': (ms) => ms <= 24 * 60 * 60 * 1000,
  '3d': (ms) => ms <= 3 * 24 * 60 * 60 * 1000,
  '7d': (ms) => ms <= 7 * 24 * 60 * 60 * 1000,
  stale: (ms) => ms > 7 * 24 * 60 * 60 * 1000,
}

function filtrarPorTiempo(list, ventana) {
  if (ventana === 'custom') {
    return filtrarPorRango(list, state.pipelineFrom, state.pipelineTo)
  }
  if (ventana === 'hoy') {
    const hoy = new Date().toDateString()
    return list.filter((c) => {
      const t = c.lastMessageAt ?? c.createdAt
      return t && new Date(t).toDateString() === hoy
    })
  }
  const filtro = PIPELINE_WINDOWS[ventana]
  if (!filtro) return list
  const ahora = Date.now()
  return list.filter((c) => filtro(ahora - new Date(c.lastMessageAt ?? c.createdAt ?? ahora).getTime()))
}

// Rango manual (Desde/Hasta), inclusive en ambas puntas. Si falta uno de los
// dos, el rango queda abierto de ese lado (ej. solo "Desde" = desde esa fecha
// hasta hoy).
function filtrarPorRango(list, from, to) {
  if (!from && !to) return list
  const fromTs = from ? new Date(from + 'T00:00:00').getTime() : -Infinity
  const toTs = to ? new Date(to + 'T23:59:59').getTime() : Infinity
  return list.filter((c) => {
    const t = c.lastMessageAt ?? c.createdAt
    if (!t) return false
    const ts = new Date(t).getTime()
    return ts >= fromTs && ts <= toTs
  })
}

function clearPipelineChips() {
  $('pipelineFilters').querySelectorAll('.filter-chip').forEach((c) => c.classList.remove('is-on'))
}

$('pipelineFilters').addEventListener('click', (e) => {
  const chip = e.target.closest('.filter-chip')
  if (!chip) return
  state.pipelineWindow = chip.dataset.window
  state.pipelineFrom = ''
  state.pipelineTo = ''
  $('pipelineFrom').value = ''
  $('pipelineTo').value = ''
  $('pipelineClearRange').hidden = true
  clearPipelineChips()
  chip.classList.add('is-on')
  pollPipeline()
})

$('pipelineApplyRange').addEventListener('click', () => {
  const from = $('pipelineFrom').value
  const to = $('pipelineTo').value
  if (!from && !to) return
  state.pipelineWindow = 'custom'
  state.pipelineFrom = from
  state.pipelineTo = to
  clearPipelineChips()
  $('pipelineClearRange').hidden = false
  pollPipeline()
})

$('pipelineClearRange').addEventListener('click', () => {
  state.pipelineWindow = ''
  state.pipelineFrom = ''
  state.pipelineTo = ''
  $('pipelineFrom').value = ''
  $('pipelineTo').value = ''
  $('pipelineClearRange').hidden = true
  clearPipelineChips()
  $('pipelineFilters').querySelector('.filter-chip[data-window=""]').classList.add('is-on')
  pollPipeline()
})

const PIPELINE_PAGE = 25
const pipelineShown = new Map()
let lastBoardJson = ''

function pipelineColumn(col) {
  const shown = col.items.length
  const rest = col.count - shown
  return `<section class="kcol" data-stage="${esc(col.id)}">
      <header class="kcol-head">
        <span class="badge" data-stage="${esc(col.id)}">${esc(col.label)}</span>
        <span class="kcol-count">${col.count}</span>
      </header>
      <div class="kcol-body">
        ${shown ? col.items.map(pipelineCard).join('') : '<p class="kcol-empty">Vacía</p>'}
        ${rest > 0 ? `<button class="btn kcol-more" type="button" data-stage="${esc(col.id)}">Ver ${Math.min(rest, PIPELINE_PAGE)} más (${rest} restantes)</button>` : ''}
      </div>
    </section>`
}

function renderBoard(data) {
  const json = JSON.stringify(data)
  if (json === lastBoardJson) return
  lastBoardJson = json
  const board = $('board')
  const scrollLeft = board.scrollLeft
  const bodyScroll = new Map([...board.querySelectorAll('.kcol')].map((c) => [c.dataset.stage, c.querySelector('.kcol-body')?.scrollTop || 0]))
  board.innerHTML = data.stages.map(pipelineColumn).join('')
  board.scrollLeft = scrollLeft
  board.querySelectorAll('.kcol').forEach((c) => {
    const body = c.querySelector('.kcol-body')
    if (body) body.scrollTop = bodyScroll.get(c.dataset.stage) || 0
  })
  renderPipelineStageNav(data)
  bindBoardEvents()
}

// En el celular las columnas se recorren de a una (deslizando): esta tira de
// etapas arriba muestra cuantas hay en cada una y salta directo a esa columna.
function renderPipelineStageNav(data) {
  const nav = $('pipelineStageNav')
  if (!nav) return
  nav.innerHTML = data.stages.map((c) => `<button type="button" class="stage-jump" data-stage="${esc(c.id)}">${esc(c.label)} <b>${c.count}</b></button>`).join('')
}
$('pipelineStageNav')?.addEventListener('click', (e) => {
  const btn = e.target.closest('.stage-jump')
  if (!btn) return
  const col = $('board').querySelector(`.kcol[data-stage="${CSS.escape(btn.dataset.stage)}"]`)
  col?.scrollIntoView({ behavior: 'smooth', inline: 'start', block: 'nearest' })
})

function pipelineQuery() {
  const params = new URLSearchParams()
  if (state.pipelineWindow) params.set('window', state.pipelineWindow)
  if (state.pipelineWindow === 'custom') {
    if (state.pipelineFrom) params.set('from', state.pipelineFrom)
    if (state.pipelineTo) params.set('to', state.pipelineTo)
  }
  params.set('tz', String(new Date().getTimezoneOffset()))
  return params
}

$('board').addEventListener('click', async (e) => {
  const btn = e.target.closest('.kcol-more')
  if (!btn) return
  const stage = btn.dataset.stage
  const already = btn.closest('.kcol').querySelectorAll('.kcard').length
  btn.disabled = true
  btn.textContent = 'Cargando…'
  pipelineShown.set(stage, already + PIPELINE_PAGE)
  lastBoardJson = ''
  await pollPipeline()
})

async function dropOnStage(phone, stage) {
  try {
    await api('/conversations/' + encodeURIComponent(phone) + '/stage', {
      method: 'POST',
      body: JSON.stringify({ stage }),
    })
  } catch (err) {
    showError(err)
  }
  pollPipeline()
}

function bindBoardEvents() {
  let draggingPhone = null

  $('board').querySelectorAll('.kcard').forEach((card) => {
    card.addEventListener('dragstart', (e) => {
      draggingPhone = card.dataset.phone
      e.dataTransfer.effectAllowed = 'move'
      e.dataTransfer.setData('text/plain', card.dataset.phone)
      card.classList.add('is-dragging')
    })
    card.addEventListener('dragend', () => card.classList.remove('is-dragging'))
    card.addEventListener('click', () => {
      showView('view-convos')
      selectConversation(card.dataset.phone)
    })
  })

  $('board').querySelectorAll('.kcol').forEach((col) => {
    col.addEventListener('dragover', (e) => {
      e.preventDefault()
      e.dataTransfer.dropEffect = 'move'
      col.classList.add('is-over')
    })
    col.addEventListener('dragleave', () => col.classList.remove('is-over'))
    col.addEventListener('drop', (e) => {
      e.preventDefault()
      col.classList.remove('is-over')
      const phone = e.dataTransfer.getData('text/plain') || draggingPhone
      draggingPhone = null
      if (phone) dropOnStage(phone, col.dataset.stage)
    })
  })
}

let lastPipelineFilter = ''
async function pollPipeline() {
  const params = pipelineQuery()
  const filterKey = params.toString()
  if (filterKey !== lastPipelineFilter) { pipelineShown.clear(); lastPipelineFilter = filterKey }
  const perStage = Math.max(PIPELINE_PAGE, ...pipelineShown.values())
  params.set('perStage', String(Math.min(200, perStage)))
  let data
  try {
    data = await api('/pipeline?' + params.toString())
  } catch {
    return
  }
  // Las columnas que no se expandieron se recortan a su pagina normal.
  for (const col of data.stages) col.items = col.items.slice(0, pipelineShown.get(col.id) || PIPELINE_PAGE)
  renderBoard(data)
}

/* ---------- métricas ---------- */

function fmtPercent(value) {
  return value == null ? '—' : `${value.toFixed(1)}%`
}

function fmtMoney(value) {
  return (value || 0).toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

function metricsTiles(m) {
  const tiles = [
    ['Conversaciones', m.total],
    ['Mensajes hoy', m.messagesToday],
    ['Conversión (nuevo→vendido)', fmtPercent(m.conversionRate)],
    ['Necesitan seguimiento', m.staleAttention.length],
    ['Ingresos (vendido)', fmtMoney(m.revenue)],
  ]
  return tiles.map(([label, value]) => `
    <div class="metric-tile">
      <div class="metric-tile-value">${esc(value)}</div>
      <div class="metric-tile-label">${esc(label)}</div>
    </div>`).join('')
}

function metricsFunnel(byStage) {
  const max = Math.max(1, ...state.stages.map((s) => byStage[s.id] || 0))
  return state.stages.map((s) => {
    const count = byStage[s.id] || 0
    const pct = Math.round((count / max) * 100)
    return `<div class="funnel-row">
      <span class="funnel-label">${esc(s.label)}</span>
      <span class="funnel-track"><span class="funnel-fill" style="width:${pct}%"></span></span>
      <span class="funnel-count">${esc(count)}</span>
    </div>`
  }).join('')
}

function staleRow(c) {
  const doneTag = c.lastFollowUpAt
    ? `<span class="stale-followup-done">Guía: ${esc(timeInStage(c.lastFollowUpAt))}</span>`
    : ''
  return `<div class="stale-row" data-phone="${esc(c.phone)}">
    <div class="stale-who">
      <div class="stale-name">${esc(c.name || `+${c.phone}`)}</div>
      <div class="stale-phone">+${esc(c.phone)}</div>
    </div>
    <span class="badge" data-stage="${esc(c.stage)}">${esc(stageLabel(c.stage))}</span>
    <span class="stale-since">${c.hoursSinceLastMessage != null ? esc(timeInStage(c.lastMessageAt)) : 'sin mensajes'}</span>
    <div class="stale-actions">
      ${doneTag}
      <button class="btn stale-open" type="button">Abrir</button>
      <button class="btn stale-followup" type="button">Marcar guía enviada</button>
    </div>
  </div>`
}

function locationRow(loc) {
  return `<div class="location-row">
    <span class="location-name">${esc(loc.ciudad)}</span>
    <span class="location-count">${esc(loc.count)} pedido${loc.count === 1 ? '' : 's'}</span>
  </div>`
}

function productRow(p) {
  return `<div class="location-row">
    <span class="location-name">${esc(p.producto)}</span>
    <span class="location-count">${esc(p.count)} vendido${p.count === 1 ? '' : 's'}${p.revenue ? ' · ' + fmtMoney(p.revenue) : ''}</span>
  </div>`
}

function adCodeRow(a) {
  const tasa = a.conversionRate != null ? ` · ${fmtPercent(a.conversionRate)} conversión` : ''
  return `<div class="location-row">
    <span class="location-name">${esc(a.codigo)}</span>
    <span class="location-count">${esc(a.sales)} venta${a.sales === 1 ? '' : 's'} de ${esc(a.count)} conversación${a.count === 1 ? '' : 'es'}${tasa}</span>
  </div>`
}

/* ---------- métricas por rango de fechas ---------- */

function ymd(date) {
  // OJO: NUNCA usar date.toISOString() aca. Eso convierte a UTC, y de noche
  // (hora de Venezuela) ya es "mañana" en UTC — el chip "Hoy" terminaba
  // mandando la fecha del dia siguiente. Usamos los componentes locales del
  // navegador (que para este negocio es la hora de Venezuela) en su lugar.
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

// Chips fijos (Hoy/Ayer/7d/30d) traducidos a from/to en formato YYYY-MM-DD,
// mismo formato que espera el servidor (ver panel.js /api/metrics).
function metricsChipRange(ventana) {
  const hoy = new Date()
  if (ventana === 'hoy') return { from: ymd(hoy), to: ymd(hoy) }
  if (ventana === 'ayer') {
    const ayer = new Date(hoy); ayer.setDate(ayer.getDate() - 1)
    return { from: ymd(ayer), to: ymd(ayer) }
  }
  if (ventana === '7d') {
    const desde = new Date(hoy); desde.setDate(desde.getDate() - 6)
    return { from: ymd(desde), to: ymd(hoy) }
  }
  if (ventana === '30d') {
    const desde = new Date(hoy); desde.setDate(desde.getDate() - 29)
    return { from: ymd(desde), to: ymd(hoy) }
  }
  return null
}

function currentMetricsRange() {
  if (state.metricsWindow === 'custom') return { from: state.metricsFrom, to: state.metricsTo }
  return metricsChipRange(state.metricsWindow)
}

function clearMetricsChips() {
  $('metricsFilters').querySelectorAll('.filter-chip').forEach((c) => c.classList.remove('is-on'))
}

$('metricsFilters').addEventListener('click', (e) => {
  const chip = e.target.closest('.filter-chip')
  if (!chip) return
  state.metricsWindow = chip.dataset.window
  state.metricsFrom = ''
  state.metricsTo = ''
  $('metricsFrom').value = ''
  $('metricsTo').value = ''
  $('metricsClearRange').hidden = true
  clearMetricsChips()
  chip.classList.add('is-on')
  pollMetrics()
})

$('metricsApplyRange').addEventListener('click', () => {
  const from = $('metricsFrom').value
  const to = $('metricsTo').value
  if (!from && !to) return
  state.metricsWindow = 'custom'
  state.metricsFrom = from
  state.metricsTo = to
  clearMetricsChips()
  $('metricsClearRange').hidden = false
  pollMetrics()
})

$('metricsClearRange').addEventListener('click', () => {
  state.metricsWindow = ''
  state.metricsFrom = ''
  state.metricsTo = ''
  $('metricsFrom').value = ''
  $('metricsTo').value = ''
  $('metricsClearRange').hidden = true
  clearMetricsChips()
  $('metricsFilters').querySelector('.filter-chip[data-window=""]').classList.add('is-on')
  pollMetrics()
})

function rangeTiles(r) {
  const tiles = [
    ['Conversaciones nuevas', r.newConversations],
    ['Ventas', r.sales],
    ['Ingresos', fmtMoney(r.revenue)],
    ['Conversión (nuevas→venta)', fmtPercent(r.conversionRate)],
    ['Mensajes', r.messages],
  ]
  return tiles.map(([label, value]) => `
    <div class="metric-tile">
      <div class="metric-tile-value">${esc(value)}</div>
      <div class="metric-tile-label">${esc(label)}</div>
    </div>`).join('')
}

function renderMetricsRange(range) {
  const card = $('metricsRangeCard')
  if (!range) {
    card.hidden = true
    return
  }
  card.hidden = false
  const fmtDay = (ymdStr) => new Date(ymdStr + 'T00:00:00').toLocaleDateString('es', { day: '2-digit', month: '2-digit', year: 'numeric' })
  const desde = range.from ? fmtDay(range.from) : 'siempre'
  const hasta = range.to ? fmtDay(range.to) : 'hoy'
  $('metricsRangeTitle').textContent = `En el período seleccionado (${desde} — ${hasta})`
  $('metricsRangeCards').innerHTML = rangeTiles(range)
  $('metricsRangeProducts').innerHTML = (range.topProducts || []).length
    ? range.topProducts.map(productRow).join('')
    : emptyState('🏆', 'No hubo ventas en este período', '')
  $('metricsRangeAdCodes').innerHTML = (range.topAdCodes || []).length
    ? range.topAdCodes.map(adCodeRow).join('')
    : emptyState('🏷️', 'No hubo conversaciones con código en este período', '')
  // Ventas de antes de esta actualizacion no tienen fecha de venta guardada
  // (soldAt): no se pueden ubicar en ningun rango, asi que no se cuentan
  // acá (sí siguen en el total histórico de más abajo). Se avisa para que
  // no parezca que el número "no cierra".
  $('metricsRangeNote').textContent = range.undatedSales
    ? `+ ${range.undatedSales} venta${range.undatedSales === 1 ? '' : 's'} de antes de esta actualización, sin fecha registrada (no entran en este filtro, sí en el total de abajo).`
    : ''
}

async function pollMetrics() {
  if (state.activeView !== 'view-metrics') return
  const range = currentMetricsRange()
  const qs = range && (range.from || range.to)
    ? '?' + new URLSearchParams({ from: range.from || '', to: range.to || '' }).toString()
    : ''
  let m
  try { m = await api('/metrics' + qs) } catch { return }

  renderMetricsRange(m.range)
  $('metricsCards').innerHTML = metricsTiles(m)
  $('metricsFunnel').innerHTML = metricsFunnel(m.byStage)

  $('metricsStale').innerHTML = m.staleAttention.length
    ? m.staleAttention.map(staleRow).join('')
    : emptyState('✅', 'Nadie esperando seguimiento', 'Cuando una conversación se quede sin novedad, va a aparecer acá.')

  $('metricsStale').querySelectorAll('.stale-row').forEach((row) => {
    const phone = row.dataset.phone
    row.querySelector('.stale-open').addEventListener('click', () => {
      showView('view-convos')
      selectConversation(phone)
    })
    row.querySelector('.stale-followup').addEventListener('click', () => markFollowUpSent(phone))
  })

  $('metricsLocations').innerHTML = m.topLocations.length
    ? m.topLocations.map(locationRow).join('')
    : emptyState('📍', 'Todavía no hay ciudades cargadas', 'Aparecen apenas el bot anote la ciudad de algún cliente.')

  $('metricsProducts').innerHTML = (m.topProducts || []).length
    ? m.topProducts.map(productRow).join('')
    : emptyState('🏆', 'Todavía no hay ventas cargadas', 'Aparece apenas marques una conversación como "Vendido" con su producto.')

  $('metricsAdCodes').innerHTML = (m.topAdCodes || []).length
    ? m.topAdCodes.map(adCodeRow).join('')
    : emptyState('🏷️', 'Todavía no hay conversaciones con código de anuncio', 'Aparece apenas llegue un cliente cuyo primer mensaje traiga un código tipo I1C1.')
}

/* ---------- catálogo de productos ---------- */

let libraryCache = []
let productDrawerOpen = false
let editingProductId = null

function productCard(p) {
  const imgIds = p.introImageIds || []
  const badges = [
    p.active === false ? '<span class="badge badge-warning">Pausado</span>' : '',
    p.prompt ? '<span class="badge">Prompt propio</span>' : '',
    (p.triggers && p.triggers.length) ? '<span class="badge">Palabras gatillo</span>' : '',
    imgIds.length > 1 ? `<span class="badge">${imgIds.length} fotos</span>` : '',
  ].filter(Boolean).join('')

  const img = imgIds.length ? libraryCache.find((i) => i.id === imgIds[0]) : null
  const thumb = img
    ? `<img src="/media/${esc(img.filename)}" alt="${esc(p.name)}">`
    : '<span class="product-noimg">Sin foto</span>'

  return `<article class="product-card card" data-id="${esc(p.id)}">
    <div class="product-thumb">${thumb}</div>
    <div class="product-body">
      <div class="product-name">${esc(p.name || 'Sin nombre')}</div>
      <div class="product-price">${p.price ? esc(Number(p.price).toFixed(2) + ' ' + p.currency) : 'Sin precio'}</div>
      ${badges}
    </div>
  </article>`
}

let productCache = []

async function pollProducts() {
  if (state.activeView !== 'view-products') return
  let list
  try { list = await api('/products') } catch { return }
  productCache = list
  try { libraryCache = await api('/library') } catch { /* ya la tenemos de antes, no importa */ }

  if (productDrawerOpen) return

  $('productGrid').innerHTML = list.length
    ? list.map(productCard).join('')
    : emptyState('📦', 'Todavía no hay productos', 'Cargá tu primer producto para que el bot sepa qué vende y a qué precio.')

  $('productGrid').querySelectorAll('.product-card').forEach((el) => {
    el.addEventListener('click', () => openProduct(list.find((p) => p.id === el.dataset.id)))
  })
}

/* ---------- selector visual de imágenes (con miniaturas y buscador) ---------- */
/* Reemplaza a los <select multiple> de toda la vida: elegir una foto de la
   biblioteca sin tener que acordarse de nombres largos en una lista de texto. */

const imagePickers = {}

function renderImagePickerGrid(key) {
  const root = document.querySelector(`.field-imgpicker[data-picker="${key}"]`)
  if (!root || !imagePickers[key]) return
  const search = root.querySelector('.field-imgpicker-search').value.trim().toLowerCase()
  const grid = root.querySelector('.field-imgpicker-grid')
  const empty = root.querySelector('.field-imgpicker-empty')
  const selected = new Set(imagePickers[key].selectedIds)
  const items = libraryCache.filter((img) => !search || img.name.toLowerCase().includes(search))

  empty.hidden = items.length > 0 || libraryCache.length === 0
  if (!libraryCache.length) {
    grid.innerHTML = ''
    empty.hidden = false
    empty.textContent = 'Todavía no subiste ninguna imagen (pestaña Imágenes).'
    return
  }
  empty.textContent = 'No hay imágenes con ese nombre.'

  grid.innerHTML = items.map((img) => `
    <label class="field-imgpicker-item${selected.has(img.id) ? ' is-selected' : ''}" data-id="${esc(img.id)}">
      <img src="/media/${esc(img.filename)}" alt="${esc(img.name)}" loading="lazy">
      <span class="field-imgpicker-name">${esc(img.name)}</span>
      ${selected.has(img.id) ? '<span class="field-imgpicker-check">✓</span>' : ''}
    </label>`).join('')

  grid.querySelectorAll('.field-imgpicker-item').forEach((el) => {
    el.addEventListener('click', () => {
      const id = el.dataset.id
      const st = imagePickers[key]
      const i = st.selectedIds.indexOf(id)
      if (i === -1) st.selectedIds.push(id)
      else st.selectedIds.splice(i, 1)
      renderImagePickerGrid(key)
    })
  })
}

function initImagePicker(key, selectedIds) {
  imagePickers[key] = { selectedIds: [...(selectedIds || [])] }
  renderImagePickerGrid(key)
}

function getImagePickerSelection(key) {
  return imagePickers[key]?.selectedIds || []
}

document.querySelectorAll('.field-imgpicker').forEach((root) => {
  const key = root.dataset.picker
  root.querySelector('.field-imgpicker-search').addEventListener('input', () => renderImagePickerGrid(key))
})

function openProduct(p) {
  editingProductId = p ? p.id : null
  productDrawerOpen = true

  $('productFormTitle').textContent = p ? 'Editar producto' : 'Nuevo producto'
  $('p_name').value = p?.name || ''
  $('p_price').value = p?.price ?? ''
  $('p_quantity_prices').value = (p?.quantityPrices || []).map((r) => `${r.quantity}=${r.total}`).join('\n')
  $('p_currency').value = p?.currency || 'Bs'
  $('p_active').value = p && p.active === false ? '0' : '1'
  $('p_sku').value = p?.sku || ''
  $('p_dropanas_product_id').value = p?.dropanasProductId || ''
  $('p_dropanas_warehouse_id').value = p?.dropanasWarehouseId || ''
  $('p_prepay_type').value = p?.prepayDiscountType || ''
  $('p_prepay_value').value = p?.prepayDiscountValue ?? ''
  $('p_prepay_value').disabled = !['amount', 'percent'].includes($('p_prepay_type').value)
  $('p_description').value = p?.description || ''
  $('p_prompt').value = p?.prompt || ''
  $('p_triggers').value = (p?.triggers || []).join(', ')
  $('p_intro').value = p?.intro || ''
  $('p_upsell').value = p?.upsell || ''
  $('p_remarketingEnabled').checked = p ? p.remarketingEnabled !== false : true
  $('p_remarketing2h').value = p?.remarketing2h || ''
  $('p_remarketing5h').value = p?.remarketing5h || ''
  initImagePicker('introImage', p?.introImageIds)
  $('productMsg').textContent = ''
  $('deleteProduct').hidden = !p
  $('productDrawer').hidden = false
}

function closeProductDrawer() {
  productDrawerOpen = false
  $('productDrawer').hidden = true
  pollProducts()
}

$('newProduct').addEventListener('click', () => openProduct(null))
$('p_prepay_type').addEventListener('change', () => {
  const on = ['amount', 'percent'].includes($('p_prepay_type').value)
  $('p_prepay_value').disabled = !on
  $('p_prepay_value').placeholder = $('p_prepay_type').value === 'percent' ? 'ej. 10' : 'ej. 5000'
  if (!on) $('p_prepay_value').value = ''
})
$('closeProduct').addEventListener('click', closeProductDrawer)

$('saveProduct').addEventListener('click', async () => {
  const body = {
    name: $('p_name').value.trim(),
    price: Number($('p_price').value) || 0,
    quantityPrices: $('p_quantity_prices').value.split(/\r?\n/).map((line) => {
      const [quantity, total] = line.split('=').map((v) => Number(String(v || '').trim()))
      return { quantity, total }
    }).filter((r) => Number.isInteger(r.quantity) && r.quantity > 0 && Number.isFinite(r.total) && r.total > 0),
    currency: $('p_currency').value.trim() || 'Bs',
    active: $('p_active').value === '1',
    sku: $('p_sku').value.trim(),
    dropanasProductId: $('p_dropanas_product_id').value.trim(),
    dropanasWarehouseId: $('p_dropanas_warehouse_id').value.trim(),
    prepayDiscountType: $('p_prepay_type').value,
    prepayDiscountValue: $('p_prepay_value').value.trim(),
    description: $('p_description').value,
    prompt: $('p_prompt').value,
    triggers: $('p_triggers').value,
    intro: $('p_intro').value,
    introImageIds: getImagePickerSelection('introImage'),
    upsell: $('p_upsell').value,
    remarketingEnabled: $('p_remarketingEnabled').checked,
    remarketing2h: $('p_remarketing2h').value,
    remarketing5h: $('p_remarketing5h').value,
  }
  if (!body.name) {
    $('productMsg').textContent = 'Falta el nombre'
    return
  }
  if (['amount', 'percent'].includes(body.prepayDiscountType) && !(Number(body.prepayDiscountValue) > 0)) {
    $('productMsg').textContent = 'Pon cuánto se descuenta si paga el envío por adelantado'
    return
  }
  if (body.prepayDiscountType === 'percent' && Number(body.prepayDiscountValue) > 90) {
    $('productMsg').textContent = 'El descuento en % no puede pasar de 90'
    return
  }
  try {
    if (editingProductId) {
      await api('/products/' + encodeURIComponent(editingProductId), { method: 'POST', body: JSON.stringify(body) })
    } else {
      await api('/products', { method: 'POST', body: JSON.stringify(body) })
    }
    closeProductDrawer()
  } catch (err) {
    $('productMsg').textContent = err.message
  }
})

$('deleteProduct').addEventListener('click', async () => {
  if (!editingProductId) return
  if (!confirm('¿Borrar este producto?')) return
  try {
    await api('/products/' + encodeURIComponent(editingProductId), { method: 'DELETE' })
    closeProductDrawer()
  } catch (err) {
    $('productMsg').textContent = err.message
  }
})

/* ---------- biblioteca de imágenes ---------- */

const NO_FOLDER = '__sin_carpeta__'

function folderOptionsHtml(current, folders) {
  const opts = [`<option value="" ${!current ? 'selected' : ''}>Sin carpeta</option>`]
    .concat(folders.map((f) => `<option value="${esc(f)}" ${f === current ? 'selected' : ''}>${esc(f)}</option>`))
    .concat(['<option value="__nueva__">+ Nueva carpeta…</option>'])
  return opts.join('')
}

function libCard(img, folders) {
  return `<article class="lib-card card" data-id="${esc(img.id)}">
    <div class="lib-thumb"><img src="/media/${esc(img.filename)}" alt="${esc(img.name)}" loading="lazy"></div>
    <div class="lib-body">
      <div class="lib-name lib-rename" title="Tocá para renombrar">${esc(img.name)}</div>
      <select class="lib-folder-select">${folderOptionsHtml(img.folder || '', folders)}</select>
      <div class="lib-foot">
        <button class="btn lib-del" aria-label="Borrar imagen">Borrar</button>
      </div>
    </div>
  </article>`
}

function currentLibraryFolders() {
  const set = new Set()
  libraryCache.forEach((img) => { if (img.folder) set.add(img.folder) })
  return [...set].sort((a, b) => a.localeCompare(b, 'es'))
}

function renderLibFolderChips(folders) {
  const chips = [
    `<button class="filter-chip${state.libFolder === '' ? ' is-on' : ''}" type="button" data-folder="">Todas</button>`,
    `<button class="filter-chip${state.libFolder === NO_FOLDER ? ' is-on' : ''}" type="button" data-folder="${NO_FOLDER}">Sin carpeta</button>`,
    ...folders.map((f) => `<button class="filter-chip${state.libFolder === f ? ' is-on' : ''}" type="button" data-folder="${esc(f)}">${esc(f)}</button>`),
  ]
  $('libFolders').innerHTML = chips.join('')
  $('libFolders').querySelectorAll('.filter-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.libFolder = btn.dataset.folder
      pollLibrary()
    })
  })
}

async function pollLibrary() {
  if (state.activeView !== 'view-library') return
  let list
  try { list = await api('/library') } catch { return }
  libraryCache = list

  const folders = currentLibraryFolders()
  renderLibFolderChips(folders)

  const search = state.libSearch.trim().toLowerCase()
  let filtered = list
  if (state.libFolder === NO_FOLDER) filtered = filtered.filter((img) => !img.folder)
  else if (state.libFolder) filtered = filtered.filter((img) => img.folder === state.libFolder)
  if (search) filtered = filtered.filter((img) => img.name.toLowerCase().includes(search))

  $('libGrid').innerHTML = filtered.length
    ? filtered.map((img) => libCard(img, folders)).join('')
    : emptyState('🖼️', list.length ? 'Nada con ese filtro' : 'Todavía no subiste ninguna imagen', list.length ? 'Probá con otra carpeta o borrá la búsqueda.' : 'Subila y ponele un nombre claro para reconocerla al elegir la foto de un producto.')

  $('libGrid').querySelectorAll('.lib-card').forEach((card) => {
    const id = card.dataset.id
    card.querySelector('.lib-del').addEventListener('click', async () => {
      if (!confirm('¿Borrar esta imagen? Los productos que la usen se quedan sin foto.')) return
      try {
        await api('/library/' + encodeURIComponent(id), { method: 'DELETE' })
        pollLibrary()
      } catch (err) { showError(err) }
    })
    card.querySelector('.lib-rename').addEventListener('click', async () => {
      const img = libraryCache.find((i) => i.id === id)
      const nombre = prompt('¿Cómo se llama esta imagen?', img?.name || '')
      if (nombre === null || !nombre.trim()) return
      try {
        await api('/library/' + encodeURIComponent(id), { method: 'POST', body: JSON.stringify({ name: nombre.trim() }) })
        pollLibrary()
      } catch (err) { showError(err) }
    })
    card.querySelector('.lib-folder-select').addEventListener('change', async (e) => {
      let folder = e.target.value
      if (folder === '__nueva__') {
        const nueva = prompt('Nombre de la carpeta nueva:')
        if (!nueva || !nueva.trim()) { pollLibrary(); return }
        folder = nueva.trim()
      }
      try {
        await api('/library/' + encodeURIComponent(id), { method: 'POST', body: JSON.stringify({ folder }) })
        pollLibrary()
      } catch (err) { showError(err) }
    })
  })
}

let libSearchTimer = null
$('libSearch').addEventListener('input', () => {
  state.libSearch = $('libSearch').value
  clearTimeout(libSearchTimer)
  libSearchTimer = setTimeout(pollLibrary, 200)
})

// Sube uno o varios archivos de una. El nombre sale del nombre del archivo
// (se puede corregir después tocando el nombre en la grilla), y si estás
// mirando una carpeta puntual las nuevas fotos caen ahí directo.
$('libFile').addEventListener('change', async (e) => {
  const files = Array.from(e.target.files || [])
  if (!files.length) return
  e.target.value = ''

  const folder = state.libFolder && state.libFolder !== NO_FOLDER ? state.libFolder : ''
  const label = $('libUploadLabel')
  const errors = []

  for (let i = 0; i < files.length; i++) {
    const file = files[i]
    if (label) label.textContent = files.length > 1 ? `Subiendo ${i + 1}/${files.length}…` : 'Subiendo…'
    const nombre = file.name.replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ').trim() || file.name

    const formData = new FormData()
    formData.append('file', file)
    formData.append('name', nombre)
    if (folder) formData.append('folder', folder)

    try {
      const res = await fetch('/panel/api/library', { method: 'POST', body: formData })
      if (!res.ok) {
        const body = await res.json().catch(() => ({}))
        throw new Error(body.error || res.statusText)
      }
    } catch (err) {
      errors.push(`${file.name}: ${err.message}`)
    }
  }

  if (label) label.textContent = 'Subir imágenes'
  pollLibrary()
  if (errors.length) alert('Algunas imágenes no se pudieron subir:\n' + errors.join('\n'))
})

/* ---------- envíos masivos ---------- */

$('bc_scope').addEventListener('change', () => {
  $('bc_stageWrap').hidden = $('bc_scope').value !== 'stage'
})

function bcHistoryRow(run) {
  const statusLabel = run.status === 'running' ? 'Enviando…' : 'Terminado'
  return `<div class="run-row">
    <div class="run-row-main">
      <strong>${esc(run.templateName)}</strong>
      <span class="badge">${esc(statusLabel)}</span>
    </div>
    <div class="run-row-sub">
      ${esc(run.sent)} enviados, ${esc(run.failed)} fallidos de ${esc(run.total)} · ${fmtTime(run.startedAt)}
    </div>
  </div>`
}

async function loadBroadcastView() {
  if (!$('bc_stage').options.length) {
    $('bc_stage').innerHTML = state.stages.map((s) => `<option value="${esc(s.id)}">${esc(s.label)}</option>`).join('')
  }
  try {
    const { templates } = await api('/templates')
    $('bc_templateList').innerHTML = (templates || []).map((t) => `<option value="${esc(t.name)}"></option>`).join('')
  } catch { /* sigue andando con el campo libre */ }
  pollBroadcasts()
}

async function pollBroadcasts() {
  if (state.activeView !== 'view-broadcast') return
  let runs
  try { runs = await api('/broadcasts') } catch { return }
  $('bc_history').innerHTML = runs.length
    ? runs.map(bcHistoryRow).join('')
    : emptyState('📨', 'Todavía no mandaste ningún envío masivo', 'Elegí una plantilla aprobada y a quién mandársela arriba.')
}

$('bc_send').addEventListener('click', async () => {
  const templateName = $('bc_template').value.trim()
  if (!templateName) {
    $('bc_msg').textContent = 'Falta el nombre de la plantilla'
    return
  }
  // FASE 3d: mismo arreglo que ya tiene wcSend (envio individual desde el
  // chat) -- antes esto hacia .filter(Boolean), que borraba cualquier
  // variable vacia entre comas y corria todas las siguientes un lugar. Un
  // campo vacio ahora se manda como "-" en vez de desaparecer, para que la
  // posicion de cada variable nunca se corra (ver el comentario largo en
  // wcSend, mas arriba en este archivo, para el detalle completo del bug).
  const rawParams = $('bc_params').value.trim()
  const params = rawParams ? rawParams.split(',').map((s) => s.trim() || '-') : []
  const headerImageUrl = $('bc_headerImage').value.trim() || null
  const target = $('bc_scope').value === 'stage'
    ? { scope: 'stage', stage: $('bc_stage').value }
    : { scope: 'all' }

  $('bc_send').disabled = true
  $('bc_msg').textContent = ''
  try {
    await api('/broadcasts', {
      method: 'POST',
      body: JSON.stringify({ templateName, languageCode: $('bc_lang').value.trim() || 'es', params, target, headerImageUrl }),
    })
    $('bc_msg').textContent = 'Envío arrancado'
    pollBroadcasts()
  } catch (err) {
    $('bc_msg').textContent = err.message
  } finally {
    $('bc_send').disabled = false
  }
})

/* ---------- guias por lote (export de Dropanas) ---------- */
// Se sube el Excel, el servidor cruza por nombre contra las conversaciones
// vendidas (ver src/dropanas.js) y devuelve una fila por pedido con su
// numero de guia y a que telefono cree que corresponde. Si ademas se suben
// fotos (una por cliente, nombradas con el nombre del cliente), se cruzan
// aca mismo en el navegador contra la columna "Cliente" de cada fila — no
// hace falta mandarlas al servidor solo para intentar el cruce. Nada se
// manda hasta que el negocio marca los checks y aprieta "Confirmar": recien
// ahi, fila por fila, se llama al mismo endpoint que cargar la guia a mano
// desde el chat (POST /api/conversations/:phone/guia, ver saveGuia arriba),
// asi la foto se manda exactamente con la misma logica ya probada (imagen +
// texto/plantilla segun este abierta o no la ventana de 24h).
let dpRows = []
// Lista completa de conversaciones elegibles que manda el servidor junto con
// el preview (ver listAllCandidates en src/dropanas.js), para ofrecer un
// desplegable manual en las filas "sin_match" — a veces el nombre en
// Dropanas no se parece en nada al guardado en el bot y ninguna comparacion
// automatica la va a encontrar sola.
let dpAllCandidates = []
const BULK_GUIA_CLIENT_DELAY_MS = 1200

function dpFoldText(s) {
  return String(s || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
}

// Saca la extension, los "(1)"/"(2)" que agrega el sistema operativo cuando
// hay archivos repetidos, y cambia guiones/guiones bajos por espacios, para
// que "Ibrahin_Ramirez (1).jpg" matchee igual que "Ibrahin Ramirez".
function dpFoldFileName(name) {
  const noExt = String(name || '').replace(/\.[a-z0-9]{2,5}$/i, '')
  const cleaned = noExt.replace(/\(\d+\)\s*$/, '').replace(/[_-]+/g, ' ')
  return dpFoldText(cleaned)
}

// FASE 3 (H05): mismo criterio que nameMatch.js (backend) para no auto-pegar
// una foto con evidencia debil. Antes "Ana.jpg" contra las filas "Ana Maria"
// y "Ana Isabel" hacia match parcial con la PRIMERA que encontraba (una sola
// palabra en comun no alcanza para decidir sola cual es). Ahora solo se
// considera "la misma persona" si los nombres son iguales, o si el nombre
// mas corto (2+ palabras) esta contenido entero en el mas largo (ej. "Jose
// Velasquez" adentro de "Jose Gregorio Velasquez").
function tokensMatchStrong(a, b) {
  const tokensA = dpFoldText(a).split(' ').filter(Boolean)
  const tokensB = dpFoldText(b).split(' ').filter(Boolean)
  if (!tokensA.length || !tokensB.length) return false
  const setA = new Set(tokensA)
  const setB = new Set(tokensB)
  const [smaller, bigger] = setA.size <= setB.size ? [setA, setB] : [setB, setA]
  const interseccion = [...smaller].filter((t) => bigger.has(t))
  if (interseccion.length !== smaller.size) return false
  return smaller.size === bigger.size || smaller.size >= 2
}

// Cruza cada foto subida contra la fila cuyo nombre de cliente calce con
// evidencia suficiente, sin repetir una fila con dos fotos. Una coincidencia
// debil (una sola palabra en comun, ej. "Ana" con "Ana Maria") NUNCA se
// auto-asigna: la fila queda sin foto para que el negocio la suba a mano
// (mejor pedir de nuevo que mandarle la foto de otro pedido a alguien).
// Modifica dpRows en el lugar (agrega photoFile/photoName).
function matchPhotosToRows(rows, files) {
  rows.forEach((row) => { row.photoFile = null; row.photoName = null; })
  const used = new Set()
  Array.from(files || []).forEach((file) => {
    const key = dpFoldFileName(file.name)
    if (!key) return
    const idx = rows.findIndex((r, i) => !used.has(i) && tokensMatchStrong(r.cliente, key))
    if (idx !== -1) {
      rows[idx].photoFile = file
      rows[idx].photoName = file.name
      used.add(idx)
    }
  })
}

function dpRowHtml(row, idx) {
  const canDownloadOriginal = Boolean(row.dropanasId && ['tealca', 'zoom', 'mrw'].includes(row.carrier))
  const eligible = row.sendEligible === true && row.shippingStage === 'esperando_guia'
  const badge = row.matchType === 'exacto' && eligible
    ? '<span class="badge">Coincide · Esperando guía</span>'
    : row.matchType === 'exacto'
      ? `<span class="badge badge-warning">No se enviará · ${esc(row.shippingStage || 'sin etapa')}</span>`
    : row.matchType === 'ambiguo'
      ? '<span class="badge badge-warning">Revisar</span>'
      : '<span class="badge badge-danger">Sin coincidencia</span>'

  let picker
  if (row.matchType === 'exacto') {
    picker = `<div class="dp-phone">${esc(row.phone)} — ${esc(row.matchedName || '')}</div>`
  } else if (row.matchType === 'ambiguo') {
    const opts = ['<option value="">-- elegí a quién corresponde --</option>'].concat(
      row.candidates.map((c) => `<option value="${esc(c.phone)}">${esc(c.phone)} — ${esc(c.name || 'sin nombre')}${c.city ? ' (' + esc(c.city) + ')' : ''}</option>`)
    )
    picker = `<select class="dp-pick" data-idx="${idx}">${opts.join('')}</select>`
  } else {
    // "Sin coincidencia": ninguna comparacion automatica por nombre encontro
    // nada. En vez de obligar a cargarlo a mano desde el chat, se ofrece un
    // desplegable con TODAS las conversaciones elegibles (dpAllCandidates)
    // para que el negocio la busque y la elija el mismo — reusa la misma
    // clase "dp-pick" y el mismo listener de "change" que la fila ambigua.
    const opts = ['<option value="">-- buscar en todas mis conversaciones --</option>'].concat(
      dpAllCandidates.map((c) => `<option value="${esc(c.phone)}">${esc(c.phone)} — ${esc(c.name || 'sin nombre')}${c.city ? ' (' + esc(c.city) + ')' : ''}</option>`)
    )
    picker = `<select class="dp-pick" data-idx="${idx}">${opts.join('')}</select>
      <div class="help">No encontré ninguna conversación con ese nombre. Elegí a mano de la lista, o cargala desde el chat de ese cliente.</div>`
  }

  // Antes esto dependia de matchType === 'sin_match'; ahora una fila
  // "sin_match" puede tener telefono si el negocio lo eligio a mano en el
  // desplegable de arriba, asi que lo que manda es si hay telefono elegido
  // (row.phone), no el tipo de match original.
  const disabled = (!row.phone || !eligible) ? 'disabled' : ''
  const checked = row.matchType === 'exacto' && eligible ? 'checked' : ''
  // El link de "ver" abre un blob local del propio archivo que ya elegiste
  // en tu computadora: no se sube a ningun lado solo por mirarlo, es nada
  // mas una vista previa antes de mandarlo de verdad.
  const foto = row.photoName
    ? `<div class="dp-phone">📎 ${esc(row.photoName)} · <a href="#" class="dp-view-photo" data-idx="${idx}">ver</a></div>`
    : canDownloadOriginal
      ? '<div class="dp-phone">📄 La etiqueta original se descargará de Dropanas al enviar</div>'
      : ''
  const testBtn = `<button type="button" class="btn dp-test" data-idx="${idx}" ${(!row.phone && !canDownloadOriginal) ? 'disabled' : ''}>🧪 Probar</button>`

  return `<div class="dp-row" data-idx="${idx}">
    <input type="checkbox" class="dp-check" data-idx="${idx}" ${checked} ${disabled}>
    <div class="dp-info">
      <div><strong>${esc(row.guia)}</strong> · ${esc(row.cliente)}${row.ciudad ? ' — ' + esc(row.ciudad) : ''}</div>
      <div class="help">${esc(row.producto || '')}</div>
      ${picker}
      ${foto}
    </div>
    ${testBtn}
    ${badge}
  </div>`
}

function renderDpResults() {
  const box = $('dp_results')
  if (!dpRows.length) {
    box.innerHTML = ''
    $('dp_confirmWrap').hidden = true
    return
  }
  box.innerHTML = `<div class="card run-table">${dpRows.map(dpRowHtml).join('')}</div>`
  $('dp_confirmWrap').hidden = false
}

$('dp_apiSync').addEventListener('click', async () => {
  $('dp_apiSync').disabled = true
  $('dp_msg').textContent = 'Consultando Dropanas sin modificar nada…'
  try {
    const res = await fetch('/panel/api/dropanas-api/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    })
    if (res.status === 401) { window.location.href = '/panel/login'; return }
    const data = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(data.error || 'No se pudo consultar Dropanas')
    dpRows = data.guideRows || []
    dpAllCandidates = data.allCandidates || []
    sgItems = data.trackingItems || []
    renderDpResults()
    renderSgResults()
    const totals = data.sync?.totals || {}
    if (data.sync?.baselineCreated) {
      $('dp_msg').textContent = `Referencia inicial creada: ${totals.orders || 0} pedidos y ${totals.novelties || 0} novedades. No se generó ningún aviso antiguo.`
    } else {
      $('dp_msg').textContent = `${data.sync?.changes?.orders || 0} cambio(s) de pedido · ${data.sync?.changes?.novelties || 0} novedad(es) · ${data.sync?.pending || 0} pendiente(s) de revisión`
    }
    $('sg_msg').textContent = sgItems.length
      ? `${sgItems.length} cambio(s) obtenidos desde la API; revisá antes de aplicar`
      : 'La API no tiene cambios logísticos pendientes'
  } catch (err) {
    $('dp_msg').textContent = err.message
  } finally {
    $('dp_apiSync').disabled = false
  }
})

$('dp_analyze').addEventListener('click', async () => {
  const file = $('dp_file').files?.[0]
  if (!file) { $('dp_msg').textContent = 'Elegí el Excel primero'; return }

  const formData = new FormData()
  formData.append('file', file)

  $('dp_analyze').disabled = true
  $('dp_msg').textContent = 'Analizando…'
  try {
    const res = await fetch('/panel/api/dropanas/preview', { method: 'POST', body: formData })
    if (res.status === 401) { window.location.href = '/panel/login'; return }
    if (!res.ok) {
      const body = await res.json().catch(() => ({}))
      throw new Error(body.error || res.statusText)
    }
    const data = await res.json()
    dpRows = data.rows || []
    dpAllCandidates = data.allCandidates || []
    matchPhotosToRows(dpRows, $('dp_photos').files)
    renderDpResults()
    const exactas = dpRows.filter((r) => r.matchType === 'exacto').length
    const conFoto = dpRows.filter((r) => r.photoFile).length
    $('dp_msg').textContent = dpRows.length
      ? `${dpRows.length} pedidos con guía · ${exactas} coinciden solas${conFoto ? ` · ${conFoto} con foto cruzada` : ''}, revisá el resto`
      : 'No encontré pedidos con guía en ese archivo'
  } catch (err) {
    $('dp_msg').textContent = err.message
  } finally {
    $('dp_analyze').disabled = false
  }
})

// Delegacion de eventos porque las filas se arman dinamicamente: al elegir
// un candidato en una fila "ambigua" se guarda el telefono elegido y se
// marca el check solo (no hace falta que la persona haga los dos pasos).
$('dp_results').addEventListener('change', (e) => {
  if (e.target.classList.contains('dp-pick')) {
    const idx = Number(e.target.dataset.idx)
    const phone = e.target.value
    dpRows[idx].phone = phone || null
    const check = $('dp_results').querySelector(`.dp-check[data-idx="${idx}"]`)
    if (check) check.checked = Boolean(phone)
  }
})

// "ver" la foto matcheada (vista previa local, no sube nada) y "🧪 Probar"
// (manda la plantilla real, con los datos de esa fila, a tu propio numero de
// prueba, sin tocar ninguna conversacion) — ver el field #dp_testPhone.
$('dp_results').addEventListener('click', async (e) => {
  const viewBtn = e.target.closest('.dp-view-photo')
  if (viewBtn) {
    e.preventDefault()
    const row = dpRows[Number(viewBtn.dataset.idx)]
    if (row?.photoFile) window.open(URL.createObjectURL(row.photoFile), '_blank')
    return
  }

  const testBtn = e.target.closest('.dp-test')
  if (testBtn) {
    const idx = Number(testBtn.dataset.idx)
    const row = dpRows[idx]
    const testPhone = $('dp_testPhone').value.trim()
    if (!testPhone) { alert('Escribí primero tu número de prueba, arriba del todo.'); return }
    testBtn.disabled = true
    const textoOriginal = testBtn.textContent
    testBtn.textContent = 'Mandando…'
    const form = new FormData()
    form.append('testPhone', testPhone)
    form.append('nombre', row.matchedName || row.cliente || '')
    form.append('producto', row.producto || '')
    form.append('guia', row.guia || '')
    form.append('agencia', row.bodegaDestino || row.ciudad || '')
    if (row.dropanasId && ['tealca', 'zoom', 'mrw'].includes(row.carrier)) form.append('dropanasId', row.dropanasId)
    if (row.photoFile) form.append('imagen', row.photoFile)
    try {
      const res = await fetch('/panel/api/dropanas/test-send', { method: 'POST', body: form })
      if (res.status === 401) { window.location.href = '/panel/login'; return }
      const body = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(body.error || 'No se pudo mandar la prueba')
      testBtn.textContent = '✅ Mandada'
    } catch (err) {
      testBtn.textContent = textoOriginal
      alert(err.message)
    } finally {
      testBtn.disabled = false
    }
  }
})

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)) }

$('dp_confirm').addEventListener('click', async () => {
  const idxs = []
  $('dp_results').querySelectorAll('.dp-check:checked').forEach((box) => {
    const idx = Number(box.dataset.idx)
    const row = dpRows[idx]
    if (row && row.phone && row.guia) idxs.push(idx)
  })
  if (!idxs.length) { $('dp_confirmMsg').textContent = 'No hay ninguna marcada (o le falta elegir a quién corresponde)'; return }

  $('dp_confirm').disabled = true
  let ok = 0
  let fallo = 0
  const errores = []
  const ackKeys = []
  for (let i = 0; i < idxs.length; i++) {
    const row = dpRows[idxs[i]]
    $('dp_confirmMsg').textContent = `Mandando ${i + 1}/${idxs.length}…`
    const form = new FormData()
    form.append('guia', row.guia)
    // Bug real que rompio el envio anterior: esto no se mandaba, la agencia
    // quedaba vacia, y una plantilla de WhatsApp con UN solo parametro vacio
    // sale entera sin reemplazar (el cliente ve los {{1}} {{2}} crudos, no
    // solo el dato que faltaba). "Bodega Destino" del Excel es el dato mas
    // preciso; si esa columna no vino, se usa la ciudad como respaldo.
    const agencia = String(row.bodegaDestino || row.ciudad || '').trim()
    if (agencia) form.append('agencia', agencia)
    if (row.dropanasId && ['tealca', 'zoom', 'mrw'].includes(row.carrier)) {
      form.append('dropanasId', row.dropanasId)
      form.append('autoFetchImage', 'true')
    }
    if (row.photoFile) form.append('imagen', row.photoFile)
    try {
      const res = await fetch('/panel/api/conversations/' + encodeURIComponent(row.phone) + '/guia', { method: 'POST', body: form })
      if (res.status === 401) { window.location.href = '/panel/login'; return }
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || res.statusText)
      const body = await res.json()
      if (body.notice?.sent) {
        ok++
        if (row._pendingKey) ackKeys.push(row._pendingKey)
      } else {
        fallo++
        errores.push(`${row.cliente || row.phone}: ${body.notice?.error || body.notice?.reason || 'no se pudo mandar'}`)
      }
    } catch (err) {
      fallo++
      errores.push(`${row.cliente || row.phone}: ${err.message}`)
    }
    if (i < idxs.length - 1) await sleep(BULK_GUIA_CLIENT_DELAY_MS)
  }
  if (ackKeys.length) {
    await fetch('/panel/api/dropanas-api/ack', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keys: ackKeys }),
    }).catch(() => {})
  }
  // Antes esto era un texto chiquito ("Listo: X avisadas, Y con problema")
  // facil de pasar por alto — ahora se ve clarito que paso con cada uno que
  // fallo, en vez de tener que adivinar o revisar cliente por cliente.
  const resumenDp = [ok ? `✅ ${ok} mandada${ok === 1 ? '' : 's'} bien` : '', fallo ? `❌ ${fallo} con error` : '']
    .filter(Boolean)
    .join(' · ') || 'Nada para mandar'
  $('dp_confirmMsg').innerHTML = resumenDp + (errores.length
    ? `<br><span class="help">${errores.slice(0, 5).map(esc).join('<br>')}${errores.length > 5 ? `<br>y ${errores.length - 5} más…` : ''}</span>`
    : '')
  dpRows = []
  $('dp_file').value = ''
  $('dp_photos').value = ''
  renderDpResults()
  $('dp_confirm').disabled = false
  if (state.activeView === 'view-convos') pollConversations()
})

/* ---------- seguimiento diario (mismo Excel de Dropanas) ---------- */
// A diferencia de "Guías por lote" (que solo carga el numero de guia), esto
// ademas actualiza la etapa de la conversacion segun el Estado Pedido de
// cada fila, y arma el envio de la plantilla de retiro cuando corresponde
// (ver src/seguimiento.js para las reglas exactas). Mismo patron de picker
// para filas ambiguas que ya usa Guías por lote.
let sgItems = []

const SG_ETAPA_LABEL = {
  esperando_retiro: 'Esperando retiro',
  en_camino: 'En camino',
  novedad: 'Novedad',
  pendiente_devolucion: 'Pendiente de devolución',
  entregado: 'Entregado',
  devolucion: 'Devolución',
}

function sgRowHtml(item, idx) {
  const badgeMatch = item.matchType === 'exacto'
    ? '<span class="badge">Coincide</span>'
    : item.matchType === 'ambiguo'
      ? '<span class="badge badge-warning">Revisar</span>'
      : '<span class="badge badge-danger">Sin coincidencia</span>'

  let picker
  if (item.matchType === 'exacto') {
    picker = `<div class="dp-phone">${esc(item.phone)} — ${esc(item.candidates[0]?.nombre || '')}</div>`
  } else if (item.matchType === 'ambiguo') {
    const opts = ['<option value="">-- elegí a quién corresponde --</option>'].concat(
      item.candidates.map((c) => `<option value="${esc(c.phone)}">${esc(c.phone)} — ${esc(c.nombre || 'sin nombre')}</option>`)
    )
    picker = `<select class="sg-pick" data-idx="${idx}">${opts.join('')}</select>`
  } else {
    picker = '<div class="help">No encontré ninguna conversación vendida con ese nombre.</div>'
  }

  const accionTxt = item.etapaNueva
    ? `→ ${esc(SG_ETAPA_LABEL[item.etapaNueva] || item.etapaNueva)}${item.enviarPlantilla ? ' + plantilla de retiro' : ''}`
    : 'Sin acción (revisar a mano si querés)'

  const vars = item.plantillaVars
    ? `<div class="help">Plantilla: ${esc(item.plantillaVars.nombre)} · ${esc(item.plantillaVars.producto)} · guía ${esc(item.plantillaVars.guia)} · ${esc(item.plantillaVars.monto)}</div>`
    : ''

  const disabled = item.matchType === 'sin_match' || !item.etapaNueva ? 'disabled' : ''
  const checked = item.matchType === 'exacto' && item.etapaNueva ? 'checked' : ''
  // El boton de prueba solo tiene sentido en las filas que SI van a mandar
  // la plantilla (las "En oficina" — el aviso de "ya llego, pasa a buscarlo").
  const testBtn = item.enviarPlantilla
    ? `<button type="button" class="btn sg-test" data-idx="${idx}">🧪 Probar</button>`
    : ''

  return `<div class="dp-row" data-idx="${idx}">
    <input type="checkbox" class="sg-check" data-idx="${idx}" ${checked} ${disabled}>
    <div class="dp-info">
      <div><strong>${esc(item.guia)}</strong> · ${esc(item.cliente)}${item.ciudad ? ' — ' + esc(item.ciudad) : ''}</div>
      <div class="help">Estado Dropanas: ${esc(item.estadoPedido)} · ${accionTxt}</div>
      ${vars}
      ${picker}
    </div>
    ${testBtn}
    ${badgeMatch}
  </div>`
}

function renderSgResults() {
  const box = $('sg_results')
  if (!sgItems.length) {
    box.innerHTML = ''
    $('sg_confirmWrap').hidden = true
    return
  }
  box.innerHTML = `<div class="card run-table">${sgItems.map(sgRowHtml).join('')}</div>`
  $('sg_confirmWrap').hidden = false
}

$('sg_analyze').addEventListener('click', async () => {
  const file = $('sg_file').files?.[0]
  if (!file) { $('sg_msg').textContent = 'Elegí el Excel primero'; return }

  const formData = new FormData()
  formData.append('file', file)

  $('sg_analyze').disabled = true
  $('sg_msg').textContent = 'Analizando…'
  try {
    const res = await fetch('/panel/api/seguimiento/preview', { method: 'POST', body: formData })
    if (res.status === 401) { window.location.href = '/panel/login'; return }
    if (!res.ok) {
      const body = await res.json().catch(() => ({}))
      throw new Error(body.error || res.statusText)
    }
    const data = await res.json()
    sgItems = data.items || []
    renderSgResults()
    const conAccion = sgItems.filter((i) => i.etapaNueva).length
    const conPlantilla = sgItems.filter((i) => i.enviarPlantilla).length
    $('sg_msg').textContent = sgItems.length
      ? `${sgItems.length} filas · ${conAccion} con acción propuesta (${conPlantilla} con envío de plantilla), revisá el resto`
      : 'No encontré filas en ese archivo'
  } catch (err) {
    $('sg_msg').textContent = err.message
  } finally {
    $('sg_analyze').disabled = false
  }
})

$('sg_results').addEventListener('change', (e) => {
  if (e.target.classList.contains('sg-pick')) {
    const idx = Number(e.target.dataset.idx)
    const phone = e.target.value
    sgItems[idx].phone = phone || null
    const check = $('sg_results').querySelector(`.sg-check[data-idx="${idx}"]`)
    if (check) check.checked = Boolean(phone)
  }
})

// "🧪 Probar": manda la plantilla de "ya podés retirarlo" con los datos de
// esa fila a tu propio número de prueba (#sg_testPhone), sin tocar ninguna
// conversación real.
$('sg_results').addEventListener('click', async (e) => {
  const testBtn = e.target.closest('.sg-test')
  if (!testBtn) return
  const idx = Number(testBtn.dataset.idx)
  const item = sgItems[idx]
  const testPhone = $('sg_testPhone').value.trim()
  if (!testPhone) { alert('Escribí primero tu número de prueba, arriba del todo.'); return }
  testBtn.disabled = true
  const textoOriginal = testBtn.textContent
  testBtn.textContent = 'Mandando…'
  try {
    const res = await fetch('/panel/api/seguimiento/test-send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        testPhone,
        nombre: item.plantillaVars?.nombre || '',
        producto: item.plantillaVars?.producto || '',
        guia: item.plantillaVars?.guia || '',
        monto: item.plantillaVars?.monto || '',
      }),
    })
    if (res.status === 401) { window.location.href = '/panel/login'; return }
    const body = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(body.error || 'No se pudo mandar la prueba')
    testBtn.textContent = '✅ Mandada'
  } catch (err) {
    testBtn.textContent = textoOriginal
    alert(err.message)
  } finally {
    testBtn.disabled = false
  }
})

$('sg_confirm').addEventListener('click', async () => {
  const idxs = []
  $('sg_results').querySelectorAll('.sg-check:checked').forEach((box) => {
    const idx = Number(box.dataset.idx)
    const item = sgItems[idx]
    if (item && item.phone && item.etapaNueva) idxs.push(idx)
  })
  if (!idxs.length) { $('sg_confirmMsg').textContent = 'No hay ninguna marcada (o le falta elegir a quién corresponde)'; return }

  $('sg_confirm').disabled = true
  $('sg_confirmMsg').textContent = `Aplicando ${idxs.length}…`
  try {
    const items = idxs.map((i) => {
      const it = sgItems[i]
      return { phone: it.phone, etapaNueva: it.etapaNueva, enviarPlantilla: it.enviarPlantilla, plantillaVars: it.plantillaVars, pendingKey: it.pendingKey }
    })
    const res = await fetch('/panel/api/seguimiento/confirm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items }),
    })
    if (res.status === 401) { window.location.href = '/panel/login'; return }
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || res.statusText)
    const data = await res.json()
    const results = data.results || []
    // Antes esto era un texto chiquito ("Listo: X aplicadas, Y con
    // problema") que se pasaba por alto facil (asi paso la ultima vez: SI se
    // habia mandado, pero no quedo claro). Ahora se distingue "mandada"
    // (fila que SI llevaba plantilla) de "sin mensaje" (las que solo
    // actualizan la etapa, ej. "En camino"/"Entregado", que nunca mandan
    // nada — eso es normal, no un error) y se listan los errores puntuales.
    let mandadas = 0
    let sinMensaje = 0
    const erroresSg = []
    results.forEach((r, i) => {
      const item = sgItems[idxs[i]]
      if (r.ok && item?.enviarPlantilla) mandadas++
      else if (r.ok) sinMensaje++
      else erroresSg.push(`${item?.cliente || r.phone}: ${r.error || 'no se pudo aplicar'}`)
    })
    const resumenSg = [
      mandadas ? `✅ ${mandadas} mandada${mandadas === 1 ? '' : 's'} bien` : '',
      sinMensaje ? `${sinMensaje} solo actualizada${sinMensaje === 1 ? '' : 's'} (sin mensaje, normal)` : '',
      erroresSg.length ? `❌ ${erroresSg.length} con error` : '',
    ].filter(Boolean).join(' · ') || 'Nada para aplicar'
    $('sg_confirmMsg').innerHTML = resumenSg + (erroresSg.length
      ? `<br><span class="help">${erroresSg.slice(0, 5).map(esc).join('<br>')}${erroresSg.length > 5 ? `<br>y ${erroresSg.length - 5} más…` : ''}</span>`
      : '')
    sgItems = []
    $('sg_file').value = ''
    renderSgResults()
    if (state.activeView === 'view-convos') pollConversations()
  } catch (err) {
    $('sg_confirmMsg').textContent = err.message
  } finally {
    $('sg_confirm').disabled = false
  }
})

/* ---------- envio masivo personalizado (variables distintas por cliente) ---------- */
// A diferencia del envio masivo de arriba (mismas variables para todos), acá
// cada fila del Excel manda SUS propios datos. El negocio elige en pb_var1/2/3
// qué columna corresponde a {{1}}, {{2}}, {{3}} de la plantilla ya aprobada.
const PB_CAMPOS = [
  { value: '', label: 'No aplica' },
  { value: 'nombre', label: 'Nombre' },
  { value: 'apellido', label: 'Apellido' },
  { value: 'monto', label: 'Monto' },
]

let pbRows = []

function pbInitVarSelects() {
  ['pb_var1', 'pb_var2', 'pb_var3'].forEach((id, i) => {
    $(id).innerHTML = PB_CAMPOS.map((c) => `<option value="${esc(c.value)}">{{${i + 1}}} = ${esc(c.label)}</option>`).join('')
  })
}
pbInitVarSelects()

function pbRowHtml(row, idx) {
  const invalido = !row.valido
  const motivo = row.motivo === 'sin_telefono' ? 'Sin teléfono: no se puede mandar' : ''
  return `<div class="dp-row" data-idx="${idx}">
    <input type="checkbox" class="pb-check" data-idx="${idx}" ${invalido ? 'disabled' : 'checked'}>
    <div class="dp-info">
      <div><strong>${esc(row.telefono || '(sin teléfono)')}</strong>${row.nombre ? ' — ' + esc(row.nombre) : ''} ${esc(row.apellido || '')}</div>
      <div class="help">${row.monto ? 'Monto: ' + esc(row.monto) : ''} · fila ${esc(row.fila)}</div>
    </div>
    ${invalido ? `<span class="badge badge-warning">${esc(motivo)}</span>` : ''}
  </div>`
}

function renderPbResults() {
  const box = $('pb_results')
  if (!pbRows.length) {
    box.innerHTML = ''
    $('pb_confirmWrap').hidden = true
    return
  }
  box.innerHTML = `<div class="card run-table">${pbRows.map(pbRowHtml).join('')}</div>`
  $('pb_confirmWrap').hidden = false
}

$('pb_analyze').addEventListener('click', async () => {
  const file = $('pb_file').files?.[0]
  if (!file) { $('pb_msg').textContent = 'Elegí el Excel primero'; return }

  const formData = new FormData()
  formData.append('file', file)

  $('pb_analyze').disabled = true
  $('pb_msg').textContent = 'Analizando…'
  try {
    const res = await fetch('/panel/api/broadcasts/personalized/preview', { method: 'POST', body: formData })
    if (res.status === 401) { window.location.href = '/panel/login'; return }
    if (!res.ok) {
      const body = await res.json().catch(() => ({}))
      throw new Error(body.error || res.statusText)
    }
    const data = await res.json()
    pbRows = data.rows || []
    renderPbResults()
    const validas = pbRows.filter((r) => r.valido).length
    $('pb_msg').textContent = pbRows.length
      ? `${pbRows.length} filas · ${validas} listas para mandar${pbRows.length - validas ? `, ${pbRows.length - validas} con problema` : ''}`
      : 'No encontré filas con datos en ese archivo'
  } catch (err) {
    $('pb_msg').textContent = err.message
  } finally {
    $('pb_analyze').disabled = false
  }
})

$('pb_confirm').addEventListener('click', async () => {
  const templateName = $('pb_template').value.trim()
  if (!templateName) { $('pb_confirmMsg').textContent = 'Falta el nombre de la plantilla'; return }
  const order = [$('pb_var1').value, $('pb_var2').value, $('pb_var3').value].filter(Boolean)
  if (!order.length) { $('pb_confirmMsg').textContent = 'Elegí al menos una variable ({{1}}, {{2}}...)'; return }

  const rows = []
  $('pb_results').querySelectorAll('.pb-check:checked').forEach((box) => {
    const idx = Number(box.dataset.idx)
    const row = pbRows[idx]
    if (row && row.valido) rows.push(row)
  })
  if (!rows.length) { $('pb_confirmMsg').textContent = 'No hay ninguna fila marcada para mandar'; return }

  $('pb_confirm').disabled = true
  $('pb_confirmMsg').textContent = `Mandando a ${rows.length} clientes…`
  try {
    const res = await fetch('/panel/api/broadcasts/personalized/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ templateName, languageCode: $('pb_lang').value.trim() || 'es', order, rows }),
    })
    if (res.status === 401) { window.location.href = '/panel/login'; return }
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || res.statusText)
    const data = await res.json()
    const ok = (data.results || []).filter((r) => r.ok).length
    const fallo = (data.results || []).filter((r) => !r.ok).length
    $('pb_confirmMsg').textContent = `Listo: ${ok} enviados${fallo ? `, ${fallo} con problema (revisalos a mano)` : ''}`
    pbRows = []
    $('pb_file').value = ''
    renderPbResults()
  } catch (err) {
    $('pb_confirmMsg').textContent = err.message
  } finally {
    $('pb_confirm').disabled = false
  }
})

/* ---------- simulador ---------- */

function simBubbleInner(m) {
  return `<span class="bubble-text">${esc(m.content).replace(/\n/g, '<br>')}</span>` +
    `<span class="bubble-meta">${ROLE_LABEL[m.role] ?? m.role} · ${fmtTime(m.at)}</span>`
}

function renderSimState(simState) {
  $('simStageLabel').textContent = 'Etapa: ' + stageLabel(simState.stage)

  const box = $('simMessages')
  box.innerHTML = simState.history.length
    ? simState.history.map((m) => `<div class="bubble bubble-${m.role}">${simBubbleInner(m)}</div>`).join('')
    : `<div class="empty-state">
        <div class="icon">🧪</div>
        <div class="title">Probá el bot acá</div>
        <div class="desc">Nada de esto sale por WhatsApp de verdad: es la misma IA y el mismo catálogo, en un chat de prueba.</div>
      </div>`
  box.scrollTop = box.scrollHeight

  const card = simState.card || {}
  const cargados = MEMORY_FIELDS.filter(([col]) => card[col])
  const memoryBox = $('simMemoryCard')
  memoryBox.innerHTML = cargados.length
    ? '<span class="memory-title">El bot recuerda</span>' +
      cargados.map(([col, label]) => `<span class="memory-chip"><b>${esc(label)}:</b> ${esc(card[col])}</span>`).join('')
    : '<span class="memory-title">El bot todavía no anotó nada</span>'
}

async function pollSimulator() {
  if (state.activeView !== 'view-sim') return
  try {
    renderSimState(await api('/simulator'))
  } catch { /* nada que mostrar todavía */ }
}

async function simSendMessage() {
  const input = $('simInput')
  const text = input.value.trim()
  if (!text) return
  input.value = ''
  $('simSend').disabled = true
  try {
    const result = await api('/simulator/message', { method: 'POST', body: JSON.stringify({ text }) })
    renderSimState(result.state)
  } catch (err) {
    showError(err)
  } finally {
    $('simSend').disabled = false
  }
}

$('simSend').addEventListener('click', simSendMessage)
$('simInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') simSendMessage() })

$('sim_sendLoc').addEventListener('click', async () => {
  const lat = Number($('sim_lat').value)
  const lng = Number($('sim_lng').value)
  if (Number.isNaN(lat) || Number.isNaN(lng)) {
    alert('Poné una latitud y longitud válidas')
    return
  }
  try {
    const result = await api('/simulator/location', { method: 'POST', body: JSON.stringify({ lat, lng }) })
    renderSimState(result.state)
  } catch (err) { showError(err) }
})

$('sim_reset').addEventListener('click', async () => {
  try {
    renderSimState(await api('/simulator/reset', { method: 'POST' }))
  } catch (err) { showError(err) }
})

/* ---------- configuración ---------- */

function bindRangeDisplay(rangeId, valId, suffix) {
  const range = $(rangeId)
  const val = $(valId)
  const update = () => { val.textContent = range.value + (suffix || '') }
  range.addEventListener('input', update)
  return update
}

const updateTempDisplay = bindRangeDisplay('cfg_temperature', 'cfg_temperature_val')
const updateHistoryDisplay = bindRangeDisplay('cfg_historyN', 'cfg_historyN_val')
const updateReplyDelayDisplay = bindRangeDisplay('cfg_replyDelay', 'cfg_replyDelay_val', ' s')
const updateMaxWordsDisplay = bindRangeDisplay('cfg_maxWords', 'cfg_maxWords_val', ' palabras')
const updateMaxWordsHardCapDisplay = bindRangeDisplay('cfg_maxWordsHardCap', 'cfg_maxWordsHardCap_val', ' palabras')
const updateMaxPartsDisplay = bindRangeDisplay('cfg_maxParts', 'cfg_maxParts_val', ' mensajes')
const updateSplitMinWordsDisplay = bindRangeDisplay('cfg_splitMinWords', 'cfg_splitMinWords_val', ' palabras')
const updateSplitGapMinDisplay = bindRangeDisplay('cfg_splitGapMin', 'cfg_splitGapMin_val', ' s')
const updateSplitGapMaxDisplay = bindRangeDisplay('cfg_splitGapMax', 'cfg_splitGapMax_val', ' s')

// Calidad del numero de WhatsApp (solo lectura) + interruptor de la guardia.
function renderQualityInfo(s) {
  const q = s.whatsappQuality
  const lines = []
  lines.push(q ? `Número: ${q.event || '-'}${q.currentLimit ? ' · límite ' + q.currentLimit : ''} (${q.at ? new Date(q.at).toLocaleString() : ''})` : 'Meta todavía no avisó cambios de calidad del número.')
  const tq = s.templateQuality || {}
  for (const [name, v] of Object.entries(tq)) lines.push(`Plantilla ${name}: ${v.score || '-'}${v.previous ? ' (antes ' + v.previous + ')' : ''}`)
  const ts = s.templateStatus || {}
  for (const [name, v] of Object.entries(ts)) lines.push(`Plantilla ${name}: estado ${v.event || '-'}`)
  $('cfg_qualityInfo').textContent = lines.join('\n')
  $('cfg_qualityGuard').checked = s.qualityGuardActive === true
}

$('cfg_qualityGuard')?.addEventListener('change', async () => {
  try {
    await api('/settings', { method: 'POST', body: JSON.stringify({ qualityGuardActive: $('cfg_qualityGuard').checked }) })
  } catch (err) {
    showError(err)
  }
})

async function loadSettings() {
  let s
  try { s = await api('/settings') } catch { return }
  $('cfg_botToggle').checked = s.botEnabled !== false
  $('cfg_businessName').value = s.businessName || ''
  $('cfg_saleNotifyPhone').value = s.saleNotifyPhone || ''
  $('cfg_welcome').value = s.welcomeMessage || ''
  $('cfg_knowledge').value = s.knowledgeBase || ''
  $('cfg_dataRequestTemplate').value = s.dataRequestTemplate || ''
  $('cfg_model').value = s.openaiModel || ''
  $('cfg_temperature').value = s.openaiTemperature ?? 0.7
  $('cfg_historyN').value = s.openaiHistoryN ?? 12
  $('cfg_replyDelay').value = Math.round((s.replyDelayMs ?? 8000) / 1000)
  $('cfg_maxWords').value = s.maxWordsPerMessage ?? 30
  $('cfg_maxWordsHardCap').value = s.maxWordsHardCap ?? 90
  $('cfg_maxParts').value = s.maxMessageParts ?? 5
  $('cfg_splitEnabled').checked = s.splitRepliesEnabled !== false
  $('cfg_splitMinWords').value = s.splitMinWords ?? 3
  $('cfg_splitGapMin').value = (s.splitGapMinMs ?? 6000) / 1000
  $('cfg_splitGapMax').value = (s.splitGapMaxMs ?? 9500) / 1000
  $('cfg_audioEnabled').checked = s.audioReplyEnabled !== false
  $('cfg_remarketingEnabled').checked = s.remarketingEnabled !== false
  renderQualityInfo(s)
  $('cfg_remarketingHourStart').value = s.remarketingHourStart ?? 8
  $('cfg_remarketingHourEnd').value = s.remarketingHourEnd ?? 21
  $('cfg_shippingTemplateName').value = s.shippingTemplateName || ''
  $('cfg_shippingTemplateLanguage').value = s.shippingTemplateLanguage || 'es'
  $('cfg_shippingFreeText').value = s.shippingFreeText || ''
  $('cfg_pickupTemplateName').value = s.pickupTemplateName || ''
  $('cfg_pickupTemplateLanguage').value = s.pickupTemplateLanguage || 'es'
  ensureTemplatesLoaded().then((templates) => {
    $('cfg_shippingTemplateList').innerHTML = (templates || []).map((t) => `<option value="${esc(t.name)}"></option>`).join('')
  })
  try { libraryCache = await api('/library') } catch { /* si falla, el selector queda vacío */ }
  initImagePicker('welcomeImage', s.welcomeImageIds)
  updateTempDisplay()
  updateHistoryDisplay()
  updateReplyDelayDisplay()
  updateMaxWordsDisplay()
  updateMaxWordsHardCapDisplay()
  updateMaxPartsDisplay()
  updateSplitMinWordsDisplay()
  updateSplitGapMinDisplay()
  updateSplitGapMaxDisplay()
  $('cfg_msg').textContent = ''
  loadAgenciesMeta()
}

$('cfg_save').addEventListener('click', async () => {
  const body = {
    botEnabled: $('cfg_botToggle').checked,
    businessName: $('cfg_businessName').value.trim(),
    saleNotifyPhone: $('cfg_saleNotifyPhone').value.trim().replace(/\D/g, ''),
    welcomeMessage: $('cfg_welcome').value,
    welcomeImageIds: getImagePickerSelection('welcomeImage'),
    knowledgeBase: $('cfg_knowledge').value,
    dataRequestTemplate: $('cfg_dataRequestTemplate').value,
    openaiModel: $('cfg_model').value.trim(),
    openaiTemperature: Number($('cfg_temperature').value),
    openaiHistoryN: Number($('cfg_historyN').value),
    replyDelayMs: Number($('cfg_replyDelay').value) * 1000,
    maxWordsPerMessage: Number($('cfg_maxWords').value),
    maxWordsHardCap: Number($('cfg_maxWordsHardCap').value),
    maxMessageParts: Number($('cfg_maxParts').value),
    splitRepliesEnabled: $('cfg_splitEnabled').checked,
    splitMinWords: Number($('cfg_splitMinWords').value),
    splitGapMinMs: Math.round(Number($('cfg_splitGapMin').value) * 1000),
    splitGapMaxMs: Math.round(Number($('cfg_splitGapMax').value) * 1000),
    audioReplyEnabled: $('cfg_audioEnabled').checked,
    remarketingEnabled: $('cfg_remarketingEnabled').checked,
    remarketingHourStart: Number($('cfg_remarketingHourStart').value),
    remarketingHourEnd: Number($('cfg_remarketingHourEnd').value),
    shippingTemplateName: $('cfg_shippingTemplateName').value.trim(),
    shippingTemplateLanguage: $('cfg_shippingTemplateLanguage').value.trim() || 'es',
    shippingFreeText: $('cfg_shippingFreeText').value,
    pickupTemplateName: $('cfg_pickupTemplateName').value.trim(),
    pickupTemplateLanguage: $('cfg_pickupTemplateLanguage').value.trim() || 'es',
  }
  $('cfg_save').disabled = true
  try {
    await api('/settings', { method: 'POST', body: JSON.stringify(body) })
    $('cfg_msg').textContent = 'Guardado'
    setTimeout(() => { $('cfg_msg').textContent = '' }, 1600)
  } catch (err) {
    $('cfg_msg').textContent = err.message
  } finally {
    $('cfg_save').disabled = false
  }
})

// Nota: uso ?. aca (a diferencia de otros botones de este archivo) para que
// si por algun motivo este elemento todavia no esta en el DOM (cache vieja
// del panel, etc), esto NO tire un error que corte la ejecucion del resto
// del script (lo cual romperia TODOS los botones que se registran despues
// de esta linea). Paso real que confirmo esta necesidad: un usuario reporto
// que el boton "no hacia nada" al tocarlo, sin ningun error visible.
$('cfg_saleNotifyTestBtn')?.addEventListener('click', async () => {
  const result = $('cfg_saleNotifyTestResult')
  const rawDigits = ($('cfg_saleNotifyPhone').value || '').replace(/\D/g, '')
  // Chequeo rapido del lado del cliente ANTES de mandar nada: el error mas
  // comun de este campo es guardar el numero SIN el codigo de pais (ej. un
  // numero de USA de 10 digitos sin el "1" adelante, o un numero de
  // Venezuela con el 0 local en vez del 58). En ese caso Meta puede aceptar
  // igual la solicitud (sin tirar error) pero el mensaje nunca llega a
  // ningun lado real, que es exactamente lo que ya paso una vez: no salio
  // error pero el mensaje no llego.
  if (rawDigits.length === 10) {
    result.style.color = 'var(--danger, crimson)'
    result.textContent = `El numero "${rawDigits}" tiene 10 digitos: le falta el codigo de pais adelante (ej. anteponer 1 si es de USA, o 58 si es de Venezuela sin el 0). Corregilo, guardá y probá de nuevo.`
    return
  }
  if (rawDigits.length < 10 || rawDigits.length > 15) {
    result.style.color = 'var(--danger, crimson)'
    result.textContent = `El numero "${rawDigits}" no parece completo (tiene ${rawDigits.length} digitos). Revisalo, guardá y probá de nuevo.`
    return
  }
  $('cfg_saleNotifyTestBtn').disabled = true
  result.style.color = ''
  result.textContent = 'Enviando...'
  try {
    const res = await api('/settings/test-sale-notify', { method: 'POST' })
    if (res.ok) {
      result.style.color = 'var(--ok, green)'
      result.textContent = `Enviado a ${res.to} ✅ (si tampoco llega asi, revisa que ese numero le haya escrito "hola" al bot en las ultimas 24h)`
    } else {
      result.style.color = 'var(--danger, crimson)'
      result.textContent = res.error || 'No se pudo mandar'
    }
  } catch (err) {
    result.style.color = 'var(--danger, crimson)'
    result.textContent = err.message
  } finally {
    $('cfg_saleNotifyTestBtn').disabled = false
  }
})

$('backup_download').addEventListener('click', async () => {
  $('backup_download').disabled = true
  $('backup_msg').textContent = 'Generando...'
  try {
    const res = await fetch('/panel/api/backup')
    if (!res.ok) throw new Error('No se pudo generar la copia')
    const blob = await res.blob()
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `chispudos-backup-${new Date().toISOString().slice(0, 10)}.json`
    document.body.appendChild(a)
    a.click()
    a.remove()
    URL.revokeObjectURL(url)
    $('backup_msg').textContent = 'Listo, revisá tus descargas'
    setTimeout(() => { $('backup_msg').textContent = '' }, 2500)
  } catch (err) {
    $('backup_msg').textContent = err.message
  } finally {
    $('backup_download').disabled = false
  }
})

$('csv_download').addEventListener('click', async () => {
  $('csv_download').disabled = true
  $('backup_msg').textContent = 'Generando...'
  try {
    const res = await fetch('/panel/api/export.csv')
    if (!res.ok) throw new Error('No se pudo generar el archivo')
    const blob = await res.blob()
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `chispudos-ventas-${new Date().toISOString().slice(0, 10)}.csv`
    document.body.appendChild(a)
    a.click()
    a.remove()
    URL.revokeObjectURL(url)
    $('backup_msg').textContent = 'Listo, revisá tus descargas'
    setTimeout(() => { $('backup_msg').textContent = '' }, 2500)
  } catch (err) {
    $('backup_msg').textContent = err.message
  } finally {
    $('csv_download').disabled = false
  }
})

/* ---------- limpieza de conversaciones (FASE 3h) ---------- */

function cleanupSelectedStages() {
  return ['nuevo', 'perdido'].filter((stage) => $('cleanup_stage_' + stage).checked)
}

function cleanupSelectedDays() {
  const raw = Number($('cleanup_days').value)
  return Number.isFinite(raw) && raw > 0 ? raw : 0
}

$('cleanup_count').addEventListener('click', async () => {
  const stages = cleanupSelectedStages()
  const days = cleanupSelectedDays()
  $('cleanup_confirm_wrap').hidden = true
  $('cleanup_msg').textContent = ''
  if (!stages.length) {
    $('cleanup_count_msg').textContent = 'Marcá al menos una etapa.'
    return
  }
  $('cleanup_count').disabled = true
  $('cleanup_count_msg').textContent = 'Contando...'
  try {
    const result = await api('/conversations/cleanup-preview?stages=' + encodeURIComponent(stages.join(',')) + '&days=' + encodeURIComponent(days))
    $('cleanup_count_msg').textContent = `${result.count} conversación(es) en esa(s) etapa(s).`
    $('cleanup_confirm_wrap').hidden = result.count === 0
    $('cleanup_confirm').value = ''
  } catch (err) {
    $('cleanup_count_msg').textContent = err.message
  } finally {
    $('cleanup_count').disabled = false
  }
})

$('cleanup_delete').addEventListener('click', async () => {
  const stages = cleanupSelectedStages()
  const days = cleanupSelectedDays()
  if (!stages.length) return
  if ($('cleanup_confirm').value.trim() !== 'BORRAR') {
    $('cleanup_msg').textContent = 'Escribí BORRAR para confirmar.'
    return
  }
  if (!confirm(`¿Seguro? Esto borra para siempre las conversaciones en: ${stages.join(', ')}. No se puede deshacer desde el panel.`)) return
  $('cleanup_delete').disabled = true
  $('cleanup_msg').textContent = 'Borrando...'
  try {
    const result = await api('/conversations/cleanup', {
      method: 'DELETE',
      body: JSON.stringify({ stages, days, confirm: 'BORRAR' }),
    })
    $('cleanup_msg').textContent = `Listo: se borraron ${result.deleted} conversación(es).`
    $('cleanup_count_msg').textContent = ''
    $('cleanup_confirm_wrap').hidden = true
    $('cleanup_confirm').value = ''
    $('cleanup_stage_nuevo').checked = false
    $('cleanup_stage_perdido').checked = false
  } catch (err) {
    $('cleanup_msg').textContent = err.message
  } finally {
    $('cleanup_delete').disabled = false
  }
})

/* ---------- notificaciones push (venta nueva, tipo Shopify) ---------- */

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4)
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/')
  const raw = atob(base64)
  const arr = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i++) arr[i] = raw.charCodeAt(i)
  return arr
}

let swRegistration = null

async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return null
  try {
    swRegistration = await navigator.serviceWorker.register('/panel/sw.js')
    return swRegistration
  } catch (err) {
    console.error('No se pudo registrar el service worker', err)
    return null
  }
}

async function refreshNotifBtn() {
  const btn = $('notif_enable')
  const testBtn = $('notif_test')
  if (!btn) return
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    btn.textContent = 'No disponible en este navegador'
    btn.disabled = true
    return
  }
  if (Notification.permission === 'denied') {
    btn.textContent = 'Bloqueado — habilitalo en los permisos del sitio'
    btn.disabled = true
    return
  }
  const reg = swRegistration || (await navigator.serviceWorker.getRegistration('/panel/'))
  const sub = reg ? await reg.pushManager.getSubscription() : null
  if (sub) {
    btn.textContent = 'Notificaciones activadas en este dispositivo ✓'
    btn.disabled = true
    testBtn.hidden = false
  } else {
    btn.textContent = 'Activar notificaciones en este dispositivo'
    btn.disabled = false
    testBtn.hidden = true
  }
}

$('notif_enable')?.addEventListener('click', async () => {
  const btn = $('notif_enable')
  const msg = $('notif_msg')
  btn.disabled = true
  msg.textContent = 'Activando...'
  try {
    const reg = swRegistration || (await registerServiceWorker())
    if (!reg) throw new Error('El navegador no soporta esto')

    const permission = await Notification.requestPermission()
    if (permission !== 'granted') throw new Error('No diste el permiso de notificaciones')

    const { publicKey } = await fetch('/panel/api/push/public-key').then((r) => r.json())
    const subscription = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(publicKey),
    })
    await fetch('/panel/api/push/subscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subscription }),
    })
    msg.textContent = 'Listo, ya te van a llegar avisos de venta acá.'
    setTimeout(() => { msg.textContent = '' }, 3000)
  } catch (err) {
    msg.textContent = err.message
  } finally {
    await refreshNotifBtn()
  }
})

$('notif_test')?.addEventListener('click', async () => {
  const msg = $('notif_msg')
  msg.textContent = 'Mandando...'
  try {
    const r = await fetch('/panel/api/push/test', { method: 'POST' }).then((r) => r.json())
    msg.textContent = r.sent > 0 ? 'Mandada, revisá tu celular/PC.' : 'No hay dispositivos activados todavía.'
  } catch (err) {
    msg.textContent = 'No se pudo mandar.'
  }
  setTimeout(() => { msg.textContent = '' }, 3000)
})

registerServiceWorker().then(() => refreshNotifBtn())

/* ---------- cobertura de agencias ---------- */

async function loadAgenciesMeta() {
  const box = $('agencies_meta')
  try {
    const meta = await api('/agencies/meta')
    if (!meta.count) {
      box.textContent = 'Todavía no hay agencias cargadas.'
      return
    }
    const fecha = meta.updatedAt ? new Date(meta.updatedAt).toLocaleString('es-VE') : ''
    box.textContent = `${meta.count} agencias cargadas en ${meta.regions} estados/regiones.` + (fecha ? ` Actualizado: ${fecha}.` : '')
  } catch (err) {
    box.textContent = 'No pude leer el listado de agencias.'
  }
}

$('agencies_upload').addEventListener('click', async () => {
  const file = $('agencies_file').files?.[0]
  if (!file) { $('agencies_msg').textContent = 'Elegí un archivo primero'; return }

  const formData = new FormData()
  formData.append('file', file)

  $('agencies_upload').disabled = true
  $('agencies_msg').textContent = 'Importando…'
  try {
    const res = await fetch('/panel/api/agencies/import', { method: 'POST', body: formData })
    if (!res.ok) {
      const body = await res.json().catch(() => ({}))
      throw new Error(body.error || res.statusText)
    }
    const meta = await res.json()
    $('agencies_file').value = ''
    $('agencies_msg').textContent = `Listo: ${meta.count} agencias cargadas`
    setTimeout(() => { $('agencies_msg').textContent = '' }, 2500)
    loadAgenciesMeta()
  } catch (err) {
    $('agencies_msg').textContent = err.message
  } finally {
    $('agencies_upload').disabled = false
  }
})

/* ---------- cupones ---------- */

let couponCache = []

function couponRow(c) {
  const stateBadge = c.active === false
    ? '<span class="badge badge-warning">Pausado</span>'
    : '<span class="badge">Activo</span>'
  return `<div class="coupon-row" data-id="${esc(c.id)}">
    <span class="coupon-code">${esc(c.code)}</span>
    <span class="coupon-discount">${esc(c.discountPercent)}%</span>
    <span class="coupon-desc">${esc(c.description || 'Sin descripción')}</span>
    ${stateBadge}
    <div class="coupon-actions">
      <button class="btn coupon-toggle" type="button">${c.active === false ? 'Activar' : 'Pausar'}</button>
      <button class="btn btn-danger coupon-del" type="button">Borrar</button>
    </div>
  </div>`
}

async function pollCoupons() {
  if (state.activeView !== 'view-coupons') return
  let list
  try { list = await api('/coupons') } catch { return }
  couponCache = list

  $('cp_list').innerHTML = list.length
    ? list.map(couponRow).join('')
    : emptyState('🏷️', 'Todavía no hay cupones', 'Cargá el primero para que el bot lo pueda ofrecer.')

  $('cp_list').querySelectorAll('.coupon-row').forEach((row) => {
    const id = row.dataset.id
    const coupon = couponCache.find((c) => c.id === id)
    row.querySelector('.coupon-toggle').addEventListener('click', async () => {
      try {
        await api('/coupons/' + encodeURIComponent(id), {
          method: 'POST',
          body: JSON.stringify({ active: coupon.active === false }),
        })
        pollCoupons()
      } catch (err) { showError(err) }
    })
    row.querySelector('.coupon-del').addEventListener('click', async () => {
      if (!confirm('¿Borrar este cupón?')) return
      try {
        await api('/coupons/' + encodeURIComponent(id), { method: 'DELETE' })
        pollCoupons()
      } catch (err) { showError(err) }
    })
  })
}

$('cp_save').addEventListener('click', async () => {
  const body = {
    code: $('cp_code').value.trim(),
    discountPercent: Number($('cp_discount').value) || 0,
    description: $('cp_description').value.trim(),
    active: $('cp_active').value === '1',
  }
  if (!body.code) {
    $('cp_msg').textContent = 'Falta el código'
    return
  }
  $('cp_save').disabled = true
  try {
    await api('/coupons', { method: 'POST', body: JSON.stringify(body) })
    $('cp_code').value = ''
    $('cp_discount').value = ''
    $('cp_description').value = ''
    $('cp_active').value = '1'
    $('cp_msg').textContent = 'Cupón agregado'
    setTimeout(() => { $('cp_msg').textContent = '' }, 1600)
    pollCoupons()
  } catch (err) {
    $('cp_msg').textContent = err.message
  } finally {
    $('cp_save').disabled = false
  }
})

/* ---------- arranque ---------- */

// Refresco periodico. Cosas que antes lo hacian pesado en el celular:
//   - seguia corriendo con el panel en segundo plano o la pantalla apagada
//     (ahora se frena y, al volver, refresca al instante);
//   - refrescaba el listado aunque se estuviera en otra pestaña;
//   - el pipeline y DroPanas se pedian enteros cada 4s (ahora cada ~16s,
//     no necesitan mas: no son conversaciones en vivo).
let tickCount = 0
let tickRunning = false
async function tick() {
  if (document.hidden || tickRunning) return
  tickRunning = true
  tickCount++
  const slow = tickCount % 4 === 0
  try {
    const jobs = []
    if (state.activeView === 'view-convos') {
      jobs.push(pollConversations())
      if (state.selectedPhone) jobs.push(loadChat())
    }
    if (state.activeView === 'view-pipeline' && slow) jobs.push(pollPipeline())
    if (state.activeView === 'view-metrics' && slow) jobs.push(pollMetrics())
    if (state.activeView === 'view-products' && slow) jobs.push(pollProducts())
    if (state.activeView === 'view-library' && slow) jobs.push(pollLibrary())
    if (state.activeView === 'view-dropanas-auto' && slow) jobs.push(loadDropanasOrders())
    if (state.activeView === 'view-broadcast') jobs.push(pollBroadcasts())
    if (state.activeView === 'view-sim') jobs.push(pollSimulator())
    if (state.activeView === 'view-coupons' && slow) jobs.push(pollCoupons())
    await Promise.allSettled(jobs)
  } finally {
    tickRunning = false
  }
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) tick()
})

async function boot() {
  await loadStages()
  await loadConvoFirstPage()
  setInterval(tick, POLL_MS)
}

boot()
