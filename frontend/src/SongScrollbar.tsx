import { useEffect, useMemo, useRef } from "@lynx-js/react";
import { useObservedFields, type Ref } from "./page-state";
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
  web,
  onSeek,
}: {
  viewportHeight: number;
  contentHeight: number;
  scrollTop: Ref<number>;
  web: boolean;
  onSeek: (top: number) => void;
}) {
  useObservedFields(() => [scrollTop.value]);
  const trackHeight = viewportHeight - 2 * scrollbarInset;
  const maxScroll = contentHeight - viewportHeight;
  const thumbHeight = Math.min(
    trackHeight - 1,
    Math.max(36, (trackHeight * viewportHeight) / contentHeight),
  );
  const thumbTop =
    Math.max(0, Math.min(1, scrollTop.value / maxScroll)) *
    (trackHeight - thumbHeight);
  const geometry = useRef({ thumbHeight, thumbTop, maxScroll });
  const seek = useRef(onSeek);
  const lastTarget = useRef<number | undefined>(undefined);
  geometry.current = { thumbHeight, thumbTop, maxScroll };
  seek.current = onSeek;

  const drag = useMemo(
    () =>
      createVerticalDrag(
        async (startY) => {
          // Hold the drag range steady if reaching the end appends another page.
          const { thumbHeight, thumbTop, maxScroll } = geometry.current;
          const bounds = await measureVerticalTrack(trackId, web);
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
          seek.current(target);
        },
        undefined,
        (y, { top, height, grabOffset, thumbHeight, maxScroll }) => {
          const fraction =
            (y - top - grabOffset) / Math.max(1, height - thumbHeight);
          return Math.round(Math.max(0, Math.min(1, fraction)) * maxScroll);
        },
      ),
    [web],
  );
  useEffect(() => () => drag.cancel(), [drag]);

  const start = (event: any) => {
    lastTarget.current = undefined;
    drag.start(verticalPointerY(event, web));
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
      catchtouchcancel={drag.cancel}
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
