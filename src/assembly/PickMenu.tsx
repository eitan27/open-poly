// A choice in an assembly dialog: one button showing what's chosen, opening a
// menu. Not a <select>: on macOS a select's native popup swallows the next
// click on the canvas (see TransformDialog), which in these dialogs is often a
// pick. Esc or a click elsewhere closes it.
import { useEffect, useRef, useState, type ReactNode } from "react";

export interface PickMenuItem {
  id: string;
  content: ReactNode;
  title?: string;
  active?: boolean;
  onPick: () => void;
}

export function PickMenu({
  button,
  items,
  title,
  className = "",
  disabled,
}: {
  button: ReactNode;
  items: PickMenuItem[];
  title?: string;
  className?: string;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", away, true);
    return () => document.removeEventListener("pointerdown", away, true);
  }, [open]);
  return (
    <div
      className={"mt-dropdown asm-mate-type " + className}
      ref={wrap}
      onKeyDown={(e) => {
        if (open && e.key === "Escape") {
          e.stopPropagation();
          setOpen(false);
        }
      }}
    >
      <button
        type="button"
        className="asm-mate-type-btn"
        title={title}
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        {button}
        <span className="asm-mate-type-caret">▾</span>
      </button>
      {open && (
        <div className="mt-menu asm-mate-types" role="menu">
          {items.map((t) => (
            <button
              key={t.id}
              type="button"
              role="menuitemradio"
              aria-checked={!!t.active}
              className={t.active ? "active" : ""}
              title={t.title}
              onClick={() => {
                t.onPick();
                setOpen(false);
              }}
            >
              {t.content}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
