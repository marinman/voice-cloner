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
      <div style="min-width:0"><div class="voice-name">${esc(v.name)}</div><div class="voice-meta">${v.length.toFixed(1)} s sample</div></div>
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
      state.takes.unshift(j.take);
      renderTakes(j.take.id);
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
  if (e.key === 'Escape') closeModal();
  if (e.key === ' ' && e.target === document.body && player.owner) { e.preventDefault(); stopAudio(); }
});

// ------------------------------------------------------------ takes

const ICONS = {
  finder: '<svg viewBox="0 0 20 20"><path d="M3 6a2 2 0 012-2h3l2 2h5a2 2 0 012 2v6a2 2 0 01-2 2H5a2 2 0 01-2-2z"/></svg>',
  download: '<svg viewBox="0 0 20 20"><path d="M10 3v10M6 9l4 4 4-4M4 16h12"/></svg>',
  reuse: '<svg viewBox="0 0 20 20"><path d="M4 10a6 6 0 0110.5-4M16 10a6 6 0 01-10.5 4M14 3v3h-3M6 17v-3h3"/></svg>',
  del: '<svg viewBox="0 0 20 20"><path d="M4 6h12M8 6V4h4v2M6 6l1 10h6l1-10"/></svg>',
};

function renderTakes(freshId) {
  const box = $('#takes');
  box.innerHTML = '';
  if (!state.takes.length) {
    box.innerHTML = '<div class="takes-empty">Your voiceovers will show up here. Each one is also saved as an MP3 and a WAV in the outputs folder.</div>';
    return;
  }
  for (const t of state.takes) {
    const el = document.createElement('div');
    el.className = 'take' + (t.id === freshId ? ' fresh' : '');
    el.innerHTML = `
      <button class="play" title="Play"><svg viewBox="0 0 20 20"><path class="i-play" d="M6 4l10 6-10 6z"/><path class="i-pause" d="M5 4h3v12H5zM12 4h3v12h-3z"/></svg></button>
      <div class="take-body">
        <div class="take-top"><strong>${esc(t.voice)}</strong><span class="chip">${esc(t.model_name)}</span><span class="t-time">${fmt(t.seconds)}</span><span>${ago(t.created)}</span></div>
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
window.addEventListener('resize', () => { renderTakes(); if (trim.src) drawTrim(); });

// ------------------------------------------------------------ new voice modal

const trim = { src: null, sel: [0, 0], drag: null };

function openModal() {
  $('#voiceModal').classList.remove('hidden');
  showStep('drop');
}
function closeModal() {
  if ($('#voiceModal').classList.contains('hidden')) return;
  if (player.owner === $('#playSel')) stopAudio();
  $('#voiceModal').classList.add('hidden');
}
function showStep(s) {
  $('#stepDrop').classList.toggle('hidden', s !== 'drop');
  $('#stepTrim').classList.toggle('hidden', s !== 'trim');
  $('#uploading').classList.add('hidden');
  $('#dropzone').classList.remove('hidden');
}
$('#newVoiceBtn').onclick = openModal;
$('#heroNewVoice').onclick = openModal;
document.querySelectorAll('[data-close]').forEach(b => b.onclick = closeModal);
$('#voiceModal').addEventListener('mousedown', e => { if (e.target.id === 'voiceModal') closeModal(); });
$('#changeFile').onclick = () => { if (player.owner === $('#playSel')) stopAudio(); showStep('drop'); };

async function handleFile(file) {
  if (!file) return;
  if ($('#voiceModal').classList.contains('hidden')) openModal();
  $('#dropzone').classList.add('hidden');
  $('#uploading').classList.remove('hidden');
  try {
    const fd = new FormData();
    fd.append('file', file);
    trim.src = await api('/api/source', { method: 'POST', body: fd });
    const d = trim.src.duration;
    trim.sel = [0, Math.min(d, 10)].map(x => x / d);
    $('#voiceName').value = trim.src.name || '';
    $('#transcript').value = '';
    $('#srcDur').textContent = fmt(d);
    showStep('trim');
    drawTrim();
    $('#voiceName').focus();
    $('#voiceName').select();
  } catch (e) {
    showStep('drop');
    toast(e.message, 'error');
  }
}

$('#fileInput').addEventListener('change', e => { handleFile(e.target.files[0]); e.target.value = ''; });
const dz = $('#dropzone');
['dragenter', 'dragover'].forEach(ev => dz.addEventListener(ev, e => { e.preventDefault(); dz.classList.add('over'); }));
['dragleave', 'drop'].forEach(ev => dz.addEventListener(ev, () => dz.classList.remove('over')));
// Accept drops anywhere in the window.
window.addEventListener('dragover', e => e.preventDefault());
window.addEventListener('drop', e => { e.preventDefault(); const f = e.dataTransfer.files[0]; if (f) handleFile(f); });

function drawTrim() {
  const c = $('#trimWave');
  const ph = isPlaying($('#playSel')) && trim.src ? player.audio.currentTime / trim.src.duration : null;
  drawWave(c, trim.src.peaks, { sel: trim.sel, playhead: ph, bar: 2, gap: 1 });
  const d = trim.src.duration, len = (trim.sel[1] - trim.sel[0]) * d;
  $('#selLen').textContent = len.toFixed(1);
  $('#selLen').parentElement.classList.toggle('bad', len < 5);
  $('#selRange').textContent = `${fmt(trim.sel[0] * d)} to ${fmt(trim.sel[1] * d)}`;
}

const wrap = $('#trimWaveWrap');
wrap.addEventListener('mousedown', e => {
  const r = wrap.getBoundingClientRect(), x = (e.clientX - r.left) / r.width;
  const px = 8 / r.width;
  const [a, b] = trim.sel;
  if (Math.abs(x - a) < px) trim.drag = { mode: 'a' };
  else if (Math.abs(x - b) < px) trim.drag = { mode: 'b' };
  else if (x > a && x < b) trim.drag = { mode: 'move', off: x - a, w: b - a };
  else { trim.sel = [x, x]; trim.drag = { mode: 'b', anchor: x }; }
  if (player.owner === $('#playSel')) stopAudio();
  e.preventDefault();
});
window.addEventListener('mousemove', e => {
  if (!trim.drag) {
    if (!trim.src) return;
    const r = wrap.getBoundingClientRect(), x = (e.clientX - r.left) / r.width, px = 8 / r.width;
    wrap.style.cursor = (Math.abs(x - trim.sel[0]) < px || Math.abs(x - trim.sel[1]) < px) ? 'ew-resize'
      : (x > trim.sel[0] && x < trim.sel[1]) ? 'grab' : 'crosshair';
    return;
  }
  const r = wrap.getBoundingClientRect();
  const x = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
  const maxW = MAX_SEL / trim.src.duration;
  let [a, b] = trim.sel;
  if (trim.drag.mode === 'move') { a = Math.min(1 - trim.drag.w, Math.max(0, x - trim.drag.off)); b = a + trim.drag.w; }
  else if (trim.drag.mode === 'a') { a = Math.min(x, b); if (b - a > maxW) a = b - maxW; }
  else { b = Math.max(x, a); if (b - a > maxW) b = a + maxW; }
  if (trim.drag.anchor != null && x < trim.drag.anchor) { a = x; b = trim.drag.anchor; if (b - a > maxW) a = b - maxW; }
  trim.sel = [a, b];
  drawTrim();
});
window.addEventListener('mouseup', () => { trim.drag = null; });

$('#playSel').addEventListener('click', e => {
  const b = e.currentTarget;
  if (isPlaying(b)) return stopAudio();
  const d = trim.src.duration;
  playAudio(b, trim.src.url, { from: trim.sel[0] * d, to: trim.sel[1] * d, onTick: drawTrim });
});
$('#playSel').addEventListener('stopped', drawTrim);

$('#saveVoice').addEventListener('click', async () => {
  const d = trim.src.duration;
  const btn = $('#saveVoice');
  btn.disabled = true;
  try {
    const v = await post('/api/voices', {
      source_id: trim.src.id, start: trim.sel[0] * d, end: trim.sel[1] * d,
      name: $('#voiceName').value, clean: $('#cleanToggle').checked, transcript: $('#transcript').value,
    });
    closeModal();
    await loadVoices();
    selectVoice(v.name);
    toast(`Saved "${v.name}".`);
    script.focus();
  } catch (e) { toast(e.message, 'error'); }
  btn.disabled = false;
});
$('#voiceName').addEventListener('keydown', e => { if (e.key === 'Enter') $('#saveVoice').click(); });

// ------------------------------------------------------------ boot

(function heroWave() {
  const hw = $('#heroWave');
  [18, 34, 52, 30, 66, 44, 24, 58, 38, 20, 46, 28].forEach((h, i) => {
    const b = document.createElement('i'); b.style.height = `${h}px`; b.style.animationDelay = `${i * 0.09}s`; hw.appendChild(b);
  });
})();

Promise.all([loadVoices(), loadTakes(), loadStatus()]).catch(e => toast(e.message, 'error'));
setInterval(loadStatus, 4000);
