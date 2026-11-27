import { formatTime, clamp, normalizeLoop, makeRecentClip, parseTranscript, cueAt, hintText, checkImport } from './core.js';
import { listTracks, getTrack, putTrack, deleteTrack, fingerprint } from './storage.js';

const $ = (id) => document.getElementById(id);
const audio = $('audio');
const memory = new Map();
let track = null;
let objectURL = '';
let selection = 0;
let busy = false;
let playing = false;
let gapTimer = null;
let loops = 0;
let reviewIds = [];
let reviewIndex = -1;
let activeClip = null;
let savedLoop = null;
let saveQueue = Promise.resolve();
let transcriptTimer = null;
let transcript = { cues: [], plainText: '' };
let waveform = null;
let lastSubtitle = null;
let storageAvailable = true;
let drawPending = false;
let toastTimer = null;

function notify(message, error = false) {
  $('status').textContent = message;
  $('status').classList.toggle('is-error', error);
  $('status').classList.add('is-toast');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('status').classList.remove('is-toast'), 4500);
}

function storageWarning() {
  storageAvailable = false;
  $('storage-note').textContent = 'このブラウザでは保存できません。閉じる前に練習データを書き出してください。音源は元ファイルを保管してください。';
}

function meta(record) {
  const { blob, ...metadata } = record;
  if (record === track && savedLoop && reviewIndex >= 0) metadata.loop = savedLoop;
  return structuredClone(metadata);
}

function persist(record = track) {
  if (!record) return saveQueue;
  const snapshot = meta(record);
  snapshot.updatedAt = Date.now();
  memory.set(snapshot.id, { ...memory.get(snapshot.id), ...snapshot });
  saveQueue = saveQueue.then(() => putTrack(snapshot)).catch(() => storageWarning());
  return saveQueue;
}

function updateLibrary() {
  const selected = track?.id || $('library').value;
  $('library').replaceChildren();
  const placeholder = new Option(memory.size ? '保存した音源を選ぶ' : '音源を追加すると、ここに保存されます', '');
  $('library').append(placeholder);
  [...memory.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).forEach((item) => {
    $('library').append(new Option(item.name, item.id));
  });
  $('library').value = selected;
  $('library').disabled = busy || memory.size === 0;
}

function updateEnabled() {
  document.querySelectorAll('[data-needs-audio]').forEach((element) => { element.disabled = !track || busy; });
  $('audio-file').disabled = busy;
  $('library').disabled = busy || memory.size === 0;
  $('review-all').disabled = !track || busy || !track.clips.length;
  $('export-data').disabled = memory.size === 0 || busy;
  $('import-data').disabled = busy;
  $('subtitle-file').disabled = !track || busy;
  $('transcript').disabled = !track || busy;
  $('clear-transcript').disabled = !track || busy;
  $('delete-track').disabled = busy || !memory.has($('library').value);
  $('clips').querySelectorAll('button, input').forEach((element) => { element.disabled = !track || busy; });
}

function clearGap() {
  if (gapTimer !== null) clearTimeout(gapTimer);
  gapTimer = null;
}

function stopPlayback() {
  playing = false;
  clearGap();
  audio.pause();
  renderPlayback();
}

function renderPlayback() {
  $('play').textContent = playing ? '一時停止' : '再生';
  $('play').setAttribute('aria-label', playing ? '一時停止' : '再生');
  $('play').setAttribute('aria-pressed', String(playing));
  $('repeat-count').textContent = String(loops);
}

function setRate() {
  const speed = Number($('speed').value) || 1;
  audio.playbackRate = speed;
  audio.defaultPlaybackRate = speed;
  audio.preservesPitch = true;
  audio.webkitPreservesPitch = true;
  if (track) { track.speed = speed; persist(); }
}

function showLoop() {
  $('loop-start').value = track ? String(Math.round(track.loop.start * 100) / 100) : '0';
  $('loop-end').value = track ? String(Math.round(track.loop.end * 100) / 100) : '0';
  $('loop-start').max = $('loop-end').max = String(track?.duration || 0);
  drawWaveform();
}

function stopReview({ restore = true } = {}) {
  const wasReview = reviewIndex >= 0;
  reviewIds = [];
  reviewIndex = -1;
  $('stop-review').hidden = true;
  if (restore && savedLoop && track) { track.loop = savedLoop; showLoop(); }
  savedLoop = null;
  if (wasReview) { clearGap(); activeClip = null; renderClips(); }
}

function changeLoop(start, end) {
  if (!track) return;
  stopReview();
  clearGap();
  track.loop = normalizeLoop(start, end, track.duration);
  activeClip = null;
  loops = 0;
  showLoop();
  renderClips();
  renderPlayback();
  persist();
  if (playing && audio.paused) startPlayback();
}

async function startPlayback() {
  if (!track || busy) return;
  clearGap();
  const range = track.loop;
  if ($('loop-toggle').checked || reviewIndex >= 0) {
    if (audio.currentTime < range.start || audio.currentTime >= range.end - .035) audio.currentTime = range.start;
  } else if (audio.ended || audio.currentTime >= track.duration - .02) {
    audio.currentTime = 0;
  }
  playing = true;
  renderPlayback();
  try { await audio.play(); }
  catch (error) {
    if (error.name === 'AbortError') return;
    stopPlayback();
    notify('再生できませんでした。もう一度「再生」を押してください。形式によってはMP3やM4Aへの変換が必要です。', true);
  }
}

function seekTo(time) {
  if (!track) return;
  clearGap();
  audio.currentTime = clamp(time, 0, track.duration);
  renderProgress();
  scheduleDraw();
  if (playing && audio.paused) startPlayback();
}

function finishBoundary() {
  if (!playing || !track || gapTimer !== null) return;
  const shouldLoop = $('loop-toggle').checked || reviewIndex >= 0;
  if (!shouldLoop) {
    if (audio.ended) { playing = false; renderPlayback(); }
    return;
  }
  loops += 1;
  audio.pause();
  if (reviewIndex >= 0) {
    reviewIndex += 1;
    if (reviewIndex >= reviewIds.length) {
      stopPlayback();
      stopReview();
      notify('苦手区間をひと通り復習しました。おつかれさまでした。');
      return;
    }
    applyReviewClip();
  }
  audio.currentTime = track.loop.start;
  renderPlayback();
  renderProgress();
  const delay = Number($('gap').value) * 1000;
  if (delay > 0) {
    gapTimer = setTimeout(() => {
      gapTimer = null;
      if (playing) startPlayback();
    }, delay);
  } else {
    startPlayback();
  }
}

function tick() {
  if (track && playing && !document.hidden) {
    if (playing && gapTimer === null && ($('loop-toggle').checked || reviewIndex >= 0) && audio.currentTime >= track.loop.end - .025) finishBoundary();
    renderProgress();
  }
  requestAnimationFrame(tick);
}

function renderProgress() {
  const current = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
  $('current-time').textContent = formatTime(current);
  $('total-time').textContent = formatTime(track?.duration || 0);
  $('seek').value = track ? String(current / track.duration * 100) : '0';
  $('seek').setAttribute('aria-valuetext', `${formatTime(current)} / ${formatTime(track?.duration || 0)}`);
  renderSubtitle();
  if (!audio.paused) scheduleDraw();
}

function scheduleDraw() {
  if (drawPending) return;
  drawPending = true;
  requestAnimationFrame(() => { drawPending = false; drawWaveform(); });
}

function drawWaveform() {
  const canvas = $('waveform');
  const rect = canvas.getBoundingClientRect();
  if (!rect.width) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  if (canvas.width !== Math.round(rect.width * dpr) || canvas.height !== Math.round(rect.height * dpr)) {
    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);
  }
  const ctx = canvas.getContext('2d');
  const width = canvas.width;
  const height = canvas.height;
  ctx.clearRect(0, 0, width, height);
  if (track) {
    const x1 = track.loop.start / track.duration * width;
    const x2 = track.loop.end / track.duration * width;
    ctx.fillStyle = 'rgba(12, 130, 122, 0.10)';
    ctx.fillRect(x1, 0, x2 - x1, height);
    ctx.fillStyle = '#0a817a';
    ctx.fillRect(x1, 0, 2 * dpr, height);
    ctx.fillRect(x2 - 2 * dpr, 0, 2 * dpr, height);
  }
  const points = waveform?.length || 120;
  for (let i = 0; i < points; i += 1) {
    const amplitude = waveform ? Math.max(.025, waveform[i]) : .025;
    const barHeight = amplitude * height * .78;
    ctx.fillStyle = track && i / points <= audio.currentTime / track.duration ? '#0a817a' : '#95b7bd';
    ctx.fillRect(i / points * width, (height - barHeight) / 2, Math.max(dpr, width / points * .55), barHeight);
  }
  if (track) {
    ctx.fillStyle = '#143c46';
    ctx.fillRect(audio.currentTime / track.duration * width, 0, 2 * dpr, height);
  }
}

async function makeWaveform(blob, token) {
  waveform = null;
  drawWaveform();
  // Long recordings use the seek bar directly, avoiding large decoded buffers on mobile.
  if (blob.size > 24 * 1024 * 1024 || !track || track.duration > 600) return;
  let context;
  try {
    const OfflineContext = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    if (!OfflineContext) return;
    context = new OfflineContext(1, 1, 22050);
    const decoded = await context.decodeAudioData(await blob.arrayBuffer());
    if (token !== selection) return;
    const samples = decoded.getChannelData(0);
    const values = new Float32Array(180);
    const stride = Math.max(1, Math.floor(samples.length / values.length));
    let peak = .01;
    for (let i = 0; i < values.length; i += 1) {
      let value = 0;
      for (let j = i * stride; j < Math.min(samples.length, (i + 1) * stride); j += 8) value = Math.max(value, Math.abs(samples[j]));
      values[i] = value;
      peak = Math.max(peak, value);
    }
    waveform = values.map((value) => value / peak);
    drawWaveform();
  } catch { /* Waveform is optional; native playback still works. */ }
}

function waitMetadata() {
  return new Promise((resolve, reject) => {
    const cleanup = () => { clearTimeout(timeout); audio.removeEventListener('loadedmetadata', ready); audio.removeEventListener('error', fail); };
    const ready = () => { cleanup(); resolve(); };
    const fail = () => { cleanup(); reject(new Error('音声を読み込めません。MP3・M4A・WAVなど、保護されていない音源を選んでください。')); };
    const timeout = setTimeout(fail, 15000);
    audio.addEventListener('loadedmetadata', ready, { once: true });
    audio.addEventListener('error', fail, { once: true });
  });
}

async function selectTrack(record) {
  if (!record?.blob) {
    resetPlayer();
    if (record) {
      $('library').value = record.id;
      $('track-title').textContent = record.name;
      $('track-meta').textContent = '練習データのみ保存されています。同じ音声ファイルを追加してください。';
    }
    notify('この音源の練習データがあります。同じ音声ファイルを「音源を追加」から選び直すと続きから使えます。');
    updateEnabled();
    return;
  }
  const token = ++selection;
  stopPlayback();
  stopReview();
  activeClip = null;
  if (objectURL) URL.revokeObjectURL(objectURL);
  objectURL = URL.createObjectURL(record.blob);
  track = null;
  updateEnabled();
  const ready = waitMetadata();
  audio.src = objectURL;
  audio.load();
  try { await ready; }
  catch (error) { resetPlayer(); throw error; }
  if (token !== selection) return;
  if (!Number.isFinite(audio.duration) || audio.duration <= 0) { resetPlayer(); throw new Error('この音源の長さを読み取れませんでした。別の音源を選んでください。'); }
  track = meta(record);
  track.duration = audio.duration;
  track.clips = (track.clips || []).filter((clip) => clip.start < track.duration).map((clip) => ({ ...clip, ...normalizeLoop(clip.start, clip.end, track.duration) }));
  track.loop = normalizeLoop(track.loop?.start || 0, track.loop?.end || track.duration, track.duration);
  track.speed = track.speed || 1;
  track.gap = track.gap || 0;
  track.transcript = track.transcript || '';
  $('track-title').textContent = track.name;
  $('track-meta').textContent = `${formatTime(track.duration)} · ${(record.blob.size / 1024 / 1024).toFixed(1)} MB`;
  $('speed').value = String(track.speed);
  if (!$('speed').value) $('speed').value = '1';
  $('gap').value = String(track.gap);
  if (!$('gap').value) $('gap').value = '0';
  setRate();
  $('transcript').value = track.transcript;
  transcript = parseTranscript(track.transcript);
  lastSubtitle = null;
  loops = 0;
  showLoop();
  renderClips();
  renderProgress();
  renderPlayback();
  updateLibrary();
  updateEnabled();
  persist();
  makeWaveform(record.blob, token);
}

function resetPlayer() {
  stopPlayback();
  stopReview({ restore: false });
  track = null;
  waveform = null;
  activeClip = null;
  audio.removeAttribute('src');
  audio.load();
  if (objectURL) URL.revokeObjectURL(objectURL);
  objectURL = '';
  $('track-title').textContent = '練習する音源を選びましょう';
  $('track-meta').textContent = 'MP3・M4A・WAVなどに対応';
  $('transcript').value = '';
  transcript = { cues: [], plainText: '' };
  loops = 0;
  $('library').value = '';
  showLoop(); renderClips(); renderProgress(); renderPlayback(); updateEnabled();
}

async function importAudio(file) {
  if (!file || busy) return;
  if (file.size === 0) { notify('空のファイルです。音声ファイルを選んでください。', true); return; }
  if (file.size > 200 * 1024 * 1024) { notify('音源は200 MB以下で選んでください。長い音源は分割すると扱いやすくなります。', true); return; }
  busy = true; updateEnabled(); notify('音源を読み込んでいます…');
  try {
    await saveQueue;
    const id = await fingerprint(file);
    const previous = memory.get(id) || await getTrack(id).catch(() => null);
    const record = { id, name: file.name, size: file.size, lastModified: file.lastModified || 0, duration: 0, clips: [], transcript: '', loop: { start: 0, end: 0 }, speed: 1, gap: 0, ...previous, blob: file, updatedAt: Date.now() };
    await selectTrack(record);
    record.duration = track.duration;
    record.loop = track.loop;
    memory.set(id, { ...record, ...track });
    try { await putTrack({ ...record, ...track }); }
    catch { storageWarning(); }
    updateLibrary();
    notify(storageAvailable ? '音源を読み込みました。「再生」を押して練習を始めましょう。' : '音源を読み込みました。現在は一時利用です。保存状態をご確認ください。');
  } catch (error) { notify(error.message || '音源を読み込めませんでした。', true); }
  finally { busy = false; $('audio-file').value = ''; updateEnabled(); }
}

function renderClips() {
  $('clips').replaceChildren();
  const clips = track?.clips || [];
  $('clip-count').textContent = String(clips.length);
  $('review-all').disabled = !clips.length || busy;
  if (!clips.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = 'ついていけなかったら「今のところ苦手」。直前の区間がここに集まります。';
    $('clips').append(empty);
    return;
  }
  clips.forEach((clip, index) => {
    const card = document.createElement('article');
    card.className = `clip-card${activeClip === clip.id ? ' is-active' : ''}`;
    const title = document.createElement('h3');
    title.className = 'clip-title';
    title.textContent = `苦手区間 ${index + 1}`;
    const time = document.createElement('p');
    time.className = 'clip-meta';
    time.textContent = `${formatTime(clip.start)} – ${formatTime(clip.end)} · ${(clip.end - clip.start).toFixed(1)}秒`;
    const note = document.createElement('input');
    note.type = 'text'; note.className = 'clip-note'; note.maxLength = 200;
    note.placeholder = '気づいたことをメモ'; note.value = clip.note || '';
    note.setAttribute('aria-label', `苦手区間 ${index + 1} のメモ`);
    note.addEventListener('input', () => { if (!track || busy) return; clip.note = note.value; persist(); });
    const actions = document.createElement('div'); actions.className = 'clip-actions';
    const play = document.createElement('button'); play.type = 'button'; play.textContent = 'この区間を練習';
    play.addEventListener('click', () => {
      if (!track || busy) return;
      stopReview(); stopPlayback(); activeClip = clip.id;
      track.loop = { start: clip.start, end: clip.end };
      $('loop-toggle').checked = true; loops = 0;
      showLoop(); renderClips(); persist();
      audio.currentTime = clip.start; startPlayback();
    });
    const remove = document.createElement('button'); remove.type = 'button'; remove.textContent = '削除';
    remove.className = 'button-quiet'; remove.setAttribute('aria-label', `苦手区間 ${index + 1} を削除`);
    remove.addEventListener('click', () => {
      if (!track || busy) return;
      if (reviewIndex >= 0) { stopPlayback(); stopReview(); }
      track.clips = track.clips.filter((item) => item.id !== clip.id);
      if (activeClip === clip.id) activeClip = null;
      renderClips(); persist(); notify('苦手区間を削除しました。');
    });
    actions.append(play, remove); card.append(title, time, note, actions); $('clips').append(card);
    [play, remove, note].forEach((element) => { element.disabled = busy; });
  });
}

function saveClip() {
  if (!track) return;
  if (track.clips.length >= 500) { notify('保存できる苦手区間は1音源につき500件です。不要な区間を削除してください。', true); return; }
  const range = makeRecentClip(audio.currentTime, track.duration, Number($('clip-lookback').value));
  if (audio.currentTime < .25) { notify('少し再生してから押すと、直前の区間を保存できます。'); return; }
  track.clips.push({ id: crypto.randomUUID(), ...range, note: '' });
  renderClips(); persist(); notify(`${formatTime(range.start)} – ${formatTime(range.end)} を苦手区間に保存しました。`);
}

function applyReviewClip() {
  const clip = track?.clips.find((item) => item.id === reviewIds[reviewIndex]);
  if (!clip) return;
  activeClip = clip.id;
  track.loop = { start: clip.start, end: clip.end };
  showLoop(); renderClips();
  notify(`苦手区間を復習中 ${reviewIndex + 1} / ${reviewIds.length}`);
}

function renderSubtitle() {
  let text = transcript.cues.length ? cueAt(transcript.cues, audio.currentTime || 0) : transcript.plainText;
  if (!text) text = transcript.cues.length ? 'この位置に字幕はありません。' : '字幕を追加すると、ここで確認できます。';
  const mode = $('subtitle-mode').value;
  if (mode === 'hidden') text = '字幕を隠しています。耳に集中しましょう。';
  else if (mode === 'hint' && (transcript.plainText || transcript.cues.length)) text = hintText(text);
  if (lastSubtitle !== text) { $('subtitle-display').textContent = text; lastSubtitle = text; }
}

function updateTranscript(value) {
  if (!track) return;
  track.transcript = value.slice(0, 500000);
  transcript = parseTranscript(track.transcript);
  lastSubtitle = null; renderSubtitle(); persist();
}

$('audio-file').addEventListener('change', (event) => importAudio(event.target.files[0]));
$('drop-zone').addEventListener('dragover', (event) => { event.preventDefault(); $('drop-zone').classList.add('is-dragging'); });
$('drop-zone').addEventListener('dragleave', () => $('drop-zone').classList.remove('is-dragging'));
$('drop-zone').addEventListener('drop', (event) => { event.preventDefault(); $('drop-zone').classList.remove('is-dragging'); importAudio(event.dataTransfer.files[0]); });
$('library').addEventListener('change', async () => {
  const id = $('library').value;
  if (!id || busy) return;
  busy = true; updateEnabled();
  try {
    await saveQueue;
    const local = memory.get(id);
    const stored = local?.blob ? local : await getTrack(id);
    await selectTrack(stored || local);
    if (track?.id === id) notify('保存した音源を開きました。');
  } catch (error) { notify(error.message, true); }
  finally { busy = false; updateEnabled(); }
});
$('delete-track').addEventListener('click', async () => {
  const target = memory.get($('library').value);
  if (!target || busy || !confirm(`「${target.name}」の音源と練習データを、このブラウザから削除しますか？ 元のファイルは残ります。`)) return;
  const id = target.id;
  busy = true; updateEnabled();
  clearTimeout(transcriptTimer);
  await saveQueue;
  try { await deleteTrack(id); }
  catch { notify('保存データを削除できませんでした。もう一度お試しください。', true); busy = false; updateEnabled(); return; }
  memory.delete(id); resetPlayer(); busy = false; updateLibrary(); updateEnabled(); notify('このブラウザから音源と練習データを削除しました。');
});
$('play').addEventListener('click', () => playing ? stopPlayback() : startPlayback());
$('back').addEventListener('click', () => seekTo(audio.currentTime - 5));
$('forward').addEventListener('click', () => seekTo(audio.currentTime + 5));
$('seek').addEventListener('input', () => seekTo(Number($('seek').value) / 100 * (track?.duration || 0)));
$('waveform').addEventListener('click', (event) => {
  if (!track) return;
  const rect = $('waveform').getBoundingClientRect();
  seekTo((event.clientX - rect.left) / rect.width * track.duration); drawWaveform();
});
$('speed').addEventListener('change', setRate);
$('gap').addEventListener('change', () => { if (track) { track.gap = Number($('gap').value); persist(); } });
$('loop-toggle').addEventListener('change', () => {
  stopReview(); clearGap();
  if (playing && audio.paused) startPlayback();
});
$('set-a').addEventListener('click', () => {
  if (!track) return;
  changeLoop(audio.currentTime, track.loop.end <= audio.currentTime + .25 ? Math.min(track.duration, audio.currentTime + 8) : track.loop.end);
});
$('set-b').addEventListener('click', () => {
  if (!track) return;
  changeLoop(track.loop.start >= audio.currentTime - .25 ? Math.max(0, audio.currentTime - 8) : track.loop.start, audio.currentTime);
});
$('loop-start').addEventListener('change', () => changeLoop(Number($('loop-start').value), Number($('loop-end').value)));
$('loop-end').addEventListener('change', () => changeLoop(Number($('loop-start').value), Number($('loop-end').value)));
$('reset-loop').addEventListener('click', () => track && changeLoop(0, track.duration));
$('save-clip').addEventListener('click', saveClip);
$('review-all').addEventListener('click', () => {
  if (!track?.clips.length) return;
  stopPlayback(); stopReview();
  savedLoop = { ...track.loop };
  reviewIds = track.clips.map((clip) => clip.id); reviewIndex = 0; loops = 0;
  $('stop-review').hidden = false; applyReviewClip(); audio.currentTime = track.loop.start; startPlayback();
});
$('stop-review').addEventListener('click', () => { stopPlayback(); stopReview(); notify('まとめて復習を終了しました。'); });
$('subtitle-mode').addEventListener('change', () => { lastSubtitle = null; renderSubtitle(); });
$('transcript').addEventListener('input', () => {
  clearTimeout(transcriptTimer);
  const currentId = track?.id;
  const value = $('transcript').value;
  // Capture the track so switching materials never writes text into the next one.
  updateTranscript(value);
  transcriptTimer = setTimeout(() => { if (track?.id === currentId) renderSubtitle(); }, 150);
});
$('clear-transcript').addEventListener('click', () => { $('transcript').value = ''; updateTranscript(''); });
$('subtitle-file').addEventListener('change', async (event) => {
  const file = event.target.files[0];
  if (!file || !track) return;
  const id = track.id;
  try {
    if (file.size > 2 * 1024 * 1024) throw new Error('字幕ファイルは2 MB以下で選んでください。');
    const text = await file.text();
    if (track?.id !== id) return;
    if (text.length > 500000) throw new Error('字幕は50万文字以内で選んでください。');
    $('transcript').value = text; updateTranscript(text);
    notify(transcript.cues.length ? `${transcript.cues.length}区間の字幕を読み込みました。` : 'テキストを読み込みました。');
  } catch (error) { notify(error.message, true); }
  finally { $('subtitle-file').value = ''; }
});
$('export-data').addEventListener('click', async () => {
  await persist();
  const data = { version: 1, exportedAt: new Date().toISOString(), tracks: [...memory.values()].map(meta) };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a'); a.href = url; a.download = `shadowing-data-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 10000);
  notify('練習データを書き出しました。音声ファイルは含まれません。');
});
$('import-data').addEventListener('change', async (event) => {
  const file = event.target.files[0];
  if (!file || busy) return;
  busy = true; updateEnabled();
  try {
    if (file.size > 10 * 1024 * 1024) throw new Error('練習データは10 MB以下で選んでください。');
    const data = checkImport(JSON.parse(await file.text()));
    if (!data.tracks.length) throw new Error('取り込める練習データがありません。');
    stopPlayback(); stopReview();
    await saveQueue;
    for (const item of data.tracks) {
      const existing = memory.get(item.id);
      const clips = new Map((existing?.clips || []).map((clip) => [clip.id, clip]));
      item.clips.forEach((clip) => { if (!clips.has(clip.id)) clips.set(clip.id, clip); });
      const merged = { ...item, ...existing, clips: [...clips.values()].slice(0, 500), transcript: existing?.transcript || item.transcript, updatedAt: Date.now() };
      memory.set(item.id, merged);
      await persist(merged);
      if (track?.id === item.id) { track = meta(merged); $('transcript').value = track.transcript; transcript = parseTranscript(track.transcript); renderClips(); renderSubtitle(); }
    }
    updateLibrary(); notify(`${data.tracks.length}件の練習データを取り込みました。音源がない場合は同じファイルを追加してください。`);
  } catch (error) { notify(error.message || '練習データを読み込めませんでした。', true); }
  finally { busy = false; $('import-data').value = ''; updateEnabled(); }
});

audio.addEventListener('timeupdate', () => {
  if (playing && track && gapTimer === null && ($('loop-toggle').checked || reviewIndex >= 0) && audio.currentTime >= track.loop.end - .025) finishBoundary();
  renderProgress();
});
audio.addEventListener('ended', () => { if (audio.ended) finishBoundary(); });
audio.addEventListener('play', () => { playing = true; renderPlayback(); });
audio.addEventListener('pause', () => {
  // A system interruption should leave the UI ready to resume. Gap pauses are intentional.
  queueMicrotask(() => {
    if (audio.paused && gapTimer === null && !audio.ended) { playing = false; renderPlayback(); }
  });
});
audio.addEventListener('error', () => { if (track) { stopPlayback(); notify('音源の再生中にエラーが発生しました。音源を選び直してください。', true); } });
document.addEventListener('keydown', (event) => {
  if (event.metaKey || event.ctrlKey || event.altKey || event.repeat || /INPUT|TEXTAREA|SELECT|BUTTON|SUMMARY/.test(event.target.tagName) || event.target.isContentEditable || !track || busy) return;
  if (event.code === 'Space') { event.preventDefault(); playing ? stopPlayback() : startPlayback(); }
  else if (event.key.toLowerCase() === 'b') { event.preventDefault(); saveClip(); }
  else if (event.key === 'ArrowLeft') { event.preventDefault(); seekTo(audio.currentTime - 5); }
  else if (event.key === 'ArrowRight') { event.preventDefault(); seekTo(audio.currentTime + 5); }
});
window.addEventListener('resize', scheduleDraw);
document.addEventListener('visibilitychange', () => {
  if (document.hidden && gapTimer !== null) { stopPlayback(); notify('画面を閉じたため、待ち時間中の再生を一時停止しました。'); }
});

async function init() {
  try { (await listTracks()).forEach((record) => memory.set(record.id, record)); }
  catch { storageWarning(); }
  updateLibrary(); updateEnabled(); renderClips(); renderSubtitle(); renderPlayback(); drawWaveform();
  requestAnimationFrame(tick);
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
    navigator.serviceWorker.register('./sw.js').catch(() => { /* Online use is still available. */ });
  }
}
init();
