// The export engine: renders the timeline frame by frame instead of recording it as it plays.
// Each frame is decoded from its source file, composited at the project's full size, and handed to
// the encoder, which takes as long as it needs. So nothing is dropped or scaled down to keep up,
// it runs as fast as the machine can go, and it doesn't care whether the tab is visible.
import {
  ALL_FORMATS, AudioBufferSink, AudioBufferSource, BlobSource, BufferTarget, CanvasSource, Input, Mp4OutputFormat,
  Output, Quality, StreamTarget, VideoSampleSink, getFirstEncodableAudioCodec, getFirstEncodableVideoCodec,
  type AudioCodec, type InputAudioTrack, type InputVideoTrack, type VideoCodec, type VideoSample,
} from 'mediabunny';
import { compose, type Picture } from './compose';
import type { AVClip, Media, Track } from './types';

const RATE = 48000; // sample rate of the exported sound
const ABR = 192e3; // its bitrate: the most Windows will encode AAC at, and plenty for stereo
type Stereo = [Float32Array, Float32Array];

/** Thrown when this browser, or one of the project's files, can't go through the engine. */
export class CannotRender extends Error {}

export interface ExportJob {
  tracks: Track[];
  media: Map<string, Media>;
  width: number;
  height: number;
  end: number; // seconds
}

export interface ExportPlan {
  fps: number;
  /** Render into `file` if given; otherwise the finished video is returned. */
  run(file: FileSystemFileHandle | null, onProgress: (done: number) => void, signal: AbortSignal): Promise<Blob | null>;
  dispose(): void;
}

export const canRender = () => 'VideoEncoder' in window && 'VideoDecoder' in window && 'AudioEncoder' in window;

interface Source { video: InputVideoTrack | null; audio: InputAudioTrack | null; first: number }

/** Open every file the timeline uses and settle how to encode, before anything is written. */
export async function planExport(job: ExportJob): Promise<ExportPlan> {
  if (!canRender()) throw new CannotRender('this browser has no video encoder');
  const { tracks, media, width: W, height: H, end } = job;
  const inputs: Input[] = [];
  const sources = new Map<string, Source>();
  const dispose = () => inputs.forEach(i => i.dispose());
  const timedClips = tracks.flatMap(tr => tr.clips.flatMap(c => (c.type === 'video' || c.type === 'audio' ? [{ c, tr }] : [])));
  const audible = timedClips.filter(({ c, tr }) => !tr.muted && !c.noAudio && c.volume * (tr.volume ?? 1) > 0);
  let fps = 30;
  try {
    for (const id of new Set(timedClips.map(x => x.c.mediaId))) {
      const m = media.get(id)!;
      const input = new Input({ source: new BlobSource(await (await fetch(m.url)).blob()), formats: ALL_FORMATS });
      inputs.push(input);
      const no = (why: string) => new CannotRender(`${m.name}: ${why}`);
      if (!(await input.canRead().catch(() => false))) throw no('unknown kind of file');
      const video = m.type === 'video' ? await input.getPrimaryVideoTrack() : null;
      const audio = await input.getPrimaryAudioTrack();
      if (m.type === 'video') {
        if (!video || !(await video.canDecode())) throw no("its video can't be decoded frame by frame here");
        // Keep the smoothness of the footage: a 60 fps screen capture is exported at 60, not 30.
        const rate = (await video.computePacketStats(120)).averagePacketRate;
        if (isFinite(rate)) fps = Math.max(fps, Math.min(60, Math.round(rate)));
      }
      const heard = audible.some(x => x.c.mediaId === id);
      if (heard && audio && !(await audio.canDecode())) throw no("its sound can't be decoded here");
      sources.set(id, { video, audio: heard ? audio : null, first: video ? await video.getFirstTimestamp() : 0 });
    }

    const format = new Mp4OutputFormat({ fastStart: false });
    // 'very-high' is the encoder's top constant-quality setting: every frame gets the bits it needs.
    const quality = new Quality('very-high');
    const prefer = <T>(order: T[], all: T[]) => [...order.filter(c => all.includes(c)), ...all.filter(c => !order.includes(c))];
    const vcodec = await getFirstEncodableVideoCodec(prefer<VideoCodec>(['avc', 'vp9', 'av1'], format.getSupportedVideoCodecs()), { width: W, height: H, quality, frameRate: fps });
    if (!vcodec) throw new CannotRender(`no encoder here for ${W}×${H} video`);
    const sounding = audible.filter(x => sources.get(x.c.mediaId)!.audio);
    const acodec = sounding.length
      ? await getFirstEncodableAudioCodec(prefer<AudioCodec>(['aac', 'opus'], format.getSupportedAudioCodecs()), { numberOfChannels: 2, sampleRate: RATE, bitrate: ABR })
      : null;
    if (sounding.length && !acodec) throw new CannotRender('no sound encoder here');

    const run: ExportPlan['run'] = async (file, onProgress, signal) => {
      const writable = file ? await file.createWritable() : null;
      const output = new Output({ format, target: writable ? new StreamTarget(writable as WritableStream, { chunked: true }) : new BufferTarget() });
      const canvas = document.createElement('canvas');
      canvas.width = W; canvas.height = H;
      const ctx = canvas.getContext('2d')!;
      const picture = new CanvasSource(canvas, { codec: vcodec, quality, keyFrameInterval: 2, latencyMode: 'quality', alpha: 'discard' });
      output.addVideoTrack(picture, { frameRate: fps });
      const sound = acodec ? new AudioBufferSource({ codec: acodec, bitrate: ABR }) : null;
      if (sound) output.addAudioTrack(sound);

      const frames = Math.max(1, Math.ceil(end * fps - 1e-6));
      const mixer = sound ? new Mixer(sounding.map(({ c, tr }) => ({ clip: c, gain: c.volume * (tr.volume ?? 1), track: sources.get(c.mediaId)!.audio! })), Math.round(end * RATE)) : null;
      const readers = new Map<string, AsyncGenerator<VideoSample | null, void, unknown>>();
      const stop = () => { if (signal.aborted) throw new DOMException('Export cancelled', 'AbortError'); };
      try {
        await output.start();
        for (let i = 0; i < frames; i++) {
          stop();
          const t = i / fps;
          // sound is written a little ahead of the picture, so the two sit side by side in the file
          while (mixer && !mixer.done && mixer.time < t + 1) await sound!.add(await mixer.next());

          const shown = new Map<string, VideoSample>();
          for (const tr of tracks) {
            if (tr.hidden) continue;
            for (const c of tr.clips) {
              if (c.type !== 'video') continue;
              if (t >= c.start + c.dur) { readers.get(c.id)?.return(); readers.delete(c.id); continue; }
              if (t < c.start) continue;
              let r = readers.get(c.id);
              if (!r) {
                const src = sources.get(c.mediaId)!;
                const from = i, speed = c.speed || 1;
                const stamps = function* () { // the source time of every frame this clip will be asked for
                  for (let j = from; j < frames && j / fps < c.start + c.dur; j++) yield Math.max(src.first, c.in + (j / fps - c.start) * speed);
                };
                readers.set(c.id, r = new VideoSampleSink(src.video!).samplesAtTimestamps(stamps()));
              }
              const s = (await r.next()).value;
              if (s) shown.set(c.id, s);
            }
          }
          stop();
          compose({ ctx, canvas, W, H }, tracks, t, c => {
            if (c.type === 'image') {
              const img = media.get(c.mediaId)?.img;
              return img ? { w: img.naturalWidth, h: img.naturalHeight, paint: (g, x, y, w, h) => g.drawImage(img, x, y, w, h) } : null;
            }
            const s = shown.get(c.id);
            return s ? { w: s.displayWidth, h: s.displayHeight, paint: (g, x, y, w, h) => s.draw(g, x, y, w, h) } satisfies Picture : null;
          }, null);
          shown.forEach(s => s.close());
          await picture.add(t, 1 / fps);
          onProgress((i + 1) / frames);
          if (i % 8 === 7) await breathe();
        }
        while (mixer && !mixer.done) await sound!.add(await mixer.next());
        await output.finalize();
        return output.target instanceof BufferTarget ? new Blob([output.target.buffer!], { type: 'video/mp4' }) : null;
      } catch (err) {
        await output.cancel().catch(() => {});
        throw err;
      } finally {
        readers.forEach(r => r.return());
        mixer?.close();
      }
    };
    return { fps, run, dispose };
  } catch (err) {
    dispose();
    throw err;
  }
}

/** Let the page handle clicks and repaint. A message, because timers crawl in a tab that isn't visible. */
const breathe = () => new Promise<void>(res => {
  const ch = new MessageChannel();
  ch.port1.onmessage = () => res();
  ch.port2.postMessage(0);
});

// ---------------------------------------------------------------- sound
// Each clip's sound is read from its file as a stream: cut to the part the clip uses, stretched if
// the clip is sped up or slowed down, brought to the output rate, then added into the mix a second
// at a time. Nothing is ever held whole in memory, so the length of the project doesn't matter.

class Mixer {
  time = 0; // seconds mixed so far
  private at = 0; // samples mixed so far
  private voices: { clip: AVClip; gain: number; from: number; to: number; feed: Feed | null; make: () => Feed }[];
  constructor(clips: { clip: AVClip; gain: number; track: InputAudioTrack }[], private total: number) {
    this.voices = clips.map(({ clip, gain, track }) => ({
      clip, gain,
      from: Math.round(clip.start * RATE),
      to: Math.round((clip.start + clip.dur) * RATE),
      feed: null,
      make: () => {
        const speed = clip.speed || 1, rate = track.sampleRate;
        let s = sourceSound(track, clip.in, clip.in + clip.dur * speed);
        if (Math.abs(speed - 1) > 1e-3) s = stretch(s, speed, rate);
        return new Feed(rate === RATE ? s : resample(s, rate / RATE));
      },
    }));
  }
  get done() { return this.at >= this.total; }
  async next(): Promise<AudioBuffer> {
    const n = Math.min(RATE, this.total - this.at), a = this.at;
    const L = new Float32Array(n), R = new Float32Array(n);
    for (const v of this.voices) {
      const lo = Math.max(a, v.from), hi = Math.min(a + n, v.to);
      if (hi > lo) await (v.feed ??= v.make()).addTo(L, R, lo - a, hi - lo, v.gain);
      if (v.to <= a + n && v.feed) { v.feed.close(); v.feed = null; v.to = -1; }
    }
    for (let i = 0; i < n; i++) { // what the speakers would have done with anything too loud
      L[i] = Math.max(-1, Math.min(1, L[i]));
      R[i] = Math.max(-1, Math.min(1, R[i]));
    }
    const buf = new AudioBuffer({ length: n, numberOfChannels: 2, sampleRate: RATE });
    buf.copyToChannel(L, 0); buf.copyToChannel(R, 1);
    this.at += n; this.time = this.at / RATE;
    return buf;
  }
  close() { this.voices.forEach(v => v.feed?.close()); }
}

/** Hands out a stream of sound in pieces of whatever size is asked for. */
class Feed {
  private cur: Stereo | null = null;
  private off = 0;
  private ended = false;
  constructor(private gen: AsyncGenerator<Stereo>) {}
  async addTo(L: Float32Array, R: Float32Array, at: number, n: number, gain: number) {
    while (n > 0 && !this.ended) {
      if (!this.cur || this.off >= this.cur[0].length) {
        const r = await this.gen.next();
        if (r.done) { this.ended = true; break; }
        this.cur = r.value; this.off = 0;
        continue;
      }
      const [l, r] = this.cur, k = Math.min(n, l.length - this.off);
      for (let i = 0; i < k; i++) { L[at + i] += l[this.off + i] * gain; R[at + i] += r[this.off + i] * gain; }
      this.off += k; at += k; n -= k;
    }
  }
  close() { this.gen.return(undefined); }
}

/** The sound of a file between two of its times, as one unbroken stream at the file's own rate. */
async function* sourceSound(track: InputAudioTrack, from: number, to: number): AsyncGenerator<Stereo> {
  const rate = track.sampleRate, total = Math.round((to - from) * rate);
  let pos = 0;
  for await (const { buffer, timestamp } of new AudioBufferSink(track).buffers(Math.max(0, from), to)) {
    const off = Math.round((timestamp - from) * rate); // where this piece belongs, counted from `from`
    let skip = 0;
    if (off > pos + 8) { // a gap in the file, or sound that starts late: fill with silence
      const gap = Math.min(off, total) - pos;
      if (gap > 0) { yield [new Float32Array(gap), new Float32Array(gap)]; pos += gap; }
    } else if (off < pos - 8) skip = pos - off;
    const n = Math.min(buffer.length - skip, total - pos);
    if (n > 0) {
      const l = buffer.getChannelData(0).subarray(skip, skip + n);
      yield [l, buffer.numberOfChannels > 1 ? buffer.getChannelData(1).subarray(skip, skip + n) : l];
      pos += n;
    }
    if (pos >= total) return;
  }
}

/** A window onto a stream: keeps only the stretch of it that is still needed. */
class Tape {
  l = new Float32Array(1 << 16);
  r = new Float32Array(1 << 16);
  base = 0; // position in the stream of l[0]
  len = 0;
  ended = false;
  stop = Infinity; // where the stream itself ends, once that is known
  constructor(private src: AsyncGenerator<Stereo>) {}
  get end() { return this.base + this.len; }
  /** Read ahead until the stream reaches `pos`; past its end the tape is silence. */
  async fill(pos: number) {
    while (this.end < pos) {
      let piece: Stereo | null = null;
      if (!this.ended) {
        const r = await this.src.next();
        if (r.done) { this.ended = true; this.stop = this.end; } else piece = r.value;
      }
      const n = piece ? piece[0].length : pos - this.end;
      if (this.len + n > this.l.length) {
        const size = Math.max(this.l.length * 2, this.len + n);
        const l = new Float32Array(size), r = new Float32Array(size);
        l.set(this.l.subarray(0, this.len)); r.set(this.r.subarray(0, this.len));
        this.l = l; this.r = r;
      }
      if (piece) { this.l.set(piece[0], this.len); this.r.set(piece[1], this.len); }
      else { this.l.fill(0, this.len, this.len + n); this.r.fill(0, this.len, this.len + n); }
      this.len += n;
    }
  }
  forget(before: number) {
    const k = Math.min(this.len, Math.floor(before) - this.base);
    if (k <= 0) return;
    this.l.copyWithin(0, k, this.len); this.r.copyWithin(0, k, this.len);
    this.base += k; this.len -= k;
  }
  close() { this.src.return(undefined); }
}

/**
 * Change how fast sound plays without changing its pitch, as the preview does. Short overlapping
 * windows are taken from the source faster or slower than they are laid down, and each is nudged
 * to where it best lines up with the one before, which keeps the waveform continuous (WSOLA).
 */
async function* stretch(src: AsyncGenerator<Stereo>, speed: number, rate: number): AsyncGenerator<Stereo> {
  const hop = Math.round(rate * 0.02), win = hop * 2, reach = Math.round(rate * 0.01);
  const shape = Float32Array.from({ length: win }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / win));
  const tape = new Tape(src);
  let tailL = new Float32Array(hop), tailR = new Float32Array(hop);
  let prev = -1; // where the last window was taken from
  try {
    for (let k = 0; ; k++) {
      const want = Math.round(k * hop * speed);
      await tape.fill(Math.max(want, prev + hop) + reach + win);
      if (want >= tape.stop) return;
      let at = want;
      if (prev >= 0) {
        // the source carried on from the last window is what this one should sound like
        const { l, r, base } = tape, ref = prev + hop - base;
        let best = -Infinity;
        for (let d = Math.max(-reach, -want); d <= reach; d += 2) {
          const c = want + d - base;
          let dot = 0, power = 1e-9;
          for (let i = 0; i < win; i += 2) {
            const x = l[c + i] + r[c + i];
            dot += x * (l[ref + i] + r[ref + i]);
            power += x * x;
          }
          const score = dot / Math.sqrt(power);
          if (score > best) { best = score; at = want + d; }
        }
      }
      const o = at - tape.base, outL = new Float32Array(hop), outR = new Float32Array(hop);
      for (let i = 0; i < hop; i++) {
        outL[i] = tailL[i] + tape.l[o + i] * shape[i];
        outR[i] = tailR[i] + tape.r[o + i] * shape[i];
        tailL[i] = tape.l[o + hop + i] * shape[hop + i];
        tailR[i] = tape.r[o + hop + i] * shape[hop + i];
      }
      yield [outL, outR];
      prev = at;
      tape.forget(Math.min(prev + hop, Math.round((k + 1) * hop * speed) - reach));
    }
  } finally {
    tape.close();
  }
}

/** Bring sound to the output sample rate. `step` is source samples per output sample. */
async function* resample(src: AsyncGenerator<Stereo>, step: number): AsyncGenerator<Stereo> {
  const tape = new Tape(src);
  const N = 4800;
  let k = 0; // output samples made
  try {
    for (;;) {
      await tape.fill(Math.ceil((k + N) * step) + 3);
      const outL = new Float32Array(N), outR = new Float32Array(N);
      const { l, r, base } = tape;
      let n = 0;
      for (; n < N; n++) {
        const p = (k + n) * step, i = Math.floor(p), f = p - i, j = i - base;
        if (i >= tape.stop) break;
        const a = Math.max(0, j - 1);
        outL[n] = cubic(l[a], l[j], l[j + 1], l[j + 2], f);
        outR[n] = cubic(r[a], r[j], r[j + 1], r[j + 2], f);
      }
      if (n) yield [outL.subarray(0, n), outR.subarray(0, n)];
      if (n < N) return;
      k += N;
      tape.forget(Math.floor(k * step) - 2);
    }
  } finally {
    tape.close();
  }
}

/** A smooth curve through four neighbouring samples, read between the middle two. */
const cubic = (a: number, b: number, c: number, d: number, f: number) =>
  b + 0.5 * f * (c - a + f * (2 * a - 5 * b + 4 * c - d + f * (3 * (b - c) + d - a)));
