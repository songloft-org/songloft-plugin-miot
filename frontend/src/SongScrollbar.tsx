import { useEffect, useMemo, useRef } from "@lynx-js/react";
import { ref, useObservedFields, type Ref } from "./page-state";
import {
  createVerticalDrag,
  measureVerticalTrack,
  verticalPointerY,
} from "./ui/vertical-drag";

const trackId = "miot-song-scrollbar";
const scrollbarInset = 4;

export function SongScrollbar({
  viewportHeight,
  contentHeight,
  scrollTop,
  dragging,
  web,
  onSeekStart,
  onSeekCancel,
  onSeek,
  onCommit,
}: {
  viewportHeight: number;
  contentHeight: number;
  scrollTop: Ref<number>;
  dragging: Ref<boolean>;
  web: boolean;
  onSeekStart: () => void;
  onSeekCancel: () => void;
  onSeek: (top: number) => void;
  onCommit: (top: number) => Promise<void>;
}) {
  const dragTop = useMemo(() => ref<number | null>(null), []);
  useObservedFields(() => [dragTop.value ?? scrollTop.value]);
  const trackHeight = viewportHeight - 2 * scrollbarInset;
  const maxScroll = contentHeight - viewportHeight;
  const thumbHeight = Math.min(
    trackHeight - 1,
    Math.max(36, (trackHeight * viewportHeight) / contentHeight),
  );
  const thumbTop =
    Math.max(0, Math.min(1, (dragTop.value ?? scrollTop.value) / maxScroll)) *
    (trackHeight - thumbHeight);
  const geometry = useRef({ thumbHeight, thumbTop, maxScroll });
  const actions = useRef({ onSeek, onCommit });
  const lastTarget = useRef<number | undefined>(undefined);
  const dragGeneration = useRef(0);
  geometry.current = { thumbHeight, thumbTop, maxScroll };
  actions.current = { onSeek, onCommit };

  const drag = useMemo(
    () =>
      createVerticalDrag(
        async (startY) => {
          // Hold the drag range steady if reaching the end appends another page.
          const { thumbHeight, thumbTop, maxScroll } = geometry.current;
          const generation = dragGeneration.current;
          const bounds = await measureVerticalTrack(trackId, web).catch(
            (error) => {
              if (generation === dragGeneration.current) dragging.value = false;
              throw error;
            },
          );
          const grab = startY - bounds.top - thumbTop;
          return {
            ...bounds,
            grabOffset:
              grab >= 0 && grab <= thumbHeight ? grab : thumbHeight / 2,
            thumbHeight,
            maxScroll,
          };
        },
        (target) => {
          if (lastTarget.current === target) return;
          lastTarget.current = target;
          dragTop.value = target;
          actions.current.onSeek(target);
        },
        (target) => {
          const generation = dragGeneration.current;
          void actions.current.onCommit(target).finally(() => {
            if (generation === dragGeneration.current) {
              dragTop.value = null;
              dragging.value = false;
            }
          });
        },
        (y, { top, height, grabOffset, thumbHeight, maxScroll }) => {
          const fraction =
            (y - top - grabOffset) / Math.max(1, height - thumbHeight);
          return Math.round(Math.max(0, Math.min(1, fraction)) * maxScroll);
        },
      ),
    [dragging, web],
  );
  useEffect(() => () => {
    dragGeneration.current++;
    drag.cancel();
    dragging.value = false;
  }, [drag, dragging]);

  const start = (event: any) => {
    const y = verticalPointerY(event, web);
    if (!Number.isFinite(y)) return;
    dragGeneration.current++;
    lastTarget.current = undefined;
    dragTop.value = null;
    dragging.value = true;
    onSeekStart();
    drag.start(y);
  };
  const move = (event: any) => drag.move(verticalPointerY(event, web));
  const end = (event: any) => drag.end(verticalPointerY(event, web));

  return (
    <view
      id={trackId}
      className="song-scrollbar"
      style={{ height: `${trackHeight}px`, marginTop: `${scrollbarInset}px` }}
      flatten={false}
      accessibility-label="歌曲列表滚动条"
      consume-slide-event={[[-180, 180]]}
      catchtouchstart={start}
      catchtouchmove={move}
      catchtouchend={end}
      catchtouchcancel={() => {
        dragGeneration.current++;
        drag.cancel();
        dragTop.value = null;
        dragging.value = false;
        onSeekCancel();
      }}
      catchmousedown={start}
      catchmousemove={move}
      catchmouseup={end}
      global-bindmouseup={end}
    >
      <view className="song-scrollbar-track" />
      <view
        className="song-scrollbar-thumb"
        style={{ height: `${thumbHeight}px`, top: `${thumbTop}px` }}
      />
    </view>
  );
}
