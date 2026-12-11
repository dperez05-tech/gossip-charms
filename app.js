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

/* ── Reporte PDF (datos y fotos de cada cliente) ─────────── */
const PDF = {
  wine: [149, 38, 41],
  pink: [252, 201, 210],
  cream: [248, 244, 239],
  ink: [43, 30, 31],
  muted: [126, 98, 100],
  line: [226, 214, 213],
  ok: [39, 116, 84],
  warn: [170, 108, 20]
};

const photoCache = new Map();

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('No se pudo cargar la foto'));
    img.src = src;
  });
}

/* Convierte una foto (Drive o local) en JPEG liviano para el PDF. */
async function imageForPdf(src, maxSide = 1100) {
  if (!src) return null;
  if (photoCache.has(src)) return photoCache.get(src);
  const img = await loadImage(src);
  let w = img.naturalWidth || img.width;
  let h = img.naturalHeight || img.height;
  if (!w || !h) throw new Error('Foto vacía');
  const scale = Math.min(1, maxSide / Math.max(w, h));
  w = Math.round(w * scale);
  h = Math.round(h * scale);
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(img, 0, 0, w, h);
  const out = { data: canvas.toDataURL('image/jpeg', 0.86), w, h };
  photoCache.set(src, out);
  return out;
}

function drivePhotoSrc(fileId) {
  return 'https://lh3.googleusercontent.com/d/' + encodeURIComponent(fileId) + '=w1200';
}

async function recordPhotosPdf(r) {
  const facturaSrc = r.localPreview || (r.facturaFileId ? drivePhotoSrc(r.facturaFileId) : '');
  const tenisSrc = r.localTenisPreview || (r.tenisFileId ? drivePhotoSrc(r.tenisFileId) : '');
  const [factura, tenis] = await Promise.all([
    imageForPdf(facturaSrc).catch(() => null),
    imageForPdf(tenisSrc).catch(() => null)
  ]);
  return { factura, tenis };
}

function paintRect(doc, x, y, w, h, color) {
  doc.setFillColor(color[0], color[1], color[2]);
  doc.rect(x, y, w, h, 'F');
}

function wrapText(doc, text, x, y, maxW, lineH) {
  const lines = doc.splitTextToSize(String(text || ''), maxW);
  lines.forEach((line, i) => doc.text(line, x, y + i * lineH));
  return y + lines.length * lineH;
}

async function buildReportPdf(list, onProgress) {
  if (!window.jspdf || !window.jspdf.jsPDF) throw new Error('Falta la librería del PDF.');
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF({ unit: 'mm', format: 'a4', compress: true });
  const W = 210;
  const M = 16;
  const innerW = W - M * 2;

  const fem = list.filter((r) => r.sexo === 'Femenino').length;
  const mas = list.filter((r) => r.sexo === 'Masculino').length;
  const pend = list.filter((r) => r.estado !== 'Terminado').length;

  /* Logo */
  try {
    const img = await loadImage('logo-pink.png');
    const c = document.createElement('canvas');
    c.width = img.naturalWidth;
    c.height = img.naturalHeight;
    c.getContext('2d').drawImage(img, 0, 0);
    state.pdfLogo = c.toDataURL('image/png');
    state.pdfLogoRatio = img.naturalHeight / img.naturalWidth;
  } catch (e) {
    state.pdfLogo = null;
  }

  /* ── Portada ── */
  paintRect(doc, 0, 0, W, 62, PDF.wine);
  if (state.pdfLogo) {
    const lw = 40;
    doc.addImage(state.pdfLogo, 'PNG', M, 13, lw, lw * (state.pdfLogoRatio || 0.4));
  }
  doc.setTextColor(252, 201, 210);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(10);
  doc.text('REGISTRO DE ACTIVACIÓN', M, 44);

  doc.setTextColor(255, 255, 255);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(20);
  doc.text('Reporte del día', M, 52);

  /* Fecha y generado */
  doc.setTextColor(PDF.ink[0], PDF.ink[1], PDF.ink[2]);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(15);
  doc.text(fmtDateLong(state.date), M, 76);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.setTextColor(PDF.muted[0], PDF.muted[1], PDF.muted[2]);
  doc.text('Generado el ' + new Date().toLocaleString('es-DO'), M, 82);

  /* KPIs */
  const gap = 5;
  const kw = (innerW - gap * 3) / 4;
  const kpis = [
    { n: list.length, label: 'Personas' },
    { n: fem, label: 'Femenino' },
    { n: mas, label: 'Masculino' },
    { n: pend, label: 'Sin foto final' }
  ];
  kpis.forEach((k, i) => {
    const x = M + i * (kw + gap);
    paintRect(doc, x, 90, kw, 26, PDF.cream);
    doc.setTextColor(PDF.wine[0], PDF.wine[1], PDF.wine[2]);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(20);
    doc.text(String(k.n), x + 5, 105);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8.5);
    doc.setTextColor(PDF.muted[0], PDF.muted[1], PDF.muted[2]);
    doc.text(k.label, x + 5, 111);
  });

  /* Índice de clientes */
  let y = 130;
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(11);
  doc.setTextColor(PDF.ink[0], PDF.ink[1], PDF.ink[2]);
  doc.text('Clientes del día', M, y);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8.5);
  doc.setTextColor(PDF.muted[0], PDF.muted[1], PDF.muted[2]);
  doc.text('Cada cliente aparece en su propia página con la foto de la factura y la del producto terminado.', M, y + 4.5);
  y += 13;

  const cols = [M + 3, M + 12, M + 92, M + 128, M + 158];
  const rowH = 7.6;
  const head = () => {
    paintRect(doc, M, y - 5, innerW, rowH, PDF.wine);
    doc.setTextColor(252, 201, 210);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8.5);
    doc.text('#', cols[0], y);
    doc.text('Nombre', cols[1], y);
    doc.text('Factura', cols[2], y);
    doc.text('Hora', cols[3], y);
    doc.text('Estado', cols[4], y);
    y += rowH;
  };
  head();

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  list.forEach((r, i) => {
    if (y > 272) {
      doc.addPage();
      y = 22;
      head();
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(9);
    }
    if (i % 2 === 1) paintRect(doc, M, y - 5, innerW, rowH, PDF.cream);
    doc.setTextColor(PDF.ink[0], PDF.ink[1], PDF.ink[2]);
    doc.text(String(i + 1), cols[0], y);
    doc.text(doc.splitTextToSize(r.nombre || '—', 78)[0], cols[1], y);
    doc.text(String(r.factura || '—'), cols[2], y);
    doc.text(String(r.hora || ''), cols[3], y);
    doc.setTextColor(
      r.estado === 'Terminado' ? PDF.ok[0] : PDF.warn[0],
      r.estado === 'Terminado' ? PDF.ok[1] : PDF.warn[1],
      r.estado === 'Terminado' ? PDF.ok[2] : PDF.warn[2]
    );
    doc.text(r.estado === 'Terminado' ? 'Terminado' : 'En decoración', cols[4], y);
    y += rowH;
  });

  /* ── Una página por cliente ── */
  for (let i = 0; i < list.length; i++) {
    const r = list[i];
    if (onProgress) onProgress(i + 1, list.length);
    const photos = await recordPhotosPdf(r);

    doc.addPage();
    const PW = 210;
    const PH = 297;

    paintRect(doc, 0, 0, PW, 3, PDF.wine);

    // Cabecera: código + estado
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(9);
    doc.setTextColor(PDF.wine[0], PDF.wine[1], PDF.wine[2]);
    doc.text(String(r.id || ''), M, 18);

    const listo = r.estado === 'Terminado';
    const chipW = 34;
    const chipX = PW - M - chipW;
    doc.setFillColor(...(listo ? PDF.ok : PDF.warn));
    doc.roundedRect(chipX, 12.5, chipW, 7.5, 3.5, 3.5, 'F');
    doc.setTextColor(255, 255, 255);
    doc.setFontSize(8);
    doc.text(listo ? 'TERMINADO' : 'EN DECORACIÓN', chipX + chipW / 2, 17.4, { align: 'center' });

    // Nombre
    doc.setTextColor(PDF.ink[0], PDF.ink[1], PDF.ink[2]);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(19);
    const nameEnd = wrapText(doc, r.nombre || 'Sin nombre', M, 32, innerW - 4, 8);

    // Datos
    const infoY = Math.max(nameEnd + 6, 42);
    const items = [
      { label: 'No. FACTURA', value: r.factura || '—' },
      { label: 'SEXO', value: r.sexo || '—' },
      { label: 'FECHA', value: r.fecha || '—' },
      { label: 'HORA', value: r.hora || '—' }
    ];
    const half = innerW / 2;
    items.forEach((it, idx) => {
      const col = idx % 2;
      const row = Math.floor(idx / 2);
      const x = M + col * half;
      const yy = infoY + row * 17;
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(7.5);
      doc.setTextColor(PDF.muted[0], PDF.muted[1], PDF.muted[2]);
      doc.text(it.label, x, yy);
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(12);
      doc.setTextColor(PDF.ink[0], PDF.ink[1], PDF.ink[2]);
      doc.text(String(it.value), x, yy + 6.5);
      doc.setDrawColor(PDF.line[0], PDF.line[1], PDF.line[2]);
      doc.setLineWidth(0.2);
      doc.line(x, yy + 9.5, x + half - 8, yy + 9.5);
    });

    /* Fotos */
    const boxTop = infoY + 44;
    const boxGap = 6;
    const boxW = (innerW - boxGap) / 2;
    const boxH = PH - boxTop - 24;

    const drawBox = (x, label, photo, emptyText) => {
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(8);
      doc.setTextColor(PDF.wine[0], PDF.wine[1], PDF.wine[2]);
      doc.text(label, x, boxTop - 3);

      paintRect(doc, x, boxTop, boxW, boxH, PDF.cream);

      if (photo) {
        const pad = 3;
        const maxW = boxW - pad * 2;
        const maxH = boxH - pad * 2;
        const ratio = Math.min(maxW / photo.w, maxH / photo.h);
        const iw = photo.w * ratio;
        const ih = photo.h * ratio;
        doc.addImage(photo.data, 'JPEG', x + (boxW - iw) / 2, boxTop + (boxH - ih) / 2, iw, ih, undefined, 'FAST');
        doc.setDrawColor(PDF.line[0], PDF.line[1], PDF.line[2]);
        doc.setLineWidth(0.3);
        doc.rect(x + (boxW - iw) / 2, boxTop + (boxH - ih) / 2, iw, ih);
      } else {
        doc.setDrawColor(200, 186, 185);
        doc.setLineWidth(0.4);
        doc.setLineDashPattern([2, 1.6], 0);
        doc.rect(x + 4, boxTop + 4, boxW - 8, boxH - 8);
        doc.setLineDashPattern([], 0);
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(9);
        doc.setTextColor(PDF.muted[0], PDF.muted[1], PDF.muted[2]);
        const lines = String(emptyText).split('\n');
        lines.forEach((line, li) => {
          doc.text(line, x + boxW / 2, boxTop + boxH / 2 + (li - (lines.length - 1) / 2) * 5, { align: 'center' });
        });
      }
    };

    drawBox(M, 'FOTO FACTURA', photos.factura, 'Foto de factura no disponible');
    drawBox(M + boxW + boxGap, 'PRODUCTO TERMINADO', photos.tenis, 'Pendiente:\nfoto del producto terminado');

    if (!photos.factura) {
      // aviso discreto si Drive no respondió
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(7);
      doc.setTextColor(PDF.muted[0], PDF.muted[1], PDF.muted[2]);
      doc.text('Si la foto no aparece, revisa la conexión e intenta de nuevo.', M, PH - 17);
    }
  }

  /* Pie de página en todas las hojas */
  const pages = doc.getNumberOfPages();
  for (let p = 1; p <= pages; p++) {
    doc.setPage(p);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.5);
    doc.setTextColor(PDF.muted[0], PDF.muted[1], PDF.muted[2]);
    doc.text('Gossip · Registro de activación', M, 288);
    doc.text('Página ' + p + ' de ' + pages, W - M, 288, { align: 'right' });
  }

  return doc.output('blob');
}

function pdfFileName() {
  return 'Gossip_Reporte_' + state.date + '.pdf';
}

let pdfBusy = false;

async function makePdf() {
  const list = recordsFor(state.date);
  if (!list.length) {
    toast('No hay registros ese día.');
    return null;
  }
  if (pdfBusy) return null;
  pdfBusy = true;
  const btnPdf = $('#btn-pdf');
  const btnShare = $('#btn-share');
  [btnPdf, btnShare].forEach((b) => { if (b) b.disabled = true; });

  try {
    if (state.queue.length) {
      toast('Subiendo registros pendientes…');
      await flushQueue();
    }
    toast('Preparando PDF…');
    const blob = await buildReportPdf(recordsFor(state.date), (n, total) => {
      toast('Foto ' + n + ' de ' + total + '…');
    });
    if (!blob) {
      toast('El reporte salió vacío.');
      return null;
    }
    return blob;
  } catch (err) {
    toast(err.message || 'No se pudo generar el PDF.');
    return null;
  } finally {
    pdfBusy = false;
    [btnPdf, btnShare].forEach((b) => { if (b) b.disabled = false; });
  }
}

$('#btn-pdf').addEventListener('click', async () => {
  const blob = await makePdf();
  if (!blob) return;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = pdfFileName();
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  toast('PDF listo: ' + pdfFileName());
});

$('#btn-share').addEventListener('click', async () => {
  const blob = await makePdf();
  if (!blob) return;
  const file = new File([blob], pdfFileName(), { type: 'application/pdf' });
  try {
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file], title: 'Reporte Gossip', text: 'Reporte de activación Gossip' });
      return;
    }
  } catch (err) {
    if (err && err.name === 'AbortError') return;
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = pdfFileName();
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  toast('Tu navegador no comparte archivos: descargamos el PDF.');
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
