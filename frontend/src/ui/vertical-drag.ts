export function volumeBounds(
  track: { top: number; height: number },
  root: { top: number },
  web: boolean,
) {
  // Native boundingClientRect includes the embedding host/status-bar offset.
  // Web Lynx already measures relative to the plugin view.
  return { top: web ? track.top : track.top - root.top, height: track.height };
}
export function volumeFromY(y: number, top: number, height: number) {
  if (![y, top, height].every(Number.isFinite) || height <= 0) return null;
  return Math.round(Math.max(0, Math.min(1, 1 - (y - top) / height)) * 100);
}

export function verticalPointerY(event: any, web: boolean) {
  // Web clientY includes the host toolbar above an embedded plugin.
  return Number(
    web
      ? (event.y ??
          event.detail?.y ??
          event.touches?.[0]?.y ??
          event.changedTouches?.[0]?.y ??
          event.clientY ??
          event.touches?.[0]?.clientY ??
          event.changedTouches?.[0]?.clientY)
      : (event.detail?.y ?? event.touches?.[0]?.clientY),
  );
}

export async function measureVerticalTrack(id: string, web: boolean) {
  const measure = (selector: string) =>
    new Promise<{ top: number; height: number }>((resolve, reject) =>
      lynx
        .createSelectorQuery()
        .select(selector)
        .invoke({
          method: "boundingClientRect",
          success: resolve,
          fail: reject,
        })
        .exec(),
    );
  if (web) return measure("#" + id);
  const [track, root] = await Promise.all([
    measure("#" + id),
    measure("#miot-app"),
  ]);
  return volumeBounds(track, root, false);
}

// Buffer input while native measurement is pending. Only release commits;
// cancellation/unmount invalidates late measurements and duplicate mouse-up.
export function createVerticalDrag<
  Bounds extends { top: number; height: number },
>(
  measure: (startY: number) => Promise<Bounds>,
  preview: (v: number) => void,
  commit?: (v: number) => void,
  valueFromY: (y: number, bounds: Bounds) => number | null = (y, bounds) =>
    volumeFromY(y, bounds.top, bounds.height),
) {
  let generation = 0,
    active = false,
    released = false;
  let bounds: Bounds | null = null,
    y = 0;
  function apply() {
    if (!bounds) return;
    const value = valueFromY(y, bounds);
    if (value === null) return;
    preview(value);
    if (released) {
      released = false;
      commit?.(value);
    }
  }
  return {
    start(value: number) {
      if (!Number.isFinite(value)) return;
      active = true;
      released = false;
      bounds = null;
      y = value;
      const token = ++generation;
      void measure(value)
        .then((rect) => {
          if (token === generation) {
            bounds = rect;
            apply();
          }
        })
        .catch(() => {
          if (token === generation) active = false;
        });
    },
    move(value: number) {
      if (active && Number.isFinite(value)) {
        y = value;
        apply();
      }
    },
    end(value?: number) {
      if (!active) return;
      if (value !== undefined && Number.isFinite(value)) y = value;
      active = false;
      released = true;
      apply();
    },
    cancel() {
      generation++;
      active = false;
      released = false;
      bounds = null;
    },
  };
}
