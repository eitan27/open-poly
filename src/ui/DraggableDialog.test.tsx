// @vitest-environment jsdom
//
// A feature dialog under ReadOnlyDialogsContext (a share link's viewer) is a
// view: it shows its fields, refuses input, keeps disclosures, closes.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DraggableDialog } from "./DraggableDialog";
import { ReadOnlyDialogsContext } from "./dialogReadOnly";

// jsdom lays nothing out (every rect is 0×0 at the corner), which the
// keep-on-screen nudge would chase forever: give dialogs a rect that fits.
beforeEach(() => {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({
    left: 100,
    top: 100,
    right: 300,
    bottom: 300,
    width: 200,
    height: 200,
    x: 100,
    y: 100,
  } as DOMRect);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function Dialog({
  onChange,
  onConfirm,
  onToggle,
}: {
  onChange: () => void;
  onConfirm: () => void;
  onToggle: () => void;
}) {
  return (
    <DraggableDialog className="feature-dialog">
      <div className="ed-title">Edit extrude</div>
      <input aria-label="Distance" value="10" onChange={onChange} />
      <input aria-label="Flip" type="checkbox" checked={false} onChange={onChange} />
      <button aria-expanded={false} onClick={onToggle}>
        Advanced
      </button>
      <div className="ed-actions">
        <button onClick={onConfirm}>Done</button>
      </div>
    </DraggableDialog>
  );
}

describe("DraggableDialog as a view", () => {
  it("is unchanged without the context", () => {
    const onConfirm = vi.fn();
    render(<Dialog onChange={vi.fn()} onConfirm={onConfirm} onToggle={vi.fn()} />);
    fireEvent.click(screen.getByText("Done"));
    expect(onConfirm).toHaveBeenCalled();
    expect(screen.queryByText("View only")).toBeNull();
  });

  it("refuses input, keeps disclosures, and closes", () => {
    const close = vi.fn();
    const onChange = vi.fn();
    const onConfirm = vi.fn();
    const onToggle = vi.fn();
    render(
      <ReadOnlyDialogsContext.Provider value={{ close, title: "Extrude" }}>
        <Dialog onChange={onChange} onConfirm={onConfirm} onToggle={onToggle} />
      </ReadOnlyDialogsContext.Provider>,
    );
    expect(screen.getByText("View only")).toBeTruthy();
    expect(screen.getByText("Extrude")).toBeTruthy();
    expect((screen.getByLabelText("Distance") as HTMLInputElement).readOnly).toBe(true);

    fireEvent.change(screen.getByLabelText("Distance"), { target: { value: "99" } });
    fireEvent.click(screen.getByLabelText("Flip"));
    fireEvent.click(screen.getByText("Done"));
    fireEvent.keyDown(screen.getByLabelText("Distance"), { key: "Enter" });
    expect(onChange).not.toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText("Advanced"));
    expect(onToggle).toHaveBeenCalled();

    fireEvent.click(screen.getByText("Close"));
    expect(close).toHaveBeenCalled();
  });

  it("leaves other dialogs alone (Animate stays usable)", () => {
    const onClick = vi.fn();
    render(
      <ReadOnlyDialogsContext.Provider value={{ close: vi.fn(), title: "x" }}>
        <DraggableDialog className="animate-dialog">
          <button onClick={onClick}>Play</button>
        </DraggableDialog>
      </ReadOnlyDialogsContext.Provider>,
    );
    fireEvent.click(screen.getByText("Play"));
    expect(onClick).toHaveBeenCalled();
  });
});
