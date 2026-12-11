/* ══════════════════════════════════════════════════════════
   Gossip · Registro de activación
   PWA conectada a Google Sheets + Drive vía Apps Script.
   · Flujo de 2 pasos (factura → tenis final) o todo en uno.
   · Cola offline: si el centro no tiene señal, se guarda y sube sola.
   ══════════════════════════════════════════════════════════ */

const API_URL = 'https://script.google.com/macros/s/AKfycbwiaDQnYFGv55Zo0bBg7mf1DcX3rdM_Ls8e5m8qhy-l7Ym5MK8YHSyhNQOQWm2XAGRosA/exec';
const STORE_KEY = 'gossip.v1';
/* Sal diario para que las miniaturas de Drive no queden en caché rota */
const IMG_SALT = new Date().toISOString().slice(0, 10).replace(/-/g, '');

/* ── Estado ─────────────────────────────────────────────── */
const state = {
  pin: '',
  records: [],          // registros confirmados por el servidor
  queue: [],            // registros/actualizaciones pendientes de subir
  date: todayISO(),
  tab: 'registro',
  form: { sexo: '', facturaFoto: null, tenisFoto: null },
  modalRecord: null,
  edit: null,           // { record, sexo, facturaFoto, tenisFoto, quitarTenis }
  deleteTarget: null,
  busy: false
};

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

/* ── Utilidades ─────────────────────────────────────────── */
function todayISO() {
  const d = new Date();
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
}

function nowTime() {
  const d = new Date();
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}

function fmtDateLong(iso) {
  if (!iso) return '';
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('es-DO', { weekday: 'long', day: 'numeric', month: 'long' });
}

function fmtDayShort(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('es-DO', { weekday: 'short' }).replace('.', '');
}

function addDays(iso, delta) {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(y, m - 1, d + delta);
  return [dt.getFullYear(), String(dt.getMonth() + 1).padStart(2, '0'), String(dt.getDate()).padStart(2, '0')].join('-');
}

let toastTimer;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3200);
}

function save() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify({ pin: state.pin, records: state.records, queue: state.queue }));
  } catch (e) { /* cuota llena: seguimos en memoria */ }
}

function load() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return;
    const data = JSON.parse(raw);
    state.records = data.records || [];
    state.queue = data.queue || [];
    if (data.pin) state.pin = data.pin;
  } catch (e) { /* estado corrupto: empezar limpio */ }
}

/* ── Red ────────────────────────────────────────────────── */
async function api(payload, timeoutMs = 60000) {
  if (API_URL.indexOf('http') !== 0) throw new Error('Falta configurar la conexión con Google.');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ ...payload, pin: state.pin }),
      signal: ctrl.signal
    });
    if (!res.ok) throw new Error('Respuesta ' + res.status);
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || 'Error del servidor');
    return data;
  } finally {
    clearTimeout(timer);
  }
}

function photoUrl(fileId) {
  if (!fileId) return '';
  return 'https://drive.google.com/thumbnail?id=' + encodeURIComponent(fileId) + '&sz=w1000&s=' + IMG_SALT;
}

/* Miniatura con respaldos: si un enlace de Drive falla, prueba el siguiente */
function photoTag(fileId, cls, alt, localSrc) {
  if (!fileId && !localSrc) return '';
  const src = localSrc || photoUrl(fileId);
  if (!fileId) {
    return `<img class="${cls}" src="${src}" alt="${alt}" loading="lazy">`;
  }
  const alts = [
    `https://drive.google.com/thumbnail?id=${encodeURIComponent(fileId)}&sz=w600&s=${IMG_SALT}a`,
    `https://drive.google.com/thumbnail?id=${encodeURIComponent(fileId)}&sz=w1000&s=${IMG_SALT}b`
  ];
  const onerr = ` onerror="var f=(this.dataset.fb||'').split('|');if(f[0]){this.src=f.shift();this.dataset.fb=f.join('|');}else{this.onerror=null;}"`;
  return `<img class="${cls}" src="${src}" alt="${alt}" loading="lazy" data-fb="${alts.join('|')}"${onerr}>`;
}

/* ── Fotos ──────────────────────────────────────────────── */
function compressImage(file, maxSide = 1400, quality = 0.82) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('No se pudo leer la foto.'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('Formato de foto no válido.'));
      img.onload = () => {
        let { width, height } = img;
        const scale = Math.min(1, maxSide / Math.max(width, height));
        width = Math.round(width * scale);
        height = Math.round(height * scale);
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, width, height);
        const dataUrl = canvas.toDataURL('image/jpeg', quality);
        resolve({
          data: dataUrl.split(',')[1],
          mime: 'image/jpeg',
          preview: dataUrl,
          kb: Math.round((dataUrl.length * 0.75) / 1024)
        });
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

/* Conecta un input de archivo con una zona de foto */
function wirePhoto({ drop, input, preview, onChange }) {
  const empty = drop.querySelector('.photo-drop-empty');
  const holder = drop.querySelector('.photo-preview');
  const img = preview;

  const open = () => input.click();
  drop.addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    if (holder.hidden) open();
  });
  input.addEventListener('change', async () => {
    const file = input.files && input.files[0];
    if (!file) return;
    try {
      const photo = await compressImage(file);
      img.src = photo.preview;
      empty.hidden = true;
      holder.hidden = false;
      onChange(photo);
    } catch (err) {
      toast(err.message);
    } finally {
      input.value = '';
    }
  });

  return {
    reset() {
      img.removeAttribute('src');
      empty.hidden = false;
      holder.hidden = true;
      onChange(null);
    }
  };
}

/* ── Vista: login ───────────────────────────────────────── */
async function tryLogin(pin) {
  const res = await fetch(API_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify({ action: 'login', pin })
  });
  if (!res.ok) throw new Error('Respuesta ' + res.status);
  return res.json();
}

$('#pin-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const pin = $('#pin-input').value.trim();
  const err = $('#pin-error');
  if (!pin) return;
  err.hidden = true;
  const btn = e.submitter || document.querySelector('#pin-form button');
  btn.disabled = true;
  btn.textContent = 'Entrando…';
  try {
    const data = await tryLogin(pin);
    if (!data.ok) {
      err.hidden = false;
      return;
    }
    state.pin = pin;
    state.records = data.records || [];
    save();
    openApp();
  } catch (netErr) {
    // Sin señal: permite entrar con el PIN ya validado antes en este teléfono
    if (state.pin && state.pin === pin) {
      openApp();
      toast('Sin conexión: trabajando con los datos guardados.');
    } else {
      err.textContent = 'No hay conexión con Google. Revisa la señal e intenta de nuevo.';
      err.hidden = false;
    }
  } finally {
    btn.disabled = false;
    btn.textContent = 'Entrar';
  }
});

$('#pin-quit').addEventListener('click', () => {
  state.pin = '';
  save();
  $('#view-app').hidden = true;
  $('#view-login').hidden = false;
  $('#pin-input').value = '';
});

function openApp() {
  $('#view-login').hidden = true;
  $('#view-app').hidden = false;
  $('#pin-input').value = '';
  switchTab('registro');
  renderAll();
  flushQueue();
}

/* ── Vista: navegación ──────────────────────────────────── */
function switchTab(tab) {
  state.tab = tab;
  ['registro', 'pendientes', 'reporte'].forEach((t) => {
    $('#tab-' + t).hidden = t !== tab;
  });
  $$('.tabbtn').forEach((b) => b.classList.toggle('is-active', b.dataset.tab === tab));
  if (tab === 'reporte') renderReport();
  if (tab === 'pendientes') renderPending();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

$$('.tabbtn').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));
$('#success-pending').addEventListener('click', () => switchTab('pendientes'));

/* ── Vista: formulario ──────────────────────────────────── */
const facturaPhoto = wirePhoto({
  drop: $('#factura-drop'),
  input: $('#factura-input'),
  preview: $('#factura-preview'),
  onChange: (photo) => { state.form.facturaFoto = photo; $('#factura-drop').classList.toggle('has-photo', !!photo); }
});

$('#factura-gal').addEventListener('click', (e) => { e.stopPropagation(); $('#factura-input-gal').click(); });
$('#factura-input-gal').addEventListener('change', (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  $('#factura-input').files = e.target.files;
  $('#factura-input').dispatchEvent(new Event('change'));
  e.target.value = '';
});

const shoePhotoForm = wirePhoto({
  drop: $('#shoe-drop'),
  input: $('#shoe-input'),
  preview: $('#shoe-preview'),
  onChange: (photo) => { state.form.tenisFoto = photo; }
});

$$('.seg').forEach((btn) => btn.addEventListener('click', () => {
  $$('.seg').forEach((b) => b.classList.remove('is-active'));
  btn.classList.add('is-active');
  state.form.sexo = btn.dataset.sex;
}));

function showFormError(msg) {
  const el = $('#form-error');
  el.textContent = msg;
  el.hidden = false;
}

function validateForm() {
  $('#form-error').hidden = true;
  if (!state.form.facturaFoto) return 'Falta la foto de la factura.';
  if (!$('#invoice').value.trim()) return 'Falta el número de factura.';
  if (!$('#name').value.trim()) return 'Falta el nombre.';
  if (!state.form.sexo) return 'Selecciona el sexo.';
  return '';
}

function resetForm() {
  facturaPhoto.reset();
  shoePhotoForm.reset();
  state.form = { sexo: '', facturaFoto: null, tenisFoto: null };
  $('#invoice').value = '';
  $('#name').value = '';
  $$('.seg').forEach((b) => b.classList.remove('is-active'));
  $('#form-error').hidden = true;
  $('#step-form').hidden = false;
  $('#step-shoe').hidden = true;
  $('#step-success').hidden = true;
  $('#save-start').disabled = false;
  $('#save-all').disabled = false;
}

$('#save-start').addEventListener('click', async () => {
  const err = validateForm();
  if (err) return showFormError(err);
  await commitRecord(null);
});

$('#save-all').addEventListener('click', () => {
  const err = validateForm();
  if (err) return showFormError(err);
  $('#shoe-client').textContent = $('#name').value.trim();
  $('#step-form').hidden = true;
  $('#step-shoe').hidden = false;
  window.scrollTo({ top: 0, behavior: 'smooth' });
});

$('#save-shoe-cancel').addEventListener('click', () => {
  $('#step-shoe').hidden = true;
  $('#step-form').hidden = false;
});

$('#save-shoe-confirm').addEventListener('click', () => commitRecord('all'));

$('#success-new').addEventListener('click', () => { resetForm(); switchTab('registro'); });

/* Guarda el registro (con o sin foto del tenis) */
async function commitRecord(mode) {
  const factura = state.form.facturaFoto;
  if (!factura) return showFormError('Falta la foto de la factura.');

  const tenis = mode === 'all' ? state.form.tenisFoto : null;
  const payload = {
    action: 'create',
    fecha: todayISO(),
    hora: nowTime(),
    factura: $('#invoice').value.trim(),
    nombre: $('#name').value.trim(),
    sexo: state.form.sexo,
    facturaFoto: { data: factura.data, mime: factura.mime },
    tenisFoto: tenis ? { data: tenis.data, mime: tenis.mime } : null
  };

  setBusy(true, 'Guardando…');
  const localId = 'local-' + Date.now();
  const optimistic = {
    id: localId,
    fecha: payload.fecha,
    hora: payload.hora,
    factura: payload.factura,
    nombre: payload.nombre,
    sexo: payload.sexo,
    estado: tenis ? 'Terminado' : 'En decoración',
    facturaFileId: '',
    tenisFileId: '',
    localPreview: factura.preview,
    localTenisPreview: tenis ? tenis.preview : '',
    pending: true
  };
  state.records.push(optimistic);
  renderAll();

  try {
    const res = await api(payload);
    const real = res.record;
    state.records = state.records.filter((r) => r.id !== localId);
    state.records.push(real);
    save();
    showSuccess(real, false);
  } catch (e) {
    state.records = state.records.filter((r) => r.id !== localId);
    state.queue.push({ localId, payload, createdAt: Date.now() });
    state.records.push(optimistic);
    save();
    renderAll();
    showSuccess(optimistic, true);
  } finally {
    setBusy(false);
  }
}

function showSuccess(record, queued) {
  $('#step-form').hidden = true;
  $('#step-shoe').hidden = true;
  $('#step-success').hidden = false;
  $('#success-detail').innerHTML = queued
    ? '<strong>' + escapeHtml(record.nombre) + '</strong> quedó guardado en el teléfono.<br>Se subirá solo cuando vuelva la señal.'
    : '<strong>' + escapeHtml(record.nombre) + '</strong> · Factura ' + escapeHtml(record.factura) + '<br>' +
      (record.estado === 'Terminado' ? 'Tenis final incluido.' : 'Pendiente: foto del tenis final.');
  updateSyncChip();
  renderPending();
}

function setBusy(isBusy, label) {
  state.busy = isBusy;
  const a = $('#save-start');
  const b = $('#save-all');
  a.disabled = isBusy;
  b.disabled = isBusy;
  if (isBusy) { a.dataset.label = a.textContent; a.textContent = label || 'Guardando…'; }
  else if (a.dataset.label) { a.textContent = a.dataset.label; delete a.dataset.label; }
}

/* ── Subida de cola offline ─────────────────────────────── */
let flushing = false;
async function flushQueue() {
  if (flushing || !state.queue.length || !navigator.onLine) return;
  flushing = true;
  updateSyncChip();
  const remaining = [];
  for (const item of state.queue) {
    try {
      const res = await api(item.payload);
      const real = res.record;
      state.records = state.records.filter((r) => r.id !== item.localId && r.id !== real.id);
      state.records.push(real);
    } catch (e) {
      remaining.push(item);
    }
  }
  state.queue = remaining;
  save();
  renderAll();
  flushing = false;
  updateSyncChip();
}

window.addEventListener('online', () => { flushQueue(); });
setInterval(() => { if (state.pin && state.queue.length) flushQueue(); }, 45000);

function updateSyncChip() {
  const chip = $('#sync-chip');
  const n = state.queue.length;
  if (!n) { chip.hidden = true; return; }
  chip.hidden = false;
  chip.className = 'chip chip--warn';
  chip.textContent = n + ' sin subir';
}

/* ── Pendientes ─────────────────────────────────────────── */
function pendingRecords() {
  return state.records
    .filter((r) => r.estado !== 'Terminado')
    .sort((a, b) => (a.fecha + a.hora).localeCompare(b.fecha + b.hora));
}

function renderPending() {
  const list = $('#pend-list');
  const items = pendingRecords();
  const badge = $('#pend-badge');
  badge.hidden = !items.length;
  badge.textContent = items.length;
  $('#pend-sub').textContent = items.length
    ? items.length + (items.length === 1 ? ' cliente esperando la foto del tenis final.' : ' clientes esperando la foto del tenis final.')
    : 'Clientes esperando la foto del tenis final.';

  if (!items.length) {
    list.innerHTML = '<div class="empty">Todo al día.<br>No hay clientes pendientes de foto final.</div>';
    return;
  }

  list.innerHTML = items.map((r) => {
    const thumb = photoTag(r.facturaFileId, 'pend-thumb', '', r.localPreview);
    const isToday = r.fecha === todayISO();
    return `
      <article class="pend-card">
        ${thumb}
        <div class="pend-body">
          <div class="pend-name">${escapeHtml(r.nombre)}</div>
          <div class="pend-meta">
            <span class="pend-tag">Factura ${escapeHtml(r.factura)}</span>
            <span>${escapeHtml(r.sexo)}</span>
            <span>${isToday ? escapeHtml(r.hora) : escapeHtml(fmtDateLong(r.fecha))}</span>
            ${r.pending ? '<span class="pend-tag">Sin subir</span>' : ''}
          </div>
          <div class="day-actions">
            <button class="btn btn--primary btn--sm" data-shoe="${r.id}">Foto del tenis</button>
            <button class="btn btn--ghost btn--sm" data-edit="${r.id}">Editar</button>
            <button class="btn btn--danger-ghost btn--sm" data-del="${r.id}">Borrar</button>
          </div>
        </div>
      </article>`;
  }).join('');

  list.querySelectorAll('[data-shoe]').forEach((btn) => {
    btn.addEventListener('click', () => openShoeModal(btn.dataset.shoe));
  });
  list.querySelectorAll('[data-edit]').forEach((btn) => {
    btn.addEventListener('click', () => openEditModal(btn.dataset.edit));
  });
  list.querySelectorAll('[data-del]').forEach((btn) => {
    btn.addEventListener('click', () => askDelete(btn.dataset.del));
  });
}

/* ── Modal tenis ────────────────────────────────────────── */
const modalPhoto = wirePhoto({
  drop: $('#modal-drop'),
  input: $('#modal-input'),
  preview: $('#modal-preview'),
  onChange: (photo) => {
    state.form.modalFoto = photo;
    $('#modal-save').disabled = !photo;
  }
});

function openShoeModal(id) {
  const record = state.records.find((r) => r.id === id);
  if (!record) return;
  state.modalRecord = record;
  state.form.modalFoto = null;
  modalPhoto.reset();
  $('#modal-save').disabled = true;
  $('#modal-name').textContent = record.nombre;
  $('#modal-kicker').textContent = 'Tenis final · Factura ' + record.factura;
  $('#modal-sub').textContent = record.fecha === todayISO()
    ? 'Ingresó a las ' + record.hora + '.'
    : 'Registro del ' + fmtDateLong(record.fecha) + '.';
  $('#modal').hidden = false;
}

$('#modal-close').addEventListener('click', () => { $('#modal').hidden = true; });
$('#modal').addEventListener('click', (e) => { if (e.target.id === 'modal') $('#modal').hidden = true; });

$('#modal-save').addEventListener('click', async () => {
  const record = state.modalRecord;
  const photo = state.form.modalFoto;
  if (!record || !photo) return;
  const btn = $('#modal-save');
  btn.disabled = true;
  btn.textContent = 'Guardando…';

  try {
    if (record.pending) {
      // Aún no existe en Sheets: se completa el registro en cola
      const item = state.queue.find((q) => q.localId === record.id);
      if (item) {
        item.payload.tenisFoto = { data: photo.data, mime: photo.mime };
        record.estado = 'Terminado';
        record.localTenisPreview = photo.preview;
      }
      save();
      toast('Foto guardada en el teléfono. Se subirá con la señal.');
    } else {
      const res = await api({ action: 'tenis', id: record.id, tenisFoto: { data: photo.data, mime: photo.mime } });
      record.estado = res.record.estado;
      record.tenisFileId = res.record.tenisFileId;
      save();
      toast('Tenis final guardado.');
    }
    $('#modal').hidden = true;
    renderAll();
  } catch (e) {
    toast('No se pudo guardar. Quedó la foto en pantalla, intenta otra vez.');
    btn.disabled = false;
  } finally {
    btn.textContent = 'Guardar foto';
  }
});

/* ── Editar registro ────────────────────────────────────── */
function showEditError(msg) {
  const el = $('#edit-error');
  el.textContent = msg;
  el.hidden = false;
}

/* Pinta la miniatura y la nota de una de las dos fotos del formulario */
function paintEditPhoto(kind) {
  const r = state.edit.record;
  const isFactura = kind === 'factura';
  const box = isFactura ? $('#edit-factura-img') : $('#edit-tenis-img');
  const note = isFactura ? $('#edit-factura-note') : $('#edit-tenis-note');
  const removeBtn = $('#edit-tenis-remove');
  const picked = isFactura ? state.edit.facturaFoto : state.edit.tenisFoto;

  let html = '';
  let label = 'Sin foto';

  if (isFactura) {
    const src = picked ? picked.preview : (r.localPreview || photoUrl(r.facturaFileId));
    if (src) html = picked
      ? `<img src="${src}" alt="Factura">`
      : photoTag(r.facturaFileId, '', 'Factura', r.localPreview);
    note.textContent = picked ? 'Foto nueva lista para guardar' : 'Se mantiene la actual';
  } else {
    if (state.edit.quitarTenis) {
      label = 'Sin foto final';
      note.textContent = 'Se quitará al guardar';
    } else if (picked) {
      html = `<img src="${picked.preview}" alt="Tenis final">`;
      note.textContent = 'Foto nueva lista para guardar';
    } else if (r.localTenisPreview || r.tenisFileId) {
      html = photoTag(r.tenisFileId, '', 'Tenis final', r.localTenisPreview);
      note.textContent = 'Se mantiene la actual';
    } else {
      label = 'Sin foto final';
      note.textContent = 'Sin foto final';
    }
    removeBtn.hidden = !(r.localTenisPreview || r.tenisFileId) || state.edit.quitarTenis;
  }

  box.classList.toggle('edit-photo--empty', !html);
  box.innerHTML = html || `<span>${label}</span>`;
}

function openEditModal(id) {
  const record = state.records.find((r) => r.id === id);
  if (!record) return;
  state.edit = { record, sexo: record.sexo, facturaFoto: null, tenisFoto: null, quitarTenis: false };

  $('#edit-kicker').textContent = 'Corregir registro' + (record.id.indexOf('local-') === 0 ? '' : ' · ' + record.id);
  $('#edit-title').textContent = record.nombre;
  $('#edit-name').value = record.nombre;
  $('#edit-invoice').value = record.factura;
  $('#edit-date').value = record.fecha;
  $$('[data-edit-sex]').forEach((b) => b.classList.toggle('is-active', b.dataset.editSex === record.sexo));
  $('#edit-error').hidden = true;
  paintEditPhoto('factura');
  paintEditPhoto('tenis');
  $('#edit-modal').hidden = false;
}

function closeEditModal() {
  $('#edit-modal').hidden = true;
  state.edit = null;
}

$('#edit-close').addEventListener('click', closeEditModal);
$('#edit-cancel').addEventListener('click', closeEditModal);
$('#edit-modal').addEventListener('click', (e) => { if (e.target.id === 'edit-modal') closeEditModal(); });

$$('[data-edit-sex]').forEach((btn) => btn.addEventListener('click', () => {
  if (!state.edit) return;
  state.edit.sexo = btn.dataset.editSex;
  $$('[data-edit-sex]').forEach((b) => b.classList.toggle('is-active', b === btn));
}));

$('#edit-factura-btn').addEventListener('click', () => $('#edit-factura-input').click());
$('#edit-tenis-btn').addEventListener('click', () => $('#edit-tenis-input').click());

$('#edit-factura-input').addEventListener('change', async (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file || !state.edit) return;
  try {
    state.edit.facturaFoto = await compressImage(file);
    paintEditPhoto('factura');
  } catch (err) { toast(err.message); } finally { e.target.value = ''; }
});

$('#edit-tenis-input').addEventListener('change', async (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file || !state.edit) return;
  try {
    state.edit.tenisFoto = await compressImage(file);
    state.edit.quitarTenis = false;
    paintEditPhoto('tenis');
  } catch (err) { toast(err.message); } finally { e.target.value = ''; }
});

$('#edit-tenis-remove').addEventListener('click', () => {
  if (!state.edit) return;
  state.edit.tenisFoto = null;
  state.edit.quitarTenis = true;
  paintEditPhoto('tenis');
});

$('#edit-save').addEventListener('click', async () => {
  if (!state.edit) return;
  const record = state.edit.record;
  const nombre = $('#edit-name').value.trim();
  const factura = $('#edit-invoice').value.trim();
  const sexo = state.edit.sexo;
  const fecha = $('#edit-date').value || record.fecha;

  $('#edit-error').hidden = true;
  if (!nombre) return showEditError('Falta el nombre.');
  if (!factura) return showEditError('Falta el número de factura.');
  if (!sexo) return showEditError('Selecciona el sexo.');

  const btn = $('#edit-save');
  btn.disabled = true;
  btn.textContent = 'Guardando…';

  try {
    if (record.pending) {
      /* Aún vive en la cola del teléfono: se corrige ahí mismo */
      const item = state.queue.find((q) => q.localId === record.id);
      if (!item) throw new Error('El registro ya no está en la cola.');
      item.payload.factura = factura;
      item.payload.nombre = nombre;
      item.payload.sexo = sexo;
      item.payload.fecha = fecha;
      if (state.edit.facturaFoto) {
        item.payload.facturaFoto = { data: state.edit.facturaFoto.data, mime: state.edit.facturaFoto.mime };
        record.localPreview = state.edit.facturaFoto.preview;
      }
      if (state.edit.tenisFoto) {
        item.payload.tenisFoto = { data: state.edit.tenisFoto.data, mime: state.edit.tenisFoto.mime };
        record.localTenisPreview = state.edit.tenisFoto.preview;
      } else if (state.edit.quitarTenis) {
        item.payload.tenisFoto = null;
        record.localTenisPreview = '';
      }
      Object.assign(record, {
        nombre, factura, sexo, fecha,
        estado: item.payload.tenisFoto ? 'Terminado' : 'En decoración'
      });
      save();
      renderAll();
      closeEditModal();
      toast('Cambios guardados en el teléfono. Se subirán con la señal.');
    } else {
      const payload = { action: 'update', id: record.id, nombre, factura, sexo, fecha };
      if (state.edit.facturaFoto) payload.facturaFoto = { data: state.edit.facturaFoto.data, mime: state.edit.facturaFoto.mime };
      if (state.edit.tenisFoto) payload.tenisFoto = { data: state.edit.tenisFoto.data, mime: state.edit.tenisFoto.mime };
      else if (state.edit.quitarTenis) payload.quitarTenis = true;

      const res = await api(payload);
      Object.assign(record, res.record);
      delete record.localPreview;
      delete record.localTenisPreview;
      save();
      renderAll();
      closeEditModal();
      toast('Registro actualizado.');
    }
  } catch (err) {
    showEditError('No se pudo guardar: ' + err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Guardar cambios';
  }
});

/* ── Borrar registro ────────────────────────────────────── */
function askDelete(id) {
  const record = state.records.find((r) => r.id === id);
  if (!record) return;
  state.deleteTarget = record;
  $('#confirm-title').textContent = '¿Borrar el registro de ' + record.nombre + '?';
  $('#confirm-text').textContent =
    'Factura ' + record.factura + '. Se quita del reporte y se borran sus fotos. No se puede deshacer.';
  const btn = $('#confirm-yes');
  btn.disabled = false;
  btn.textContent = 'Sí, borrar';
  $('#confirm-modal').hidden = false;
}

$('#confirm-no').addEventListener('click', () => {
  $('#confirm-modal').hidden = true;
  state.deleteTarget = null;
});
$('#confirm-modal').addEventListener('click', (e) => {
  if (e.target.id === 'confirm-modal') {
    $('#confirm-modal').hidden = true;
    state.deleteTarget = null;
  }
});

$('#confirm-yes').addEventListener('click', async () => {
  const record = state.deleteTarget;
  if (!record) return;
  const btn = $('#confirm-yes');
  btn.disabled = true;
  btn.textContent = 'Borrando…';

  try {
    if (record.pending) {
      state.queue = state.queue.filter((q) => q.localId !== record.id);
    } else {
      await api({ action: 'delete', id: record.id });
    }
    state.records = state.records.filter((r) => r.id !== record.id);
    save();
    renderAll();
    $('#confirm-modal').hidden = true;
    state.deleteTarget = null;
    toast('Registro borrado.');
  } catch (err) {
    toast('No se pudo borrar: ' + err.message);
    btn.disabled = false;
    btn.textContent = 'Sí, borrar';
  }
});

/* ── Reporte ────────────────────────────────────────────── */
$('#report-date').value = state.date;
$('#report-date').addEventListener('change', (e) => {
  state.date = e.target.value || todayISO();
  renderReport();
});

function recordsFor(iso) {
  return state.records.filter((r) => r.fecha === iso).sort((a, b) => a.hora.localeCompare(b.hora));
}

function renderReport() {
  const list = recordsFor(state.date);
  const f = list.filter((r) => r.sexo === 'Femenino').length;
  const m = list.filter((r) => r.sexo === 'Masculino').length;
  const pend = list.filter((r) => r.estado !== 'Terminado').length;

  $('#kpi-total').textContent = list.length;
  $('#kpi-f').textContent = f;
  $('#kpi-m').textContent = m;
  $('#kpi-pend').textContent = pend;
  $('#day-title').textContent = 'Registros del ' + fmtDateLong(state.date);

  // Gráfico de 7 días
  const days = [];
  for (let i = 6; i >= 0; i--) {
    const iso = addDays(todayISO(), -i);
    days.push({ iso, count: recordsFor(iso).length });
  }
  const max = Math.max(1, ...days.map((d) => d.count));
  $('#week-chart').innerHTML = days.map((d) => `
    <div class="chart-col ${d.iso === todayISO() ? 'is-today' : ''}">
      <span class="chart-val">${d.count || ''}</span>
      <div class="chart-bar" style="height:${Math.round((d.count / max) * 84) + 3}px"></div>
      <span class="chart-day">${escapeHtml(fmtDayShort(d.iso))}</span>
    </div>`).join('');

  // Lista del día
  $('#day-list').innerHTML = list.length ? list.map((r) => {
    const facturaSrc = photoTag(r.facturaFileId, 'day-photo', 'Factura', r.localPreview);
    const tenisSrc = r.localTenisPreview || r.tenisFileId
      ? photoTag(r.tenisFileId, 'day-photo', 'Tenis final', r.localTenisPreview)
      : '<div class="day-photo day-photo--empty">Sin tenis</div>';
    return `
      <article class="day-card">
        <div class="day-photos">
          ${facturaSrc}
          ${tenisSrc}
        </div>
        <div class="day-body">
          <div class="day-name">${escapeHtml(r.nombre)}</div>
          <div class="day-meta">Factura ${escapeHtml(r.factura)} · ${escapeHtml(r.sexo)} · ${escapeHtml(r.hora)}</div>
          <div class="day-meta">${r.estado === 'Terminado' ? 'Tenis final listo' : 'Pendiente foto final'}</div>
          <div class="day-actions">
            ${r.estado !== 'Terminado' ? `<button class="btn btn--outline btn--sm" data-shoe="${r.id}">Agregar tenis</button>` : ''}
            <button class="btn btn--ghost btn--sm" data-edit="${r.id}">Editar</button>
            <button class="btn btn--danger-ghost btn--sm" data-del="${r.id}">Borrar</button>
          </div>
        </div>
      </article>`;
  }).join('') : '<div class="empty">Aún no hay registros para este día.</div>';

  $('#day-list').querySelectorAll('[data-shoe]').forEach((btn) => {
    btn.addEventListener('click', () => openShoeModal(btn.dataset.shoe));
  });
  $('#day-list').querySelectorAll('[data-edit]').forEach((btn) => {
    btn.addEventListener('click', () => openEditModal(btn.dataset.edit));
  });
  $('#day-list').querySelectorAll('[data-del]').forEach((btn) => {
    btn.addEventListener('click', () => askDelete(btn.dataset.del));
  });
}

/* ── CSV ────────────────────────────────────────────────── */
$('#btn-csv').addEventListener('click', () => {
  const list = recordsFor(state.date);
  if (!list.length) return toast('No hay registros ese día.');
  const rows = [['Fecha', 'Hora', 'Factura', 'Nombre', 'Sexo', 'Estado', 'Foto factura', 'Foto tenis']];
  list.forEach((r) => rows.push([
    r.fecha, r.hora, r.factura, r.nombre, r.sexo, r.estado,
    r.facturaFileId ? 'https://drive.google.com/file/d/' + r.facturaFileId + '/view' : '',
    r.tenisFileId ? 'https://drive.google.com/file/d/' + r.tenisFileId + '/view' : ''
  ]));
  const csv = rows.map((row) => row.map((cell) => '"' + String(cell).replace(/"/g, '""') + '"').join(',')).join('\r\n');
  const blob = new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8;' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'Gossip_' + state.date + '.csv';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
});

/* ── Resumen imprimible / PDF ────────────────────────────── */
$('#btn-share').addEventListener('click', async () => {
  const list = recordsFor(state.date);
  if (!list.length) return toast('No hay registros ese día.');
  const f = list.filter((r) => r.sexo === 'Femenino').length;
  const m = list.filter((r) => r.sexo === 'Masculino').length;
  const pend = list.filter((r) => r.estado !== 'Terminado').length;

  const rows = list.map((r) => {
    const facturaSrc = r.localPreview || photoUrl(r.facturaFileId);
    const tenisSrc = r.localTenisPreview || photoUrl(r.tenisFileId);
    return `<tr>
      <td>${escapeHtml(r.hora)}</td>
      <td>${escapeHtml(r.factura)}</td>
      <td>${escapeHtml(r.nombre)}</td>
      <td>${escapeHtml(r.sexo)}</td>
      <td>${r.estado === 'Terminado' ? 'Listo' : 'Pendiente'}</td>
      <td>${photoTag(r.facturaFileId, '', '', r.localPreview)}</td>
      <td>${tenisSrc ? photoTag(r.tenisFileId, '', '', r.localTenisPreview) : '—'}</td>
    </tr>`;
  }).join('');

  $('#print-sheet').innerHTML = `
    <div class="print-head">
      <img src="assets/logo-magenta.png" alt="Gossip">
      <div>
        <strong>Reporte de activación</strong><br>
        ${escapeHtml(fmtDateLong(state.date))}<br>
        Generado ${new Date().toLocaleString('es-DO')}
      </div>
    </div>
    <div class="print-kpis">
      <div class="print-kpi"><b>${list.length}</b><span>Personas</span></div>
      <div class="print-kpi"><b>${f}</b><span>Femenino</span></div>
      <div class="print-kpi"><b>${m}</b><span>Masculino</span></div>
      <div class="print-kpi"><b>${pend}</b><span>Sin foto final</span></div>
    </div>
    <table class="print-table">
      <thead><tr><th>Hora</th><th>Factura</th><th>Nombre</th><th>Sexo</th><th>Estado</th><th>Factura</th><th>Tenis final</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>`;

  // Espera a que carguen las miniaturas antes de abrir el diálogo
  const imgs = Array.from($('#print-sheet').querySelectorAll('img'));
  await Promise.all(imgs.map((img) => (img.complete ? null : new Promise((res) => {
    img.onload = img.onerror = res;
    setTimeout(res, 6000);
  }))));
  window.print();
});

/* ── Render general ─────────────────────────────────────── */
function renderAll() {
  updateSyncChip();
  renderPending();
  if (state.tab === 'reporte') renderReport();
}

function escapeHtml(str) {
  return String(str == null ? '' : str).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[c]);
}

/* ── Arranque ───────────────────────────────────────────── */
load();
if (state.pin) {
  $('#pin-input').value = state.pin;
}
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  });
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.pin) flushQueue();
});
