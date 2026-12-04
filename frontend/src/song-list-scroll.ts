import { useEffect, useRef, useState } from "@lynx-js/react";

function scrollTo(top: number, web: boolean) {
  lynx
    .createSelectorQuery()
    .select("#miot-song-list")
    .invoke({
      method: "scrollTo",
      // Web Core resets scrollTop to zero before applying an indexed offset.
      params: web
        ? { offset: top, smooth: false }
        : { index: 0, offset: top, smooth: false },
    })
    .exec();
}

function scheduleSeek(callback: () => void) {
  if (
    typeof requestAnimationFrame === "function" &&
    typeof cancelAnimationFrame === "function"
  ) {
    const frame = requestAnimationFrame(callback);
    return () => cancelAnimationFrame(frame);
  }
  const timer = setTimeout(callback, 16);
  return () => clearTimeout(timer);
}

/** Keep the virtual window and explicit scroll requests separate from gestures. */
export function useSongListScroll({
  rowHeight,
  playlistId,
  search,
  ready,
  web,
}: {
  rowHeight: number;
  playlistId: string;
  search: string;
  ready: boolean;
  web: boolean;
}) {
  const [start, setStart] = useState(0);
  const [request, setRequest] = useState<{ top: number } | null>(null);
  const pendingSeek = useRef<{ top: number; cancel: () => void } | null>(null);

  function cancelSeek() {
    pendingSeek.current?.cancel();
    pendingSeek.current = null;
  }

  function jump(top: number) {
    cancelSeek();
    if (!web) setStart(Math.max(0, Math.floor(top / rowHeight) - 5));
    setRequest({ top });
  }

  useEffect(() => {
    setStart(0);
    setRequest({ top: 0 });
    return cancelSeek;
  }, [playlistId, search]);

  useEffect(() => {
    if (!ready || !request) return;
    // Run after the new rows/spacers commit. A fresh request also scrolls when
    // the destination equals the previous locate, after the user moved away.
    scrollTo(request.top, web);
  }, [request, ready, web]);

  function seek(top: number) {
    if (pendingSeek.current) {
      pendingSeek.current.top = top;
      return;
    }
    const cancel = scheduleSeek(() => {
      const target = pendingSeek.current?.top;
      pendingSeek.current = null;
      if (target === undefined) return;
      if (web) {
        // Web already has all loaded rows and can scroll without a React commit.
        scrollTo(target, true);
      } else {
        setStart(Math.max(0, Math.floor(target / rowHeight) - 5));
        setRequest({ top: target });
      }
    });
    pendingSeek.current = { top, cancel };
  }

  return {
    start,
    onScroll(top: number) {
      setStart(Math.max(0, Math.floor(top / rowHeight) - 5));
    },
    locate(index: number) {
      cancelSeek();
      setStart(Math.max(0, index - 5));
      setRequest({ top: Math.max(0, index * rowHeight - 120) });
    },
    seek,
    jump,
    cancelSeek,
  };
}
