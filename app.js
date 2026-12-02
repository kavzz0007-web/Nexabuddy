'use strict';
/* ===== BLE constants (must match ESP32 firmware) ===== */
const DEVICE_NAME = 'WorkBuddy';
const SERVICE_UUID = '12345678-1234-1234-1234-123456789001';
const RX_UUID = '12345678-1234-1234-1234-123456789002'; // website -> ESP32 (write)
const TX_UUID = '12345678-1234-1234-1234-123456789003'; // ESP32 -> website (notify)
const POMODORO_SECONDS = 25 * 60;
const MAX_TEXT = 100;

const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad = n => String(n).padStart(2, '0');

const S = {
  device: null, rx: null, tx: null,
  conn: 'disconnected', // disconnected | connecting | connected
  manualDisconnect: false, handshake: false,
  timer: { status: 'idle', left: POMODORO_SECONDS },
  temp: null, place: null
};

/* ===== storage ===== */
const load = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { toast('Could not save: storage is blocked.'); } };
let notes = load('nexa.notes', []);
let reminders = load('nexa.reminders', []);
let alerts = load('nexa.alerts', []);
S.place = load('nexa.place', null);

/* ===== UI helpers ===== */
let toastTimer;
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 3000);
}
function go(id) {
  $$('.page').forEach(p => p.classList.toggle('active', p.id === id));
  $$('.tabs button').forEach(b => b.classList.toggle('on', b.dataset.go === id));
  if (id === 'alerts') { unread = 0; renderAlerts(); }
  window.scrollTo(0, 0);
}
$$('[data-go]').forEach(b => b.addEventListener('click', () => go(b.dataset.go)));

/* ===== alerts ===== */
let unread = 0;
function addAlert(type, text, notifyBrowser) {
  alerts.unshift({ type, text, ts: Date.now() });
  alerts = alerts.slice(0, 50); save('nexa.alerts', alerts);
  if (!$('#alerts').classList.contains('active')) unread++;
  renderAlerts(); toast(text);
  if (notifyBrowser) webNotify('NEXA', text);
}
function webNotify(title, body) {
  if ('Notification' in window && Notification.permission === 'granted') {
    try { new Notification(title, { body }); } catch { /* some mobile browsers need a service worker; in-app alert still shows */ }
  }
  if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
}
function renderAlerts() {
  const icons = { timer: '🍅', reminder: '⏰', device: '🔗', error: '⚠️', web: '🔔' };
  $('#alertList').innerHTML = alerts.length
    ? alerts.map(a => `<li>${icons[a.type] || '🔔'} ${esc(a.text)}<small>${new Date(a.ts).toLocaleString()}</small></li>`).join('')
    : '<li class="muted">No alerts yet.</li>';
  const b = $('#alertBadge'); b.hidden = !unread; b.textContent = unread;
}
$('#alertsClear').onclick = () => { alerts = []; unread = 0; save('nexa.alerts', alerts); renderAlerts(); };

/* ===== BLE ===== */
const bleOK = () => !!navigator.bluetooth;
let writeQueue = Promise.resolve();

function setConn(state, detail) {
  S.conn = state;
  const pill = $('#connPill');
  pill.className = 'pill ' + (state === 'connected' ? 'on' : state === 'connecting' ? 'busy' : '');
  $('#connText').textContent = { connected: 'Connected', connecting: 'Connecting…', disconnected: 'Disconnected' }[state];
  $('#btnConnect').disabled = state !== 'disconnected';
  $('#btnDisconnect').disabled = state === 'disconnected';
  $('#connDetail').textContent = detail || (state === 'connected'
    ? `Connected to ${S.device?.name || DEVICE_NAME}. ${S.handshake ? 'ESP32 confirmed the link.' : 'Waiting for ESP32 CONNECTED reply…'}`
    : 'Not connected. Tap Connect Device and pick WorkBuddy.');
  updateTimerUI();
}

async function connect() {
  if (!bleOK()) return addAlert('error', 'Web Bluetooth is not supported here. Use Chrome on Android over HTTPS.');
  S.manualDisconnect = false;
  let dev;
  try {
    setConn('connecting', 'Opening Bluetooth device picker…');
    dev = await navigator.bluetooth.requestDevice({
      filters: [{ name: DEVICE_NAME }, { name: DEVICE_NAME.toUpperCase() }, { services: [SERVICE_UUID] }],
      optionalServices: [SERVICE_UUID]
    });
  } catch (e) {
    setConn('disconnected');
    if (e.name !== 'NotFoundError') addAlert('error', 'Bluetooth error: ' + e.message);
    else toast('No device selected.');
    return;
  }
  S.device = dev;
  dev.removeEventListener('gattserverdisconnected', onDisconnected);
  dev.addEventListener('gattserverdisconnected', onDisconnected);
  try { await openGatt(); }
  catch (e) { cleanup(); setConn('disconnected'); addAlert('error', 'Could not connect: ' + e.message); }
}

async function openGatt() {
  setConn('connecting', `Connecting to ${S.device.name || DEVICE_NAME}…`);
  const server = await S.device.gatt.connect();
  const svc = await server.getPrimaryService(SERVICE_UUID);
  S.rx = await svc.getCharacteristic(RX_UUID);
  S.tx = await svc.getCharacteristic(TX_UUID);
  S.tx.removeEventListener('characteristicvaluechanged', onData);
  S.tx.addEventListener('characteristicvaluechanged', onData);
  await S.tx.startNotifications();
  S.handshake = false;
  setConn('connected');
  addAlert('device', 'Device connected', true);
  await syncTime(); if (S.temp !== null) await syncTemp();
}

function cleanup() { S.rx = null; S.tx = null; S.handshake = false; writeQueue = Promise.resolve(); }

async function onDisconnected() {
  cleanup();
  S.timer.status = 'idle';
  if (S.manualDisconnect) { setConn('disconnected'); return addAlert('device', 'Device disconnected', true); }
  addAlert('device', 'Connection lost. Trying to reconnect…', true);
  for (let i = 1; i <= 3 && !S.manualDisconnect; i++) {
    setConn('connecting', `Reconnecting (attempt ${i} of 3)…`);
    await new Promise(r => setTimeout(r, 1500 * i));
    try { await openGatt(); return; } catch { /* retry */ }
  }
  cleanup(); setConn('disconnected');
  if (!S.manualDisconnect) addAlert('error', 'Could not reconnect. Tap Connect Device.');
}

function disconnect() {
  S.manualDisconnect = true;
  if (S.device?.gatt?.connected) S.device.gatt.disconnect(); else { cleanup(); setConn('disconnected'); }
}

function send(cmd) {
  if (S.conn !== 'connected' || !S.rx) { toast('Connect your device first.'); return Promise.resolve(false); }
  writeQueue = writeQueue.then(async () => {
    const data = new TextEncoder().encode(cmd);
    if (S.rx.properties.write) await S.rx.writeValueWithResponse(data);
    else await S.rx.writeValueWithoutResponse(data);
    return true;
  }).catch(e => { addAlert('error', `Send failed (${cmd.split(':')[0]}): ${e.message}`); return false; });
  return writeQueue;
}

function onData(ev) {
  const text = new TextDecoder().decode(ev.target.value);
  text.split(/[\r\n]+/).map(s => s.trim()).filter(Boolean).forEach(handleMsg);
}

function handleMsg(m) {
  if (m === 'CONNECTED') { S.handshake = true; setConn('connected'); toast('ESP32 says: connected'); }
  else if (m.startsWith('STATUS:')) { S.timer.status = m.slice(7).trim().toLowerCase(); if (S.timer.status === 'reset' || S.timer.status === 'idle') S.timer.left = POMODORO_SECONDS; updateTimerUI(); }
  else if (m.startsWith('TIMELEFT:')) { const n = parseInt(m.slice(9), 10); if (!isNaN(n)) { S.timer.left = Math.max(0, Math.min(POMODORO_SECONDS, n)); updateTimerUI(); } }
  else if (m === 'TIMER:DONE') { S.timer.status = 'done'; S.timer.left = 0; updateTimerUI(); addAlert('timer', 'Pomodoro complete! Time for a break.', true); }
}

/* ===== Pomodoro UI (ESP32 is the source of truth) ===== */
const fmt = s => `${pad(Math.floor(s / 60))}:${pad(s % 60)}`;
function timerKind() {
  const st = S.timer.status;
  if (/done|finish|complete/.test(st)) return 'done';
  if (/pause/.test(st)) return 'paused';
  if (/run|start|work|focus/.test(st)) return 'running';
  return 'idle';
}
function mood() {
  if (S.conn !== 'connected') return 'sleeping';
  return { done: 'excited', paused: 'sad', running: 'focused', idle: 'happy' }[timerKind()];
}
const MOODS = {
  happy: ['Happy', 'Ready when you are!'], focused: ['Focused', 'Deep work mode. You got this!'],
  sleeping: ['Sleeping', 'Connect your device to wake me up.'], excited: ['Excited', 'Session complete. Great job!'],
  sad: ['Sad', 'Timer paused. Come back soon?']
};
function updateTimerUI() {
  const left = S.conn === 'connected' ? S.timer.left : POMODORO_SECONDS;
  $('#timerBig').textContent = fmt(left); $('#homeTimer').textContent = fmt(left);
  const label = S.conn === 'connected' ? S.timer.status : 'not connected';
  $('#timerStatus').textContent = label; $('#homeStatus').textContent = label;
  $('#ringFg').style.strokeDashoffset = 326.7 * (S.conn === 'connected' ? left / POMODORO_SECONDS : 1);
  const on = S.conn === 'connected';
  ['#btnStart', '#btnPause', '#btnReset'].forEach(id => $(id).disabled = !on);
  $('#timerHint').textContent = on ? 'The ESP32 keeps the time. This page mirrors its replies.' : 'Connect your device to use the timer.';
  const m = mood();
  $$('[data-buddy]').forEach(b => b.dataset.mood = m);
  $('#buddyMood').textContent = MOODS[m][0]; $('#buddyDesc').textContent = MOODS[m][1];
  $('#moodLine').textContent = MOODS[m][1];
}
$('#btnStart').onclick = () => send('START');
$('#btnPause').onclick = () => send('PAUSE');
$('#btnReset').onclick = () => send('RESET');
$('#btnConnect').onclick = connect;
$('#btnDisconnect').onclick = disconnect;

/* ===== Time ===== */
function tick() {
  const d = new Date();
  $('#clock').textContent = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  $('#dateText').textContent = d.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
}
const syncTime = () => { const d = new Date(); return send(`TIME:${pad(d.getHours())}:${pad(d.getMinutes())}`); };
setInterval(tick, 1000);
setInterval(() => { if (S.conn === 'connected') syncTime(); }, 60000);

/* ===== Weather (Open-Meteo) ===== */
const syncTemp = () => send(`TEMP:${Math.round(S.temp)}`);
function showPlace() {
  const t = S.place ? S.place.name : 'No location set';
  $('#placeText').textContent = t; $('#setPlace').textContent = S.place ? `Using: ${t}` : 'No location set.';
}
async function fetchWeather() {
  if (!S.place) return;
  try {
    const r = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${S.place.lat}&longitude=${S.place.lon}&current=temperature_2m`);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    S.temp = j.current.temperature_2m;
    $('#tempBig').textContent = `${Math.round(S.temp)}°C`;
    if (S.conn === 'connected') syncTemp();
  } catch (e) { $('#tempBig').textContent = '--°C'; toast('Weather unavailable: ' + e.message); }
}
function setPlace(p) { S.place = p; save('nexa.place', p); showPlace(); fetchWeather(); }
$('#btnGeo').onclick = () => {
  if (!navigator.geolocation) return toast('Geolocation is not supported.');
  navigator.geolocation.getCurrentPosition(
    p => { setPlace({ name: 'My location', lat: p.coords.latitude, lon: p.coords.longitude }); toast('Location set.'); },
    e => toast('Location denied. Search for a city instead.'), { timeout: 15000 });
};
$('#btnCity').onclick = async () => {
  const q = $('#cityInput').value.trim(); if (!q) return;
  const box = $('#cityResults'); box.innerHTML = '';
  try {
    const r = await fetch(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(q)}&count=5`);
    const j = await r.json();
    if (!j.results) { box.innerHTML = '<p class="muted">No matches found.</p>'; return; }
    j.results.forEach(c => {
      const b = document.createElement('button'); b.className = 'btn'; 
      b.textContent = [c.name, c.admin1, c.country].filter(Boolean).join(', ');
      b.onclick = () => { setPlace({ name: b.textContent, lat: c.latitude, lon: c.longitude }); box.innerHTML = ''; toast('Location set.'); };
      box.appendChild(b);
    });
  } catch (e) { toast('City search failed: ' + e.message); }
};
$('#cityInput').addEventListener('keydown', e => { if (e.key === 'Enter') $('#btnCity').click(); });
setInterval(fetchWeather, 15 * 60000);

/* ===== Notes ===== */
let editNote = null;
function renderNotes() {
  $('#noteList').innerHTML = notes.length ? notes.map(n => `<div class="item"><p>${esc(n.text)}</p>
    <div class="row"><button class="btn small primary" data-a="send" data-id="${n.id}">Send to ESP32</button>
    <button class="btn small" data-a="edit" data-id="${n.id}">Edit</button>
    <button class="btn small ghost" data-a="del" data-id="${n.id}">Delete</button></div></div>`).join('')
    : '<div class="card muted">No notes yet. Write your first one above.</div>';
  $('#homeNote').textContent = notes[0] ? notes[0].text : 'No notes yet.';
}
$('#noteSave').onclick = () => {
  const t = $('#noteInput').value.trim(); if (!t) return toast('Write something first.');
  if (editNote) { const n = notes.find(x => x.id === editNote); if (n) n.text = t; }
  else notes.unshift({ id: Date.now(), text: t });
  save('nexa.notes', notes); resetNoteForm(); renderNotes();
};
function resetNoteForm() { editNote = null; $('#noteInput').value = ''; $('#noteFormTitle').textContent = 'Add note'; $('#noteCancel').hidden = true; }
$('#noteCancel').onclick = resetNoteForm;
$('#noteList').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  const n = notes.find(x => x.id == b.dataset.id); if (!n) return;
  if (b.dataset.a === 'send') send('NOTE:' + n.text.slice(0, MAX_TEXT)).then(ok => ok && toast('Note sent to ESP32'));
  if (b.dataset.a === 'edit') { editNote = n.id; $('#noteInput').value = n.text; $('#noteFormTitle').textContent = 'Edit note'; $('#noteCancel').hidden = false; window.scrollTo(0, 0); }
  if (b.dataset.a === 'del') { notes = notes.filter(x => x.id !== n.id); save('nexa.notes', notes); if (editNote === n.id) resetNoteForm(); renderNotes(); }
});

/* ===== Reminders ===== */
let editRem = null;
const fmtAt = at => new Date(at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
function renderReminders() {
  const sorted = [...reminders].sort((a, b) => new Date(a.at) - new Date(b.at));
  $('#remList').innerHTML = sorted.length ? sorted.map(r => `<div class="item ${r.done ? 'done' : ''}"><p>${esc(r.text)}</p>
    <small>${fmtAt(r.at)}${r.done ? ' · fired' : ''}</small>
    <div class="row"><button class="btn small primary" data-a="send" data-id="${r.id}">Send to ESP32</button>
    <button class="btn small" data-a="edit" data-id="${r.id}">Edit</button>
    <button class="btn small ghost" data-a="del" data-id="${r.id}">Delete</button></div></div>`).join('')
    : '<div class="card muted">No reminders yet.</div>';
  const next = sorted.find(r => !r.done);
  $('#homeRem').textContent = next ? `${next.text} (${fmtAt(next.at)})` : 'No upcoming reminders.';
}
$('#remSave').onclick = async () => {
  const text = $('#remText').value.trim(), at = $('#remAt').value;
  if (!text || !at) return toast('Add text and a date/time.');
  if (editRem) { const r = reminders.find(x => x.id === editRem); if (r) { r.text = text; r.at = at; r.done = false; } }
  else reminders.push({ id: Date.now(), text, at, done: false });
  save('nexa.reminders', reminders); resetRemForm(); renderReminders();
  if ('Notification' in window && Notification.permission === 'default') { await Notification.requestPermission(); updateNotifState(); }
};
function resetRemForm() { editRem = null; $('#remText').value = ''; $('#remAt').value = ''; $('#remFormTitle').textContent = 'Add reminder'; $('#remCancel').hidden = true; }
$('#remCancel').onclick = resetRemForm;
$('#remList').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  const r = reminders.find(x => x.id == b.dataset.id); if (!r) return;
  if (b.dataset.a === 'send') send('REMIND:' + r.text.slice(0, MAX_TEXT)).then(ok => ok && toast('Reminder sent to ESP32'));
  if (b.dataset.a === 'edit') { editRem = r.id; $('#remText').value = r.text; $('#remAt').value = r.at; $('#remFormTitle').textContent = 'Edit reminder'; $('#remCancel').hidden = false; window.scrollTo(0, 0); }
  if (b.dataset.a === 'del') { reminders = reminders.filter(x => x.id !== r.id); save('nexa.reminders', reminders); if (editRem === r.id) resetRemForm(); renderReminders(); }
});
function checkReminders() {
  let changed = false;
  reminders.forEach(r => {
    if (!r.done && new Date(r.at).getTime() <= Date.now()) {
      r.done = true; changed = true;
      addAlert('reminder', `Reminder: ${r.text}`, true);
      if (S.conn === 'connected') send('REMIND:' + r.text.slice(0, MAX_TEXT));
    }
  });
  if (changed) { save('nexa.reminders', reminders); renderReminders(); }
}
setInterval(checkReminders, 10000);

/* ===== Settings ===== */
function updateNotifState() {
  const el = $('#notifState'), b = $('#btnNotif');
  if (!('Notification' in window)) { el.textContent = 'Not supported in this browser.'; b.disabled = true; return; }
  const p = Notification.permission;
  el.textContent = { granted: 'Allowed. Alerts show while this page is open.', denied: 'Blocked. Enable it in Chrome site settings.', default: 'Not asked yet.' }[p];
  b.disabled = p !== 'default';
}
$('#btnNotif').onclick = async () => { await Notification.requestPermission(); updateNotifState(); };
$('#btnWipe').onclick = () => {
  if (!confirm('Delete all notes, reminders and alerts?')) return;
  notes = []; reminders = []; alerts = []; unread = 0;
  ['nexa.notes', 'nexa.reminders', 'nexa.alerts'].forEach(k => localStorage.removeItem(k));
  renderNotes(); renderReminders(); renderAlerts();
};

/* ===== Buddy SVG ===== */
const BUDDY = `<svg viewBox="0 0 120 120" aria-hidden="true">
<ellipse cx="38" cy="22" rx="10" ry="22" fill="#ffb6d1"/><ellipse cx="82" cy="22" rx="10" ry="22" fill="#ffb6d1"/>
<ellipse cx="38" cy="24" rx="5" ry="14" fill="#ffe3ee"/><ellipse cx="82" cy="24" rx="5" ry="14" fill="#ffe3ee"/>
<ellipse cx="60" cy="72" rx="44" ry="38" fill="#ff8fb8"/><ellipse cx="60" cy="80" rx="30" ry="24" fill="#ffd3e4"/>
<circle cx="28" cy="78" r="7" fill="#ff6f9f" opacity=".45"/><circle cx="92" cy="78" r="7" fill="#ff6f9f" opacity=".45"/>
<g class="m-happy"><path d="M38 66q7-10 14 0M68 66q7-10 14 0" stroke="#4a2a3a" stroke-width="4" fill="none" stroke-linecap="round"/><path d="M50 82q10 10 20 0" stroke="#4a2a3a" stroke-width="4" fill="none" stroke-linecap="round"/></g>
<g class="m-focused"><circle cx="45" cy="68" r="5" fill="#4a2a3a"/><circle cx="75" cy="68" r="5" fill="#4a2a3a"/><path d="M36 56l16 4M84 56l-16 4" stroke="#4a2a3a" stroke-width="4" stroke-linecap="round"/><path d="M52 86h16" stroke="#4a2a3a" stroke-width="4" stroke-linecap="round"/></g>
<g class="m-sleeping"><path d="M37 68q8 6 16 0M67 68q8 6 16 0" stroke="#4a2a3a" stroke-width="4" fill="none" stroke-linecap="round"/><circle cx="60" cy="84" r="3" fill="#4a2a3a"/><text class="zzz" x="88" y="40" font-size="16" font-weight="700" fill="#e8618f" font-family="Fredoka">z z</text></g>
<g class="m-excited"><path d="M45 60l3 7 7 1-5 5 1 7-6-4-6 4 1-7-5-5 7-1zM75 60l3 7 7 1-5 5 1 7-6-4-6 4 1-7-5-5 7-1z" fill="#ffd34d" stroke="#4a2a3a" stroke-width="2"/><path d="M48 84q12 16 24 0z" fill="#4a2a3a"/></g>
<g class="m-sad"><circle cx="45" cy="70" r="5" fill="#4a2a3a"/><circle cx="75" cy="70" r="5" fill="#4a2a3a"/><path d="M36 60l14-4M84 60l-14-4" stroke="#4a2a3a" stroke-width="4" stroke-linecap="round"/><path d="M50 90q10-9 20 0" stroke="#4a2a3a" stroke-width="4" fill="none" stroke-linecap="round"/><path d="M40 78q-3 8 0 10q3-2 0-10z" fill="#7ec8ff"/></g>
</svg>`;
$$('[data-buddy]').forEach(b => b.innerHTML = BUDDY);

/* ===== Init ===== */
$('#bleSupport').textContent = bleOK()
  ? (window.isSecureContext ? 'Web Bluetooth is available.' : 'Open this site over HTTPS to use Bluetooth.')
  : 'Web Bluetooth is not available. Use Chrome on Android over HTTPS.';
if (!bleOK()) { $('#btnConnect').disabled = true; $('#connDetail').textContent = 'This browser does not support Web Bluetooth. Use Chrome on Android.'; }
tick(); showPlace(); fetchWeather(); renderNotes(); renderReminders(); renderAlerts(); updateNotifState(); updateTimerUI();
