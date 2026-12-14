import { effectOf, type Surface } from './shapes';
import type { MediaClip, Track } from './types';

/** A video frame or image ready to be painted into a box on the canvas. */
export interface Picture {
  w: number;
  h: number;
  paint(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number): void;
}

/**
 * Draw the frame at time `t` onto the surface. The preview and the export both draw through here,
 * so what is exported is what was seen. `picture` supplies the frame a video or image clip shows
 * at that moment (null if it has none yet); `editingId` is a shapes clip to show at full strength
 * wherever the playhead is.
 */
export function compose(surface: Surface, tracks: Track[], t: number, picture: (c: MediaClip) => Picture | null, editingId: string | null) {
  const { ctx, W, H } = surface;
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, W, H);
  // Bottom track first, so upper tracks cover lower ones. An effect track works on whatever the
  // tracks beneath it have drawn, so a blur placed under a video track leaves that video sharp.
  for (let i = tracks.length - 1; i >= 0; i--) {
    const tr = tracks[i];
    if (tr.hidden) continue;
    for (const c of tr.clips) {
      const active = t >= c.start && t < c.start + c.dur;
      if (c.type === 'shapes') {
        if (!c.shapes.length) continue;
        // The clip being edited is drawn whenever its shape boxes are on screen, and at full strength,
        // so what is dragged is what is seen: also at the very start of a fade, or with the playhead elsewhere.
        const editing = c.id === editingId;
        if (editing || active) effectOf(c).draw(surface, c, editing ? null : t - c.start);
        continue;
      }
      if (!active || c.type === 'audio') continue;
      const p = picture(c);
      if (!p || !p.w || !p.h) continue;
      const s = Math.min(W / p.w, H / p.h);
      p.paint(ctx, (W - p.w * s) / 2, (H - p.h * s) / 2, p.w * s, p.h * s);
    }
  }
}
