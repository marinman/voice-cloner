// Voice Cloner UI
const $ = s => document.querySelector(s);
const MAX_SEL = 12;
const AVATAR_COLORS = ['#6366f1', '#a855f7', '#ec4899', '#f59e0b', '#10b981', '#06b6d4', '#ef4444', '#8b5cf6'];

if (new URLSearchParams(location.search).get('shell') === 'electron') document.body.classList.add('electron');

const state = {
  voices: [], takes: [], models: [],
  voice: localStorage.getItem('vc.voice'),
  model: localStorage.getItem('vc.model') || 'chatterbox',
  job: null,
};

// ------------------------------------------------------------ utils

async function api(path, opts = {}) {
  const res = await fetch(path, opts);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
  return body;
}
const post = (path, data) => api(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });

function toast(msg, kind = '') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  $('#toasts').appendChild(el);
  setTimeout(() => el.remove(), kind === 'error' ? 9000 : 3500);
}

const fmt = s => { s = Math.max(0, s); const m = Math.floor(s / 60); return `${m}:${String(Math.floor(s % 60)).padStart(2, '0')}`; };
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const colorFor = name => AVATAR_COLORS[[...name].reduce((a, c) => a + c.charCodeAt(0), 0) % AVATAR_COLORS.length];
function ago(stamp) {
  const t = new Date(stamp.replace(' ', 'T'));
  const s = (Date.now() - t) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return t.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

// ------------------------------------------------------------ waveform drawing

function drawWave(canvas, peaks, { progress = 0, sel = null, playhead = null, bar = 2, gap = 1 } = {}) {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (!w || !h) return;
  if (canvas.width !== w * dpr) { canvas.width = w * dpr; canvas.height = h * dpr; }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  const n = Math.floor(w / (bar + gap));
  const grad = ctx.createLinearGradient(0, 0, w, 0);
  grad.addColorStop(0, '#6366f1'); grad.addColorStop(1, '#a855f7');

  if (sel) {
    ctx.fillStyle = 'rgba(124,108,246,0.12)';
    ctx.fillRect(sel[0] * w, 0, (sel[1] - sel[0]) * w, h);
  }
  for (let i = 0; i < n; i++) {
    const a = Math.floor(i / n * peaks.length), b = Math.max(a + 1, Math.floor((i + 1) / n * peaks.length));
    let v = 0; for (let j = a; j < b; j++) v = Math.max(v, peaks[j] || 0);
    const bh = Math.max(2, v * (h - 6));
    const x = i * (bar + gap), frac = (i + 0.5) / n;
    const inSel = sel ? frac >= sel[0] && frac <= sel[1] : true;
    ctx.fillStyle = sel ? (inSel ? grad : '#2e2e3a') : (frac <= progress ? grad : '#34343f');
    ctx.beginPath();
    ctx.roundRect ? ctx.roundRect(x, (h - bh) / 2, bar, bh, 1) : ctx.rect(x, (h - bh) / 2, bar, bh);
    ctx.fill();
  }
  if (sel) {
    ctx.fillStyle = '#a99cff';
    for (const s of sel) {
      const x = s * w;
      ctx.fillRect(x - 1, 0, 2, h);
      ctx.beginPath(); ctx.roundRect ? ctx.roundRect(x - 5, h / 2 - 14, 10, 28, 4) : ctx.rect(x - 5, h / 2 - 14, 10, 28); ctx.fill();
    }
  }
  if (playhead != null) {
    ctx.fillStyle = '#fff';
    ctx.fillRect(playhead * w - 0.5, 0, 1.5, h);
  }
}

// ------------------------------------------------------------ shared audio player

const player = { audio: new Audio(), owner: null, onTick: null, stopAt: null };
player.audio.addEventListener('timeupdate', () => {
  if (player.stopAt != null && player.audio.currentTime >= player.stopAt) { stopAudio(); return; }
  player.onTick && player.onTick();
});
player.audio.addEventListener('ended', () => stopAudio());

function playAudio(owner, url, { from = 0, to = null, onTick = null } = {}) {
  stopAudio();
  player.owner = owner; player.onTick = onTick; player.stopAt = to;
  owner.classList.add('is-playing');
  const start = () => { player.audio.currentTime = from; player.audio.play(); };
  if (!player.audio.src.endsWith(url)) { player.audio.src = url; player.audio.addEventListener('loadedmetadata', start, { once: true }); }
  else start();
  const tick = () => { if (player.owner === owner) { player.onTick && player.onTick(); requestAnimationFrame(tick); } };
  requestAnimationFrame(tick);
}
function stopAudio() {
  player.audio.pause();
  if (player.owner) { player.owner.classList.remove('is-playing'); const o = player.owner; player.owner = null; player.onTick && player.onTick(); o.dispatchEvent(new Event('stopped')); }
  player.onTick = null; player.stopAt = null;
}
const isPlaying = el => player.owner === el;

// ------------------------------------------------------------ voices

function renderVoices() {
  const list = $('#voiceList');
  list.innerHTML = '';
  for (const v of state.voices) {
    const el = document.createElement('div');
    el.className = 'voice' + (v.name === state.voice ? ' active' : '');
    el.innerHTML = `
      <div class="voice-avatar" style="background:${colorFor(v.name)}">${esc(v.name[0].toUpperCase())}</div>
      <div style="min-width:0"><div class="voice-name">${esc(v.name)}</div><div class="voice-meta">${v.reference_length ? `${fmt(v.reference_length)} of audio` : `${v.length.toFixed(1)} s sample`}</div></div>
      <div class="voice-actions">
        <button class="icon-btn vplay" title="Play sample"><svg viewBox="0 0 20 20" style="fill:currentColor;stroke:none;width:12px;height:12px"><path class="i-play" d="M6 4l10 6-10 6z"/><path class="i-pause" d="M5 4h3v12H5zM12 4h3v12h-3z"/></svg></button>
        <button class="icon-btn del" title="Delete voice"><svg viewBox="0 0 20 20"><path d="M4 6h12M8 6V4h4v2M6 6l1 10h6l1-10"/></svg></button>
      </div>`;
    el.addEventListener('click', e => { if (!e.target.closest('button')) selectVoice(v.name); });
    const pb = el.querySelector('.vplay');
    pb.addEventListener('click', () => isPlaying(pb) ? stopAudio() : playAudio(pb, v.sample));
    el.querySelector('.del').addEventListener('click', async () => {
      if (!confirm(`Delete the voice "${v.name}"? Takes made with it stay in the outputs folder.`)) return;
      await api(`/api/voices/${encodeURIComponent(v.name)}`, { method: 'DELETE' });
      if (state.voice === v.name) state.voice = null;
      loadVoices();
    });
    list.appendChild(el);
  }
  const has = state.voices.length > 0;
  $('#emptyHero').classList.toggle('hidden', has);
  $('#studio').classList.toggle('hidden', !has);
  const cur = state.voices.find(v => v.name === state.voice);
  $('#currentVoiceName').textContent = cur ? cur.name : '';
}

function selectVoice(name) {
  state.voice = name;
  localStorage.setItem('vc.voice', name);
  renderVoices();
}

async function loadVoices() {
  state.voices = await api('/api/voices');
  if (!state.voices.find(v => v.name === state.voice)) state.voice = state.voices[0]?.name || null;
  renderVoices();
}

$('#currentVoicePlay').addEventListener('click', e => {
  const b = e.currentTarget, v = state.voices.find(x => x.name === state.voice);
  if (!v) return;
  isPlaying(b) ? stopAudio() : playAudio(b, v.sample);
});

// ------------------------------------------------------------ models + settings

function renderModels() {
  const picker = $('#modelPicker');
  const labels = { chatterbox: ['Chatterbox', 'Fast, expressive'], f5: ['F5-TTS', 'Closest match'], dummy: ['Test', 'No model'] };
  picker.innerHTML = '';
  for (const m of state.models) {
    const b = document.createElement('button');
    const [t, sub] = labels[m.id] || [m.name, ''];
    b.innerHTML = `${t}<small>${sub}</small>`;
    b.className = m.id === state.model ? 'on' : '';
    b.onclick = () => { state.model = m.id; localStorage.setItem('vc.model', m.id); renderModels(); };
    picker.appendChild(b);
  }
  $('#settingsChatterbox').classList.toggle('hidden', state.model !== 'chatterbox' && state.model !== 'dummy');
  $('#settingsF5').classList.toggle('hidden', state.model !== 'f5');

  const words = { idle: 'Not loaded', loading: 'Loading', ready: 'Ready' };
  $('#modelStatus').innerHTML = state.models.map(m =>
    `<div class="model-row"><span class="dot ${m.state}"></span>${esc(m.name)}<span class="state">${words[m.state] || ''}</span></div>`).join('');
}

async function loadStatus() {
  try {
    const s = await api('/api/status');
    state.models = s.models;
    if (!state.models.find(m => m.id === state.model)) state.model = state.models[0].id;
    renderModels();
  } catch (_) {}
}

const sliders = { exaggeration: v => (+v).toFixed(2), cfg_weight: v => (+v).toFixed(2), temperature: v => (+v).toFixed(2), speed: v => `${(+v).toFixed(2)}×` };
for (const [id, f] of Object.entries(sliders)) {
  const el = document.getElementById(id);
  const saved = localStorage.getItem(`vc.${id}`);
  if (saved != null) el.value = saved;
  const show = () => { document.getElementById(`v-${id}`).textContent = f(el.value); localStorage.setItem(`vc.${id}`, el.value); };
  el.addEventListener('input', show); show();
  el.addEventListener('dblclick', () => { el.value = el.defaultValue; show(); });
}

// ------------------------------------------------------------ script

const script = $('#script');
script.value = localStorage.getItem('vc.script') || '';
function updateStats() {
  const words = (script.value.trim().match(/\S+/g) || []).length;
  const secs = Math.round(words / 150 * 60);
  $('#scriptStats').textContent = words ? `${words} word${words === 1 ? '' : 's'} · about ${fmt(secs)}` : '0 words';
  localStorage.setItem('vc.script', script.value);
}
script.addEventListener('input', updateStats); updateStats();

// ------------------------------------------------------------ generate

async function generate() {
  if (state.job) return;
  if (!state.voice) return toast('Pick a voice first.', 'error');
  if (!script.value.trim()) { script.focus(); return toast('The script is empty.', 'error'); }
  const btn = $('#generateBtn');
  btn.disabled = true;
  $('.gen-label').textContent = 'Starting…';
  try {
    const body = {
      voice: state.voice, model: state.model, script: script.value,
      exaggeration: +$('#exaggeration').value, cfg_weight: +$('#cfg_weight').value,
      temperature: +$('#temperature').value, speed: +$('#speed').value,
      takes: +document.querySelector('#takesPicker .on').dataset.n,
    };
    const { job } = await post('/api/generate', body);
    state.job = job;
    pollJob();
  } catch (e) { resetGen(); toast(e.message, 'error'); }
}

async function pollJob() {
  try {
    const j = await api(`/api/jobs/${state.job}`);
    $('#genProgress').style.width = `${Math.round(j.progress * 100)}%`;
    const loadingNote = j.msg.startsWith('Loading') && j.elapsed > 8 ? ' · the first run downloads the model' : '';
    $('.gen-label').textContent = j.state === 'running' ? `${j.msg}…` : 'Generate';
    $('#genStatus').textContent = j.state === 'running' ? `${fmt(j.elapsed)} elapsed${loadingNote}` : '';
    if (j.state === 'running') return setTimeout(pollJob, 500);
    if (j.state === 'error') { toast(j.msg, 'error'); }
    if (j.state === 'done') {
      const fresh = j.takes || [j.take];
      state.takes.unshift(...fresh);
      renderTakes(fresh.map(t => t.id));
      const first = document.querySelector('.take .play');
      if (first) first.click();
    }
  } catch (e) { toast(e.message, 'error'); }
  resetGen();
  loadStatus();
}

function resetGen() {
  state.job = null;
  $('#generateBtn').disabled = false;
  $('.gen-label').textContent = 'Generate';
  $('#genProgress').style.width = '0';
  $('#genStatus').textContent = '';
}

$('#generateBtn').addEventListener('click', generate);
document.addEventListener('keydown', e => {
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && $('#voiceModal').classList.contains('hidden')) { e.preventDefault(); generate(); }
  if (e.key === 'Escape') { if (modalOpen() && ed.sel) { ed.sel = null; drawEditor(); } else closeModal(); }
  if (e.key === ' ' && e.target === document.body && player.owner) { e.preventDefault(); stopAudio(); }
});

// ------------------------------------------------------------ takes

const ICONS = {
  finder: '<svg viewBox="0 0 20 20"><path d="M3 6a2 2 0 012-2h3l2 2h5a2 2 0 012 2v6a2 2 0 01-2 2H5a2 2 0 01-2-2z"/></svg>',
  download: '<svg viewBox="0 0 20 20"><path d="M10 3v10M6 9l4 4 4-4M4 16h12"/></svg>',
  reuse: '<svg viewBox="0 0 20 20"><path d="M4 10a6 6 0 0110.5-4M16 10a6 6 0 01-10.5 4M14 3v3h-3M6 17v-3h3"/></svg>',
  del: '<svg viewBox="0 0 20 20"><path d="M4 6h12M8 6V4h4v2M6 6l1 10h6l1-10"/></svg>',
};

function renderTakes(freshIds = []) {
  if (!Array.isArray(freshIds)) freshIds = [freshIds];
  const box = $('#takes');
  box.innerHTML = '';
  if (!state.takes.length) {
    box.innerHTML = '<div class="takes-empty">Your voiceovers will show up here. Each one is also saved as an MP3 and a WAV in the outputs folder.</div>';
    return;
  }
  for (const t of state.takes) {
    const el = document.createElement('div');
    el.className = 'take' + (freshIds.includes(t.id) ? ' fresh' : '');
    el.innerHTML = `
      <button class="play" title="Play"><svg viewBox="0 0 20 20"><path class="i-play" d="M6 4l10 6-10 6z"/><path class="i-pause" d="M5 4h3v12H5zM12 4h3v12h-3z"/></svg></button>
      <div class="take-body">
        <div class="take-top"><strong>${esc(t.voice)}</strong><span class="chip">${esc(t.model_name)}</span>${t.variant ? `<span class="chip">Take ${esc(t.variant)}</span>` : ''}<span class="t-time">${fmt(t.seconds)}</span><span>${ago(t.created)}</span></div>
        <canvas class="take-wave"></canvas>
        <div class="take-script" title="${esc(t.script)}">${esc(t.script)}</div>
      </div>
      <div class="take-actions">
        <button class="icon-btn" data-a="reuse" title="Put this script back in the editor">${ICONS.reuse}</button>
        <a class="icon-btn" href="${t.mp3_url || t.wav_url}" download="${esc(t.mp3 || t.wav)}" title="Download MP3">${ICONS.download}</a>
        <button class="icon-btn" data-a="finder" title="Show in Finder">${ICONS.finder}</button>
        <button class="icon-btn del" data-a="del" title="Delete take">${ICONS.del}</button>
      </div>`;
    const canvas = el.querySelector('canvas'), pb = el.querySelector('.play'), timeEl = el.querySelector('.t-time');
    const redraw = () => {
      const p = isPlaying(pb) && player.audio.duration ? player.audio.currentTime / player.audio.duration : 0;
      drawWave(canvas, t.peaks, { progress: p });
      timeEl.textContent = isPlaying(pb) ? `${fmt(player.audio.currentTime)} / ${fmt(t.seconds)}` : fmt(t.seconds);
    };
    pb.addEventListener('click', () => isPlaying(pb) ? stopAudio() : playAudio(pb, t.wav_url, { onTick: redraw }));
    pb.addEventListener('stopped', redraw);
    canvas.addEventListener('click', e => {
      const frac = e.offsetX / canvas.clientWidth;
      if (isPlaying(pb)) player.audio.currentTime = frac * player.audio.duration;
      else playAudio(pb, t.wav_url, { from: frac * t.seconds, onTick: redraw });
    });
    el.querySelector('[data-a=reuse]').onclick = () => {
      script.value = t.script; updateStats();
      if (state.voices.find(v => v.name === t.voice)) selectVoice(t.voice);
      state.model = t.model; renderModels();
      $('.main').scrollTo({ top: 0, behavior: 'smooth' });
    };
    el.querySelector('[data-a=finder]').onclick = () => post('/api/reveal', { path: t.mp3_url || t.wav_url });
    el.querySelector('[data-a=del]').onclick = async () => {
      if (isPlaying(pb)) stopAudio();
      await api(`/api/takes/${encodeURIComponent(t.id)}`, { method: 'DELETE' });
      state.takes = state.takes.filter(x => x.id !== t.id);
      renderTakes();
    };
    box.appendChild(el);
    requestAnimationFrame(redraw);
  }
}

async function loadTakes() {
  state.takes = await api('/api/takes');
  renderTakes();
}
$('#openOutputs').onclick = () => post('/api/reveal', { path: '/files/outputs' });
window.addEventListener('resize', () => { renderTakes(); if (ed.src) drawEditor(); });

// ------------------------------------------------------------ new voice: source + editor

const MAX_TOTAL = 300;   // all pieces together (sets the tone of the voice)
const MAIN_MAX = 11;     // the main piece (what the models imitate)
const ed = {
  src: null,            // {id, duration, url, overview, name, title}
  view: [0, 0],         // visible range in seconds
  sel: null,            // [a, b] seconds
  playhead: 0,
  pieces: [],           // [[a, b], ...]
  main: null,           // index of the starred piece
  detail: null,         // {start, end, peaks}
  drag: null,
  reqId: 0,
};
const fmtT = s => { s = Math.max(0, s); const m = Math.floor(s / 60); return `${m}:${(s % 60).toFixed(1).padStart(4, '0')}`; };
const piecesTotal = () => ed.pieces.reduce((t, [a, b]) => t + (b - a), 0);
const modalOpen = () => !$('#voiceModal').classList.contains('hidden');

function openModal() {
  $('#voiceModal').classList.remove('hidden');
  if (!ed.src) showStep('source');
  else { showStep('edit'); requestAnimationFrame(drawEditor); }
}
function closeModal() {
  if (!modalOpen()) return;
  stopAudio();
  $('#voiceModal').classList.add('hidden');
}
function showStep(s) {
  $('#stepSource').classList.toggle('hidden', s !== 'source');
  $('#stepEdit').classList.toggle('hidden', s !== 'edit');
  $('#loadingSource').classList.add('hidden');
  $('#dropzone').classList.remove('hidden');
  $('#urlForm').classList.remove('hidden');
  document.querySelector('#stepSource .or').classList.remove('hidden');
  if (s === 'source') setTimeout(() => $('#urlInput').focus(), 50);
}
function showLoading(msg, frac = null) {
  $('#dropzone').classList.add('hidden');
  $('#urlForm').classList.add('hidden');
  document.querySelector('#stepSource .or').classList.add('hidden');
  $('#loadingSource').classList.remove('hidden');
  $('#loadingMsg').textContent = msg;
  $('#loadingBar').style.width = frac == null ? '0' : `${Math.round(frac * 100)}%`;
}

$('#newVoiceBtn').onclick = () => { ed.src = null; openModal(); };
$('#heroNewVoice').onclick = () => { ed.src = null; openModal(); };
document.querySelectorAll('[data-close]').forEach(b => b.onclick = closeModal);
$('#voiceModal').addEventListener('mousedown', e => { if (e.target.id === 'voiceModal') closeModal(); });
$('#changeSource').onclick = () => { stopAudio(); ed.src = null; showStep('source'); };

function loadSource(src) {
  ed.src = src;
  ed.view = [0, src.duration];
  ed.sel = null; ed.pieces = []; ed.main = null; ed.playhead = 0; ed.detail = null;
  $('#srcTitle').textContent = src.title || src.name || 'Audio';
  $('#srcDuration').textContent = fmtT(src.duration).replace(/\.\d$/, '');
  $('#voiceName').value = (src.name || '').slice(0, 40);
  $('#transcript').value = '';
  showStep('edit');
  // Long files: start zoomed in on the first minute so speech is visible.
  if (src.duration > 90) ed.view = [0, 60];
  requestAnimationFrame(() => { drawEditor(); fetchDetail(); });
}

async function handleFile(file) {
  if (!file) return;
  if (!modalOpen()) { ed.src = null; openModal(); }
  showLoading(`Reading ${file.name}…`);
  try {
    const path = window.vc && window.vc.pathForFile ? window.vc.pathForFile(file) : null;
    if (path) {
      // Mac app: read the file where it is. No upload, no size limit.
      const { job } = await post('/api/source_path', { path });
      loadSource(await waitJob(job));
    } else {
      const fd = new FormData();
      fd.append('file', file);
      loadSource(await api('/api/source', { method: 'POST', body: fd }));
    }
  } catch (e) { showStep('source'); toast(e.message, 'error'); }
}

async function waitJob(job) {
  while (true) {
    await new Promise(r => setTimeout(r, 400));
    const j = await api(`/api/jobs/${job}`);
    if (j.state === 'running') { showLoading(`${j.msg}…`, j.progress); continue; }
    if (j.state === 'error') throw new Error(j.msg);
    return j.source;
  }
}

async function handleUrl(url) {
  url = (url || '').trim();
  if (!url) return $('#urlInput').focus();
  if (!modalOpen()) { ed.src = null; openModal(); }
  showLoading('Connecting…');
  try {
    const { job } = await post('/api/source_url', { url });
    const src = await waitJob(job);
    $('#urlInput').value = '';
    loadSource(src);
  } catch (e) { showStep('source'); toast(e.message, 'error'); }
}

$('#urlForm').addEventListener('submit', e => { e.preventDefault(); handleUrl($('#urlInput').value); });
$('#fileInput').addEventListener('change', e => { handleFile(e.target.files[0]); e.target.value = ''; });
const dz = $('#dropzone');
['dragenter', 'dragover'].forEach(ev => dz.addEventListener(ev, e => { e.preventDefault(); dz.classList.add('over'); }));
['dragleave', 'drop'].forEach(ev => dz.addEventListener(ev, () => dz.classList.remove('over')));
window.addEventListener('dragover', e => e.preventDefault());
window.addEventListener('drop', e => {
  e.preventDefault();
  const f = e.dataTransfer.files[0];
  if (f) return handleFile(f);
  const link = e.dataTransfer.getData('text/uri-list') || e.dataTransfer.getData('text/plain');
  if (/^https?:\/\//.test(link)) handleUrl(link.split('\n')[0]);
});
// Pasting a link anywhere (outside text fields) loads it.
document.addEventListener('paste', e => {
  if (/INPUT|TEXTAREA/.test(document.activeElement?.tagName)) return;
  const t = e.clipboardData.getData('text');
  if (/^https?:\/\/\S+$/.test(t.trim())) { e.preventDefault(); handleUrl(t); }
});

// ---- view + peaks

function setView(a, b) {
  const d = ed.src.duration, minSpan = Math.min(d, 0.5);
  let span = Math.max(minSpan, Math.min(d, b - a));
  a = Math.max(0, Math.min(a, d - span));
  ed.view = [a, a + span];
  drawEditor();
  fetchDetail();
}
function zoomBy(factor, center = null) {
  const [a, b] = ed.view, c = center ?? (a + b) / 2;
  const span = (b - a) * factor;
  setView(c - (c - a) * factor, c - (c - a) * factor + span);
}

let detailTimer = null;
function fetchDetail() {
  clearTimeout(detailTimer);
  detailTimer = setTimeout(async () => {
    const [a, b] = ed.view, n = Math.floor($('#detail').clientWidth / 3);
    const id = ++ed.reqId;
    try {
      const r = await api(`/api/source/${ed.src.id}/peaks?start=${a}&end=${b}&n=${n}`);
      if (id === ed.reqId) { ed.detail = { start: a, end: b, peaks: r.peaks }; drawEditor(); }
    } catch (_) {}
  }, 60);
}

function detailPeaks(n) {
  const [a, b] = ed.view;
  if (ed.detail && Math.abs(ed.detail.start - a) < 1e-6 && Math.abs(ed.detail.end - b) < 1e-6) return ed.detail.peaks;
  // While the exact peaks load, stretch the overview.
  const o = ed.src.overview, d = ed.src.duration, out = [];
  for (let i = 0; i < n; i++) {
    const t0 = a + (b - a) * i / n, t1 = a + (b - a) * (i + 1) / n;
    let v = 0;
    for (let j = Math.floor(t0 / d * o.length); j <= Math.min(o.length - 1, Math.floor(t1 / d * o.length)); j++) v = Math.max(v, o[j]);
    out.push(v);
  }
  return out;
}

// ---- drawing

function prepCanvas(c) {
  const dpr = window.devicePixelRatio || 1, w = c.clientWidth, h = c.clientHeight;
  if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
  const ctx = c.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  return [ctx, w, h];
}
function rr(ctx, x, y, w, h, r) { ctx.beginPath(); ctx.roundRect ? ctx.roundRect(x, y, w, h, r) : ctx.rect(x, y, w, h); ctx.fill(); }

function drawEditor() {
  if (!ed.src || !modalOpen()) return;
  drawOverview(); drawDetail(); drawRuler(); updateTransport();
}

function drawOverview() {
  const [ctx, w, h] = prepCanvas($('#overview')), d = ed.src.duration, o = ed.src.overview;
  const X = t => t / d * w;
  for (const [a, b] of ed.pieces) { ctx.fillStyle = 'rgba(62,207,142,0.25)'; ctx.fillRect(X(a), 0, Math.max(2, X(b) - X(a)), h); }
  ctx.fillStyle = '#3a3a48';
  const n = Math.floor(w / 2);
  for (let i = 0; i < n; i++) {
    const v = o[Math.floor(i / n * o.length)] || 0, bh = Math.max(1, v * (h - 6));
    ctx.fillRect(i * 2, (h - bh) / 2, 1, bh);
  }
  if (ed.sel) { ctx.fillStyle = 'rgba(169,156,255,0.5)'; ctx.fillRect(X(ed.sel[0]), 0, Math.max(2, X(ed.sel[1]) - X(ed.sel[0])), h); }
  const [va, vb] = ed.view;
  ctx.strokeStyle = '#a99cff'; ctx.lineWidth = 1.5;
  ctx.fillStyle = 'rgba(124,108,246,0.10)';
  ctx.fillRect(X(va), 0, X(vb) - X(va), h);
  ctx.strokeRect(X(va) + 0.75, 0.75, Math.max(3, X(vb) - X(va) - 1.5), h - 1.5);
  ctx.fillStyle = '#fff'; ctx.fillRect(X(ed.playhead) - 0.5, 0, 1.5, h);
}

function drawDetail() {
  const [ctx, w, h] = prepCanvas($('#detail')), [a, b] = ed.view;
  const X = t => (t - a) / (b - a) * w;
  // pieces
  ed.pieces.forEach(([pa, pb], i) => {
    if (pb < a || pa > b) return;
    ctx.fillStyle = 'rgba(62,207,142,0.12)'; ctx.fillRect(X(pa), 0, X(pb) - X(pa), h);
    ctx.fillStyle = 'rgba(62,207,142,0.8)'; ctx.fillRect(X(pa), 0, X(pb) - X(pa), 3);
    ctx.font = '600 11px -apple-system, sans-serif'; ctx.fillText(String(i + 1), X(pa) + 5, 16);
  });
  // selection background
  if (ed.sel) { ctx.fillStyle = 'rgba(124,108,246,0.16)'; ctx.fillRect(X(ed.sel[0]), 0, X(ed.sel[1]) - X(ed.sel[0]), h); }
  // bars
  const n = Math.floor(w / 3), peaks = detailPeaks(n);
  const grad = ctx.createLinearGradient(0, 0, w, 0); grad.addColorStop(0, '#6366f1'); grad.addColorStop(1, '#a855f7');
  for (let i = 0; i < n; i++) {
    const t = a + (b - a) * (i + 0.5) / n, v = peaks[i] || 0, bh = Math.max(2, v * (h - 16));
    const inSel = ed.sel && t >= ed.sel[0] && t <= ed.sel[1];
    const inPiece = ed.pieces.some(([pa, pb]) => t >= pa && t <= pb);
    ctx.fillStyle = inSel ? grad : inPiece ? '#3ecf8e' : '#4a4a5a';
    rr(ctx, i * 3, (h - bh) / 2, 2, bh, 1);
  }
  // selection handles
  if (ed.sel) {
    ctx.fillStyle = '#c4b9ff';
    for (const t of ed.sel) {
      const x = X(t); if (x < -6 || x > w + 6) continue;
      ctx.fillRect(x - 1, 0, 2, h);
      rr(ctx, x - 5, h / 2 - 16, 10, 32, 4);
    }
  }
  // playhead
  const px = X(ed.playhead);
  if (px >= 0 && px <= w) {
    ctx.fillStyle = '#fff'; ctx.fillRect(px - 0.75, 0, 1.5, h);
    ctx.beginPath(); ctx.moveTo(px - 5, 0); ctx.lineTo(px + 5, 0); ctx.lineTo(px, 6); ctx.fill();
  }
}

function drawRuler() {
  const [ctx, w, h] = prepCanvas($('#ruler')), [a, b] = ed.view, span = b - a;
  const steps = [0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800];
  const step = steps.find(s => w / (span / s) >= 70) || 3600;
  ctx.fillStyle = '#5c5c6b'; ctx.font = '10px ui-monospace, Menlo, monospace';
  for (let t = Math.ceil(a / step) * step; t <= b; t += step) {
    const x = (t - a) / span * w;
    ctx.fillRect(x, 0, 1, 5);
    const label = step < 1 ? fmtT(t) : fmt(t);
    ctx.fillText(label, x + 3, 15);
  }
}

function updateTransport() {
  $('#tcNow').textContent = fmtT(ed.playhead);
  const has = !!ed.sel && ed.sel[1] - ed.sel[0] >= 0.1;
  $('#tcSel').textContent = has ? `${(ed.sel[1] - ed.sel[0]).toFixed(1)} s` : '–';
  $('#tcSelRange').textContent = has ? `${fmtT(ed.sel[0])} to ${fmtT(ed.sel[1])}` : 'Drag on the waveform';
  ['#playSelBtn', '#zoomSelBtn', '#addPieceBtn'].forEach(id => $(id).disabled = !has);
}

function renderPieces() {
  const box = $('#pieces'), total = piecesTotal();
  $('#piecesTotal').textContent = `${total < 60 ? total.toFixed(1) + ' s' : fmt(total)} of ${fmt(MAX_TOTAL)}`;
  $('#piecesMeter').style.width = `${Math.min(100, total / MAX_TOTAL * 100)}%`;
  $('.meter').classList.toggle('full', total >= MAX_TOTAL - 0.05);
  box.innerHTML = '';
  if (!ed.pieces.length) {
    box.innerHTML = `<span class="hint">Select a stretch of clean speech and press <kbd>A</kbd>. Add as much as you have, up to 5 minutes: every piece helps the clone get your tone right. With no pieces, the current selection is used.</span>`;
    return;
  }
  const mainIdx = currentMain();
  ed.pieces.forEach(([a, b], i) => {
    const el = document.createElement('div');
    el.className = 'piece' + (i === mainIdx ? ' main' : '');
    el.title = 'Click to jump here';
    el.innerHTML = `<button class="icon-btn star" title="${i === mainIdx ? 'Main piece: the models copy its accent and pacing' : 'Make this the main piece'}"><svg viewBox="0 0 20 20"><path d="M10 2.8l2.2 4.6 5 .6-3.7 3.5.9 5-4.4-2.4-4.4 2.4.9-5L2.8 8l5-.6z"/></svg></button><b>${i + 1}</b><span class="pt">${fmtT(a)}</span><span class="pl">${(b - a).toFixed(1)} s</span>
      <button class="icon-btn pp" title="Play piece"><svg viewBox="0 0 20 20" style="fill:currentColor;stroke:none"><path class="i-play" d="M6 4l10 6-10 6z"/><path class="i-pause" d="M5 4h3v12H5zM12 4h3v12h-3z"/></svg></button>
      <button class="icon-btn px" title="Remove piece"><svg viewBox="0 0 20 20"><path d="M5 5l10 10M15 5L5 15"/></svg></button>`;
    el.addEventListener('click', e => {
      if (e.target.closest('button')) return;
      ed.sel = [a, b];
      const pad = Math.max(1, (b - a) * 0.5);
      setView(a - pad, b + pad);
    });
    const pp = el.querySelector('.pp');
    pp.onclick = () => isPlaying(el) ? stopAudio() : playRange(el, a, b);
    el.querySelector('.px').onclick = () => {
      if (isPlaying(el)) stopAudio();
      ed.pieces.splice(i, 1);
      if (ed.main === i) ed.main = null; else if (ed.main > i) ed.main--;
      renderPieces(); drawEditor();
    };
    el.querySelector('.star').onclick = () => { ed.main = i; renderPieces(); };
    box.appendChild(el);
  });
  updateMainNote();
}

// ---- playback

function currentMain() {
  if (!ed.pieces.length) return null;
  if (ed.main != null && ed.main < ed.pieces.length) return ed.main;
  let best = 0;
  ed.pieces.forEach(([a, b], i) => { if (b - a > ed.pieces[best][1] - ed.pieces[best][0]) best = i; });
  return best;
}
function updateMainNote() {
  const i = currentMain();
  const note = $('#mainNote');
  if (i == null) { note.textContent = ''; return; }
  const [a, b] = ed.pieces[i];
  note.textContent = b - a > MAIN_MAX
    ? `Piece ${i + 1} is the main piece. Only its first ${MAIN_MAX} s are used for accent and pacing.`
    : `Piece ${i + 1} is the main piece. The models copy its accent and pacing; pick your most natural ${MAIN_MAX} seconds.`;
}

function playRange(owner, from, to = null) {
  playAudio(owner, ed.src.url, {
    from, to,
    onTick: () => {
      if (!isPlaying(owner)) return drawEditor();
      ed.playhead = player.audio.currentTime;
      // keep the playhead on screen
      const [a, b] = ed.view;
      if (ed.playhead > b || ed.playhead < a) setView(ed.playhead - (b - a) * 0.1, ed.playhead + (b - a) * 0.9);
      else drawEditor();
    },
  });
}
function togglePlay() {
  const btn = $('#playBtn');
  if (player.owner) return stopAudio();
  let from = ed.playhead;
  if (from >= ed.src.duration - 0.05) from = 0;
  playRange(btn, from);
}
$('#playBtn').onclick = togglePlay;
$('#playSelBtn').onclick = () => { const b = $('#playSelBtn'); isPlaying(b) ? stopAudio() : ed.sel && playRange(b, ed.sel[0], ed.sel[1]); };
$('#zoomSelBtn').onclick = zoomToSel;
$('#zoomIn').onclick = () => zoomBy(0.5, ed.sel ? (ed.sel[0] + ed.sel[1]) / 2 : null);
$('#zoomOut').onclick = () => zoomBy(2);
$('#zoomFit').onclick = () => setView(0, ed.src.duration);

function zoomToSel() {
  if (!ed.sel) return;
  const [a, b] = ed.sel, pad = Math.max(0.3, (b - a) * 0.25);
  setView(a - pad, b + pad);
}

function addPiece() {
  if (!ed.sel || ed.sel[1] - ed.sel[0] < 0.2) return;
  let [a, b] = ed.sel;
  const room = MAX_TOTAL - piecesTotal();
  if (room < 0.2) return toast('You already have 5 minutes of pieces. Remove one to add another.', 'error');
  if (b - a > room) { b = a + room; toast(`Trimmed to ${room.toFixed(1)} s to stay within 5 minutes.`); }
  // merge with overlapping pieces
  ed.pieces = ed.pieces.filter(([pa, pb]) => { if (pb < a || pa > b) return true; a = Math.min(a, pa); b = Math.max(b, pb); return false; });
  const mainPiece = ed.main != null ? ed.pieces[ed.main] : null;
  ed.pieces.push([a, b]);
  ed.pieces.sort((x, y) => x[0] - y[0]);
  ed.main = mainPiece ? ed.pieces.indexOf(mainPiece) : null;
  if (ed.main === -1) ed.main = null;
  ed.sel = null;
  renderPieces(); drawEditor();
}
$('#addPieceBtn').onclick = addPiece;

// ---- mouse on detail + overview

const detailWrap = $('#detailWrap');
const tAt = e => { const r = detailWrap.getBoundingClientRect(); return ed.view[0] + (e.clientX - r.left) / r.width * (ed.view[1] - ed.view[0]); };
const pxPerSec = () => detailWrap.clientWidth / (ed.view[1] - ed.view[0]);

detailWrap.addEventListener('mousedown', e => {
  const t = tAt(e), tol = 7 / pxPerSec();
  if (ed.sel && Math.abs(t - ed.sel[0]) < tol) ed.drag = { mode: 'a' };
  else if (ed.sel && Math.abs(t - ed.sel[1]) < tol) ed.drag = { mode: 'b' };
  else ed.drag = { mode: 'new', anchor: t, x0: e.clientX };
  e.preventDefault();
});
window.addEventListener('mousemove', e => {
  if (ed.overDrag) return moveViewTo(e);
  if (!ed.src || !modalOpen()) return;
  if (!ed.drag) {
    if (!ed.sel) { detailWrap.style.cursor = 'crosshair'; return; }
    const t = tAt(e), tol = 7 / pxPerSec();
    detailWrap.style.cursor = (Math.abs(t - ed.sel[0]) < tol || Math.abs(t - ed.sel[1]) < tol) ? 'ew-resize' : 'crosshair';
    return;
  }
  const t = Math.max(0, Math.min(ed.src.duration, tAt(e)));
  if (ed.drag.mode === 'new') {
    if (Math.abs(e.clientX - ed.drag.x0) < 3) return;
    ed.sel = [Math.min(ed.drag.anchor, t), Math.max(ed.drag.anchor, t)];
  } else if (ed.drag.mode === 'a') ed.sel = [Math.min(t, ed.sel[1]), ed.sel[1]];
  else ed.sel = [ed.sel[0], Math.max(t, ed.sel[0])];
  drawEditor();
});
window.addEventListener('mouseup', e => {
  if (ed.overDrag) { ed.overDrag = false; return; }
  if (!ed.drag) return;
  const d = ed.drag; ed.drag = null;
  if (d.mode === 'new' && Math.abs(e.clientX - d.x0) < 3) {
    // a click: move the playhead (and keep playing from there)
    ed.playhead = Math.max(0, Math.min(ed.src.duration, d.anchor));
    if (ed.sel && (ed.playhead < ed.sel[0] || ed.playhead > ed.sel[1])) ed.sel = null;
    if (player.owner === $('#playBtn')) player.audio.currentTime = ed.playhead;
    drawEditor();
  }
});

detailWrap.addEventListener('wheel', e => {
  e.preventDefault();
  if (e.ctrlKey || Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
    zoomBy(Math.exp(e.deltaY * (e.ctrlKey ? 0.02 : 0.004)), tAt(e));
  } else {
    const dt = e.deltaX / pxPerSec();
    setView(ed.view[0] + dt, ed.view[1] + dt);
  }
}, { passive: false });

function moveViewTo(e) {
  const c = $('#overview'), r = c.getBoundingClientRect();
  const t = (e.clientX - r.left) / r.width * ed.src.duration, span = ed.view[1] - ed.view[0];
  setView(t - span / 2, t + span / 2);
}
$('#overview').addEventListener('mousedown', e => { ed.overDrag = true; moveViewTo(e); e.preventDefault(); });

// ---- keyboard

document.addEventListener('keydown', e => {
  if (!modalOpen() || !ed.src || $('#stepEdit').classList.contains('hidden')) return;
  if (/INPUT|TEXTAREA/.test(document.activeElement?.tagName)) return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const k = e.key.toLowerCase();
  if (k === ' ') togglePlay();
  else if (k === 'a') addPiece();
  else if (k === 'z') zoomToSel();
  else if (k === '=' || k === '+') zoomBy(0.5, ed.sel ? (ed.sel[0] + ed.sel[1]) / 2 : ed.playhead);
  else if (k === '-') zoomBy(2);
  else if (k === 'arrowleft' || k === 'arrowright') {
    const dt = (k === 'arrowleft' ? -1 : 1) * (e.shiftKey ? 5 : 1);
    ed.playhead = Math.max(0, Math.min(ed.src.duration, ed.playhead + dt));
    if (player.owner === $('#playBtn')) player.audio.currentTime = ed.playhead;
    drawEditor();
  } else return;
  e.preventDefault();
  e.stopImmediatePropagation();
  if (document.activeElement && document.activeElement.tagName === 'BUTTON') document.activeElement.blur();
}, true);

// ---- preview + save

function clipBody() {
  const segs = ed.pieces.length ? ed.pieces : (ed.sel ? [ed.sel] : []);
  return { source_id: ed.src.id, segments: segs, clean: $('#cleanToggle').checked, main: ed.pieces.length ? currentMain() : null };
}

$('#previewBtn').addEventListener('click', async e => {
  const b = e.currentTarget;
  if (isPlaying(b)) return stopAudio();
  try {
    b.disabled = true;
    const r = await post('/api/preview', clipBody());
    playAudio(b, r.url);
  } catch (err) { toast(err.message, 'error'); }
  b.disabled = false;
});

$('#saveVoice').addEventListener('click', async () => {
  const btn = $('#saveVoice');
  btn.disabled = true;
  try {
    const v = await post('/api/voices', { ...clipBody(), name: $('#voiceName').value, transcript: $('#transcript').value });
    closeModal();
    ed.src = null;
    await loadVoices();
    selectVoice(v.name);
    toast(v.reference_length ? `Saved "${v.name}" with ${fmt(v.reference_length)} of audio.` : `Saved "${v.name}".`);
    script.focus();
  } catch (e) { toast(e.message, 'error'); }
  btn.disabled = false;
});
$('#voiceName').addEventListener('keydown', e => { if (e.key === 'Enter') $('#saveVoice').click(); });

renderPieces();

// ------------------------------------------------------------ boot

(function heroWave() {
  const hw = $('#heroWave');
  [18, 34, 52, 30, 66, 44, 24, 58, 38, 20, 46, 28].forEach((h, i) => {
    const b = document.createElement('i'); b.style.height = `${h}px`; b.style.animationDelay = `${i * 0.09}s`; hw.appendChild(b);
  });
})();

Promise.all([loadVoices(), loadTakes(), loadStatus()]).catch(e => toast(e.message, 'error'));
setInterval(loadStatus, 4000);

// takes picker
(function () {
  const saved = localStorage.getItem('vc.takes') || '1';
  document.querySelectorAll('#takesPicker button').forEach(b => {
    b.classList.toggle('on', b.dataset.n === saved);
    b.onclick = () => {
      document.querySelectorAll('#takesPicker button').forEach(x => x.classList.toggle('on', x === b));
      localStorage.setItem('vc.takes', b.dataset.n);
    };
  });
})();
