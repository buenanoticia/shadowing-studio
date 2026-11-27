import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clamp, formatTime, normalizeLoop, makeRecentClip,
  parseTranscript, cueAt, hintText, checkImport,
} from '../core.js';

test('formatTime handles minute/hour boundaries and unavailable duration', () => {
  assert.equal(formatTime(0), '0:00');
  assert.equal(formatTime(59.999), '0:59');
  assert.equal(formatTime(60), '1:00');
  assert.equal(formatTime(3600), '1:00:00');
  assert.equal(formatTime(3661), '1:01:01');
  for (const value of [NaN, Infinity, -1, undefined]) assert.equal(formatTime(value), '0:00');
});

test('clamp handles bounds, infinities, and invalid numeric input', () => {
  assert.equal(clamp(3, 0, 5), 3);
  assert.equal(clamp(-1, 0, 5), 0);
  assert.equal(clamp(Infinity, 0, 5), 5);
  assert.equal(clamp(-Infinity, 0, 5), 0);
  assert.equal(clamp(NaN, 0.5, 1.5), 0.5);
  assert.equal(clamp('1', 0, 5), 0);
});

test('normalizeLoop keeps finite, ordered, playable ranges at both boundaries', () => {
  assert.deepEqual(normalizeLoop(8, 3, 10), { start: 3, end: 8 });
  assert.deepEqual(normalizeLoop(-8, 30, 10), { start: 0, end: 10 });
  assert.deepEqual(normalizeLoop(10, 10, 10), { start: 9.75, end: 10 });
  assert.deepEqual(normalizeLoop(0, 0, 10), { start: 0, end: 0.25 });
  assert.deepEqual(normalizeLoop(0.05, 0.09, 0.1), { start: 0, end: 0.1 });
  assert.deepEqual(normalizeLoop(NaN, Infinity, 10), { start: 0, end: 10 });
  for (const duration of [0, -1, NaN, Infinity]) {
    assert.deepEqual(normalizeLoop(1, 2, duration), { start: 0, end: 0 });
  }
});

test('recent clip covers preceding audio and stays within duration', () => {
  assert.deepEqual(makeRecentClip(20, 30), { start: 12, end: 20 });
  assert.deepEqual(makeRecentClip(3, 30), { start: 0, end: 3 });
  assert.deepEqual(makeRecentClip(35, 30, 5), { start: 25, end: 30 });
  assert.deepEqual(makeRecentClip(0, 30), { start: 0, end: 0.25 });
  assert.deepEqual(makeRecentClip(2, 0), { start: 0, end: 0 });
});

test('SRT accepts BOM, CRLF, identifiers, and multiline cues, sorted by start', () => {
  const result = parseTranscript('\uFEFF2\r\n00:00:03,250 --> 00:00:05,500\r\nTwo\r\nlines\r\n\r\n1\r\n00:00:01,000 --> 00:00:03,000\r\nFirst\r\n');
  assert.deepEqual(result, {
    cues: [
      { start: 1, end: 3, text: 'First' },
      { start: 3.25, end: 5.5, text: 'Two\nlines' },
    ],
    plainText: 'First\nTwo\nlines',
  });
});

test('WebVTT ignores header, NOTE, STYLE and REGION and accepts cue settings', () => {
  const result = parseTranscript(`WEBVTT - Example
Kind: captions

NOTE hidden note
00:01.000 --> 00:02.000
Not a cue

STYLE
::cue { color: lime; }

REGION
id:example

speaker-one
00:01.500 --> 00:03.000 align:start position:0%
Hello there

00:00:04.000 --> 00:00:05.000
Next`);
  assert.deepEqual(result.cues, [
    { start: 1.5, end: 3, text: 'Hello there' },
    { start: 4, end: 5, text: 'Next' },
  ]);
});

test('invalid and empty timed cues are omitted without leaking cue IDs into plain text', () => {
  const result = parseTranscript(`WEBVTT

00:05.000 --> 00:03.000
Reversed

00:60.000 --> 00:62.000
Invalid seconds

00:01.000 --> nope
Bad end

00:01.000 --> 00:02.000

00:02.000 --> 00:03.000
Valid`);
  assert.deepEqual(result, { cues: [{ start: 2, end: 3, text: 'Valid' }], plainText: 'Valid' });
});

test('plain transcripts preserve paragraphs and ordinary arrows', () => {
  assert.deepEqual(parseTranscript('  Hello\r\n\r\nworld --> tomorrow  '), {
    cues: [], plainText: 'Hello\n\nworld --> tomorrow',
  });
  assert.deepEqual(parseTranscript(null), { cues: [], plainText: '' });
});

test('cueAt uses exclusive ends and selects the latest active overlapping cue', () => {
  const cues = [
    { start: 1, end: 6, text: 'Long' },
    { start: 2, end: 3, text: 'Short' },
    { start: 6, end: 7, text: 'Next' },
  ];
  assert.equal(cueAt(cues, 0), '');
  assert.equal(cueAt(cues, 1), 'Long');
  assert.equal(cueAt(cues, 2), 'Short');
  assert.equal(cueAt(cues, 3), 'Long');
  assert.equal(cueAt(cues, 6), 'Next');
  assert.equal(cueAt(cues, 7), '');
  assert.equal(cueAt(cues, NaN), '');
});

test('hintText reveals four words or eight CJK characters independently per line', () => {
  assert.equal(hintText('One two three four five six\nHola, ¿cómo estás?'), 'One two three four…\nHola, ¿cómo estás?');
  assert.equal(hintText('今日はよい天気なので散歩する'), '今日はよい天気な…');
  assert.equal(hintText('這是我的中文練習素材'), '這是我的中文練習…');
  assert.equal(hintText('短い\n\nA short line'), '短い\n\nA short line');
  assert.equal(hintText(null), '');
});

const sampleTrack = (overrides = {}) => ({
  id: 'abc123', name: 'lesson.mp3', size: 100, lastModified: 12345,
  duration: 30, clips: [{ id: 'clip1', start: 2, end: 4, note: '語尾' }],
  transcript: 'Hello', loop: { start: 1, end: 5 }, speed: 0.8, gap: 1,
  ...overrides,
});

test('checkImport validates root and makes a new copy of supported data', () => {
  for (const invalid of [null, [], {}, { version: 2, tracks: [] }, { version: 1, tracks: {} }]) {
    assert.throws(() => checkImport(invalid), /version: 1/);
  }
  const original = { version: 1, tracks: [sampleTrack()], ignored: 'value' };
  const imported = checkImport(original);
  assert.deepEqual(imported, { version: 1, tracks: [sampleTrack()] });
  assert.notEqual(imported.tracks[0], original.tracks[0]);
  assert.notEqual(imported.tracks[0].clips[0], original.tracks[0].clips[0]);
});

test('checkImport sanitizes nonfinite numbers and clips, and removes duplicate IDs', () => {
  const result = checkImport({ version: 1, tracks: [
    null,
    { id: 'missing-name' },
    sampleTrack({
      size: -4, lastModified: Infinity, speed: 4, gap: -3,
      loop: { start: 40, end: -4 },
      clips: [
        { id: 'ok', start: -1, end: 40, note: 17 },
        { id: 'ok', start: 1, end: 2, note: 'duplicate' },
        { id: 'bad', start: NaN, end: 3 },
        { id: 'reverse', start: 5, end: 3 },
        { start: 1, end: 3 },
      ],
    }),
    sampleTrack(),
    sampleTrack({ id: 'unknown', duration: Infinity, speed: NaN, gap: NaN }),
  ] });
  assert.equal(result.tracks.length, 2);
  assert.equal(result.tracks[0].size, 0);
  assert.equal(result.tracks[0].lastModified, 0);
  assert.equal(result.tracks[0].speed, 1.5);
  assert.equal(result.tracks[0].gap, 0);
  assert.deepEqual(result.tracks[0].loop, { start: 0, end: 30 });
  assert.deepEqual(result.tracks[0].clips, [{ id: 'ok', start: 0, end: 30, note: '' }]);
  assert.equal(result.tracks[1].duration, 0);
  assert.equal(result.tracks[1].speed, 1);
  assert.deepEqual(result.tracks[1].clips, []);
  assert.deepEqual(result.tracks[1].loop, { start: 0, end: 0 });
});

test('checkImport bounds record count and text sizes and discards unknown fields', () => {
  const many = Array.from({ length: 1001 }, (_, i) => sampleTrack({ id: String(i) }));
  assert.equal(checkImport({ version: 1, tracks: many }).tracks.length, 1000);
  const [track] = checkImport({ version: 1, tracks: [sampleTrack({
    name: 'x'.repeat(500), transcript: 'x'.repeat(1_000_010),
    clips: [{ id: 'clip', start: 1, end: 2, note: 'x'.repeat(3000), html: '<script>' }],
    audio: 'not imported', gap: 100, duration: 1e30,
  })] }).tracks;
  assert.equal(track.name.length, 300);
  assert.equal(track.transcript.length, 1_000_000);
  assert.equal(track.clips[0].note.length, 2000);
  assert.equal(track.gap, 10);
  assert.equal(track.duration, 604800);
  assert.equal('audio' in track, false);
  assert.equal('html' in track.clips[0], false);
});
