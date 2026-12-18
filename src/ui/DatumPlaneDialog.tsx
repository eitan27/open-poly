import { DraggableDialog } from "./DraggableDialog";
import { PlaneImageSection, type PlaneImageSectionProps } from "./PlaneImageSection";

/** The dialog of a standard plane (Top, Front, Right). The plane itself can't
 *  be changed, so its background image is all there is to set. Off to the side,
 *  since the image is in the middle of the view. */
export function DatumPlaneDialog({
  label,
  image,
  onConfirm,
  onCancel,
}: {
  label: string;
  image: Omit<PlaneImageSectionProps, "onKeyDown">;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <DraggableDialog className="feature-dialog" style={{ left: 16, top: 64 }}>
      <div className="ed-title" data-drag-handle>
        {label} plane
      </div>
      <PlaneImageSection
        {...image}
        onKeyDown={(e) => {
          if (e.key === "Enter") onConfirm();
          else if (e.key === "Escape") onCancel();
        }}
      />
      <div className="ed-actions">
        <button className="ed-primary" onClick={onConfirm}>
          Done
        </button>
        <button onClick={onCancel}>Cancel</button>
      </div>
    </DraggableDialog>
  );
}
