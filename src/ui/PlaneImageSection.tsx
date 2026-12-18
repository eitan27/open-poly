// The "Background" part of a plane's dialog: the image on it, and — once there
// is one — where it sits. The whole of a standard plane's dialog
// (DatumPlaneDialog), and the lower half of a reference plane's (PlaneDialog).
import { useContext, useEffect, useRef, useState } from "react";
import { replacePicture } from "../document/planeImage";
import type { PlaneImage, PlaneImageParams } from "../document/types";
import { importImage } from "../lib/importImage";
import { ReadOnlyDialogsContext } from "./dialogReadOnly";
import { ExprInput } from "./ExprInput";
import { PickButton } from "./PickSlot";
import "./PlaneImageSection.css";

/** Sizing the image from a known length: two spots picked on it, then the real
 *  distance between them. */
export interface PlaneImageCalibration {
  picked: number;
  /** The distance field's text, once both spots are picked. */
  distance: string;
  error: string | null;
}

export interface PlaneImageSectionProps {
  image: PlaneImage | null;
  /** A field that doesn't evaluate, in words. */
  error: string | null;
  onChange: (image: PlaneImage | null) => void;
  /** Null when not calibrating. */
  calibration: PlaneImageCalibration | null;
  /** False while the plane itself isn't placed yet. */
  canCalibrate: boolean;
  onCalibrate: (on: boolean) => void;
  onCalibrateDistance: (distance: string) => void;
  onCalibrateApply: () => void;
  /** The dialog's own Enter / Escape. */
  onKeyDown: (e: React.KeyboardEvent) => void;
}

const FIELDS: [keyof PlaneImageParams, string][] = [
  ["u", "Position X"],
  ["v", "Position Y"],
  ["rotation", "Rotation°"],
];

export function PlaneImageSection({
  image,
  error,
  onChange,
  calibration,
  canCalibrate,
  onCalibrate,
  onCalibrateDistance,
  onCalibrateApply,
  onKeyDown,
}: PlaneImageSectionProps) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [loading, setLoading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  // Reading a big photo takes a moment: what it lands on is whatever the
  // dialog holds by then, and nothing at all if it has closed.
  const latest = useRef({ image, onChange });
  latest.current = { image, onChange };
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);

  const load = async (file: File) => {
    setFileError(null);
    setLoading(true);
    try {
      const picture = await importImage(file);
      if (open.current) latest.current.onChange(replacePicture(latest.current.image, picture));
    } catch (e) {
      if (open.current) setFileError(e instanceof Error ? e.message : String(e));
    } finally {
      if (open.current) setLoading(false);
    }
  };

  const field = (key: keyof PlaneImageParams, label: string) => (
    <label className="ed-field" key={key}>
      <span>{label}</span>
      <ExprInput
        value={image!.params[key]}
        onChange={(e) => onChange({ ...image!, params: { ...image!.params, [key]: e.target.value } })}
        onKeyDown={onKeyDown}
      />
    </label>
  );
  const check = (key: "mirror" | "onTop", label: string, title: string) => (
    <label className="ed-field ed-flip" title={title}>
      <span>{label}</span>
      <input
        type="checkbox"
        checked={!!image![key]}
        onChange={(e) => onChange({ ...image!, [key]: e.target.checked })}
      />
    </label>
  );

  return (
    <div className="plane-image">
      <div className="ed-field">
        <span>Background</span>
        <BackgroundMenu
          label={loading ? "Loading…" : (image?.name ?? "None")}
          hasImage={!!image}
          onNone={() => {
            setFileError(null);
            onCalibrate(false);
            onChange(null);
          }}
          onSelect={() => fileRef.current?.click()}
        />
      </div>
      <input
        ref={fileRef}
        type="file"
        accept="image/*"
        style={{ display: "none" }}
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = ""; // so the same file can be picked again
          if (file) void load(file);
        }}
      />
      {fileError && <p className="ed-warning">{fileError}</p>}

      {image && (
        <>
          {field("width", "Width")}
          <PickButton
            noun="two points"
            wide
            armed={!!calibration && calibration.picked < 2}
            disabled={!canCalibrate}
            title="Set the size from a known length: pick two points on the image, then type the distance between them"
            onClick={() => onCalibrate(!calibration)}
          >
            {!calibration
              ? "Calibrate size…"
              : calibration.picked < 2
                ? `Select two points (${calibration.picked}/2)`
                : "Cancel calibration"}
          </PickButton>
          {calibration?.picked === 2 && (
            <>
              <div className="ed-field">
                <span>Distance</span>
                <span className="plane-image-distance">
                  <ExprInput
                    autoFocus
                    aria-label="Distance between the two points"
                    value={calibration.distance}
                    onFocus={(e) => e.target.select()}
                    onChange={(e) => onCalibrateDistance(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key !== "Enter" && e.key !== "Escape") return;
                      // This step's own Enter and Escape, not the dialog's.
                      e.preventDefault();
                      e.stopPropagation();
                      if (e.key === "Enter") onCalibrateApply();
                      else onCalibrate(false);
                    }}
                  />
                  <button type="button" className="text-btn" onClick={onCalibrateApply}>
                    Set
                  </button>
                </span>
              </div>
              {calibration.error && <p className="ed-warning">{calibration.error}</p>}
            </>
          )}
          {FIELDS.map(([key, label]) => field(key, label))}
          <label className="ed-field">
            <span>Opacity</span>
            <input
              type="range"
              min={0.05}
              max={1}
              step={0.05}
              value={image.opacity}
              onChange={(e) => onChange({ ...image, opacity: Number(e.target.value) })}
            />
          </label>
          {check("mirror", "Mirror", "Flip the image left to right")}
          {check("onTop", "Show through model", "Draw the image over the model instead of behind it")}
          {error && <p className="ed-warning">{error}</p>}
        </>
      )}
    </div>
  );
}

/** None / Select image…, as a dropdown. Not a `<select>`: a browser opens a
 *  file picker only straight from a click, which choosing from a native menu
 *  isn't reliably, and "Select image…" has to be choosable twice running. */
function BackgroundMenu({
  label,
  hasImage,
  onNone,
  onSelect,
}: {
  label: string;
  hasImage: boolean;
  onNone: () => void;
  onSelect: () => void;
}) {
  const readOnly = !!useContext(ReadOnlyDialogsContext);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("pointerdown", onDown, true);
    return () => window.removeEventListener("pointerdown", onDown, true);
  }, [open]);
  const choose = (run: () => void) => () => {
    setOpen(false);
    run();
  };
  return (
    <div
      className="plane-image-menu"
      ref={ref}
      onKeyDown={(e) => {
        if (!open) return;
        if (e.key === "Escape") {
          e.stopPropagation(); // the menu's, not the dialog's
          setOpen(false);
          ref.current?.querySelector("button")?.focus();
        } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          const items = [...ref.current!.querySelectorAll<HTMLElement>('[role="menuitem"]')];
          const at = items.indexOf(document.activeElement as HTMLElement);
          items[(at + (e.key === "ArrowDown" ? 1 : at < 0 ? 0 : -1) + items.length) % items.length].focus();
        }
      }}
    >
      <button
        type="button"
        className="plane-image-select"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Background: ${label}`}
        title={label}
        disabled={readOnly}
        onClick={() => setOpen((o) => !o)}
      >
        <span>{label}</span>
        <span aria-hidden="true">▾</span>
      </button>
      {open && (
        <div className="plane-image-options" role="menu">
          <button type="button" role="menuitem" onClick={choose(onNone)}>
            None
          </button>
          <button type="button" role="menuitem" onClick={choose(onSelect)}>
            {hasImage ? "Replace image…" : "Select image…"}
          </button>
        </div>
      )}
    </div>
  );
}
