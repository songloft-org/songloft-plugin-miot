import { useEffect, useMemo, useRef, useState } from "@lynx-js/react";
import {
  createVerticalDrag,
  measureVerticalTrack,
  verticalPointerY,
} from "./vertical-drag";
let sequence = 0;
export function VerticalVolume({
  value,
  trackHeight = 148,
  disabled,
  onPreview,
  onCommit,
}: {
  value: number;
  trackHeight?: number;
  disabled?: boolean;
  onPreview: (v: number | null) => void;
  onCommit: (v: number) => void;
}) {
  const id = useRef(`volume-track-${++sequence}`);
  const callbacks = useRef({ onPreview, onCommit });
  callbacks.current = { onPreview, onCommit };
  const [draft, setDraft] = useState<number | null>(null);
  const web =
    typeof SystemInfo !== "undefined" &&
    String((SystemInfo as any).platform).toLowerCase() === "web";
  const pointerY = (event: any) => verticalPointerY(event, web);
  const drag = useMemo(
    () =>
      createVerticalDrag(
        () => measureVerticalTrack(id.current, web),
        (v) => {
          setDraft(v);
          callbacks.current.onPreview(v);
        },
        (v) => {
          callbacks.current.onCommit(v);
          setDraft(null);
          callbacks.current.onPreview(null);
        },
      ),
    [],
  );
  useEffect(() => () => drag.cancel(), []);
  useEffect(() => {
    if (disabled) {
      drag.cancel();
      setDraft(null);
      onPreview(null);
    }
  }, [disabled]);
  return (
    <view
      id={id.current}
      flatten={false}
      className="volume-vertical"
      style={{ height: `${trackHeight}px` }}
      accessibility-role="adjustable"
      accessibility-label="设备音量"
      consume-slide-event={[[-180, 180]]}
      catchtouchstart={disabled ? undefined : (e) => drag.start(pointerY(e))}
      catchtouchmove={disabled ? undefined : (e) => drag.move(pointerY(e))}
      catchtouchend={disabled ? undefined : (e) => drag.end(pointerY(e))}
      catchtouchcancel={() => {
        drag.cancel();
        setDraft(null);
        onPreview(null);
      }}
      catchmousedown={disabled ? undefined : (e) => drag.start(pointerY(e))}
      catchmousemove={disabled ? undefined : (e) => drag.move(pointerY(e))}
      catchmouseup={disabled ? undefined : (e) => drag.end(pointerY(e))}
      global-bindmouseup={disabled ? undefined : () => drag.end()}
    >
      <view className="volume-vertical-track">
        <view
          className="volume-vertical-fill"
          style={{ height: `${draft ?? value}%` }}
        />
        <view
          className="volume-vertical-thumb"
          style={{ bottom: `${draft ?? value}%` }}
        />
      </view>
    </view>
  );
}
