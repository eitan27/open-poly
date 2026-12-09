import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { SearchIcon } from "./icons";
import { MoreFlyout } from "./MoreFlyout";
import { PHONE_QUERY } from "./phone";
import { fitLabels, splitFace, toRows, type ToolbarChoice, type ToolbarItem, type ToolbarRow } from "./toolbarOverflow";
import { shortcutHint } from "../settings/shortcuts";
import { useLatest } from "../hooks/useLatest";

interface Props {
  /** Toolbar class (e.g. "model-toolbar"), so each bar keeps its own look. */
  className: string;
  items: ToolbarItem[];
  /** The global "?" hint toggle — appends "(E)" to the button labels. */
  showShortcuts: boolean;
  /** Bump to toggle the More flyout from outside (the "/" shortcut). */
  openRequest?: number;
  /** The grouped layout: when space runs out, buttons drop their labels one at
   *  a time from the right before any of them moves into More, and on a phone
   *  the bar is icon-only and scrolls sideways instead. Without it (the Classic
   *  layout, and the assembly bar) labels always show and the overflow goes
   *  straight into More. */
  dropLabels?: boolean;
}

function useMediaQuery(query: string): boolean {
  const get = () => {
    try {
      return window.matchMedia?.(query).matches ?? false;
    } catch {
      return false;
    }
  };
  const [matches, setMatches] = useState(get);
  useEffect(() => {
    let mq: MediaQueryList | undefined;
    try {
      mq = window.matchMedia?.(query);
    } catch {
      return;
    }
    if (!mq) return;
    const on = () => setMatches(mq.matches);
    on();
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, [query]);
  return matches;
}

/**
 * A floating toolbar that never runs off the viewport: buttons that don't fit
 * collapse into a magnifier flyout listing the hidden ones, with a search box
 * that (once you type) searches every tool in the bar, arrow-navigable. The
 * button is always on the bar — with nothing hidden it still opens as the
 * "find me a tool" search over every tool — so the room for it is reserved
 * before any button is placed (see fitCount).
 *
 * With `dropLabels`, buttons first lose their labels from the right (keeping
 * their icon and, with hints on, their key cap), and only then overflow.
 *
 * Fitting is measured off a hidden mirror of the full button row (`.tb-mirror`)
 * rather than the live one, so the widths never depend on how many buttons are
 * currently shown — otherwise hiding a button would free up space, which would
 * show it again, and the layout would oscillate. The mirror holds every button
 * twice — labelled and compact — plus one group divider and More.
 */
/** Does this item render as a ▾ dropdown on the bar? Having `choices` is not
 *  enough: `choicesSearchOnly` keeps the button a plain action and leaves the
 *  choices to the flyout (see ToolbarItem). */
const hasDropdown = (i: ToolbarItem): i is ToolbarItem & { choices: ToolbarChoice[] } =>
  !!i.choices && !i.choicesSearchOnly;

const isSplit = (i: ToolbarItem): i is ToolbarItem & { variants: ToolbarItem[] } =>
  !!i.variants && i.variants.length > 0;

/** Is item `i` the first of a new group (so a divider goes before it)? */
const startsGroup = (items: ToolbarItem[], i: number) =>
  i > 0 && !!items[i].group && items[i].group !== items[i - 1].group;

/** How long a finger must rest on an icon-only button to show its name. */
const LONG_PRESS_MS = 450;

export function OverflowToolbar({ className, items, showShortcuts, openRequest, dropLabels = false }: Props) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const mirrorRef = useRef<HTMLDivElement>(null);
  const moreRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  /** The open ▾ dropdown or split button, for its outside-click close. */
  // The open choices dropdown's wrapper and menu, and the open split menu's.
  // Separate pairs: the two can be up for a moment together (a shortcut opens
  // Body's dropdown over a split menu, which then closes), and one shared ref
  // would be nulled by the closing one under the menu still showing. On a
  // phone the menu is drawn outside its wrapper (see AnchoredMenu), so a tap
  // in it counts as inside through its own ref.
  const dropdownRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const splitRef = useRef<HTMLDivElement>(null);
  const splitMenuRef = useRef<HTMLDivElement>(null);
  const inside = (t: EventTarget | null, ...refs: RefObject<HTMLDivElement | null>[]) =>
    refs.some((r) => r.current?.contains(t as Node));

  // On a phone the grouped bar scrolls instead of fitting: every button stays
  // on it, icon-only.
  const touch = useMediaQuery(PHONE_QUERY);
  const scrolling = dropLabels && touch;

  const [fit, setFit] = useState({ visible: items.length, compactFrom: items.length });
  const visibleCount = scrolling ? items.length : fit.visible;
  const compactFrom = scrolling ? 0 : fit.compactFrom;
  /** null = closed; otherwise the flyout's starting search text. */
  const [menuQuery, setMenuQuery] = useState<string | null>(null);
  const menuOpen = menuQuery !== null;
  /** The split button whose ▾ menu is open. */
  const [openSplit, setOpenSplit] = useState<string | null>(null);

  // Button widths depend on the labels, the faces, the groups and the shortcut
  // hints, nothing else — re-measure when those change (and on every resize).
  const layoutKey =
    items
      .map((i) => {
        const face = isSplit(i) ? splitFace(i) : i;
        return `${i.group ?? ""}:${face.label}${face.shortcut ?? ""}${hasDropdown(i) ? "▾" : ""}${isSplit(i) ? "◆" : ""}`;
      })
      .join("|") + `#${showShortcuts}#${dropLabels}#${scrolling}`;

  useLayoutEffect(() => {
    const wrap = wrapRef.current;
    const bar = barRef.current;
    const mirror = mirrorRef.current;
    if (!wrap || !bar || !mirror || scrolling) return;

    const measure = () => {
      const style = getComputedStyle(bar);
      const chrome =
        parseFloat(style.paddingLeft) +
        parseFloat(style.paddingRight) +
        parseFloat(style.borderLeftWidth) +
        parseFloat(style.borderRightWidth);
      const gap = parseFloat(style.columnGap || style.gap) || 0;
      const kids = Array.from(mirror.children) as HTMLElement[];
      const n = items.length;
      if (kids.length < 2 * n + 2) return;
      const w = (k: HTMLElement) => k.getBoundingClientRect().width;
      // Mirror order: n labelled, n compact, one divider, More.
      const sep = w(kids[2 * n]) + gap;
      const lead = (i: number) => (startsGroup(items, i) ? sep : 0);
      const full = kids.slice(0, n).map((k, i) => w(k) + lead(i));
      const compact = kids.slice(n, 2 * n).map((k, i) => w(k) + lead(i));
      const moreWidth = w(kids[2 * n + 1]);
      const next = fitLabels(full, compact, gap, wrap.clientWidth - chrome, moreWidth, dropLabels);
      setFit((f) => (f.visible === next.visible && f.compactFrom === next.compactFrom ? f : next));
    };

    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(wrap);
    ro.observe(mirror); // catches late font loads / label changes
    return () => ro.disconnect();
    // `items` is a fresh array every render; layoutKey is what its widths depend on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layoutKey]);

  const hidden = items.slice(visibleCount);
  const hiddenIds = new Set(hidden.map((i) => i.id));
  const allRows = toRows(items);
  // Closed-box default: the buttons you can't see. Typing searches the whole
  // bar — the flyout doubles as "find me the tool called…". Opened by "/" with
  // nothing hidden, it lists everything instead of nothing.
  const hiddenRows: ToolbarRow[] = hidden.length ? allRows.filter((r) => hiddenIds.has(r.itemId)) : allRows;

  // Every tool in the bar is unavailable (the whole modeling toolbar greys out
  // while a sketch is being edited) → More greys out with them: there is
  // nothing behind it to reach.
  const allDisabled = allRows.length > 0 && allRows.every((r) => r.disabled);

  const closeMenu = () => setMenuQuery(null);
  const openMenu = (initialQuery = "") => setMenuQuery(initialQuery);

  // A bar whose every tool is disabled has nothing to show, so the flyout and
  // any split menu close — including if they are opened while that is true.
  useEffect(() => {
    if (allDisabled && menuOpen) setMenuQuery(null);
    if (allDisabled) setOpenSplit(null);
  }, [allDisabled, menuOpen]);

  // "/" from the app: toggle the flyout. With nothing hidden it opens as a
  // plain "find me a tool" search over the whole bar.
  //
  // `openRequest` is a nonce and must be the ONLY trigger: `allDisabled` is read
  // here but adding it would re-toggle the flyout every time a tool's enabled
  // state flipped, which is not what pressing "/" asked for.
  const allDisabledRef = useLatest(allDisabled);
  useEffect(() => {
    if (!openRequest || allDisabledRef.current) return;
    setMenuQuery((q) => (q === null ? "" : null));
  }, [openRequest, allDisabledRef]);

  // A dropdown button (New Body) whose menu was opened by its keyboard shortcut
  // while the button itself is hidden: honour the keystroke by opening the
  // flyout pre-filtered to that button instead.
  //
  // Keyed on which item is armed, not on `hidden` itself — that array is rebuilt
  // on every resize measurement, and re-running this then would re-open the
  // flyout behind the user.
  const armedKey = hidden.map((i) => (i.choicesOpen ? i.id : "")).join(",");
  const hiddenRef = useLatest(hidden);
  useEffect(() => {
    const armed = hiddenRef.current.find((i) => hasDropdown(i) && i.choicesOpen);
    if (!armed) return;
    armed.onChoicesOpenChange?.(false);
    setMenuQuery(armed.label);
  }, [armedKey, hiddenRef]);

  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (!moreRef.current?.contains(e.target as Node)) closeMenu();
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [menuOpen]);

  // Keyed on the open dropdown's id: the item object is a fresh literal every
  // render, so depending on it would tear down and re-register the listener
  // constantly. The handler reads the current one through the ref.
  const openDropdown = items.find((i) => hasDropdown(i) && i.choicesOpen);
  const openDropdownRef = useLatest(openDropdown);
  useEffect(() => {
    if (!openDropdownRef.current) return;
    // Only one menu at a time: opening Body's closes an open split menu.
    setOpenSplit(null);
    const onDown = (e: MouseEvent) => {
      if (!inside(e.target, dropdownRef, menuRef)) {
        openDropdownRef.current?.onChoicesOpenChange?.(false);
      }
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [openDropdown?.id, openDropdownRef]);

  useEffect(() => {
    if (!openSplit) return;
    const onDown = (e: MouseEvent) => {
      if (!inside(e.target, splitRef, splitMenuRef)) setOpenSplit(null);
    };
    // Escape closes the menu and nothing else: capture phase, stopped, so the
    // app's own Escape (deselect, cancel) doesn't also run on the same press.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setOpenSplit(null);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [openSplit]);

  // An open split menu outlives its reason when its button moves into the
  // flyout (it would pop back open on the way out) or every tool in it is
  // disabled (a dialog opened, e.g. by a shortcut): close it then.
  const splitStale =
    openSplit !== null &&
    !items.slice(0, visibleCount).some((i) => i.id === openSplit && isSplit(i) && i.variants.some((v) => !v.disabled));
  useEffect(() => {
    if (splitStale) setOpenSplit(null);
  }, [splitStale]);

  /** Until when scroll events on the strip are ours (see revealInStrip). */
  const ownScrollUntil = useRef(0);
  /** On a phone, scroll the strip so a button whose menu is opening is wholly
   *  on screen: the menu lines up under the button's left edge, and a button
   *  half scrolled off the edge would take its menu off screen with it. */
  const revealInStrip = (el: HTMLElement | null) => {
    const strip = scrollRef.current;
    if (!scrolling || !strip || !el) return;
    const s = strip.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    const M = 6;
    const dx = r.left < s.left + M ? r.left - s.left - M : r.right > s.right - M ? r.right - s.right + M : 0;
    if (!dx) return;
    const before = strip.scrollLeft;
    strip.scrollLeft += dx;
    // Only a scroll that happened raises a scroll event to excuse; at either
    // end the position is clamped and nothing moves.
    if (strip.scrollLeft !== before) ownScrollUntil.current = performance.now() + 300;
  };

  // A scrolled bar would leave a fixed-position menu behind: close it instead.
  const closeAllRef = useLatest(() => {
    setOpenSplit(null);
    openDropdown?.onChoicesOpenChange?.(false);
  });
  useEffect(() => {
    const el = scrollRef.current;
    if (!scrolling || !el) return;
    // Rotating or resizing moves the buttons too.
    const close = () => closeAllRef.current();
    const onScroll = () => {
      // Our own scroll, bringing a button fully into view as its menu opens:
      // excused once, so the user's next swipe still closes the menu.
      if (performance.now() < ownScrollUntil.current) {
        ownScrollUntil.current = 0;
        return;
      }
      close();
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", close);
    return () => {
      el.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", close);
    };
  }, [scrolling, closeAllRef]);

  // --- Long-press: an icon-only button's name, for fingers (no hover tooltip) ---
  const [tip, setTip] = useState<{ text: string; left: number; top: number } | null>(null);
  const pressTimer = useRef<number | undefined>(undefined);
  /** A long press just showed the tip: the click that ends it must not run the tool. */
  const swallowClick = useRef(false);
  useEffect(() => () => window.clearTimeout(pressTimer.current), []);
  const pressHandlers = (text: string) => ({
    onPointerDown: (e: ReactPointerEvent<HTMLButtonElement>) => {
      if (e.pointerType === "mouse") return;
      const el = e.currentTarget;
      window.clearTimeout(pressTimer.current);
      swallowClick.current = false;
      pressTimer.current = window.setTimeout(() => {
        const r = el.getBoundingClientRect();
        swallowClick.current = true;
        setTip({ text, left: r.left + r.width / 2, top: r.bottom + 6 });
      }, LONG_PRESS_MS);
    },
    onPointerUp: () => {
      window.clearTimeout(pressTimer.current);
      if (swallowClick.current) window.setTimeout(() => setTip(null), 900);
    },
    onPointerCancel: () => {
      window.clearTimeout(pressTimer.current);
      swallowClick.current = false;
      setTip(null);
    },
    // iOS / Android raise their own long-press menu on a button; the tip replaces it.
    onContextMenu: (e: ReactMouseEvent) => {
      if (swallowClick.current) e.preventDefault();
    },
  });
  // A long press can end with no click at all (Android raises contextmenu
  // instead; a cancelled pointer raises none), which would leave the flag set
  // for the NEXT tap — so any new press in the bar clears it first. Capture
  // phase, so it runs before a compact button's own onPointerDown re-arms it.
  const clearSwallow = () => {
    swallowClick.current = false;
  };
  /** Wraps a click so the one ending a long press is dropped. */
  const guarded = (run: () => void) => () => {
    if (swallowClick.current) {
      swallowClick.current = false;
      return;
    }
    run();
  };

  const kbd = (sc: string | undefined) => (showShortcuts && sc ? <span className="kbd-hint">{sc}</span> : null);

  /** A button's face: icon, then (unless compact) its label, then its key cap. */
  const face = (t: ToolbarItem, compact: boolean, caret = false) => (
    <>
      {t.icon}
      {compact ? null : <> {t.label}</>}
      {caret ? (compact ? "▾" : " ▾") : ""}
      {kbd(t.shortcut)}
    </>
  );

  const renderButton = (item: ToolbarItem, opts: { mirror: boolean; compact: boolean }): ReactNode => {
    const { mirror, compact } = opts;
    const common = {
      tabIndex: mirror ? -1 : undefined,
      className: compact ? "tb-compact" : undefined,
    };

    if (isSplit(item)) {
      const f = splitFace(item);
      const open = !mirror && openSplit === item.id;
      const allOff = item.variants.every((v) => v.disabled);
      const others = item.variants.map((v) => v.label).join(", ");
      return (
        <div className="tb-split" key={item.id} ref={open ? splitRef : undefined}>
          <button
            {...common}
            className={`tb-split-face${compact ? " tb-compact" : ""}`}
            title={f.title}
            aria-label={compact ? f.label : undefined}
            disabled={f.disabled}
            {...(compact && !mirror ? pressHandlers(f.label) : {})}
            onClick={guarded(() => {
              setOpenSplit(null);
              item.onVariantUsed?.(f.id);
              f.onSelect();
            })}
          >
            {face(f, compact)}
          </button>
          <button
            tabIndex={mirror ? -1 : undefined}
            className="tb-split-caret"
            title={`More tools: ${others}`}
            aria-label={`More tools: ${others}`}
            aria-haspopup="menu"
            aria-expanded={open}
            disabled={allOff}
            onClick={(e) => {
              if (!open) revealInStrip(e.currentTarget.parentElement);
              openDropdown?.onChoicesOpenChange?.(false);
              setOpenSplit(open ? null : item.id);
            }}
          >
            ▾
          </button>
          {open && (
            <AnchoredMenu anchor={splitRef} fixed={scrolling} host={barRef.current} menuRef={splitMenuRef}>
              {item.variants.map((v) => (
                <button
                  key={v.id}
                  role="menuitem"
                  title={v.title}
                  disabled={v.disabled}
                  onClick={() => {
                    setOpenSplit(null);
                    item.onVariantUsed?.(v.id);
                    v.onSelect();
                  }}
                >
                  <span className="tb-row-icon">{v.icon}</span>
                  <span className="tb-row-label">{v.label}</span>
                  {v.shortcut && !touch ? <span className="tb-row-kbd">{v.shortcut}</span> : null}
                </button>
              ))}
            </AnchoredMenu>
          )}
        </div>
      );
    }

    if (hasDropdown(item)) {
      const open = !mirror && !!item.choicesOpen;
      // Headings only in a menu with more than one section (see ToolbarChoice).
      const sectioned = new Set(item.choices.map((c) => c.section ?? "")).size > 1;
      return (
        <div className="mt-dropdown" key={item.id} ref={open ? dropdownRef : undefined}>
          <button
            {...common}
            title={item.title}
            aria-label={compact ? item.label : undefined}
            aria-haspopup="menu"
            disabled={item.disabled}
            aria-expanded={open}
            {...(compact && !mirror ? pressHandlers(item.label) : {})}
            onClick={(e) => {
              const wrap = e.currentTarget.parentElement;
              guarded(() => {
                if (!item.choicesOpen) revealInStrip(wrap);
                item.onChoicesOpenChange?.(!item.choicesOpen);
              })();
            }}
          >
            {face(item, compact, true)}
          </button>
          {open && (
            <AnchoredMenu
              anchor={dropdownRef}
              fixed={scrolling}
              className="mt-menu"
              host={barRef.current}
              menuRef={menuRef}
            >
              {item.choices.map((c, k) => (
                <Fragment key={c.id}>
                  {sectioned && c.section && c.section !== item.choices[k - 1]?.section ? (
                    <>
                      {k > 0 ? <div className="mt-menu-rule" role="separator" /> : null}
                      <div className="mt-menu-head">{c.section}</div>
                    </>
                  ) : null}
                  <button
                    role="menuitem"
                    title={c.title}
                    // A choice of a disabled tool is disabled too. Without the
                    // fallback the parent could be inert (a dialog is up) while its
                    // menu entries stayed clickable — Body's three and Transform's
                    // Move/Rotate/Scale. A choice may still disable itself on its
                    // own terms while the parent is live.
                    disabled={c.disabled ?? item.disabled}
                    onClick={() => {
                      item.onChoicesOpenChange?.(false);
                      c.onSelect();
                    }}
                  >
                    {c.icon ? <span className="tb-row-icon">{c.icon}</span> : null}
                    <span className="tb-row-label">{c.label}</span>
                    {c.shortcut && !touch ? <span className="tb-row-kbd">{c.shortcut}</span> : null}
                  </button>
                </Fragment>
              ))}
            </AnchoredMenu>
          )}
        </div>
      );
    }

    return (
      <button
        {...common}
        key={item.id}
        title={item.title}
        aria-label={compact ? item.label : undefined}
        disabled={item.disabled}
        {...(compact && !mirror ? pressHandlers(item.label) : {})}
        onClick={guarded(item.onSelect)}
      >
        {face(item, compact)}
      </button>
    );
  };

  const buttons = items.slice(0, visibleCount).map((item, i) => (
    <Fragment key={item.id}>
      {startsGroup(items, i) ? <span className="tb-sep" aria-hidden /> : null}
      {renderButton(item, { mirror: false, compact: i >= compactFrom })}
    </Fragment>
  ));

  return (
    // The wrapper spans the width the bar is allowed to use (the bar itself is
    // only as wide as its buttons); it's what the ResizeObserver watches.
    <div className={`tb-wrap ${className}-wrap`} ref={wrapRef}>
      <div
        className={`${className}${scrolling ? " tb-scrolling" : ""}`}
        ref={barRef}
        role="toolbar"
        onPointerDownCapture={clearSwallow}
      >
        {/* The frosted panel, as a child layer — see .tb-blur in App.css for why
            the blur can't sit on the bar itself. */}
        <div className="tb-blur" />
        {scrolling ? (
          <div className="tb-scroll" ref={scrollRef}>
            {buttons}
          </div>
        ) : (
          buttons
        )}
        <div className="tb-more" ref={moreRef}>
          <button
            className="tb-more-btn"
            title={
              // Counted in rows, not items: a button with `choices` contributes
              // one row per choice, and the count should match what the flyout
              // actually lists. `hidden` still decides *whether* anything is
              // hidden — with nothing hidden, hiddenRows is the whole bar.
              hidden.length > 0
                ? `${hiddenRows.length} more tool${hiddenRows.length === 1 ? "" : "s"} — click to search all tools`
                : "Search all tools"
            }
            aria-label="More tools"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            disabled={allDisabled}
            onClick={() => (menuOpen ? closeMenu() : openMenu())}
          >
            <SearchIcon />
            {kbd(shortcutHint("app.toolSearch"))}
          </button>
          {menuOpen && (
            // Keyed by the starting query so re-opening it pre-filtered (the
            // hidden-dropdown shortcut, below) remounts with that text.
            <MoreFlyout
              key={menuQuery}
              className="tb-more-menu"
              rows={allRows}
              defaultRows={hiddenRows}
              initialQuery={menuQuery}
              onRun={(row) => row.onSelect()}
              onClose={closeMenu}
            />
          )}
        </div>
        {/* Measured, never seen: every button labelled, then every button
            compact, then a divider and More, at their natural widths. */}
        {!scrolling && (
          <div className="tb-mirror" ref={mirrorRef} aria-hidden>
            {items.map((item) => renderButton(item, { mirror: true, compact: false }))}
            {items.map((item) => (
              <Fragment key={`c-${item.id}`}>{renderButton(item, { mirror: true, compact: true })}</Fragment>
            ))}
            <span className="tb-sep" />
            <button className="tb-more-btn" tabIndex={-1}>
              <SearchIcon />
              {kbd(shortcutHint("app.toolSearch"))}
            </button>
          </div>
        )}
      </div>
      {tip && (
        <div className="tb-touch-tip" role="tooltip" style={{ left: tip.left, top: tip.top }}>
          {tip.text}
        </div>
      )}
    </div>
  );
}

/** A ▾ menu under its button. In a scrolling bar it can't hang off the button
 *  (the scroller would clip it), so it is placed on the screen instead, at the
 *  button's position when it opened — the bar closes it if it scrolls. */
function AnchoredMenu({
  anchor,
  fixed,
  host,
  menuRef,
  className = "mt-menu tb-split-menu",
  children,
}: {
  anchor: RefObject<HTMLDivElement | null>;
  fixed: boolean;
  /** The bar: where a fixed (phone) menu is drawn, rather than beside its
   *  button inside the sideways-scrolling strip. iOS clips a scroller's
   *  contents to the scroller — fixed position or not — so a menu drawn in
   *  the 40px-tall strip opened invisibly: the button lit up, no choices
   *  showed. The bar itself doesn't scroll or clip, and its toolbar styles
   *  still reach the menu there. */
  host: HTMLElement | null;
  menuRef: RefObject<HTMLDivElement | null>;
  className?: string;
  children: ReactNode;
}) {
  // Hidden until placed, so it never shows at the bar's corner first.
  const [style, setStyle] = useState<CSSProperties | undefined>(
    fixed ? { position: "fixed", visibility: "hidden" } : undefined,
  );
  useLayoutEffect(() => {
    if (!fixed) return setStyle(undefined);
    // Under the button, left edges lined up; pulled left only as far as it
    // takes to stay on screen. The button's wrapper can get its ref after this
    // first runs (React attaches a parent's ref after its children's layout
    // effects), and iOS can report it before layout settles — so if it isn't
    // there yet, try again next frame.
    let raf = 0;
    let tries = 0;
    const place = () => {
      const r = anchor.current?.getBoundingClientRect();
      if (!r?.width) {
        if (tries++ < 10) raf = requestAnimationFrame(place);
        else setStyle(undefined); // shown at the bar's corner rather than not at all
        return;
      }
      const width = menuRef.current?.offsetWidth || 180;
      setStyle({
        position: "fixed",
        top: r.bottom + 4,
        left: Math.max(8, Math.min(r.left, window.innerWidth - width - 8)),
      });
    };
    place();
    return () => cancelAnimationFrame(raf);
  }, [fixed, anchor, menuRef]);
  const menu = (
    <div ref={menuRef} className={className} role="menu" style={style}>
      {children}
    </div>
  );
  return fixed && host ? createPortal(menu, host) : menu;
}
