import { compose } from './compose';
import { CannotRender, planExport, type ExportPlan } from './exportEngine';
import { icons } from './icons';
import { peaksOfFile } from './peaks';
import { PROJECT_EXT, packProject, unpackProject } from './projectFile';
import { EFFECTS, SHAPE_NAMES, effectOf, newShape, newShapesClip } from './shapes';
import { version } from '../package.json';
import type { AVClip, Clip, EffectKind, Media, MediaClip, Shape, ShapeKind, ShapesClip, Track } from './types';

// ---------------------------------------------------------------- basics
const $ = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector(s) as T;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
const esc = (s: unknown) => String(s).replace(/[&<>"]/g, c => ESC[c]);
const newId = (p: string) => p + Math.random().toString(36).slice(2, 10);
const fmt = (t: number) => {
  const m = Math.floor(t / 60), s = t - m * 60;
  return `${m}:${s.toFixed(2).padStart(5, '0')}`;
};

const FPS = 30;
const PEAK_RATE = 50; // waveform points kept per second of audio
const HDR_W = 140; // width of the track-name column; matches .hdr in style.css
const MIN_DUR = 0.1;
const EPS = 1e-6;

const canvas = $<HTMLCanvasElement>('#canvas');
const ctx = canvas.getContext('2d')!;
const stage = $('#stage'), overlay = $('#overlay');
const tlScroll = $('#tl-scroll'), tlInner = $('#tl-inner');
const inspector = $('#inspector');
const zoomInput = $<HTMLInputElement>('#zoom');
const player = $('#player'), seekInput = $<HTMLInputElement>('#seek');
const exportModal = $('#export-modal'), exportProgress = $<HTMLProgressElement>('#export-progress');

// ---------------------------------------------------------------- state
// media: imported source files. state.tracks: the edit (this is what undo snapshots); see types.ts.
interface Found { clip: Clip; track: Track }
const media = new Map<string, Media>();
const state: { tracks: Track[] } = { tracks: [] };
let W = 1920, H = 1080, sizeLocked = false;
let time = 0, playing = false, playT0 = 0, playWall0 = 0;
let pps = 60;                              // timeline zoom: pixels per second
let selectedId: string | null = null;      // primary selection (inspector, shape boxes)
let selectedTrackId: string | null = null; // a selected track (its name was clicked); never together with a clip
const extraSel = new Set<string>();        // further clips added with Shift+click
let selectedShapeId: string | null = null; // shape being edited inside the selected shapes clip
// Was a shape the last thing the user picked (on the preview or in the shape list), as opposed to its clip
// on the timeline? Decides whether Delete removes the shape or the clip.
let shapeFocused = false;
let drawKind: ShapeKind = 'rect';          // what dragging on empty preview draws
let exporting: { end: number; cancel(): void; live?: boolean; rec?: MediaRecorder } | null = null; // `live`: recorded as it plays
interface Take {
  rec: MediaRecorder; start: number; trackId: string;
  // what the microphone is hearing, for the waveform drawn while the take grows
  analyser: AnalyserNode; scratch: Float32Array<ArrayBuffer>; peaks: number[]; drawn: number;
}
let recording: Take | null = null; // microphone take in progress

const timed = (c: Clip): c is AVClip => c.type === 'video' || c.type === 'audio';
const mediaOf = (c: MediaClip) => media.get(c.mediaId)!;
/** How fast a clip plays its source: 2 is double speed. Only video and audio can be anything but 1. */
const speedOf = (c: Clip) => (timed(c) && c.speed) || 1;
const allClips = (): Found[] => state.tracks.flatMap(track => track.clips.map(clip => ({ clip, track })));
const findClip = (id: string | null) => allClips().find(f => f.clip.id === id);
const projectEnd = () => Math.max(0, ...allClips().map(f => f.clip.start + f.clip.dur));
const isActive = (c: Clip) => time >= c.start && time < c.start + c.dur;
const selectedIds = () => [...new Set([selectedId, ...extraSel])].filter((id): id is string => !!id && !!findClip(id));
const linkMates = (c: Clip) => (c.link ? allClips().filter(f => f.clip.link === c.link && f.clip !== c) : []);
/** The selected clip, if it is a shapes clip. */
const selectedShapes = (): ShapesClip | null => {
  const c = findClip(selectedId)?.clip;
  return c && c.type === 'shapes' ? c : null;
};
function normalizeLinks() { // a link held by a single clip means nothing
  const count: Record<string, number> = {};
  for (const { clip } of allClips()) if (clip.link) count[clip.link] = (count[clip.link] || 0) + 1;
  for (const { clip } of allClips()) if (clip.link && count[clip.link] < 2) delete clip.link;
}

// ---------------------------------------------------------------- persistence
// The edit itself is small and lives in localStorage; the imported files are far too big for
// that, so they go in IndexedDB. Together they let a refresh pick up exactly where you left off.
const SAVE_KEY = 'videoedit.project';
let resetting = false;
let fileName = 'project' + PROJECT_EXT; // what the project was last saved or opened as
function saveProject() {
  if (resetting) return;
  try {
    localStorage.setItem(SAVE_KEY, JSON.stringify({ tracks: state.tracks, W, H, sizeLocked, time, zoom: +zoomInput.value, fileName }));
  } catch (err) { console.warn('could not save project', err); }
}
window.addEventListener('pagehide', saveProject); // catches playhead / zoom changes

const dbReady = new Promise<IDBDatabase>((res, rej) => {
  const rq = indexedDB.open('videoedit', 1);
  rq.onupgradeneeded = () => rq.result.createObjectStore('media', { keyPath: 'id' });
  rq.onsuccess = () => res(rq.result);
  rq.onerror = () => rej(rq.error);
});
async function mediaStore<T>(mode: IDBTransactionMode, fn: (st: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await dbReady;
  return new Promise((res, rej) => {
    const tx = db.transaction('media', mode);
    const rq = fn(tx.objectStore('media'));
    tx.oncomplete = () => res(rq.result);
    tx.onerror = tx.onabort = () => rej(tx.error);
  });
}
type MediaRecord = Omit<Media, 'url' | 'img'> & { file: File; added: number };
async function loadSavedMedia() {
  let recs: MediaRecord[] = [];
  try {
    // never let a stuck database keep the editor from starting
    recs = await Promise.race([
      mediaStore<MediaRecord[]>('readonly', st => st.getAll()),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timed out')), 5000)),
    ]);
  } catch (err) { console.warn('could not read saved media', err); }
  recs.sort((a, b) => a.added - b.added);
  for (const { file, added, ...rec } of recs) {
    const m: Media = { ...rec, url: URL.createObjectURL(file) };
    if (m.type === 'image') {
      m.img = new Image();
      m.img.src = m.url;
      try { await m.img.decode(); } catch { continue; }
    }
    media.set(m.id, m);
  }
}
async function newProject() {
  if (!confirm('Start a new project? This clears the timeline and all imported media.')) return;
  resetting = true;
  localStorage.removeItem(SAVE_KEY);
  try { await mediaStore('readwrite', st => st.clear()); } catch {}
  location.reload();
}

// ---------------------------------------------------------------- project files
// Save writes the edit and all its media into one .wryshot file (see projectFile.ts); Open replaces
// what is in the browser with the contents of such a file.
async function saveProjectFile() {
  if (recording || exporting) return;
  toast('Saving\u2026', false);
  try {
    let stored: MediaRecord[] = [];
    try { stored = await mediaStore<MediaRecord[]>('readonly', st => st.getAll()); } catch {}
    const items = await Promise.all([...media.values()].map(async ({ url, img, ...info }) => ({
      info,
      // normally the copy kept in browser storage; if that failed at import, the copy still held in memory
      file: stored.find(r => r.id === info.id)?.file ?? new File([await (await fetch(url)).blob()], info.name),
    })));
    const blob = await packProject({ width: W, height: H, tracks: state.tracks, media: items }, version);
    const picker = (window as any).showSaveFilePicker;
    if (picker) { // lets the user choose where it goes, and writes it there without a second copy in memory
      const handle = await picker({ suggestedName: fileName, types: [{ description: 'Wryshot project', accept: { 'application/zip': [PROJECT_EXT] } }] });
      const out = await handle.createWritable();
      await out.write(blob);
      await out.close();
      fileName = handle.name;
    } else {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = fileName;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    }
    saveProject();
    toast(`Saved ${fileName}`, false);
  } catch (err) {
    if ((err as Error).name === 'AbortError') { $('#toast').hidden = true; return; } // the file dialog was cancelled
    console.error(err);
    toast("Couldn't save the project");
  }
}

async function openProjectFile(file: File) {
  if (recording || exporting) return;
  let project;
  try { project = await unpackProject(file); } catch (err) { toast((err as Error).message); return; }
  const busy = media.size > 0 || allClips().length > 0;
  if (busy && !confirm(`Open ${file.name}? It replaces the project you have open now; save that first if you want to keep it.`)) return;
  toast('Opening\u2026', false);
  try {
    await mediaStore('readwrite', st => {
      st.clear();
      let last!: IDBRequest;
      project.media.forEach(({ info, file: f }, i) => { last = st.put({ ...info, file: f, added: i }); });
      return last ?? st.count();
    });
  } catch (err) {
    console.error(err);
    toast("Couldn't open the project: the browser has no room to store its media");
    return;
  }
  resetting = true; // the page is about to restart on the new project; don't let the old one save over it
  localStorage.setItem(SAVE_KEY, JSON.stringify({ tracks: project.tracks, W: project.width, H: project.height, sizeLocked: true, time: 0, fileName: file.name }));
  location.reload();
}

/** Bring a saved project up to the current model: "fx" tracks of single-rectangle blur clips became shapes tracks. */
function migrateTracks(tracks: any[]): Track[] {
  const out: Track[] = [];
  const freeName = (label: string) => { // first "Blur 1", "Blur 2", ... that no track has
    for (let n = 1; ; n++) if (![...tracks, ...out].some(t => t.name === `${label} ${n}`)) return `${label} ${n}`;
  };
  for (const tr of tracks) {
    if (tr.kind === 'fx') tr.kind = 'shapes';
    tr.clips = (tr.clips || []).map((c: any) => {
      if (c.type === 'shapes' && c.effect in EFFECTS) return { ...EFFECTS[c.effect as EffectKind].defaults(), ...c }; // settings added since it was saved
      if (c.type !== 'blur') return c;
      const { rect, ...rest } = c;
      return { ...rest, type: 'shapes', effect: 'blur', shapes: [{ id: newId('s'), kind: 'rect', ...rect }] };
    });
    if (tr.kind === 'media' && tr.audio === undefined && /^Audio /.test(tr.name)) tr.audio = true;
    if (tr.kind !== 'shapes' || tr.effect) { out.push(tr); continue; }
    // Shapes tracks used to hold any mix of effects; now each track is one effect, so a mixed track
    // becomes one track per effect and an empty one goes away.
    const kinds = [...new Set<EffectKind>(tr.clips.map((c: ShapesClip) => c.effect))].filter(k => k in EFFECTS);
    kinds.forEach((effect, i) => out.push({
      ...tr, effect,
      id: i ? newId('t') : tr.id,
      name: kinds.length > 1 || /^Shapes /.test(tr.name) ? freeName(EFFECTS[effect].label) : tr.name,
      clips: tr.clips.filter((c: ShapesClip) => c.effect === effect),
    }));
  }
  return out;
}

// ---------------------------------------------------------------- undo
const history: string[] = [];
let hIndex = -1;
function commit() {
  history.splice(hIndex + 1);
  history.push(JSON.stringify(state.tracks));
  hIndex = history.length - 1;
  saveProject();
}
function restore(i: number) {
  if (i < 0 || i >= history.length) return;
  hIndex = i;
  state.tracks = JSON.parse(history[i]);
  if (!findClip(selectedId)) selectedId = null;
  if (!selectedTrack()) selectedTrackId = null;
  extraSel.clear();
  syncElements();
  renderAll();
}
/** Call after any structural edit. */
function changed() {
  normalizeLinks();
  syncElements();
  commit();
  renderAll();
}

// ---------------------------------------------------------------- audio graph + per-clip media elements
let actx: AudioContext, master: GainNode, streamDest: MediaStreamAudioDestinationNode;
function ensureAudio() {
  if (actx) return;
  actx = new AudioContext();
  master = actx.createGain();
  master.connect(actx.destination);
  streamDest = actx.createMediaStreamDestination();
  master.connect(streamDest);
}

// Every video/audio clip owns its own element so cuts can be pre-seeked and play back seamlessly.
interface ClipEl {
  el: HTMLVideoElement | HTMLAudioElement; src: MediaElementAudioSourceNode; gain: GainNode;
  /** While the playhead is held: the media time this element has been sent to. */
  sought?: number;
}
const clipEls = new Map<string, ClipEl>();
function syncElements() {
  const live = new Set<string>();
  for (const { clip } of allClips()) {
    if (!timed(clip)) continue;
    live.add(clip.id);
    if (clipEls.has(clip.id)) continue;
    ensureAudio();
    const el = document.createElement(clip.type);
    el.preload = 'auto';
    el.src = mediaOf(clip).url;
    el.currentTime = clip.in;
    const src = actx.createMediaElementSource(el);
    const gain = actx.createGain();
    gain.gain.value = 0;
    src.connect(gain).connect(master);
    clipEls.set(clip.id, { el, src, gain });
  }
  for (const [id, o] of clipEls) {
    if (live.has(id)) continue;
    o.el.pause();
    o.src.disconnect();
    o.gain.disconnect();
    o.el.removeAttribute('src');
    o.el.load();
    clipEls.delete(id);
  }
}

// ---------------------------------------------------------------- import
function mediaType(f: File): Media['type'] | null {
  const t = f.type.split('/')[0];
  if (t === 'video' || t === 'audio' || t === 'image') return t;
  if (/\.(mkv|mov|mp4|webm|m4v)$/i.test(f.name)) return 'video';
  return null;
}

async function importFiles(files: File[], peaks?: number[]): Promise<Media[]> {
  const added: Media[] = [];
  for (const f of files) {
    const type = mediaType(f);
    if (!type) { toast(`${f.name}: not a video, audio or image file`); continue; }
    const url = URL.createObjectURL(f);
    const m: Media = { id: newId('m'), name: f.name, type, url, duration: 5, width: 0, height: 0 };
    if (peaks) m.peaks = peaks;
    try {
      if (type === 'image') {
        const img = new Image();
        img.src = url;
        await img.decode();
        m.img = img; m.width = img.naturalWidth; m.height = img.naturalHeight;
      } else {
        const el = document.createElement(type);
        el.preload = 'metadata';
        el.src = url;
        await new Promise((res, rej) => { el.onloadedmetadata = res; el.onerror = () => rej(new Error('unsupported')); });
        if (!isFinite(el.duration)) {
          // Recordings made by MediaRecorder have no duration header; seeking far ahead makes the browser work it out.
          await new Promise<void>(res => {
            el.ontimeupdate = () => { if (isFinite(el.duration)) res(); };
            el.currentTime = 1e9;
            setTimeout(res, 4000);
          });
        }
        if (!isFinite(el.duration)) throw new Error('unknown duration');
        m.duration = el.duration;
        if (type === 'audio' && !m.peaks && f.size < 200e6) { // sound files get a waveform too; skip ones too big to decode whole
          try { ensureAudio(); m.peaks = peaksOf(await actx.decodeAudioData(await f.arrayBuffer())); } catch {}
        }
        if (el instanceof HTMLVideoElement) { m.width = el.videoWidth; m.height = el.videoHeight; }
        el.removeAttribute('src'); el.load();
      }
    } catch (err) {
      toast(`${f.name}: this browser can't decode that file`);
      URL.revokeObjectURL(url);
      continue;
    }
    media.set(m.id, m);
    added.push(m);
    const { url: _url, img: _img, ...rec } = m;
    mediaStore('readwrite', st => st.put({ ...rec, file: f, added: Date.now() + media.size }))
      .catch(() => toast(`${f.name}: no browser storage left, it won't survive a refresh`));
    if (type === 'video' && !sizeLocked && m.width) {
      sizeLocked = true;
      setProjectSize(m.width, m.height);
    }
  }
  renderBin();
  return added;
}

function renderBin() {
  $('#bin').innerHTML = [...media.values()].map(m => `
    <div class="bin-item" draggable="true" data-media="${m.id}" title="Drag onto a track, or press + to append">
      <span class="badge">${m.type.slice(0, 3).toUpperCase()}</span>
      <span class="name">${esc(m.name)}</span>
      <span class="dur">${m.type === 'image' ? '' : fmt(m.duration)}</span>
      <button data-add="${m.id}">+</button>
    </div>`).join('');
}

// ---------------------------------------------------------------- edit operations
function addTrack(kind: 'media', audio?: boolean): Track;
function addTrack(kind: 'shapes', effect: EffectKind): Track;
function addTrack(kind: Track['kind'], opt?: boolean | EffectKind): Track {
  const effect = kind === 'shapes' ? opt as EffectKind : undefined;
  const audio = opt === true;
  const label = (effect ? EFFECTS[effect].label : audio ? 'Audio' : 'Video') + ' ';
  const n = state.tracks.filter(t => t.name.startsWith(label)).length + 1;
  const track: Track = { id: newId('t'), kind, name: label + n, muted: false, hidden: false, clips: [] };
  if (effect) track.effect = effect;
  if (audio) track.audio = true;
  // shapes tracks stay on top; a new video track goes above the existing video tracks; audio goes to the bottom
  const at = kind === 'shapes' ? 0 : audio ? state.tracks.length : state.tracks.filter(t => t.kind === 'shapes').length;
  state.tracks.splice(at, 0, track);
  return track;
}

const overlaps = (track: Track, clip: Clip, start: number, ignore?: Set<Clip>) =>
  track.clips.some(o => o !== clip && !(ignore && ignore.has(o)) && start < o.start + o.dur - EPS && start + clip.dur > o.start + EPS);

/** Nearest start time to `desired` at which `clip` fits on `track` without overlapping. */
function resolve(track: Track, clip: Clip, desired: number) {
  const others = track.clips.filter(o => o !== clip);
  const candidates = [desired, ...others.map(o => o.start + o.dur), ...others.map(o => o.start - clip.dur)]
    .filter(s => s >= -EPS && !overlaps(track, clip, s));
  candidates.sort((a, b) => Math.abs(a - desired) - Math.abs(b - desired));
  return Math.max(0, candidates[0]);
}

function addClip(m: Media, track?: Track, t?: number) {
  if (!track || track.kind !== 'media') track = [...state.tracks].reverse().find(tr => tr.kind === 'media') || addTrack('media');
  const c: MediaClip = { id: newId('c'), type: m.type, mediaId: m.id, start: 0, dur: m.type === 'image' ? 5 : m.duration, in: 0, volume: 1 };
  const desired = t ?? Math.max(0, ...track.clips.map(o => o.start + o.dur));
  c.start = resolve(track, c, Math.max(0, desired));
  track.clips.push(c);
  selectedId = c.id;
  changed();
}

/** Add a blur / highlight / solid clip at the playhead, holding one shape to start with. */
/**
 * Add a blur / highlight / solid clip holding one shape. By default it goes at the playhead on a
 * track of that effect with room for it (a new one if there is none); or name the track and time.
 */
function addShapes(effect: EffectKind, track?: Track, at = time) {
  drawKind = EFFECTS[effect].firstShape;
  const shape = newShape(newId('s'), drawKind, W, H);
  const c = newShapesClip(newId('c'), effect, Math.max(0, at), shape);
  if (track) c.start = resolve(track, c, c.start);
  else track = state.tracks.find(tr => tr.effect === effect && !overlaps(tr, c, c.start)) || addTrack('shapes', effect);
  track.clips.push(c);
  selectedId = c.id;
  selectedShapeId = shape.id;
  shapeFocused = false;
  extraSel.clear();
  changed();
}

function splitAtPlayhead() {
  const hits = allClips().filter(({ clip: c }) => time > c.start + MIN_DUR && time < c.start + c.dur - MIN_DUR);
  const ids = selectedIds();
  const sel = hits.filter(h => ids.includes(h.clip.id));
  const targets = new Set(sel.length ? sel : hits);
  if (!targets.size) return;
  for (const t of [...targets]) for (const h of hits) if (t.clip.link && h.clip.link === t.clip.link) targets.add(h);
  const relink = new Map<string, string>(); // the right-hand halves of a merged group form a new merged group
  for (const { clip: c, track } of targets) {
    const left = time - c.start;
    const right: Clip = JSON.parse(JSON.stringify(c));
    if (c.type === 'shapes' && c.effect === 'highlight' && right.type === 'shapes' && right.effect === 'highlight') {
      c.fadeOut = 0; right.fadeIn = 0; // the cut itself shouldn't flicker
    }
    right.id = newId('c');
    right.start = time;
    right.dur = c.dur - left;
    if (timed(c) && timed(right)) right.in = c.in + left * speedOf(c);
    if (c.link) {
      if (!relink.has(c.link)) relink.set(c.link, newId('l'));
      right.link = relink.get(c.link);
    }
    c.dur = left;
    track.clips.push(right);
  }
  changed();
}

const selectedTrack = () => state.tracks.find(t => t.id === selectedTrackId);
function selectTrack(tr: Track) {
  selectedId = null;
  extraSel.clear();
  shapeFocused = false;
  selectedTrackId = tr.id;
  renderAll();
}

/** Delete whatever was picked last: the selected track, the shape being edited on the preview, or else the selected clips. */
function deleteSelection() {
  const tr = selectedTrack();
  if (tr) { deleteTrack(tr); return; }
  const c = selectedShapes();
  if (!shapeFocused || !c || c.shapes.length < 2) { deleteSelected(); return; } // a clip's only shape goes with its clip
  const i = c.shapes.findIndex(s => s.id === selectedShapeId);
  if (i < 0) { deleteSelected(); return; }
  c.shapes.splice(i, 1);
  selectedShapeId = c.shapes[Math.min(i, c.shapes.length - 1)].id; // stay on a neighbour, so Delete can be pressed again
  commit();
  renderAll();
}

function deleteSelected() {
  const ids = new Set<string>();
  for (const id of selectedIds()) {
    ids.add(id);
    for (const m of linkMates(findClip(id)!.clip)) ids.add(m.clip.id);
  }
  if (!ids.size) return;
  for (const tr of state.tracks) tr.clips = tr.clips.filter(c => !ids.has(c.id));
  selectedId = null;
  extraSel.clear();
  changed();
}

/** Merge: link every selected clip (and whatever they were already merged with) into one group. */
function mergeSelected() {
  const ids = selectedIds();
  if (ids.length < 2) { toast('Shift+click a second clip, then right-click one of them to merge'); return; }
  const link = newId('l');
  for (const id of ids) {
    const c = findClip(id)!.clip;
    for (const m of linkMates(c)) m.clip.link = link;
    c.link = link;
  }
  changed();
}

/** Demerge: unlink merged clips; on an unmerged video clip, detach its audio into a clip of its own. */
function demergeSelected() {
  const sel = selectedIds().map(id => findClip(id)!);
  const links = new Set(sel.map(f => f.clip.link).filter(Boolean));
  if (links.size) {
    for (const { clip } of allClips()) if (links.has(clip.link)) delete clip.link;
    changed();
    return;
  }
  let done = false;
  for (const { clip: c, track } of sel) {
    if (c.type !== 'video' || c.noAudio) continue;
    const a: MediaClip = { id: newId('c'), type: 'audio', mediaId: c.mediaId, start: c.start, dur: c.dur, in: c.in, volume: c.volume };
    if (c.speed) a.speed = c.speed;
    const dest = state.tracks.slice(state.tracks.indexOf(track) + 1).find(t => t.kind === 'media' && !overlaps(t, a, a.start))
      || addTrack('media', true);
    dest.clips.push(a);
    c.noAudio = true;
    done = true;
  }
  if (done) changed();
  else toast('Select a video clip that still has its audio, or merged clips');
}

function select(id: string | null, add = false) {
  shapeFocused = false;
  const hadTrack = !!selectedTrackId;
  selectedTrackId = null;
  if (add && id && selectedId && id !== selectedId) {
    extraSel.add(selectedId);
    extraSel.delete(id);
    selectedId = id;
  } else {
    if (selectedId === id && !extraSel.size && !hadTrack) return;
    extraSel.clear();
    selectedId = id;
  }
  renderAll();
}

// ---------------------------------------------------------------- playback
function seek(t: number) {
  time = Math.max(0, t);
  if (playing) { playT0 = time; playWall0 = performance.now(); hold = 'seek'; } // every clip lines up at the new place before playback goes on
}
function play() {
  if (playing) return;
  const end = projectEnd();
  if (!recording) { // a recording may run on an empty timeline, or past its end
    if (end <= 0) return;
    if (time >= end - 0.01) time = 0;
  }
  ensureAudio();
  actx.resume();
  playing = true;
  playT0 = time;
  playWall0 = performance.now();
  setPlayIcon();
}
function pause() {
  if (recording) { stopRecording(); return; } // a take ends when playback stops
  playing = false;
  setPlayIcon();
}

function setPlayIcon() {
  const btn = $('#btn-play');
  btn.innerHTML = playing ? icons.pause : icons.play;
  btn.setAttribute('aria-label', playing ? 'Pause' : 'Play');
}

/**
 * Playback shows what the export will contain at that frame: every clip under the playhead, in step.
 * So the playhead waits for the media, never the other way round. Whenever a clip under it is not
 * exactly in place and ready (after a jump, at a cut that could not be cued in time, when a file
 * stalls or drifts), the playhead holds still, with everything paused, until every clip is; then they
 * all start together.
 *   'seek':  held while the clips under the playhead get into place
 *   'start': they have been told to play; held until every one is actually moving
 */
let hold: 'seek' | 'start' | null = null, holdSince = 0;
const DRIFT = 0.1; // seconds a playing clip may be from the playhead before playback stops to line it up again

/** Nothing more will come from this element here: the file is broken, or the clip runs up to the end of it. */
const spent = (el: HTMLMediaElement, want: number) => !!el.error || el.ended || want >= el.duration - 0.05;
/** In place means the seek is done and there is something to play from here. */
const settled = (el: HTMLMediaElement, want: number) => !el.seeking && (el.readyState >= 3 || spent(el, want));

/** Drive every clip's media element toward where the playhead says it should be. */
function syncMedia() {
  const under: { o: ClipEl; want: number; sp: number }[] = []; // the clips playing at the playhead
  let ok = true;
  for (const { clip: c, track } of allClips()) {
    const o = clipEls.get(c.id);
    if (!o || !timed(c)) continue;
    const el = o.el, sp = speedOf(c);
    if (el.playbackRate !== sp) el.playbackRate = sp; // pitch is kept, as browsers do by default
    const active = isActive(c);
    const want = c.in + (time - c.start) * sp;
    if (active && playing) {
      under.push({ o, want, sp });
      if (hold) { /* dealt with below, together with the others */ }
      else if (!el.paused) {
        if (!settled(el, want) || (Math.abs(el.currentTime - want) > DRIFT * sp && !spent(el, want))) ok = false;
      } else if (spent(el, want)) { /* nothing to start */ }
      else if (settled(el, want) && Math.abs(el.currentTime - want) <= 0.05 * sp) el.play().catch(() => {}); // cued up, as at a cut
      else ok = false;
    } else {
      o.sought = undefined;
      if (!el.paused) el.pause();
      if (!el.seeking) {
        if (active) {
          if (Math.abs(el.currentTime - want) > 0.01) el.currentTime = want;
        } else if (playing && c.start > time && c.start - time < 2 && Math.abs(el.currentTime - c.in) > 0.01) {
          el.currentTime = c.in; // cue up the next cut
        }
      }
    }
    o.gain.gain.value = active && playing && !track.muted && !c.noAudio ? c.volume * (track.volume ?? 1) : 0;
  }
  if (!playing) { hold = null; return; }
  const now = performance.now();
  if (!hold && !ok) { hold = 'seek'; holdSince = now; }
  if (hold === 'seek') {
    let ready = true;
    for (const { o, want } of under) {
      const el = o.el;
      if (!el.paused) el.pause();
      if (o.sought !== want) { // the playhead is still, so each clip is sent to its place once
        o.sought = want;
        if (el.seeking || Math.abs(el.currentTime - want) > 0.001) el.currentTime = want;
      }
      if (!settled(el, want)) ready = false;
    }
    if (!ready) return;
    for (const { o, want } of under) if (!spent(o.el, want)) o.el.play().catch(() => {});
    hold = 'start'; holdSince = now;
  }
  if (hold === 'start') {
    // Elements take a moment to get going after being told to play. Let the playhead go once all of them
    // are moving, from as far as the slowest has got.
    let moved = Infinity;
    for (const { o, want, sp } of under) {
      if (spent(o.el, want)) continue;
      moved = Math.min(moved, o.el.paused ? 0 : (o.el.currentTime - want) / sp);
    }
    if (moved > 0) {
      for (const { o } of under) o.sought = undefined;
      hold = null;
      if (isFinite(moved)) time += moved;
      playT0 = time; playWall0 = now;
    } else if (now - holdSince > 2000) { // something never got going: line everything up afresh
      for (const { o } of under) o.sought = undefined;
      hold = 'seek'; holdSince = now;
    }
  }
}

// ---------------------------------------------------------------- compositing
function draw() {
  compose({ ctx, canvas, W, H }, state.tracks, time, c => {
    if (c.type === 'image') {
      const m = mediaOf(c);
      return m.img ? { w: m.width, h: m.height, paint: (g, x, y, w, h) => g.drawImage(m.img!, x, y, w, h) } : null;
    }
    const el = clipEls.get(c.id)?.el;
    if (!(el instanceof HTMLVideoElement) || el.readyState < 1 || !el.videoWidth) return null;
    return { w: el.videoWidth, h: el.videoHeight, paint: (g, x, y, w, h) => g.drawImage(el, x, y, w, h) };
  }, playing ? null : selectedId);
}

/** One frame of the editor: advance the playhead, drive the media, redraw. */
function step() {
  if (playing) {
    if (!hold) time = playT0 + (performance.now() - playWall0) / 1000;
    const end = projectEnd();
    if (time >= end && !recording) {
      time = end;
      pause();
      if (exporting?.live) finishExport();
    }
  }
  syncMedia();
  if (recording) { // a take is laid against the playhead, so the microphone waits whenever the playhead does
    const rec = recording.rec;
    if (hold && rec.state === 'recording') rec.pause();
    else if (!hold && rec.state === 'paused') rec.resume();
  }
  draw();
  updatePlayhead();
  updateTake();
  if (exporting?.live) exportProgress.value = time / exporting.end;
}
function tick() {
  step();
  requestAnimationFrame(tick);
}

// Browsers stop animation frames, and slow timers to a crawl, in a tab that isn't visible, which
// would freeze an export the moment you looked at something else. A worker's timer keeps its pace,
// so while an export is being recorded (the fallback) one stands in for the animation frames whenever
// the tab is hidden. It can't rescue everything: Chrome pauses a video that has no sound in a hidden tab.
let ticker: Worker | null = null;
function startTicker() {
  if (ticker) return;
  ticker = new Worker(URL.createObjectURL(new Blob([`setInterval(() => postMessage(0), ${1000 / 60})`], { type: 'text/javascript' })));
  ticker.onmessage = () => { if (document.hidden) step(); };
}
function stopTicker() {
  ticker?.terminate();
  ticker = null;
}

// ---------------------------------------------------------------- project size / stage
function setProjectSize(w: number, h: number) {
  W = w & ~1; H = h & ~1; // encoders want even dimensions
  canvas.width = W; canvas.height = H;
  const sel = $<HTMLSelectElement>('#sel-size'), v = `${W}x${H}`;
  if (![...sel.options].some(o => o.value === v)) sel.add(new Option(v, v));
  sel.value = v;
  fitStage();
  saveProject();
}
function fitStage() {
  const box = $('#preview').getBoundingClientRect();
  const s = Math.min((box.width - 24) / W, (box.height - 24 - player.offsetHeight) / H);
  player.style.width = stage.style.width = Math.max(10, W * s) + 'px';
  stage.style.height = Math.max(10, H * s) + 'px';
}
new ResizeObserver(fitStage).observe($('#preview'));

// ---------------------------------------------------------------- shape boxes on the preview
// One box per shape of the selected shapes clip; the selected shape's box carries the resize handles.
function updateOverlay() {
  const c = selectedShapes();
  overlay.classList.toggle('active', !!c);
  if (!c) { overlay.innerHTML = ''; return; }
  if (!c.shapes.some(s => s.id === selectedShapeId)) selectedShapeId = c.shapes[0]?.id ?? null;
  overlay.innerHTML = c.shapes.map(s => {
    const sel = s.id === selectedShapeId;
    return `<div class="shape-box ${s.kind}${sel ? ' sel' : ''}" data-shape="${s.id}"
      style="left:${s.x * 100}%;top:${s.y * 100}%;width:${s.w * 100}%;height:${s.h * 100}%">
      ${sel ? '<i data-h="nw"></i><i data-h="ne"></i><i data-h="sw"></i><i data-h="se"></i>' : ''}</div>`;
  }).join('');
}

overlay.addEventListener('pointerdown', e => {
  const c = selectedShapes();
  if (!c || e.button !== 0) return;
  e.preventDefault();
  const target = e.target as HTMLElement;
  const b = overlay.getBoundingClientRect();
  const P = (ev: PointerEvent) => ({ x: clamp((ev.clientX - b.left) / b.width, 0, 1), y: clamp((ev.clientY - b.top) / b.height, 0, 1) });
  const p0 = P(e);
  const handle = target.dataset.h;
  const boxId = target.closest<HTMLElement>('.shape-box')?.dataset.shape;
  let shape = c.shapes.find(s => s.id === boxId); // undefined: the drag draws a new shape
  const mode = handle ? 'resize' : shape ? 'move' : 'draw';
  shapeFocused = true;
  if (shape && shape.id !== selectedShapeId) {
    selectedShapeId = shape.id;
    updateOverlay();
    renderInspector();
  }
  const r0 = shape ? { ...shape } : { x: p0.x, y: p0.y, w: 0, h: 0 };
  // resize/draw both stretch a box between a fixed anchor corner and the pointer
  const ax = handle?.includes('w') ? r0.x + r0.w : r0.x;
  const ay = handle?.includes('n') ? r0.y + r0.h : r0.y;
  let dirty = false;
  drag(ev => {
    const p = P(ev);
    if (!shape) {
      if (Math.hypot(p.x - p0.x, p.y - p0.y) < 0.01) return;
      shape = { id: newId('s'), kind: drawKind, ...r0 };
      c.shapes.push(shape);
      selectedShapeId = shape.id;
    }
    if (mode === 'move') {
      shape.x = clamp(r0.x + p.x - p0.x, 0, 1 - r0.w);
      shape.y = clamp(r0.y + p.y - p0.y, 0, 1 - r0.h);
    } else {
      shape.x = Math.min(ax, p.x);
      shape.y = Math.min(ay, p.y);
      shape.w = Math.max(0.01, Math.abs(p.x - ax));
      shape.h = Math.max(0.01, Math.abs(p.y - ay));
    }
    dirty = true;
    updateOverlay();
  }, () => { if (dirty) { commit(); renderAll(); } });
});

function drag(move: (ev: PointerEvent) => void, up: (ev: PointerEvent) => void) {
  const onUp = (ev: PointerEvent) => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', onUp);
    up(ev);
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', onUp);
}

// ---------------------------------------------------------------- timeline rendering
function clipName(c: Clip) {
  if (c.type === 'shapes') return effectOf(c).label + (c.shapes.length > 1 ? ` ×${c.shapes.length}` : '');
  let name = mediaOf(c).name;
  if (speedOf(c) !== 1) name += ` ${+speedOf(c).toFixed(2)}\u00d7`;
  if (c.noAudio) name += ' (video only)';
  else if (c.type === 'audio' && mediaOf(c).type === 'video') name += ' (audio)';
  return name;
}

// The scrub bar under the video.
let scrubbing = false;
seekInput.addEventListener('pointerdown', () => { scrubbing = true; });
seekInput.addEventListener('input', () => seek(+seekInput.value));
seekInput.addEventListener('change', () => { scrubbing = false; seekInput.blur(); }); // hand the arrow keys back to the editor

/** Is the take in progress being recorded onto this track? */
const recHere = (tr: Track) => recording?.trackId === tr.id;

/** A highlight clip's fades, drawn on the clip: a ramp at each end and a dot on each to drag. */
function fadeMarks(c: { dur: number; fadeIn: number; fadeOut: number }) {
  const fi = Math.min(c.fadeIn, c.dur) * pps, fo = Math.min(c.fadeOut, c.dur) * pps;
  return `<div class="ramp in" style="width:${fi}px"></div><div class="ramp out" style="width:${fo}px"></div>
    <i class="fade in" style="left:${fi}px" title="Fade in ${c.fadeIn.toFixed(2)}s: drag to change"></i>
    <i class="fade out" style="right:${fo}px" title="Fade out ${c.fadeOut.toFixed(2)}s: drag to change"></i>`;
}

function renderTimeline() {
  const viewW = tlScroll.clientWidth - HDR_W;
  const lenSec = Math.max(projectEnd() + 10, viewW / pps);
  const laneW = Math.ceil(lenSec * pps);

  const step = [0.1, 0.5, 1, 2, 5, 10, 30, 60, 120, 300, 600, 1800].find(s => s * pps >= 70) || 3600;
  let ticks = '';
  for (let t = 0; t <= lenSec; t += step) {
    const label = step < 1 ? fmt(t).slice(0, -1) : fmt(t).slice(0, -3);
    ticks += `<div class="tick" style="left:${t * pps}px">${label}</div>`;
  }
  let html = `<div class="row ruler-row"><div class="hdr"></div><div class="lane ruler" id="ruler" style="width:${laneW}px">${ticks}<div id="ph-knob"></div></div></div>`;

  const selIds = selectedIds();
  const selLinks = new Set(selIds.map(id => findClip(id)!.clip.link).filter(Boolean));
  for (const tr of state.tracks) {
    const clips = tr.clips.map(c => {
      const name = (c.link ? '\u{1F517} ' : '') + clipName(c);
      const kind = c.type === 'shapes' ? `shapes fx-${c.effect}` : c.type;
      const cls = selIds.includes(c.id) ? ' sel' : selLinks.has(c.link) ? ' linked' : '';
      if (c.type === 'audio') wantPeaks(mediaOf(c));
      const wave = c.type === 'audio' && mediaOf(c).peaks ? waveSvg(mediaOf(c).peaks!, c.in, c.dur * speedOf(c)) : '';
      const fades = c.type === 'shapes' && c.effect === 'highlight' ? fadeMarks(c) : '';
      return `<div class="clip ${kind}${cls}" data-clip="${c.id}"
        style="left:${c.start * pps}px;width:${Math.max(2, c.dur * pps)}px">
        ${wave}${fades}<div class="h l"></div><span class="label">${esc(name)}</span><div class="h r"></div></div>`;
    }).join('') + (recHere(tr) ? `<div class="clip rec" id="rec-clip"><svg class="wave" viewBox="0 -1 1 2" preserveAspectRatio="none"><path/></svg></div>` : '');
    html += `<div class="row track ${tr.kind}${tr.hidden ? ' off' : ''}${tr.id === liftedTrack ? ' lifted' : ''}${tr.id === selectedTrackId ? ' picked' : ''}">
      <div class="hdr" data-track="${tr.id}" title="Drag up or down to put this track above or below the others; drag sideways to slide every clip on it. Right-click for more.">
        <span class="tname">${esc(tr.name)}</span>
        ${tr.audio ? (recHere(tr)
          ? `<button data-act="rec" data-track="${tr.id}" class="on" title="Stop recording (R)">${icons.stop}</button>`
          : recording ? '' : `<button data-act="rec" data-track="${tr.id}" title="Record your microphone onto this track, from the playhead (R)">${icons.mic}</button>`) : ''}
        ${tr.kind === 'media' ? `<button data-act="mute" data-track="${tr.id}" class="${tr.muted ? 'on' : ''}" title="${tr.muted ? 'Unmute' : 'Mute'}">${tr.muted ? icons.volumeOff : icons.volumeUp}</button>` : ''}
        <button data-act="hide" data-track="${tr.id}" class="${tr.hidden ? 'on' : ''}" title="${tr.hidden ? 'Show' : 'Hide'}">${tr.hidden ? icons.visibilityOff : icons.visibility}</button>
      </div>
      <div class="lane" data-track="${tr.id}" style="width:${laneW}px">${clips}</div></div>`;
  }
  html += `<div class="row add-row"><div class="hdr"><button id="btn-add-track" title="Add a track">${icons.add}</button></div><div class="lane" style="width:${laneW}px"></div></div>`;
  tlInner.innerHTML = html + '<div id="playhead"></div>';
  updatePlayhead();
}

function updatePlayhead() {
  const ph = $('#playhead');
  if (!ph) return;
  const x = HDR_W + time * pps;
  ph.style.left = x + 'px';
  $('#ph-knob').style.left = time * pps + 'px';
  const end = projectEnd();
  $('#time').textContent = `${fmt(time)} / ${fmt(end)}`;
  if (!scrubbing) { // the scrub bar follows the playhead, except while it is being dragged
    seekInput.max = String(Math.max(end, time, 0.01));
    seekInput.value = String(time);
  }
  const sel = findClip(selectedId);
  overlay.classList.toggle('inactive', !(sel && isActive(sel.clip)));
  if (playing) { // keep the playhead in view
    const right = tlScroll.scrollLeft + tlScroll.clientWidth;
    if (x > right - 20 || x < tlScroll.scrollLeft + HDR_W) tlScroll.scrollLeft = x - 180;
  }
}

const SHAPE_HINTS: Record<EffectKind, string> = {
  blur: 'Everything inside the shapes is blurred.',
  highlight: 'Everything outside the shapes is darkened. Shapes in this clip join into islands that stay untouched.',
  solid: 'The shapes are filled with the colour.',
};

function shapesInspector(c: ShapesClip) {
  const fx = effectOf(c);
  const values = c as unknown as Record<string, number | string>;
  let html = fx.controls.map(k => k.type === 'color'
    ? `<label>${k.label}<input type="color" data-f="${k.field}" value="${esc(values[k.field])}"></label>`
    : `<label>${k.label}<input type="range" data-f="${k.field}" min="${k.min}" max="${k.max}" step="${k.step ?? 1}" value="${values[k.field]}"></label>`).join('');
  const count: Record<string, number> = {};
  html += `<h3>Shapes</h3><div class="shape-list">${c.shapes.map(s => {
    count[s.kind] = (count[s.kind] || 0) + 1;
    return `<div class="shape-item${s.id === selectedShapeId ? ' sel' : ''}" data-shape="${s.id}">
      <span>${SHAPE_NAMES[s.kind]} ${count[s.kind]}</span>
      ${c.shapes.length > 1 ? `<button data-del-shape="${s.id}" title="Remove this shape">&times;</button>` : ''}</div>`;
  }).join('')}</div>
    <div class="btn-row"><button data-add-shape="rect">+ Rectangle</button><button data-add-shape="ellipse">+ Circle</button></div>
    <p class="hint">${SHAPE_HINTS[c.effect]}</p>
    <p class="hint">On the preview: drag a shape to move it, drag a corner to resize, or drag anywhere else to draw another ${SHAPE_NAMES[drawKind].toLowerCase()}. <kbd>Ctrl</kbd>+<kbd>C</kbd> / <kbd>V</kbd> copies the selected shape.</p>`;
  return html;
}

// The speed slider works in doublings, so normal speed sits in the middle: -2 is a quarter speed, 2 is four times.
const sliderSpeed = (v: number) => Math.round(2 ** v * 100) / 100;
const speedText = (s: number) => `${+s.toFixed(2)}\u00d7`;
function speedSlider(speed: number) {
  return `<label>Speed <span class="val">${speedText(speed)}</span><input type="range" data-f="speed" min="-2" max="2" step="0.02" value="${Math.log2(speed)}"></label>`;
}

// Volume is stored as gain (what each sample is multiplied by) but set and shown as loudness, because
// that is what "twice as loud" means to an ear: it takes about +10 dB, 3.16 times the gain, to sound
// twice as loud. So 200% is 3.16x gain and 400% is 10x (+20 dB).
const MAX_LOUDNESS = 4;
const LOUD_EXP = Math.log2(10) / 2; // gain = loudness ^ 1.66
const gainOf = (loudness: number) => Math.pow(loudness, LOUD_EXP);
const loudnessOf = (gain: number) => Math.pow(gain, 1 / LOUD_EXP);
const volumeText = (loudness: number) => `${Math.round(loudness * 100)}%`;
function volumeSlider(gain: number) {
  const v = Math.min(MAX_LOUDNESS, loudnessOf(gain));
  return `<label>Volume <span class="val">${volumeText(v)}</span><input type="range" data-f="volume" min="0" max="${MAX_LOUDNESS}" step="0.01" value="${v}"></label>`;
}

function renderInspector() {
  const f = findClip(selectedId);
  const tr = f ? undefined : selectedTrack();
  if (tr) {
    inspector.innerHTML = `<h3>${esc(tr.name)}</h3>${speedSlider(tr.speed || 1)}
      <p class="hint">Changes every clip on the track together, and the gaps between them.</p>
      ${tr.kind === 'media' ? volumeSlider(tr.volume ?? 1) : ''}`;
    return;
  }
  if (!f) {
    inspector.innerHTML = '';
    return;
  }
  const c = f.clip;
  let html = `<h3>${esc(c.type === 'shapes' ? effectOf(c).label : mediaOf(c).name)}</h3>
    <label>Start (s)<input type="number" data-f="start" min="0" step="0.1" value="${c.start.toFixed(2)}"></label>
    <label>Duration (s)<input type="number" data-f="dur" min="${MIN_DUR}" step="0.1" value="${c.dur.toFixed(2)}"></label>`;
  if (c.type === 'shapes') {
    html += shapesInspector(c);
  } else if (timed(c)) {
    html += speedSlider(speedOf(c));
    if (!c.noAudio) html += volumeSlider(c.volume);
  }
  const mates = linkMates(c).length;
  if (mates) html += `<p class="hint">Merged with ${mates} other clip${mates > 1 ? 's' : ''}: they move, split and delete together. Right-click the clip to unmerge.</p>`;
  else if (c.type === 'video' && !c.noAudio) html += `<p class="hint">Right-click the clip to detach its audio into a clip of its own.</p>`;
  if (extraSel.size) html += `<p class="hint">${selectedIds().length} clips selected. Right-click one to merge them.</p>`;
  inspector.innerHTML = html;
}

/** Write a slider / colour input into the clip field it is bound to. Returns false if it isn't such an input. */
function applyControl(c: Clip, input: HTMLInputElement) {
  const field = input.dataset.f;
  if (!field || (input.type !== 'range' && input.type !== 'color')) return false;
  const ok = c.type === 'shapes' ? effectOf(c).controls.some(k => k.field === field) : field === 'volume';
  if (!ok) return false;
  (c as unknown as Record<string, number | string>)[field] = input.type === 'color' ? input.value : field === 'volume' ? gainOf(+input.value) : +input.value;
  return true;
}
inspector.addEventListener('input', e => { // live preview while sliding
  const input = e.target as HTMLInputElement;
  if (input.dataset.f === 'speed') { // applied on release (it moves clips); meanwhile show where it will land
    input.parentElement!.querySelector('.val')!.textContent = speedText(sliderSpeed(+input.value));
    return;
  }
  if (input.dataset.f === 'volume') input.parentElement!.querySelector('.val')!.textContent = volumeText(+input.value);
  const f = findClip(selectedId);
  if (f) applyControl(f.clip, input);
  else if (input.dataset.f === 'volume' && selectedTrack()) selectedTrack()!.volume = gainOf(+input.value); // heard at once
});
inspector.addEventListener('change', e => {
  const input = e.target as HTMLInputElement;
  const f = findClip(selectedId), field = input.dataset.f;
  const tr = f ? undefined : selectedTrack();
  if (tr && field === 'speed') { setTrackSpeed(tr, sliderSpeed(+input.value)); return; }
  if (tr && field === 'volume') { tr.volume = gainOf(+input.value); commit(); return; }
  if (!f || !field) return;
  const { clip: c, track } = f;
  const v = +input.value;
  if (field === 'speed' && isFinite(v)) {
    setClipSpeed(c, sliderSpeed(v));
  } else if (field === 'start' && isFinite(v)) {
    c.start = resolve(track, c, Math.max(0, v));
  } else if (field === 'dur' && isFinite(v)) {
    const next = Math.min(Infinity, ...track.clips.filter(o => o !== c && o.start >= c.start).map(o => o.start));
    const srcLeft = timed(c) ? (mediaOf(c).duration - c.in) / speedOf(c) : Infinity;
    c.dur = clamp(v, MIN_DUR, Math.min(next - c.start, srcLeft));
  } else if (!applyControl(c, input)) {
    return;
  }
  commit();
  renderAll();
});
inspector.addEventListener('click', e => {
  const c = selectedShapes();
  if (!c) return;
  const target = e.target as HTMLElement;
  const add = target.closest<HTMLElement>('[data-add-shape]')?.dataset.addShape as ShapeKind | undefined;
  const del = target.closest<HTMLElement>('[data-del-shape]')?.dataset.delShape;
  const pick = target.closest<HTMLElement>('.shape-item')?.dataset.shape;
  if (add) {
    drawKind = add;
    const shape: Shape = newShape(newId('s'), add, W, H, c.shapes.length);
    c.shapes.push(shape);
    selectedShapeId = shape.id;
    commit();
  } else if (del && c.shapes.length > 1) {
    c.shapes = c.shapes.filter(s => s.id !== del);
    commit();
  } else if (pick) {
    selectedShapeId = pick;
  } else return;
  shapeFocused = true;
  renderAll();
});

// Copy and paste of shapes on the preview. The copy is kept here, not on the system clipboard, and
// can be pasted into any shapes clip: the same one, or another to line shapes up across clips.
let copiedShape: Shape | null = null;
function copyShape() {
  const shape = selectedShapes()?.shapes.find(s => s.id === selectedShapeId);
  if (!shape) return false;
  copiedShape = { ...shape };
  copiedClips = null;
  return true;
}

// Copy and paste of clips. Each copied clip remembers the track it came from, so a paste can put it
// back on that track, or failing that on one of the same sort.
interface CopiedClip { clip: Clip; trackId: string; kind: Track['kind']; effect?: EffectKind; audio?: boolean }
let copiedClips: CopiedClip[] | null = null;
function copyClips() {
  const found = selectedIds().map(id => findClip(id)!);
  if (!found.length) return false;
  copiedClips = found.map(({ clip, track }) => ({ clip: JSON.parse(JSON.stringify(clip)), trackId: track.id, kind: track.kind, effect: track.effect, audio: track.audio }));
  copiedShape = null;
  return true;
}
/** Paste the copied clips with the earliest starting at the playhead, keeping their timing relative to each other. */
function pasteClips() {
  if (!copiedClips?.length) return false;
  const shift = time - Math.min(...copiedClips.map(o => o.clip.start));
  const links = new Map<string, string>(); // clips that were merged with each other stay merged, as a new group
  const pasted: Clip[] = [];
  for (const o of copiedClips) {
    if (o.clip.type !== 'shapes' && !media.has(o.clip.mediaId)) continue; // its file has gone (a new project was started)
    const c: Clip = JSON.parse(JSON.stringify(o.clip));
    c.id = newId('c');
    c.start += shift;
    if (c.link) c.link = links.get(c.link) ?? links.set(c.link, newId('l')).get(c.link);
    const fits = (tr: Track) => tr.kind === o.kind && tr.effect === o.effect && !!tr.audio === !!o.audio && !overlaps(tr, c, c.start);
    const track = state.tracks.filter(tr => tr.id === o.trackId).find(fits) || state.tracks.find(fits)
      || (o.kind === 'shapes' ? addTrack('shapes', o.effect!) : addTrack('media', !!o.audio));
    track.clips.push(c);
    pasted.push(c);
  }
  if (!pasted.length) return false;
  extraSel.clear();
  pasted.forEach(c => extraSel.add(c.id));
  selectedId = pasted[0].id;
  shapeFocused = false;
  seek(Math.max(...pasted.map(c => c.start + c.dur))); // so pasting again carries on from where this one ended
  changed();
  return true;
}
/** Ctrl+C / Ctrl+V: the shape picked on the preview if that was picked last, otherwise the selected clips. */
const copySelection = () => (shapeFocused && copyShape()) || copyClips();
const pasteSelection = () => (copiedShape ? pasteShape() : pasteClips());
function pasteShape() {
  const c = selectedShapes();
  if (!c || !copiedShape) return false;
  const shape: Shape = { ...copiedShape, id: newId('s') };
  // step it down and right until it isn't sitting exactly on a shape that is already there
  while (c.shapes.some(s => Math.abs(s.x - shape.x) < 1e-4 && Math.abs(s.y - shape.y) < 1e-4)) {
    shape.x = Math.min(shape.x + 0.03, 1 - shape.w);
    shape.y = Math.min(shape.y + 0.03, 1 - shape.h);
    if (shape.x >= 1 - shape.w - 1e-4 && shape.y >= 1 - shape.h - 1e-4) break; // nowhere further to go
  }
  c.shapes.push(shape);
  selectedShapeId = shape.id;
  shapeFocused = true;
  drawKind = shape.kind;
  commit();
  renderAll();
  return true;
}

function renderAll() {
  if (selectedId) selectedTrackId = null;
  renderTimeline();
  updateOverlay(); // first: it settles which shape is selected, which the inspector shows
  renderInspector();
}

// ---------------------------------------------------------------- timeline interaction
const pointerTime = (e: MouseEvent) => (e.clientX - $('#ruler').getBoundingClientRect().left) / pps;

function snapPoints(exclude: Set<Clip>) {
  const pts = [0, time];
  for (const { clip: c } of allClips()) if (!exclude.has(c)) pts.push(c.start, c.start + c.dur);
  return pts;
}
/** Smallest shift (within 8px) that puts one of `edges` on a snap point; 0 if none is close. */
function snapDelta(edges: number[], exclude: Set<Clip>) {
  let best = 8 / pps, delta = 0;
  for (const p of snapPoints(exclude)) for (const e of edges) {
    if (Math.abs(p - e) < best) { best = Math.abs(p - e); delta = p - e; }
  }
  return delta;
}

tlInner.addEventListener('pointerdown', e => {
  const target = e.target as HTMLElement;
  if (e.button !== 0 || target.closest('button')) return;
  const clipEl = target.closest<HTMLElement>('.clip');
  if (target.id === 'playhead') { // grabbing the red line scrubs, even where it crosses a clip
    e.preventDefault();
    drag(ev => seek(pointerTime(ev)), () => {});
  } else if (clipEl) {
    e.preventDefault();
    const id = clipEl.dataset.clip!;
    const fade = target.closest('.fade');
    const handle = target.closest('.h');
    const side = handle && (handle.classList.contains('l') ? 'l' : 'r');
    if (!fade && !side && !e.shiftKey && selectedIds().length > 1 && selectedIds().includes(id)) {
      // Pressing on one of several selected clips drags them all. The selection is kept; only a
      // plain click (press and release without moving) narrows it down to this clip.
      extraSel.add(selectedId!);
      extraSel.delete(id);
      selectedId = id;
      shapeFocused = false;
      renderAll();
      startMove(e, id, () => select(id));
      return;
    }
    select(id, e.shiftKey);
    if (fade) startFade(id, fade.classList.contains('in') ? 'fadeIn' : 'fadeOut');
    else if (side) startTrim(id, side); else if (!e.shiftKey) startMove(e, id);
  } else if (target.closest('.hdr[data-track]')) {
    e.preventDefault();
    const tr = state.tracks.find(t => t.id === target.closest<HTMLElement>('.hdr')!.dataset.track);
    if (tr) startTrackDrag(e, tr);
  } else if (target.closest('.lane')) {
    e.preventDefault();
    if (!target.closest('.ruler')) select(null);
    seek(pointerTime(e));
    drag(ev => seek(pointerTime(ev)), () => {});
  }
});

/** Drag a clip, taking along the other selected clips and anything merged with any of them. `onClick` runs if it never moved. */
function startMove(e: PointerEvent, id: string, onClick?: () => void) {
  const grab = pointerTime(e) - findClip(id)!.clip.start;
  const x0 = e.clientX, y0 = e.clientY;
  let moved = false;
  drag(ev => {
    if (!moved && Math.hypot(ev.clientX - x0, ev.clientY - y0) < 4) return;
    moved = true;
    const { clip: c, track } = findClip(id)!;
    const lane = document.elementFromPoint(ev.clientX, ev.clientY)?.closest<HTMLElement>('.lane[data-track]');
    const over = lane && state.tracks.find(t => t.id === lane.dataset.track);
    // everything that moves with the grabbed clip: the rest of the selection, and whatever is merged with any of it
    const picked = selectedIds().map(i => findClip(i)!);
    const mates = [...new Map([...picked, ...picked.flatMap(f => linkMates(f.clip)), ...linkMates(c)].map(f => [f.clip, f])).values()].filter(f => f.clip !== c);
    const group = new Set([c, ...mates.map(m => m.clip)]);
    const target = over && over.kind === track.kind && over.effect === track.effect && !mates.some(m => m.track === over) ? over : track;
    const moveTo = (dest: Track) => {
      if (dest === track) return;
      track.clips.splice(track.clips.indexOf(c), 1);
      dest.clips.push(c);
    };
    let s = Math.max(0, pointerTime(ev) - grab);
    s += snapDelta([s, s + c.dur], group);
    if (!mates.length) {
      moveTo(target);
      c.start = resolve(target, c, Math.max(0, s));
    } else {
      // A group keeps its internal offsets, so it only moves when every member fits.
      const d = Math.max(s - c.start, -Math.min(...[...group].map(g => g.start)));
      const fits = (tr: Track) => !overlaps(tr, c, c.start + d, group)
        && mates.every(m => !overlaps(m.track, m.clip, m.clip.start + d, group));
      const dest = fits(target) ? target : fits(track) ? track : null;
      if (dest) {
        moveTo(dest);
        for (const g of group) g.start += d;
      }
    }
    renderTimeline();
  }, () => { if (moved) { commit(); renderInspector(); } else onClick?.(); });
}

/**
 * A track's name is its handle. Dragged sideways it slides every clip on the track, keeping the gaps
 * between them; dragged up or down it moves the track above or below the others, which is the order
 * they are drawn in.
 */
let liftedTrack: string | null = null; // the track being moved up or down
function startTrackDrag(e: PointerEvent, tr: Track) {
  const x0 = e.clientX;
  const starts = new Map(tr.clips.map(c => [c, c.start]));
  const own_ = new Set(tr.clips);
  const first = Math.min(...starts.values());
  let mode: 'slide' | 'reorder' | null = null;
  drag(ev => {
    // Which of the two this drag is depends on where the pointer is, not on how it set off (a hand
    // never moves perfectly straight): once it leaves the track's own row the track is being moved
    // up or down; while it stays in the row, travelling sideways slides the clips.
    const rows = [...tlInner.querySelectorAll<HTMLElement>('.row.track')];
    const from = state.tracks.indexOf(tr);
    const own = rows[from]?.getBoundingClientRect();
    if (!own) return;
    const outside = ev.clientY < own.top || ev.clientY >= own.bottom;
    if (outside && mode !== 'reorder') {
      mode = 'reorder';
      liftedTrack = tr.id;
      for (const [c, s] of starts) c.start = s; // undo any sliding done on the way out of the row
    }
    if (mode === 'reorder') {
      if (outside) { // the track takes the place of whichever row the pointer is over
        let to = rows.findIndex(r => ev.clientY < r.getBoundingClientRect().bottom);
        if (to < 0) to = rows.length - 1;
        state.tracks.splice(from, 1);
        state.tracks.splice(to, 0, tr);
      }
    } else if (mode === 'slide' || Math.abs(ev.clientX - x0) >= 8) {
      mode = 'slide';
      if (!tr.clips.length) return;
      let d = Math.max(-first, (ev.clientX - x0) / pps); // nothing can start before 0
      d += snapDelta([...starts].flatMap(([c, s]) => [s + d, s + d + c.dur]), own_);
      d = Math.max(-first, d);
      for (const [c, s] of starts) c.start = s + d;
    } else return;
    renderTimeline();
  }, () => {
    liftedTrack = null;
    if (mode) { commit(); renderAll(); }
    else selectTrack(tr); // a plain click on the name selects the track
  });
}

// What browsers can play. The sliders offer a quarter to four times, for a clip and for its track,
// and the two multiply, so a clip can reach these limits but never pass them.
const MIN_SPEED = 1 / 16, MAX_SPEED = 16;

/** After a clip on `track` got longer, push the clips that follow it along just far enough to make room. */
function makeRoom(track: Track, clip: Clip) {
  let end = clip.start + clip.dur;
  for (const o of track.clips.filter(o => o !== clip && o.start >= clip.start - EPS).sort((a, b) => a.start - b.start)) {
    if (o.start >= end - EPS) break;
    o.start = end;
    end = o.start + o.dur;
  }
}

/** Set how fast a video or audio clip plays. Clips merged with it change by the same factor, so they stay in step. */
function setClipSpeed(c: Clip, speed: number) {
  if (!timed(c)) return;
  const factor = clamp(speed, MIN_SPEED, MAX_SPEED) / speedOf(c);
  for (const { clip: g, track } of [findClip(c.id)!, ...linkMates(c)]) {
    if (!timed(g)) continue;
    const s = clamp(speedOf(g) * factor, MIN_SPEED, MAX_SPEED);
    g.dur = Math.max(MIN_DUR, g.dur * speedOf(g) / s);
    g.speed = s;
    makeRoom(track, g);
  }
}

/**
 * Set a whole track's speed, about its first clip: clips and the gaps between them scale together.
 * The track remembers the speed so its slider can show it; clips added afterwards come in at normal speed.
 */
function setTrackSpeed(tr: Track, speed: number) {
  const factor = speed / (tr.speed || 1);
  tr.speed = speed;
  if (tr.clips.length && Math.abs(factor - 1) > 1e-9) {
    const origin = Math.min(...tr.clips.map(c => c.start));
    for (const c of tr.clips) {
      c.start = origin + (c.start - origin) / factor;
      c.dur /= factor;
      if (timed(c)) c.speed = clamp(speedOf(c) * factor, MIN_SPEED, MAX_SPEED);
      if (c.type === 'shapes' && c.effect === 'highlight') { c.fadeIn /= factor; c.fadeOut /= factor; }
    }
  }
  changed();
}

/** Drag a fade dot along a highlight clip to set how long the fade at that end lasts. */
function startFade(id: string, which: 'fadeIn' | 'fadeOut') {
  const c = findClip(id)!.clip;
  if (c.type !== 'shapes' || c.effect !== 'highlight') return;
  let dirty = false;
  drag(ev => {
    const t = which === 'fadeIn' ? pointerTime(ev) - c.start : c.start + c.dur - pointerTime(ev);
    const room = c.dur - (which === 'fadeIn' ? c.fadeOut : c.fadeIn); // the two fades can meet but not cross
    const v = clamp(t, 0, Math.max(0, room));
    c[which] = v < 4 / pps ? 0 : Math.round(v * 100) / 100; // letting go near the edge means no fade
    dirty = true;
    renderTimeline();
  }, () => { if (dirty) { commit(); renderInspector(); } });
}

function startTrim(id: string, side: 'l' | 'r') {
  const { clip: c, track } = findClip(id)!;
  const end0 = c.start + c.dur;
  const others = track.clips.filter(o => o !== c);
  const prevEnd = Math.max(0, ...others.filter(o => o.start + o.dur <= c.start + EPS).map(o => o.start + o.dur));
  const nextStart = Math.min(Infinity, ...others.filter(o => o.start >= end0 - EPS).map(o => o.start));
  const srcDur = timed(c) ? mediaOf(c).duration : Infinity;
  let dirty = false;
  drag(ev => {
    let t = pointerTime(ev);
    t += snapDelta([t], new Set([c]));
    if (side === 'l') {
      const lo = timed(c) ? Math.max(prevEnd, c.start - c.in / speedOf(c)) : prevEnd;
      t = clamp(t, lo, end0 - MIN_DUR);
      if (timed(c)) c.in = Math.max(0, c.in + (t - c.start) * speedOf(c));
      c.start = t;
      c.dur = end0 - t;
    } else {
      const hi = timed(c) ? Math.min(nextStart, c.start + (srcDur - c.in) / speedOf(c)) : nextStart;
      t = clamp(t, c.start + MIN_DUR, hi);
      c.dur = t - c.start;
    }
    dirty = true;
    renderTimeline();
  }, () => { if (dirty) { commit(); renderInspector(); } });
}

tlInner.addEventListener('click', e => {
  const add = (e.target as HTMLElement).closest<HTMLElement>('#btn-add-track');
  if (add) { addTrackMenu(add); return; }
  const btn = (e.target as HTMLElement).closest<HTMLElement>('button[data-act]');
  if (!btn) return;
  const i = state.tracks.findIndex(t => t.id === btn.dataset.track);
  const tr = state.tracks[i];
  if (!tr) return;
  if (btn.dataset.act === 'rec') { recording ? stopRecording() : startRecording(tr); return; }
  if (btn.dataset.act === 'mute') tr.muted = !tr.muted;
  if (btn.dataset.act === 'hide') tr.hidden = !tr.hidden;
  changed();
});

// Right-clicking a clip offers what can be done to it right now, and nothing else.
// Each entry shows its keyboard shortcut, which is how shortcuts get discovered.
type MenuItem = [label: string, key: string, run: () => void]; // key: '' when there is no shortcut
const menu = $('#menu');
function openMenu(x: number, y: number, items: MenuItem[]) {
  menu.innerHTML = '';
  for (const [label, key, run] of items) {
    const b = document.createElement('button');
    b.innerHTML = `<span>${esc(label)}</span><kbd>${esc(key)}</kbd>`;
    b.onclick = () => { closeMenu(); run(); };
    menu.append(b);
  }
  menu.hidden = false;
  menu.style.left = Math.min(x, innerWidth - menu.offsetWidth - 4) + 'px';
  menu.style.top = Math.min(y, innerHeight - menu.offsetHeight - 4) + 'px';
}
function closeMenu() { menu.hidden = true; }
window.addEventListener('pointerdown', e => { if (!menu.contains(e.target as Node)) closeMenu(); }, true);
window.addEventListener('blur', closeMenu);
tlScroll.addEventListener('scroll', closeMenu);

tlInner.addEventListener('contextmenu', e => {
  const hdr = (e.target as HTMLElement).closest<HTMLElement>('.hdr[data-track]');
  if (hdr) { // the track's name
    e.preventDefault();
    const tr = state.tracks.find(t => t.id === hdr.dataset.track);
    if (tr && !recHere(tr)) openMenu(e.clientX, e.clientY, [
      ['Delete track', '', () => deleteTrack(tr)],
    ]);
    return;
  }
  const el = (e.target as HTMLElement).closest<HTMLElement>('.clip');
  if (!el) { // empty space on a blur / highlight / solid track: offer a new clip right there
    const tr = laneTrack(e);
    if (tr?.audio && !recording) {
      e.preventDefault();
      const from = Math.max(0, pointerTime(e));
      openMenu(e.clientX, e.clientY, [['Record from here', 'R', () => { seek(from); startRecording(tr); }]]);
      return;
    }
    if (!tr?.effect) return;
    e.preventDefault();
    const fx = tr.effect, at = pointerTime(e);
    openMenu(e.clientX, e.clientY, [[`Add ${EFFECTS[fx].label.toLowerCase()} here`, 'double-click', () => addShapes(fx, tr, at)]]);
    return;
  }
  e.preventDefault();
  const id = el.dataset.clip!;
  if (!selectedIds().includes(id)) select(id); // right-clicking outside the selection acts on that clip alone
  const c = findClip(id)!.clip, n = selectedIds().length;
  const items: MenuItem[] = [];
  const selLinks = selectedIds().map(i => findClip(i)!.clip.link);
  const oneGroup = !!selLinks[0] && selLinks.every(l => l === selLinks[0]); // already merged with each other
  if (n > 1 && !oneGroup) items.push([`Merge ${n} clips`, 'G', mergeSelected]);
  if (selLinks.some(Boolean)) items.push(['Unmerge', 'U', demergeSelected]);
  else if (n === 1 && c.type === 'video' && !c.noAudio) items.push(['Detach audio', 'U', demergeSelected]);
  if (n === 1 && time > c.start + MIN_DUR && time < c.start + c.dur - MIN_DUR) items.push(['Split at playhead', 'S', splitAtPlayhead]);
  items.push([n > 1 ? `Copy ${n} clips` : 'Copy', 'Ctrl+C', copyClips]);
  if (copiedClips) items.push(['Paste at playhead', 'Ctrl+V', pasteClips]);
  items.push([n > 1 ? `Delete ${n} clips` : 'Delete', 'Del', deleteSelected]);
  openMenu(e.clientX, e.clientY, items);
});

function deleteTrack(tr: Track) {
  if (selectedTrackId === tr.id) selectedTrackId = null;
  state.tracks = state.tracks.filter(t => t !== tr);
  if (!findClip(selectedId)) selectedId = null;
  changed();
}

/** The track whose empty lane the pointer is over. */
function laneTrack(e: MouseEvent) {
  const target = e.target as HTMLElement;
  if (target.closest('.clip')) return undefined;
  const lane = target.closest<HTMLElement>('.lane[data-track]');
  return lane ? state.tracks.find(t => t.id === lane.dataset.track) : undefined;
}
tlInner.addEventListener('dblclick', e => {
  const tr = laneTrack(e);
  if (tr?.effect) addShapes(tr.effect, tr, pointerTime(e));
});

// The + under the track names asks what kind of track to add. An effect track starts with a clip
// at the playhead, so there is something to see and drag straight away.
function addTrackMenu(btn: HTMLElement) {
  const r = btn.getBoundingClientRect();
  const fx = (effect: EffectKind, key: string): MenuItem => [`${EFFECTS[effect].label} track`, key, () => addShapes(effect, addTrack('shapes', effect))];
  openMenu(r.left, r.bottom + 2, [
    ['Video track', '', () => { addTrack('media'); changed(); }],
    ['Audio track', '', () => { addTrack('media', true); changed(); }],
    fx('blur', 'B'), fx('highlight', 'H'), fx('solid', ''),
  ]);
}

function setZoom(v: number) {
  zoomInput.value = String(v);
  pps = 2 * Math.pow(200, v / 100); // 2 .. 400 px per second
  renderTimeline();
}
zoomInput.addEventListener('input', () => setZoom(+zoomInput.value));
tlScroll.addEventListener('wheel', e => {
  if (!e.ctrlKey) return;
  e.preventDefault();
  setZoom(clamp(+zoomInput.value - Math.sign(e.deltaY) * 4, 0, 100));
}, { passive: false });
window.addEventListener('resize', renderTimeline);

// ---------------------------------------------------------------- drag & drop (files from the OS, media from the bin)
$('#bin').addEventListener('dragstart', e => {
  const item = (e.target as HTMLElement).closest<HTMLElement>('.bin-item');
  if (item) e.dataTransfer!.setData('text/plain', 'media:' + item.dataset.media);
});
$('#bin').addEventListener('click', e => {
  const m = media.get((e.target as HTMLElement).dataset.add ?? '');
  if (m) addClip(m);
});
document.addEventListener('dragover', e => e.preventDefault());
document.addEventListener('drop', e => {
  e.preventDefault();
  const dt = e.dataTransfer;
  if (!dt) return;
  if (dt.files.length) {
    const project = [...dt.files].find(f => f.name.toLowerCase().endsWith(PROJECT_EXT));
    if (project) openProjectFile(project); else importFiles([...dt.files]);
    return;
  }
  const m = media.get(dt.getData('text/plain').replace(/^media:/, ''));
  const lane = (e.target as HTMLElement).closest?.<HTMLElement>('.lane[data-track]');
  if (!m || !lane) return;
  const t = Math.max(0, pointerTime(e));
  addClip(m, state.tracks.find(tr => tr.id === lane.dataset.track), t + snapDelta([t], new Set()));
});

// ---------------------------------------------------------------- export
// Export renders the timeline frame by frame (see exportEngine.ts). Where the browser or one of the
// files can't do that, it falls back to recording the timeline as it plays.
const exportNote = $('#export-note');
async function exportVideo() {
  const end = projectEnd();
  if (end <= 0) { toast('Nothing on the timeline to export'); return; }
  if (exporting || !exportModal.hidden) return;
  if (recording) stopRecording();
  pause();
  select(null);

  let plan: ExportPlan;
  try {
    plan = await planExport({ tracks: state.tracks, media, width: W, height: H, end });
  } catch (err) {
    if (!(err instanceof CannotRender)) console.error(err);
    recordExport(end);
    return;
  }
  let file: FileSystemFileHandle | null = null;
  const picker = (window as any).showSaveFilePicker;
  if (picker) { // written straight to disk as it is made, so a long video never has to fit in memory
    try {
      file = await picker({ suggestedName: fileName.replace(/\.[^.]*$/, '') + '.mp4', types: [{ description: 'MP4 video', accept: { 'video/mp4': ['.mp4'] } }] });
    } catch (err) {
      if ((err as Error).name === 'AbortError') { plan.dispose(); return; } // the file dialog was cancelled
    }
  }
  const abort = new AbortController();
  exporting = { end, cancel: () => abort.abort() };
  exportNote.textContent = `Rendering every frame at ${W}\u00d7${H}, ${plan.fps} frames a second. You can use other tabs meanwhile.`;
  exportProgress.value = 0;
  exportModal.hidden = false;
  try {
    const blob = await plan.run(file, done => { exportProgress.value = done; }, abort.signal);
    if (blob) download(blob, 'export.mp4');
    toast(file ? `Exported ${file.name}` : 'Exported', false);
  } catch (err) {
    if (file) (file as any).remove?.().catch(() => {}); // don't leave half a video behind
    if ((err as Error).name !== 'AbortError') { console.error(err); toast("Couldn't export: " + (err as Error).message); }
  } finally {
    plan.dispose();
    exporting = null;
    exportModal.hidden = true;
  }
}

function download(blob: Blob, name: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

/** The fallback: play the timeline and record the canvas and the speakers as it goes. */
async function recordExport(end: number) {
  if (!window.MediaRecorder) { toast("This browser can't export video"); return; }
  const mime = ['video/mp4;codecs="avc1.640033,mp4a.40.2"', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm']
    .find(t => MediaRecorder.isTypeSupported(t));
  if (!mime) { toast("This browser can't export video"); return; }

  ensureAudio();
  await actx.resume();
  exportNote.textContent = 'This browser can only record the timeline as it plays, so this takes as long as the video. Keep this tab visible.';
  exportProgress.value = 0;
  exportModal.hidden = false;
  startTicker();

  // Park on the first frame and wait for the clips there to be decoded before rolling.
  seek(0);
  const t0 = performance.now();
  await new Promise<void>(res => {
    const check = () => {
      const ready = allClips().every(({ clip: c }) => {
        const o = clipEls.get(c.id);
        return !o || !isActive(c) || (o.el.readyState >= 2 && !o.el.seeking);
      });
      if (ready && performance.now() - t0 > 300 || performance.now() - t0 > 5000) res(); else setTimeout(check, 50);
    };
    check();
  });
  if (exportModal.hidden) return; // cancelled while waiting

  const stream = canvas.captureStream(FPS);
  for (const tr of streamDest.stream.getAudioTracks()) stream.addTrack(tr);
  const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: Math.max(12e6, W * H * FPS * 0.4), audioBitsPerSecond: 256e3 });
  const chunks: Blob[] = [];
  let cancelled = false;
  exporting = { end, live: true, cancel: () => { cancelled = true; finishExport(); } };
  rec.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
  rec.onstop = () => {
    stream.getVideoTracks().forEach(t => t.stop());
    if (!cancelled) download(new Blob(chunks, { type: mime.split(';')[0] }), 'export.' + (mime.startsWith('video/mp4') ? 'mp4' : 'webm'));
  };
  exporting.rec = rec;
  rec.start(1000);
  play();
}

/** End a recorded export: the timeline has played out, or it was cancelled. */
function finishExport() {
  exportModal.hidden = true;
  stopTicker();
  const ex = exporting;
  if (!ex) return;
  exporting = null;
  pause();
  ex.rec?.stop();
}

// ---------------------------------------------------------------- microphone recording
// Recording plays the timeline from the playhead, so you can talk over what you see and hear,
// and drops the take onto an audio track where it started.
let micPending = false;
/** Loudest sample in each 1/PEAK_RATE second of a decoded sound: what a clip's waveform is drawn from. */
function peaksOf(buf: AudioBuffer) {
  const step = buf.sampleRate / PEAK_RATE;
  const data = Array.from({ length: buf.numberOfChannels }, (_, c) => buf.getChannelData(c));
  const peaks: number[] = [];
  for (let i = 0; i * step < buf.length; i++) {
    let p = 0;
    for (const ch of data) for (let j = Math.floor(i * step), end = Math.min(buf.length, (i + 1) * step); j < end; j++) p = Math.max(p, Math.abs(ch[j]));
    peaks.push(Math.round(p * 100) / 100);
  }
  return peaks;
}
/** SVG path of a waveform, one unit wide per peak, mirrored about y = 0 and reaching at most +-1. */
function wavePath(peaks: number[]) {
  if (!peaks.length) return '';
  const h = peaks.map(p => Math.max(0.02, Math.min(1, p) ** 0.6).toFixed(2)); // quiet speech should still be visible
  let d = `M0 -${h[0]}`;
  for (let i = 0; i < h.length; i++) d += `H${i + 1}V-${h[Math.min(i + 1, h.length - 1)]}`;
  for (let i = h.length - 1; i >= 0; i--) d += `V${h[i]}H${i}`;
  return d + 'Z';
}
/** The waveform of the part of a media file a clip plays, stretched to fill the clip. */
function waveSvg(peaks: number[], from: number, dur: number) {
  return `<svg class="wave" viewBox="${from * PEAK_RATE} -1 ${Math.max(dur * PEAK_RATE, 0.01)} 2" preserveAspectRatio="none"><path d="${wavePath(peaks)}"/></svg>`;
}
const peaksAsked = new Set<string>();
/**
 * Every audio clip shows a waveform. Sound files get theirs at import; anything else an audio clip can
 * play (the sound detached from a video, a file too big to decode whole) gets it here, the first time
 * such a clip is drawn, and it is kept with the stored media so it is worked out only once.
 */
function wantPeaks(m: Media | undefined) {
  if (!m || m.peaks || peaksAsked.has(m.id)) return;
  peaksAsked.add(m.id);
  (async () => {
    const peaks = await peaksOfFile(await (await fetch(m.url)).blob(), PEAK_RATE);
    if (!peaks.length || media.get(m.id) !== m) return;
    m.peaks = peaks;
    mediaStore('readwrite', st => {
      const got = st.get(m.id);
      got.onsuccess = () => { if (got.result) st.put({ ...got.result, peaks }); };
      return got;
    }).catch(() => {});
    // add the waveform to the clips already on screen, without redrawing the timeline under a drag
    for (const { clip: c } of allClips()) {
      if (c.type !== 'audio' || c.mediaId !== m.id) continue;
      const el = document.querySelector(`.clip[data-clip="${c.id}"]`);
      if (el && !el.querySelector('.wave')) el.insertAdjacentHTML('afterbegin', waveSvg(peaks, c.in, c.dur * speedOf(c)));
    }
  })().catch(err => console.warn('no waveform for', m.name, err));
}

/** While recording: grow the take's clip to the playhead and add what the microphone just heard to its waveform. */
function updateTake() {
  const take = recording, el = $('#rec-clip');
  if (!take || !el) return;
  const len = Math.max(0, time - take.start);
  take.analyser.getFloatTimeDomainData(take.scratch);
  let p = 0;
  for (const v of take.scratch) p = Math.max(p, Math.abs(v));
  const bin = Math.floor(len * PEAK_RATE);
  for (let i = take.peaks.length; i <= bin; i++) take.peaks[i] = 0; // frames can be late; leave no holes
  take.peaks[bin] = Math.max(take.peaks[bin], Math.round(p * 100) / 100);
  el.style.left = take.start * pps + 'px';
  el.style.width = len * pps + 'px';
  if (performance.now() - take.drawn < 80) return; // redrawing the whole wave every frame would be wasteful
  take.drawn = performance.now();
  const svg = el.querySelector('svg')!;
  svg.setAttribute('viewBox', `0 -1 ${Math.max(len * PEAK_RATE, 0.01)} 2`);
  svg.querySelector('path')!.setAttribute('d', wavePath(take.peaks));
}

async function startRecording(onto?: Track) {
  if (recording || micPending || exporting) return;
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) { toast("This browser can't record audio"); return; }
  micPending = true;
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch {
    toast('No microphone available. Allow microphone access for this page and try again.');
    return;
  } finally { micPending = false; }
  ensureAudio();
  if (!onto || !state.tracks.includes(onto)) { // no track named (the R key): the first audio track, or a new one
    onto = state.tracks.find(t => t.audio);
    if (!onto) { onto = addTrack('media', true); changed(); }
  }
  // listen in on the microphone (without playing it back) so the take's waveform can be drawn as it grows
  const mic = actx.createMediaStreamSource(stream);
  const analyser = actx.createAnalyser();
  analyser.fftSize = 2048;
  mic.connect(analyser);
  const rec = new MediaRecorder(stream);
  const chunks: Blob[] = [];
  const take: Take = { rec, start: time, trackId: onto.id, analyser, scratch: new Float32Array(analyser.fftSize), peaks: [], drawn: 0 };
  rec.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
  rec.onstart = () => { take.start = time; }; // the microphone opens a moment after it is asked to
  rec.onstop = async () => {
    stream.getTracks().forEach(t => t.stop());
    mic.disconnect();
    try { await saveTake(); } finally {
      // the playhead ran on while the recorder was shutting down; bring it back to the end of the timeline
      if (!playing && time > projectEnd()) seek(projectEnd());
    }
  };
  const saveTake = async () => {
    const n = [...media.values()].filter(m => m.name.startsWith('Recording ')).length + 1;
    const blob = new Blob(chunks, { type: rec.mimeType });
    let file: File, peaks = take.peaks;
    try {
      // What MediaRecorder writes has no length or seek index, which makes trimming and scrubbing
      // unreliable, so the take is kept as a plain WAV instead.
      const sound = await actx.decodeAudioData(await blob.arrayBuffer());
      file = new File([encodeWav(sound)], `Recording ${n}.wav`, { type: 'audio/wav' });
      peaks = peaksOf(sound);
    } catch {
      file = new File([blob], `Recording ${n}.webm`, { type: blob.type || 'audio/webm' });
    }
    const [m] = await importFiles([file], peaks);
    if (!m) return;
    if (m.duration < MIN_DUR) { toast('That recording was too short to keep'); return; }
    const probe: Clip = { id: '', type: 'audio', mediaId: m.id, start: take.start, dur: m.duration, in: 0, volume: 1 };
    // the track it was recorded on if the take fits there, otherwise any audio track with room
    const fits = (tr: Track) => !!tr.audio && !overlaps(tr, probe, probe.start);
    const track = state.tracks.filter(tr => tr.id === take.trackId).find(fits) || state.tracks.find(fits) || addTrack('media', true);
    addClip(m, track, take.start);
  };
  rec.start();
  recording = take;
  renderTimeline(); // the track's microphone button becomes a stop button
  play();
}
function stopRecording() {
  const take = recording;
  if (!take) return;
  recording = null;
  pause();
  renderTimeline();
  take.rec.stop();
}

/** 16-bit PCM WAV of a decoded take. */
function encodeWav(buf: AudioBuffer) {
  const ch = Math.min(2, buf.numberOfChannels), n = buf.length;
  const view = new DataView(new ArrayBuffer(44 + n * ch * 2));
  const text = (at: number, s: string) => { for (let i = 0; i < s.length; i++) view.setUint8(at + i, s.charCodeAt(i)); };
  text(0, 'RIFF'); view.setUint32(4, 36 + n * ch * 2, true); text(8, 'WAVEfmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, ch, true);
  view.setUint32(24, buf.sampleRate, true); view.setUint32(28, buf.sampleRate * ch * 2, true);
  view.setUint16(32, ch * 2, true); view.setUint16(34, 16, true);
  text(36, 'data'); view.setUint32(40, n * ch * 2, true);
  const data = Array.from({ length: ch }, (_, c) => buf.getChannelData(c));
  for (let i = 0, at = 44; i < n; i++) for (let c = 0; c < ch; c++, at += 2) {
    const v = clamp(data[c][i], -1, 1);
    view.setInt16(at, v < 0 ? v * 0x8000 : v * 0x7fff, true);
  }
  return view.buffer;
}

// ---------------------------------------------------------------- buttons, keyboard
let toastTimer: number | undefined;
function toast(msg: string, problem = true) {
  const el = $('#toast');
  el.classList.toggle('info', !problem);
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => { el.hidden = true; }, 4000);
}

const fileInput = $<HTMLInputElement>('#file-input');
$('#btn-new').onclick = newProject;
const openInput = $<HTMLInputElement>('#open-input');
$('#btn-open').onclick = () => openInput.click();
openInput.onchange = () => { const f = openInput.files?.[0]; openInput.value = ''; if (f) openProjectFile(f); };
$('#btn-save').onclick = saveProjectFile;
$('#btn-import').onclick = () => fileInput.click();
fileInput.onchange = () => { importFiles([...(fileInput.files ?? [])]); fileInput.value = ''; };
$<HTMLSelectElement>('#sel-size').onchange = e => {
  const [w, h] = (e.target as HTMLSelectElement).value.split('x').map(Number);
  sizeLocked = true;
  setProjectSize(w, h);
};
$('#btn-undo').onclick = () => restore(hIndex - 1);
$('#btn-redo').onclick = () => restore(hIndex + 1);
$('#btn-export').onclick = exportVideo;
$('#btn-cancel-export').onclick = () => { if (exporting) exporting.cancel(); else exportModal.hidden = true; };
$('#btn-play').onclick = () => (playing ? pause() : play());
$('#btn-split').onclick = splitAtPlayhead;
$('#btn-delete').onclick = deleteSelection;

/** The nearest clip start or end after (dir 1) or before (dir -1) the playhead; the playhead's own time if there is none. */
function clipEdge(dir: 1 | -1) {
  const edges = allClips().flatMap(({ clip: c }) => [c.start, c.start + c.dur]).filter(t => (t - time) * dir > 1e-3);
  return edges.length ? (dir > 0 ? Math.min(...edges) : Math.max(...edges)) : time;
}

document.addEventListener('keydown', e => {
  if (exporting || !exportModal.hidden) return;
  if ((e.target as HTMLElement).matches('input[type=number], input[type=text], select')) return;
  const k = e.key.toLowerCase();
  if (k === 'escape') closeMenu();
  if (e.ctrlKey || e.metaKey) {
    if (k === 'c' && copySelection()) e.preventDefault();
    if (k === 'v' && pasteSelection()) e.preventDefault();
    if (k === 's') { e.preventDefault(); saveProjectFile(); }
    if (k === 'o') { e.preventDefault(); openInput.click(); }
    if (k === 'z') { e.preventDefault(); restore(hIndex + (e.shiftKey ? 1 : -1)); }
    if (k === 'y') { e.preventDefault(); restore(hIndex + 1); }
    return;
  }
  if (k === ' ') { e.preventDefault(); playing ? pause() : play(); }
  else if (k === 'r') recording ? stopRecording() : startRecording();
  else if (k === 's') splitAtPlayhead();
  else if (k === 'b') addShapes('blur');
  else if (k === 'h') addShapes('highlight');
  else if (k === 'g') mergeSelected();
  else if (k === 'u') demergeSelected();
  else if (k === 'delete' || k === 'backspace') deleteSelection();
  else if (k === 'arrowleft') { e.preventDefault(); seek(e.shiftKey ? clipEdge(-1) : time - 1 / FPS); }
  else if (k === 'arrowright') { e.preventDefault(); seek(e.shiftKey ? clipEdge(1) : time + 1 / FPS); }
  else if (k === 'home') seek(0);
  else if (k === 'end') seek(projectEnd());
});

$('#version').textContent = 'v' + version;
setPlayIcon();

// ---------------------------------------------------------------- boot
(async function boot() {
  await loadSavedMedia();
  let saved: any = null;
  try { saved = JSON.parse(localStorage.getItem(SAVE_KEY) ?? 'null'); } catch {}
  if (saved && Array.isArray(saved.tracks)) {
    state.tracks = migrateTracks(saved.tracks);
    // drop anything whose source file didn't make it into storage, or that is malformed
    for (const tr of state.tracks) {
      tr.clips = tr.clips.filter(c => c.dur > 0 && c.start >= 0
        && (c.type === 'shapes' ? Array.isArray(c.shapes) && c.shapes.length > 0 && c.effect in EFFECTS : media.has(c.mediaId)));
    }
    W = saved.W || W; H = saved.H || H;
    sizeLocked = !!saved.sizeLocked;
    if (typeof saved.fileName === 'string') fileName = saved.fileName;
    time = saved.time || 0;
  } else {
    addTrack('media');
  }
  zoomInput.value = saved?.zoom ?? 60;
  setProjectSize(W, H);
  normalizeLinks();
  syncElements();
  commit();
  setZoom(+zoomInput.value);
  renderAll();
  renderBin();
  requestAnimationFrame(tick);
})();
