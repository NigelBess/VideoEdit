// The edit model. Everything here is plain JSON: it is what undo snapshots and what gets saved.

interface ClipBase {
  id: string;
  start: number;
  dur: number;
  /** Clips sharing a link id are merged: they move, split and delete together. */
  link?: string;
}

interface MediaClipBase extends ClipBase {
  mediaId: string;
  /** Offset into the source file. */
  in: number;
  volume: number;
  /** A video clip whose audio was detached into its own clip. */
  noAudio?: boolean;
}
export interface AVClip extends MediaClipBase {
  type: 'video' | 'audio';
  /** Playback speed: 2 plays the source twice as fast, in half the time. Absent means 1. */
  speed?: number;
}
export interface ImageClip extends MediaClipBase { type: 'image' }
export type MediaClip = AVClip | ImageClip;

export type ShapeKind = 'rect' | 'ellipse';
/** A rectangle, or the ellipse inscribed in it. Coordinates are normalized 0..1 of the canvas. */
export interface Shape {
  id: string;
  kind: ShapeKind;
  x: number;
  y: number;
  w: number;
  h: number;
}

/** A shapes clip applies one effect through any number of shapes. */
export interface ShapesClipBase extends ClipBase {
  type: 'shapes';
  shapes: Shape[];
}
/** Blurs what is inside the shapes. */
export interface BlurClip extends ShapesClipBase { effect: 'blur'; strength: number }
/** Darkens everything outside the shapes; the shapes union into untouched islands. */
export interface HighlightClip extends ShapesClipBase {
  effect: 'highlight';
  dim: number;
  feather: number;
  /** Seconds the darkening takes to come in at the start of the clip, and to go at the end. */
  fadeIn: number;
  fadeOut: number;
}
/** Fills the shapes with a colour. */
export interface SolidClip extends ShapesClipBase { effect: 'solid'; color: string; opacity: number }
export type ShapesClip = BlurClip | HighlightClip | SolidClip;
export type EffectKind = ShapesClip['effect'];

export type Clip = MediaClip | ShapesClip;

/** Index 0 in the track list is the top layer. */
export interface Track {
  id: string;
  kind: 'media' | 'shapes';
  /** Shapes tracks only: the one effect every clip on the track applies. */
  effect?: EffectKind;
  /** Media tracks only: an audio track, which is where microphone recordings go. */
  audio?: boolean;
  /** Speed last set for the whole track (1 if absent). It has already been applied to the clips. */
  speed?: number;
  /** Media tracks only: how loud the whole track is, multiplying each clip's own volume (1 if absent; above 1 is louder than the file). */
  volume?: number;
  name: string;
  muted: boolean;
  hidden: boolean;
  clips: Clip[];
}

/** An imported source file. */
export interface Media {
  id: string;
  name: string;
  type: 'video' | 'audio' | 'image';
  url: string;
  duration: number;
  width: number;
  height: number;
  img?: HTMLImageElement;
  /** Audio only: loudest sample (0..1) in each 1/50 s, for drawing the waveform. */
  peaks?: number[];
}
