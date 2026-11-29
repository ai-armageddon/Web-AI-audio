import test from 'node:test';
import assert from 'node:assert/strict';
import { Input, BufferSource, WEBM } from 'mediabunny';
import { install, opusSeconds, speechFormat, StreamingReply } from '../src/claude-audio.mjs';

const speechUrl = (format = 'opus_48000_32') =>
  `wss://claude.ai/api/ws/text_to_speech/text_stream?output_format=${format}`;
const silence = new Uint8Array([0xf8, 0xff, 0xfe]); // one 20ms Opus packet

test('Claude capture only accepts supported native speech sockets', () => {
  assert.equal(speechFormat(speechUrl()), 'opus_48000_32');
  assert.equal(speechFormat(speechUrl('pcm_16000')), 'pcm_16000');
  for (const url of [speechUrl('unknown'), speechUrl().replace('wss:', 'ws:'),
    speechUrl().replace('claude.ai/', 'notclaude.ai/'),
    speechUrl().replace('text_to_speech/text_stream', 'voice/conversation'), 'garbage']) {
    assert.equal(speechFormat(url), null, url);
  }
});

test('Opus duration handles SILK, hybrid and CELT packets and rejects invalid counts', () => {
  assert.equal(opusSeconds(silence), 0.02);
  assert.equal(opusSeconds(new Uint8Array([0])), 0.01);
  assert.equal(opusSeconds(new Uint8Array([13 << 3])), 0.02);
  assert.equal(opusSeconds(new Uint8Array([16 << 3])), 0.0025);
  assert.equal(opusSeconds(new Uint8Array([0xf9])), 0.04);
  assert.equal(opusSeconds(new Uint8Array([0xfb, 3])), 0.06);
  for (const bytes of [[], [0xfb], [0xfb, 0], [0xfb, 7]]) {
    assert.throws(() => opusSeconds(new Uint8Array(bytes)));
  }
});

// Model browser events and MSE writes; the real Mediabunny muxer runs in these
// tests, and its resulting WebM is parsed independently below.
function environment(t) {
  const chunks = [];
  const audios = [];
  const revoked = [];
  const attrs = () => new Map();
  class Audio extends EventTarget {
    constructor() { super(); this.attrs = attrs(); this.style = {}; this.paused = true;
      this.buffered = { length: 0 }; this.currentTime = 0; audios.push(this); }
    setAttribute(key, value) { this.attrs.set(key, String(value)); }
    getAttribute(key) { return this.attrs.get(key) ?? null; }
    removeAttribute(key) { this.attrs.delete(key); }
    play() { this.paused = false; this.dispatchEvent(new Event('play')); return Promise.resolve(); }
    pause() { this.paused = true; }
    load() {}
    remove() { this.removed = true; }
  }
  class MediaSource extends EventTarget {
    static isTypeSupported() { return true; }
    constructor() { super(); this.readyState = 'closed'; queueMicrotask(() => {
      this.readyState = 'open'; this.dispatchEvent(new Event('sourceopen'));
    }); }
    addSourceBuffer() {
      const buffer = new EventTarget();
      buffer.appendBuffer = (chunk) => {
        chunks.push(chunk.slice());
        audios.at(-1).buffered = { length: 1 };
        queueMicrotask(() => buffer.dispatchEvent(new Event('updateend')));
      };
      return buffer;
    }
    endOfStream() { this.readyState = 'ended'; }
  }
  class WebSocket extends EventTarget {
    static OPEN = 1;
    constructor(url) { super(); this.url = url; }
    receive(data) { this.dispatchEvent(new MessageEvent('message', { data })); }
  }
  const document = new EventTarget();
  document.body = { appendChild() {} };
  const window = new EventTarget();
  window.WebSocket = WebSocket;
  const replacements = { Audio, MediaSource, WebSocket, document, window,
    location: { pathname: '/chat/one' } };
  for (const [key, value] of Object.entries(replacements)) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    t.after(() => descriptor ? Object.defineProperty(globalThis, key, descriptor) : delete globalThis[key]);
  }
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  URL.createObjectURL = () => 'blob:test';
  URL.revokeObjectURL = (url) => revoked.push(url);
  t.after(() => { URL.createObjectURL = originalCreate; URL.revokeObjectURL = originalRevoke; });
  t.after(() => window.dispatchEvent(new Event('pagehide')));
  return { chunks, audios, revoked, document, window };
}

test('streamed Opus produces readable WebM with the right duration and releases resources', async (t) => {
  const env = environment(t);
  const errors = [];
  let buffered = 0;
  const reply = new StreamingReply('opus_48000_32', 'reply-1', () => buffered++, (error) => errors.push(error));
  for (let i = 0; i < 30; i++) reply.enqueue(silence);
  reply.finish();
  await reply.queue;
  assert.deepEqual(errors, []);
  assert.ok(buffered > 0);
  assert.equal(reply.media.readyState, 'ended');
  assert.ok(Math.abs(Number(reply.audio.getAttribute('data-cgpt-ah-duration')) - 0.6) < 1e-8);
  const bytes = Buffer.concat(env.chunks.map((chunk) => Buffer.from(chunk)));
  const input = new Input({ source: new BufferSource(bytes), formats: [WEBM] });
  assert.ok(Math.abs(await input.computeDuration() - 0.6) < 0.01);
  input.dispose();
  reply.dispose();
  assert.equal(reply.audio.paused, true);
  assert.equal(reply.audio.removed, true);
  assert.deepEqual(env.revoked, ['blob:test']);
});

test('malformed PCM reports an error instead of exposing a broken stream', async (t) => {
  environment(t);
  const errors = [];
  const reply = new StreamingReply('pcm_16000', 'reply-2', () => {}, (error) => errors.push(error));
  reply.enqueue(new Uint8Array([1]));
  await assert.rejects(reply.queue, /Incomplete PCM/);
  assert.equal(errors.length, 1);
  reply.dispose();
});

function requestSpeech(env) {
  const button = { attrs: new Map(), isConnected: true, dataset: { state: 'playing' },
    closest: () => button,
    setAttribute(key, value) { this.attrs.set(key, value); },
    removeAttribute(key) { this.attrs.delete(key); },
    click() { this.dataset.state = this.dataset.state === 'playing' ? 'paused' : 'playing'; },
  };
  const click = new Event('click');
  Object.defineProperty(click, 'target', { value: button });
  env.document.dispatchEvent(click);
  return button;
}

test('capture requires a reply click, pauses native audio, and keeps the socket unchanged', async (t) => {
  const env = environment(t);
  install();
  assert.equal(env.window.WebSocket.OPEN, 1);
  const unrelated = new env.window.WebSocket(speechUrl());
  unrelated.receive(silence.buffer);
  assert.equal(env.audios.length, 0);
  const button = requestSpeech(env);
  const socket = new env.window.WebSocket(speechUrl());
  assert.equal(socket.url, speechUrl());
  for (let i = 0; i < 30; i++) socket.receive(silence.buffer);
  socket.receive(JSON.stringify({ type: 'SpeechComplete' }));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(button.dataset.state, 'paused');
  assert.equal(env.audios[0].paused, false);
  assert.equal(button.attrs.get('data-cgpt-ah-claude-clip'), '1');
  env.window.dispatchEvent(new Event('pagehide'));
  assert.equal(env.audios[0].removed, true);
  assert.equal(button.attrs.has('data-cgpt-ah-claude-clip'), false);
});

test('a speech error restores native playback and exposes the original control', async (t) => {
  const env = environment(t);
  install();
  const button = requestSpeech(env);
  const socket = new env.window.WebSocket(speechUrl());
  for (let i = 0; i < 30; i++) socket.receive(silence.buffer);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(button.dataset.state, 'paused');
  socket.receive(JSON.stringify({ type: 'SpeechError' }));
  assert.equal(button.dataset.state, 'playing');
  assert.equal(button.attrs.has('data-cgpt-ah-fallback'), true);
  assert.equal(env.audios[0].removed, true);
});
