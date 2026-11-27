import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// The test owns its server and uses generated audio, never personal files.
const { chromium, webkit } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const root = fileURLToPath(new URL('../', import.meta.url));
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png' };
const server = createServer(async (req, res) => {
  try {
    const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    const file = path.resolve(root, `.${pathname === '/' ? '/index.html' : pathname}`);
    if (!file.startsWith(root)) { res.writeHead(403); res.end(); return; }
    const body = await readFile(file);
    res.writeHead(200, { 'Content-Type': mime[path.extname(file)] || 'application/octet-stream' });
    res.end(body);
  } catch { res.writeHead(404); res.end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const baseURL = `http://127.0.0.1:${port}/`;
const stopServer = () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
const out = process.env.TEST_OUTPUT || 'test-results';
await mkdir(out, { recursive: true });

function sampleWav() {
  const rate = 16000;
  const samples = rate * 8;
  const data = Buffer.alloc(44 + samples * 2);
  data.write('RIFF', 0); data.writeUInt32LE(data.length - 8, 4); data.write('WAVEfmt ', 8);
  data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22);
  data.writeUInt32LE(rate, 24); data.writeUInt32LE(rate * 2, 28); data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34);
  data.write('data', 36); data.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) data.writeInt16LE(Math.round(Math.sin(i / rate * Math.PI * 440) * 1000), 44 + i * 2);
  return data;
}
async function select(page, selector, value) {
  await page.locator(selector).selectOption(value);
  // WebKit's native select popup must release focus before the next pointer action.
  await page.locator(selector).press('Tab');
}

const wav = { name: 'テスト音源.wav', mimeType: 'audio/wav', buffer: sampleWav() };

try {
for (const [name, engine] of [['chromium', chromium], ['webkit', webkit]].filter(([name]) => !process.env.TEST_ENGINE || process.env.TEST_ENGINE === name)) {
  const browser = await engine.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, acceptDownloads: true });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    await page.goto(baseURL);
    await page.waitForFunction(() => document.getElementById('subtitle-display').textContent.includes('ここで確認'));
    assert.equal(await page.locator('#play').isDisabled(), true);
    await page.screenshot({ path: `${out}/${name}-empty.png`, fullPage: true });
    await page.locator('#audio-file').setInputFiles(wav);
    await page.waitForFunction(() => !document.getElementById('play').disabled);
    assert.equal(await page.locator('#track-title').textContent(), wav.name);
    await page.locator('#audio').evaluate(element => { element.muted = true; });
    const trackId = await page.locator('#library').inputValue();
    assert.match(trackId, /^audio-[a-f0-9]{64}$/);

    await select(page, '#speed', '0.8');
    assert.equal(await page.locator('#audio').evaluate(element => element.playbackRate), 0.8);
    await page.locator('#loop-start').fill('1'); await page.locator('#loop-start').dispatchEvent('change');
    await page.locator('#loop-end').fill('1.6'); await page.locator('#loop-end').dispatchEvent('change');
    await select(page, '#gap', '1');
    await page.locator('#play').click();
    await page.waitForFunction(() => Number(document.getElementById('repeat-count').textContent) >= 1);
    assert.equal(await page.locator('#audio').evaluate(element => element.paused), true, 'the repetition gap pauses audio');
    await page.waitForFunction(() => Number(document.getElementById('repeat-count').textContent) >= 2);
    await page.locator('#play').click();
    assert.equal(await page.locator('#play').textContent(), '再生');

    await page.locator('#seek').fill('50');
    await page.locator('#save-clip').click();
    await page.locator('.clip-note').fill('語尾の音をもう一度');
    assert.equal(await page.locator('#clip-count').textContent(), '1');
    await page.locator('#seek').fill('75');
    await page.locator('#save-clip').click();
    assert.equal(await page.locator('#clip-count').textContent(), '2');
    await page.locator('.transcript-details summary').click();
    await page.locator('#subtitle-file').setInputFiles({ name: 'sample.srt', mimeType: 'text/plain', buffer: Buffer.from('1\n00:00:00,000 --> 00:00:03,000\nThis is a sample subtitle for practice.\n\n2\n00:00:03,000 --> 00:00:08,000\n次のフレーズを練習しましょう。\n') });
    await page.waitForFunction(() => document.getElementById('status').textContent.includes('2区間の字幕'));
    await page.locator('#seek').fill('12.5');
    await page.waitForFunction(() => document.getElementById('subtitle-display').textContent.includes('sample subtitle'));
    await select(page, '#subtitle-mode', 'hint');
    assert.equal(await page.locator('#subtitle-display').textContent(), 'This is a sample…');
    await select(page, '#subtitle-mode', 'hidden');
    assert.match(await page.locator('#subtitle-display').textContent(), /字幕を隠して/);
    await select(page, '#subtitle-mode', 'full');

    // Export during review must preserve the user's original A/B settings.
    await select(page, '#gap', '0');
    await select(page, '#speed', '1.5');
    await page.locator('#review-all').click();
    const downloadPromise = page.waitForEvent('download');
    await page.locator('#export-data').click();
    const download = await downloadPromise;
    const exportPath = `${out}/${name}-backup.json`;
    await download.saveAs(exportPath);
    const exported = JSON.parse(await readFile(exportPath, 'utf8'));
    assert.equal(exported.tracks[0].loop.start, 1);
    assert.equal(exported.tracks[0].loop.end, 1.6);
    assert.equal('blob' in exported.tracks[0], false);
    await page.waitForFunction(() => document.getElementById('status').textContent.includes('ひと通り復習'), { timeout: 20000 });
    assert.equal(await page.locator('#loop-start').inputValue(), '1');
    assert.equal(await page.locator('#loop-end').inputValue(), '1.6');

    await page.reload();
    await page.waitForFunction(() => document.getElementById('library').options.length > 1);
    await select(page, '#library', trackId);
    await page.waitForFunction(() => !document.getElementById('play').disabled);
    assert.equal(await page.locator('#clip-count').textContent(), '2');
    assert.equal(await page.locator('.clip-note').first().inputValue(), '語尾の音をもう一度');
    assert.equal(await page.locator('#loop-end').inputValue(), '1.6');
    await page.screenshot({ path: `${out}/${name}-desktop.png`, fullPage: true });
    for (const width of [320, 390, 768]) {
      await page.setViewportSize({ width, height: 844 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `no overflow at ${width}px`);
      if (width !== 320) await page.screenshot({ path: `${out}/${name}-${width}.png`, fullPage: true });
    }
    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.waitForFunction(() => !!navigator.serviceWorker.controller);
    // Stop the actual server: WebKit setOffline emulation itself rejects SW navigations.
    // https://github.com/microsoft/playwright/issues/42775
    await stopServer();
    await page.reload();
    await page.waitForFunction(() => document.getElementById('library').options.length > 1);
    await select(page, '#library', trackId);
    await page.waitForFunction(() => !document.getElementById('play').disabled);
    await page.locator('#audio').evaluate(element => { element.muted = true; });
    await page.locator('#play').click();
    await page.waitForFunction(() => !document.getElementById('audio').paused && document.getElementById('audio').currentTime > 1.05);
    await page.locator('#play').click();
    await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));

    // A fresh device can import notes, then match them to a renamed copy of the audio.
    const fresh = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const freshPage = await fresh.newPage();
    freshPage.on('pageerror', error => errors.push(error.message));
    await freshPage.goto(baseURL);
    await freshPage.locator('#import-data').setInputFiles(exportPath);
    await freshPage.waitForFunction(() => document.getElementById('library').options.length > 1);
    await select(freshPage, '#library', trackId);
    await freshPage.waitForFunction(() => document.getElementById('track-meta').textContent.includes('同じ音声ファイル'));
    assert.equal(await freshPage.locator('#play').isDisabled(), true);
    assert.equal(await freshPage.locator('#delete-track').isDisabled(), false);
    await freshPage.locator('#audio-file').setInputFiles({ ...wav, name: 'renamed.wav' });
    await freshPage.waitForFunction(() => !document.getElementById('play').disabled);
    assert.equal(await freshPage.locator('#clip-count').textContent(), '2');
    await freshPage.locator('#import-data').setInputFiles({ name: 'invalid.json', mimeType: 'application/json', buffer: Buffer.from('{"version":42}') });
    await freshPage.waitForFunction(() => document.getElementById('status').classList.contains('is-error'));
    assert.equal(await freshPage.locator('#clip-count').textContent(), '2');
    freshPage.once('dialog', dialog => dialog.accept());
    await freshPage.locator('#delete-track').click();
    await freshPage.waitForFunction(() => document.getElementById('library').options.length === 1);
    assert.equal(await freshPage.locator('#play').isDisabled(), true);
    await fresh.close();
    assert.deepEqual(errors, []);
    console.log(`${name}: import, playback, loop/gap, clips, subtitles, review, backup, persistence, responsive layout, offline, restore and delete passed`);
  } finally {
    await context.close();
    await browser.close();
  }
}
} finally {
  if (server.listening) await stopServer();
}
