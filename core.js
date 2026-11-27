/** Pure helpers shared by the player and its tests. No browser APIs are used here. */

const MAX_DURATION = 7 * 24 * 60 * 60;
const MAX_TRANSCRIPT_LENGTH = 1_000_000;

const finite = (value, fallback = 0) => Number.isFinite(value) ? value : fallback;
const string = (value, limit) => typeof value === 'string' ? value.slice(0, limit) : '';

export function clamp(number, min, max) {
  const lower = finite(min);
  const upper = Math.max(lower, finite(max, lower));
  if (Number.isNaN(number) || typeof number !== 'number') return lower;
  return Math.min(upper, Math.max(lower, number));
}

export function formatTime(seconds) {
  const total = Math.floor(Math.max(0, finite(seconds)));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total / 60) % 60;
  const remainder = String(total % 60).padStart(2, '0');
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${remainder}`
    : `${minutes}:${remainder}`;
}

/** Unknown/empty audio has the sole degenerate range { start: 0, end: 0 }. */
export function normalizeLoop(start, end, duration) {
  const length = Math.max(0, finite(duration));
  if (length === 0) return { start: 0, end: 0 };
  const minimum = Math.min(0.25, length);
  let left = clamp(finite(start), 0, length);
  let right = clamp(finite(end, length), 0, length);
  if (left > right) [left, right] = [right, left];
  if (right - left < minimum) {
    right = Math.min(length, left + minimum);
    left = Math.max(0, Math.min(left, right - minimum));
  }
  return { start: left, end: right };
}

export function makeRecentClip(currentTime, duration, lookback = 8) {
  const length = Math.max(0, finite(duration));
  const end = clamp(finite(currentTime), 0, length);
  const width = Math.max(0.25, finite(lookback, 8));
  return normalizeLoop(Math.max(0, end - width), end, length);
}

function timestamp(value) {
  const match = /^(?:(\d+):)?(\d{2}):(\d{2})[.,](\d{1,3})$/.exec(value);
  if (!match) return null;
  const hours = Number(match[1] || 0);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  if (minutes >= 60 || seconds >= 60) return null;
  const result = hours * 3600 + minutes * 60 + seconds + Number(match[4].padEnd(3, '0')) / 1000;
  return Number.isFinite(result) ? result : null;
}

/** Accept SRT, WebVTT, or ordinary text. Broken timed cues are omitted. */
export function parseTranscript(text) {
  const source = (typeof text === 'string' ? text : '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
  if (!source) return { cues: [], plainText: '' };
  const isTimed = /^WEBVTT(?:\s|$)/.test(source) || /^\s*[\d:.,]+\s*-->/m.test(source);
  if (!isTimed) return { cues: [], plainText: source };

  const cues = [];
  for (const block of source.split(/\n[\t ]*\n/)) {
    const lines = block.split('\n');
    const first = lines[0].trim();
    if (/^(?:NOTE(?:\s|$)|STYLE(?:\s|$)|REGION(?:\s|$))/.test(first)) continue;
    const timingIndex = lines.findIndex(line => line.includes('-->'));
    if (timingIndex < 0) continue;
    const timing = /^\s*(\S+)\s+-->\s+(\S+)(?:[\t ]+.*)?$/.exec(lines[timingIndex]);
    if (!timing) continue;
    const start = timestamp(timing[1]);
    const end = timestamp(timing[2]);
    const content = lines.slice(timingIndex + 1).join('\n').trim();
    if (start === null || end === null || end <= start || !content) continue;
    cues.push({ start, end, text: content });
  }
  cues.sort((a, b) => a.start - b.start);
  return { cues, plainText: cues.map(cue => cue.text).join('\n') };
}

/** Cue end times are exclusive. The most recently started active cue wins. */
export function cueAt(cues, time) {
  if (!Array.isArray(cues) || !Number.isFinite(time)) return '';
  let active = null;
  for (const cue of cues) {
    if (cue && Number.isFinite(cue.start) && Number.isFinite(cue.end)
      && cue.start <= time && time < cue.end
      && (!active || cue.start >= active.start)) active = cue;
  }
  return active && typeof active.text === 'string' ? active.text : '';
}

export function hintText(text) {
  if (typeof text !== 'string') return '';
  return text.replace(/\r\n?/g, '\n').split('\n').map(line => {
    const clean = line.trim();
    if (!clean) return '';
    if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(clean)) {
      const characters = Array.from(clean);
      return characters.slice(0, 8).join('') + (characters.length > 8 ? '…' : '');
    }
    const words = clean.split(/\s+/);
    return words.slice(0, 4).join(' ') + (words.length > 4 ? '…' : '');
  }).join('\n');
}

/** Validate and copy only supported fields; imported audio bytes are never accepted. */
export function checkImport(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)
    || data.version !== 1 || !Array.isArray(data.tracks)) {
    throw new Error('対応する学習データではありません。version: 1 と tracks 配列が必要です。');
  }
  const tracks = [];
  const seenTracks = new Set();
  for (const track of data.tracks.slice(0, 1000)) {
    if (!track || typeof track !== 'object' || Array.isArray(track)) continue;
    const id = string(track.id, 256).trim();
    const name = string(track.name, 300).trim();
    if (!id || !name || seenTracks.has(id)) continue;
    seenTracks.add(id);
    const duration = clamp(finite(track.duration), 0, MAX_DURATION);
    const clips = [];
    const seenClips = new Set();
    if (duration > 0 && Array.isArray(track.clips)) {
      for (const clip of track.clips.slice(0, 10000)) {
        if (!clip || typeof clip !== 'object' || Array.isArray(clip)) continue;
        const clipId = string(clip.id, 256).trim();
        if (!clipId || seenClips.has(clipId)
          || !Number.isFinite(clip.start) || !Number.isFinite(clip.end)
          || clip.end <= clip.start) continue;
        seenClips.add(clipId);
        clips.push({
          id: clipId,
          ...normalizeLoop(clip.start, clip.end, duration),
          note: string(clip.note, 2000),
        });
      }
    }
    tracks.push({
      id,
      name,
      size: Math.floor(clamp(finite(track.size), 0, Number.MAX_SAFE_INTEGER)),
      lastModified: Math.floor(clamp(finite(track.lastModified), 0, Number.MAX_SAFE_INTEGER)),
      duration,
      clips,
      transcript: string(track.transcript, MAX_TRANSCRIPT_LENGTH),
      loop: normalizeLoop(track.loop?.start, track.loop?.end, duration),
      speed: clamp(finite(track.speed, 1), 0.5, 1.5),
      gap: clamp(finite(track.gap), 0, 10),
    });
  }
  return { version: 1, tracks };
}
