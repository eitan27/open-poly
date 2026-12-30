// A menu or card under one of the top bar's buttons. On a phone the bar's
// contents scroll sideways (.topbar-scroll), and a scroller cuts off what hangs
// from its buttons (in Safari even when it's fixed), so there it's drawn in the
// bar itself, outside the scroller, at the button's place on screen. Mount it
// while open; it asks to close on a press elsewhere, Escape, or the button moving.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CSSProperties, HTMLAttributes, RefObject } from "react";
import { createPortal } from "react-dom";
import { useLatest } from "../hooks/useLatest";

/** Where the bar scrolls (styles/sketch.css). */
const NARROW_QUERY = "(max-width: 820px)";

interface Props extends HTMLAttributes<HTMLDivElement> {
  /** The button's wrapper, positioned, which it hangs from on a desktop. */
  anchor: RefObject<HTMLElement | null>;
  onClose: () => void;
}

export function TopbarPopover({ anchor, onClose, ...props }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const onCloseRef = useLatest(onClose);
  // The bar, on a phone; null where it can simply hang from the button.
  const [host] = useState(() =>
    window.matchMedia?.(NARROW_QUERY).matches ? (anchor.current?.closest<HTMLElement>(".topbar") ?? null) : null,
  );
  const [style, setStyle] = useState<CSSProperties>();

  useLayoutEffect(() => {
    if (!host || !anchor.current || !ref.current) return;
    // Left edges lined up, pulled left only as far as it takes to fit.
    const r = anchor.current.getBoundingClientRect();
    const left = Math.max(8, Math.min(r.left, window.innerWidth - ref.current.offsetWidth - 8));
    // Over the side drawer, as the ☰ menu is.
    setStyle({ position: "fixed", top: r.bottom + 4, left, zIndex: 50 });
  }, [host, anchor]);

  useEffect(() => {
    const close = () => onCloseRef.current();
    const onDown = (e: PointerEvent) => {
      const at = e.target as Node;
      if (!anchor.current?.contains(at) && !ref.current?.contains(at)) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    const scroller = host?.querySelector(".topbar-scroll");
    const openedAt = scroller?.scrollLeft;
    const onScroll = () => {
      if (scroller?.scrollLeft !== openedAt) close();
    };
    const narrow = window.matchMedia?.(NARROW_QUERY);
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    scroller?.addEventListener("scroll", onScroll);
    if (host) window.addEventListener("resize", close);
    narrow?.addEventListener("change", close);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
      scroller?.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", close);
      narrow?.removeEventListener("change", close);
    };
  }, [host, anchor, onCloseRef]);

  const popover = <div {...props} ref={ref} style={style} />;
  return host ? createPortal(popover, host) : popover;
}
