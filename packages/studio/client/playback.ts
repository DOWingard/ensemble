// Playback bus between the Viewer (owns the Remotion Player) and everything that follows or moves
// the playhead (timeline, sidebar highlight). Kept outside the store: the frame changes up to 60×/s.

export type PlayerApi = {
  seek(frame: number): void;
  play(): void;
  pause(): void;
  toggle(): void;
  isPlaying(): boolean;
};

let api: PlayerApi | null = null;
let frame = 0;
const subs = new Set<(frame: number) => void>();

export const playback = {
  /** Called by the Viewer when its Player mounts; returns an unregister function. */
  register(p: PlayerApi) {
    api = p;
    return () => {
      if (api === p) api = null;
    };
  },
  /** Global frame of the project composition. */
  seek(f: number) {
    api?.seek(Math.max(0, Math.round(f)));
  },
  play: () => api?.play(),
  pause: () => api?.pause(),
  toggle: () => api?.toggle(),
  isPlaying: () => api?.isPlaying() ?? false,
  /** Current global frame (last value published by the Viewer). */
  get frame() {
    return frame;
  },
  /** Viewer → subscribers. */
  publish(f: number) {
    if (f === frame) return;
    frame = f;
    subs.forEach((fn) => fn(f));
  },
  subscribe(fn: (frame: number) => void) {
    subs.add(fn);
    return () => {
      subs.delete(fn);
    };
  },
};
