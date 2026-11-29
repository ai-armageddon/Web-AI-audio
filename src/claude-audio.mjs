// Claude sends raw speech packets over a WebSocket instead of using <audio>.
// Mux those packets locally into a seekable MediaSource for the existing UI.
// No requests, credentials, voice choices or socket messages are changed.
import {
  AppendOnlyStreamTarget, AudioSample, AudioSampleSource, EncodedAudioPacketSource,
  EncodedPacket, Output, WebMOutputFormat, Quality,
} from 'mediabunny';

const MIME = 'audio/webm; codecs="opus"';
const NATIVE = 'button[data-testid="action-bar-read-aloud"]';
const CLIP = 'data-cgpt-ah-claude-clip';
const MAX_BYTES = 64 * 1024 * 1024;

export function speechFormat(value) {
  try {
    const url = new URL(String(value));
    if (url.origin !== 'wss://claude.ai' || url.pathname !== '/api/ws/text_to_speech/text_stream') return null;
    const format = url.searchParams.get('output_format');
    return ['pcm_16000', 'opus_48000_32'].includes(format) ? format : null;
  } catch { return null; }
}

// RFC 6716 section 3.1: Opus packet TOC and frame count determine duration.
export function opusSeconds(bytes) {
  if (!bytes.length) throw new Error('Empty speech packet');
  const config = bytes[0] >> 3;
  const code = bytes[0] & 3;
  const milliseconds = config < 12 ? [10, 20, 40, 60][config % 4]
    : config < 16 ? [10, 20][config % 2] : 2.5 * 2 ** (config % 4);
  if (code === 3 && bytes.length < 2) throw new Error('Missing Opus frame count');
  const count = code === 0 ? 1 : code === 3 ? bytes[1] & 63 : 2;
  if (!count || milliseconds * count > 120) throw new Error('Invalid speech packet duration');
  return milliseconds * count / 1000;
}

function waitEvent(target, name, signal) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      target.removeEventListener(name, done);
      signal.removeEventListener('abort', abort);
      target.removeEventListener('error', abort);
    };
    const done = () => { cleanup(); resolve(); };
    const abort = () => { cleanup(); reject(new Error('Speech playback interrupted')); };
    if (signal.aborted) return abort();
    target.addEventListener(name, done, { once: true });
    target.addEventListener('error', abort, { once: true });
    signal.addEventListener('abort', abort, { once: true });
  });
}

export class StreamingReply {
  constructor(format, clip, onBuffered, onError) {
    this.format = format;
    this.seconds = 0;
    this.bytes = 0;
    this.abort = new AbortController();
    this.audio = new Audio();
    this.audio.setAttribute(CLIP, clip);
    this.audio.style.display = 'none';
    this.media = new MediaSource();
    this.url = URL.createObjectURL(this.media);
    const opened = waitEvent(this.media, 'sourceopen', this.abort.signal);
    this.audio.src = this.url;
    document.body.appendChild(this.audio);
    this.audio.addEventListener('error', onError, { signal: this.abort.signal });
    this.queue = opened.then(async () => {
      this.buffer = this.media.addSourceBuffer(MIME);
      this.output = new Output({
        format: new WebMOutputFormat({ appendOnly: true, minimumClusterDuration: 0.25 }),
        target: new AppendOnlyStreamTarget(new WritableStream({
          write: async (chunk) => {
            if (this.abort.signal.aborted) throw new Error('Reply disposed');
            const appended = waitEvent(this.buffer, 'updateend', this.abort.signal);
            try { this.buffer.appendBuffer(chunk); } catch (error) {
              // Settle the waiter as well when appendBuffer throws synchronously.
              this.abort.abort();
              await appended.catch(() => {});
              throw error;
            }
            await appended;
            if (this.audio.buffered.length) onBuffered();
          },
        })),
      });
      this.track = format === 'pcm_16000'
        ? new AudioSampleSource({ codec: 'opus', quality: new Quality({ bitrate: 32000 }) })
        : new EncodedAudioPacketSource('opus');
      this.output.addAudioTrack(this.track);
      await this.output.start();
    });
    this.queue.catch(onError);
    this.onError = onError;
  }

  enqueue(bytes) {
    this.bytes += bytes.byteLength;
    if (this.bytes > MAX_BYTES) throw new Error('Reply exceeds the audio buffer limit');
    this.queue = this.queue.then(async () => {
      if (this.abort.signal.aborted) return;
      if (this.format === 'pcm_16000') {
        if (!bytes.length || bytes.length % 2) throw new Error('Incomplete PCM speech samples');
        const sample = new AudioSample({
          data: bytes, format: 's16', sampleRate: 16000, numberOfChannels: 1, timestamp: this.seconds,
        });
        try { await this.track.add(sample); } finally { sample.close(); }
        this.seconds += bytes.length / 32000;
      } else {
        const duration = opusSeconds(bytes);
        await this.track.add(new EncodedPacket(bytes, 'key', this.seconds, duration), {
          decoderConfig: { codec: 'opus', sampleRate: 48000, numberOfChannels: 1 },
        });
        this.seconds += duration;
      }
      this.audio.setAttribute('data-cgpt-ah-duration', String(this.seconds));
    });
    this.queue.catch(this.onError);
  }

  finish() {
    this.queue = this.queue.then(async () => {
      if (this.abort.signal.aborted) return;
      if (!this.seconds) throw new Error('Empty speech reply');
      this.track.close();
      await this.output.finalize();
      if (this.media.readyState === 'open') this.media.endOfStream();
    });
    this.queue.catch(this.onError);
  }

  dispose() {
    this.abort.abort();
    this.audio.pause();
    this.audio.removeAttribute('src');
    this.audio.load();
    this.audio.remove();
    URL.revokeObjectURL(this.url);
    if (this.output && this.output.state !== 'finalized') this.output.cancel().catch(() => {});
  }
}

export function install() {
  if (!globalThis.WebSocket || !globalThis.MediaSource?.isTypeSupported(MIME)) return;
  let intent = null;
  let session = null;
  let internalClick = false;
  let sequence = 0;

  function dispose() {
    if (!session) return;
    const previous = session;
    session = null;
    clearInterval(previous.timer);
    previous.abort.abort();
    previous.player?.dispose();
    previous.button.removeAttribute(CLIP);
  }

  function fail(current) {
    if (session !== current) return;
    const resumeNative = current.pausedNative;
    dispose();
    // Put the native control back when the site changes its speech protocol.
    current.button.setAttribute('data-cgpt-ah-fallback', '');
    current.button.removeAttribute('data-cgpt-ah-native');
    if (resumeNative && current.button.isConnected && current.button.dataset.state === 'paused') {
      internalClick = true;
      try { current.button.click(); } finally { internalClick = false; }
    }
    document.dispatchEvent(new Event('cgpt-ah-audio-error'));
  }

  document.addEventListener('click', (event) => {
    if (internalClick) return;
    const button = event.target.closest?.(NATIVE);
    if (!button) return;
    dispose();
    intent = { button, path: location.pathname, time: performance.now() };
  }, true);

  async function takeOver(current) {
    if (session !== current || current.taking) return;
    current.taking = true;
    // Wait for React to commit the native playback state before pausing it.
    const deadline = performance.now() + 1500;
    while (session === current && performance.now() < deadline) {
      if (current.button.dataset.state === 'playing') {
        internalClick = true;
        try { current.button.click(); } finally { internalClick = false; }
        current.pausedNative = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    while (session === current && performance.now() < deadline && current.button.dataset.state !== 'paused') {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    if (session !== current) return;
    if (current.button.dataset.state !== 'paused') { fail(current); return; }
    current.button.setAttribute(CLIP, current.clip);
    // The content script can show a paused player if autoplay is restricted.
    current.player.audio.dispatchEvent(new Event('cgpt-ah-audio-ready', { bubbles: true }));
    current.player.audio.play().catch(() => {});
  }

  const Original = window.WebSocket;
  window.WebSocket = new Proxy(Original, {
    construct(target, args, newTarget) {
      const socket = Reflect.construct(target, args, newTarget);
      const format = speechFormat(args[0]);
      const requested = intent;
      if (!format || !requested || requested.path !== location.pathname ||
          !requested.button.isConnected || performance.now() - requested.time > 15000) return socket;
      // PCM needs a browser Opus encoder; unsupported browsers keep native playback.
      if (format === 'pcm_16000' && (!globalThis.AudioEncoder || !globalThis.AudioData)) return socket;
      intent = null;
      dispose();
      const current = session = {
        ...requested, clip: String(++sequence), abort: new AbortController(),
        complete: false, lastData: performance.now(), pausedNative: false,
      };
      try {
        current.player = new StreamingReply(format, current.clip,
          () => { void takeOver(current); }, () => fail(current));
        const options = { signal: current.abort.signal };
        socket.addEventListener('message', (event) => {
          if (session !== current) return;
          current.lastData = performance.now();
          try {
            if (event.data instanceof ArrayBuffer) {
              if (current.complete) throw new Error('Speech after completion');
              current.player.enqueue(new Uint8Array(event.data));
            } else if (typeof event.data === 'string') {
              const message = JSON.parse(event.data);
              if (message.type === 'SpeechComplete') {
                current.complete = true;
                current.player.finish();
              } else if (message.type === 'SpeechError' || message.type === 'error') fail(current);
            } else throw new Error('Unsupported speech data');
          } catch { fail(current); }
        }, options);
        socket.addEventListener('error', () => fail(current), options);
        socket.addEventListener('close', () => { if (!current.complete) fail(current); }, options);
        current.timer = setInterval(() => {
          if (location.pathname !== current.path || !current.button.isConnected) dispose();
          else if (!current.complete && performance.now() - current.lastData > 60000) fail(current);
        }, 500);
      } catch { fail(current); }
      return socket;
    },
  });
  window.addEventListener('pagehide', dispose);
  window.addEventListener('popstate', () => { intent = null; dispose(); });
}
