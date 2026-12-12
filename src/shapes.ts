import type { BlurClip, EffectKind, HighlightClip, Shape, ShapeKind, ShapesClip, ShapesClipBase, SolidClip } from './types';

/** The canvas an effect draws onto. W/H are its pixel size. */
export interface Surface {
  ctx: CanvasRenderingContext2D;
  canvas: HTMLCanvasElement;
  W: number;
  H: number;
}

/** The fields an effect adds on top of the common shapes clip. */
type Params<C extends ShapesClip> = Omit<C, keyof ShapesClipBase>;

/** One inspector control for an effect parameter. */
export interface Control<C extends ShapesClip = ShapesClip> {
  field: Exclude<keyof Params<C>, 'effect'> & string;
  label: string;
  type: 'range' | 'color';
  min?: number;
  max?: number;
  step?: number;
}

/** What every kind of shapes clip (blur, highlight, solid) has to provide. */
export interface ShapeEffect<C extends ShapesClip = ShapesClip> {
  readonly kind: C['effect'];
  readonly label: string;
  /** Shape a new clip of this kind starts with. */
  readonly firstShape: ShapeKind;
  readonly controls: readonly Control<C>[];
  defaults(): Params<C>;
  /** Apply the effect to whatever is already on the surface. */
  /**
   * `at` is how far into the clip the frame being drawn is, in seconds; null while the clip is being
   * edited, when it should show at full strength whatever the time.
   */
  draw(surface: Surface, clip: C, at: number | null): void;
}

// ---------------------------------------------------------------- geometry
const scratch = document.createElement('canvas');
const sctx = scratch.getContext('2d')!;
const hasFilter = typeof sctx.filter === 'string'; // Safari has no canvas filters

/** Trace every shape (in canvas pixels, optionally grown outward) as one path; filling it gives their union. */
function tracePath(ctx: CanvasRenderingContext2D, shapes: Shape[], W: number, H: number, grow = 0) {
  ctx.beginPath();
  for (const s of shapes) {
    const x = Math.round(s.x * W) - grow, y = Math.round(s.y * H) - grow;
    const w = Math.round(s.w * W) + 2 * grow, h = Math.round(s.h * H) + 2 * grow;
    if (s.kind === 'rect') {
      ctx.rect(x, y, w, h);
    } else {
      ctx.moveTo(x + w, y + h / 2);
      ctx.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
      ctx.closePath();
    }
  }
}

// ---------------------------------------------------------------- blur
const blur: ShapeEffect<BlurClip> = {
  kind: 'blur',
  label: 'Blur',
  firstShape: 'rect',
  controls: [{ field: 'strength', label: 'Blur strength', type: 'range', min: 2, max: 100 }],
  defaults: () => ({ effect: 'blur', strength: 30 }),
  draw({ ctx, canvas, W, H }, c) {
    const r = c.strength * H / 1080;
    const pad = Math.ceil(r * 3);
    // bounding box of all the shapes, clamped to the canvas
    const x = Math.max(0, Math.min(...c.shapes.map(s => Math.round(s.x * W))));
    const y = Math.max(0, Math.min(...c.shapes.map(s => Math.round(s.y * H))));
    const w = Math.min(W, Math.max(...c.shapes.map(s => Math.round(s.x * W) + Math.round(s.w * W)))) - x;
    const h = Math.min(H, Math.max(...c.shapes.map(s => Math.round(s.y * H) + Math.round(s.h * H)))) - y;
    // Snapshot the region plus a margin, so the blur has real pixels to sample at the shapes' edges.
    const sx = Math.max(0, x - pad), sy = Math.max(0, y - pad);
    const sw = Math.min(W, x + w + pad) - sx, sh = Math.min(H, y + h + pad) - sy;
    if (w <= 0 || h <= 0 || sw <= 0 || sh <= 0) return;
    ctx.save();
    tracePath(ctx, c.shapes, W, H);
    ctx.clip();
    if (hasFilter) {
      scratch.width = sw; scratch.height = sh;
      sctx.drawImage(canvas, sx, sy, sw, sh, 0, 0, sw, sh);
      ctx.filter = `blur(${r}px)`;
      // First an enlarged copy as an opaque base (otherwise the blur fades to transparent where the
      // region touches the canvas border and the original shows through), then the real thing.
      ctx.drawImage(scratch, sx - pad, sy - pad, sw + 2 * pad, sh + 2 * pad);
      ctx.drawImage(scratch, sx, sy);
    } else {
      // No canvas filters (Safari): shrink and re-enlarge instead.
      const k = Math.max(2, r);
      scratch.width = Math.max(1, Math.round(w / k)); scratch.height = Math.max(1, Math.round(h / k));
      sctx.drawImage(canvas, x, y, w, h, 0, 0, scratch.width, scratch.height);
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(scratch, x, y, w, h);
    }
    ctx.restore();
  },
};

// ---------------------------------------------------------------- highlight
/** How much of a clip's effect shows (0..1) `at` seconds in: it eases in over fadeIn and out over fadeOut. */
export function fadeLevel(c: { dur: number; fadeIn: number; fadeOut: number }, at: number) {
  const k = Math.max(0, Math.min(1, c.fadeIn > 0 ? at / c.fadeIn : 1, c.fadeOut > 0 ? (c.dur - at) / c.fadeOut : 1));
  return k * k * (3 - 2 * k); // smoothstep: no visible jolt where the fade starts or ends
}

const mask = document.createElement('canvas');
const mctx = mask.getContext('2d')!;
const FAR = 20000; // further than any canvas is wide

const highlight: ShapeEffect<HighlightClip> = {
  kind: 'highlight',
  label: 'Highlight',
  firstShape: 'ellipse',
  controls: [
    { field: 'dim', label: 'Darken surroundings', type: 'range', min: 0.05, max: 0.9, step: 0.01 },
    { field: 'feather', label: 'Feather', type: 'range', min: 0, max: 300 },
    { field: 'fadeIn', label: 'Fade in (s)', type: 'range', min: 0, max: 3, step: 0.05 },
    { field: 'fadeOut', label: 'Fade out (s)', type: 'range', min: 0, max: 3, step: 0.05 },
  ],
  defaults: () => ({ effect: 'highlight', dim: 0.45, feather: 120, fadeIn: 0.3, fadeOut: 0.3 }),
  draw({ ctx, W, H }, c, at) {
    const dim = c.dim * (at === null ? 1 : fadeLevel(c, at));
    if (dim <= 0) return;
    // The mask is a sheet of translucent black with the shapes punched out of it. Each shape is
    // grown by the feather width before it is blurred, so the fade lies outside the shape and what
    // the shape covers stays untouched. Punching the shapes out one path at a time is what unions them.
    const grow = c.feather * H / 1080;
    const sigma = grow / 2.5;
    // A soft mask has no fine detail, so build it small and let the upscale smooth it: far cheaper per frame.
    const k = sigma >= 16 ? 0.25 : sigma >= 8 ? 0.5 : 1;
    const mw = Math.ceil(W * k), mh = Math.ceil(H * k);
    if (mask.width !== mw || mask.height !== mh) { mask.width = mw; mask.height = mh; }
    mctx.setTransform(1, 0, 0, 1, 0, 0);
    mctx.globalCompositeOperation = 'source-over';
    mctx.clearRect(0, 0, mw, mh);
    mctx.fillStyle = `rgba(0,0,0,${dim})`;
    mctx.fillRect(0, 0, mw, mh);
    mctx.globalCompositeOperation = 'destination-out';
    mctx.fillStyle = '#000';
    const px = sigma * k; // blur radius in mask pixels
    if (px < 0.25) {
      mctx.setTransform(k, 0, 0, k, 0, 0);
      tracePath(mctx, c.shapes, W, H);
      mctx.fill();
    } else if (hasFilter) {
      mctx.filter = `blur(${px}px)`;
      mctx.setTransform(k, 0, 0, k, 0, 0);
      tracePath(mctx, c.shapes, W, H, grow);
      mctx.fill();
      mctx.filter = 'none';
    } else {
      // No canvas filters (Safari): draw the shapes far off-canvas and let only their blurred shadow land.
      mctx.shadowColor = '#000';
      mctx.shadowBlur = px * 2;
      mctx.shadowOffsetX = FAR;
      mctx.setTransform(k, 0, 0, k, -FAR, 0);
      tracePath(mctx, c.shapes, W, H, grow);
      mctx.fill();
      mctx.shadowColor = 'transparent';
      mctx.shadowBlur = 0;
      mctx.shadowOffsetX = 0;
    }
    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(mask, 0, 0, W, H);
    ctx.restore();
  },
};

// ---------------------------------------------------------------- solid colour
const solid: ShapeEffect<SolidClip> = {
  kind: 'solid',
  label: 'Solid',
  firstShape: 'rect',
  controls: [
    { field: 'color', label: 'Colour', type: 'color' },
    { field: 'opacity', label: 'Opacity', type: 'range', min: 0.05, max: 1, step: 0.01 },
  ],
  defaults: () => ({ effect: 'solid', color: '#000000', opacity: 1 }),
  draw({ ctx, W, H }, c) {
    ctx.save();
    ctx.globalAlpha = c.opacity;
    ctx.fillStyle = c.color;
    tracePath(ctx, c.shapes, W, H);
    ctx.fill();
    ctx.restore();
  },
};

// ---------------------------------------------------------------- registry
export const EFFECTS: { readonly [K in EffectKind]: ShapeEffect<Extract<ShapesClip, { effect: K }>> } = { blur, highlight, solid };

export const effectOf = (c: ShapesClip) => EFFECTS[c.effect] as unknown as ShapeEffect;

export const SHAPE_NAMES: Record<ShapeKind, string> = { rect: 'Rectangle', ellipse: 'Circle' };

/** A default-sized shape in the middle of a W x H canvas (circles come out round, not stretched). */
export function newShape(id: string, kind: ShapeKind, W: number, H: number, nudge = 0): Shape {
  const h = 0.3, w = kind === 'ellipse' ? Math.min(0.9, h * H / W) : 0.3;
  const off = (nudge % 5) * 0.04;
  return { id, kind, x: (1 - w) / 2 + off, y: (1 - h) / 2 + off, w, h };
}

export function newShapesClip(id: string, effect: EffectKind, start: number, first: Shape): ShapesClip {
  return { id, type: 'shapes', start, dur: 3, shapes: [first], ...EFFECTS[effect].defaults() } as ShapesClip;
}
