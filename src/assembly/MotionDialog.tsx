// Editing and playing a motion (useMotions.ts): a playhead over a row for each
// thing that moves, with its keys on it, and the picked row's keys as a table
// below. Every change is saved as it's made; closing puts the parts back.
import { useRef, useState } from "react";
import { DraggableDialog } from "../ui/DraggableDialog";
import { ExprInput } from "../ui/ExprInput";
import { AnimateHead, NumberField } from "./AnimateDialog";
import { MODES } from "./animateUi";
import { videoMimeType } from "./exportAnimation";
import { MateIcon } from "./MateIcon";
import { dofLabel } from "./mateTypes";
import { EASES, ROLLS } from "./motions";
import { PickMenu } from "./PickMenu";
import { formatValue, isRotation, MATE_DOFS } from "./solve";
import { trackKey } from "./timeline";
import type { AssemblyDoc, Dof, Mate, MotionKey, MotionTrack } from "./types";
import { drivableDofs, type MotionPlayer } from "./useMotions";

const SPEEDS = [1, 0.5, 0.25, 0.1];
const secs = (t: number) => `${t.toFixed(2)} s`;
const bare = (s: string) => s.replace(/ \(.*\)$/, "");
const unitOf = (m: Mate, d: Dof) => (isRotation(d) ? "°" : m.percent ? "%" : "mm");
/** "Ball 1", or "Shaft · Angle" where the mate moves more ways than one. */
const trackName = (m: Mate, d: Dof) =>
  MATE_DOFS[m.type].length > 1 ? `${m.name} · ${bare(dofLabel(m.type, d))}` : m.name;

export function MotionDialog({
  assembly,
  player,
  readOnly,
}: {
  assembly: AssemblyDoc;
  player: MotionPlayer;
  readOnly?: boolean;
}) {
  const { motion, played, folded } = player;
  // The row whose keys are listed: a track's key, or "show:" and an instance.
  const [row, setRow] = useState<string | null>(null);
  if (!motion) return null;
  const mateOf = (id: string) => assembly.mates.find((m) => m.id === id);
  const partName = (id: string) => assembly.instances.find((i) => i.id === id)?.name ?? "?";
  const canVideo = videoMimeType() !== null;
  // Keys a drop puts past the end. A repeat in a loop wraps round instead.
  const lateTrack = motion.tracks.find((t) => {
    const p = played?.tracks.get(trackKey(t));
    return !(t.repeat && motion.mode === "loop") && p?.derived.some((d, i) => d && p.times[i] > motion.seconds);
  });
  const late = lateTrack && played?.tracks.get(trackKey(lateTrack));
  const track = motion.tracks.find((t) => trackKey(t) === row);
  const shown = motion.visibility?.find((v) => `show:${v.instanceId}` === row);
  const editTrack = (key: string, fn: (t: MotionTrack) => MotionTrack, coalesce?: string) =>
    player.edit((m) => ({ ...m, tracks: m.tracks.map((t) => (trackKey(t) === key ? fn(t) : t)) }), coalesce);
  const tracked = new Set(motion.tracks.map(trackKey));
  const untracked = drivableDofs(assembly).filter(({ mate, dof }) => !tracked.has(trackKey({ mateId: mate.id, dof })));
  const unhidden = assembly.instances.filter((i) => !motion.visibility?.some((v) => v.instanceId === i.id));
  const jam = player.jam && (
    <p className="ed-warning asm-motion-jam">
      Jams at {secs(player.jam.t)} ({mateOf(player.jam.mateId)?.name ?? "a mate"}: {player.jam.problem})
    </p>
  );

  return (
    <DraggableDialog
      className={"feature-dialog asm-animate asm-motion" + (folded ? " collapsed" : "")}
      style={{ left: 16, top: 72 }}
    >
      <AnimateHead title={motion.name} collapsed={folded} onToggle={() => player.setFolded(!folded)} />
      <div className="asm-motion-clock">
        <input
          type="range"
          aria-label="Time"
          min={0}
          max={motion.seconds}
          step={0.01}
          value={player.time}
          onChange={(e) => player.seek(Number(e.target.value))}
        />
        <span className="asm-motion-time">
          {player.time.toFixed(2)} / {secs(motion.seconds)}
        </span>
      </div>
      <div className="asm-motion-rows">
        {motion.tracks.map((t) => {
          const key = trackKey(t);
          const mate = mateOf(t.mateId);
          const p = played?.tracks.get(key);
          const v = player.values?.get(t.mateId)?.[t.dof];
          return (
            <Row
              key={key}
              icon={mate && <MateIcon type={mate.type} size={14} />}
              name={mate ? trackName(mate, t.dof) : "?"}
              value={mate && v !== undefined ? `${formatValue(v, true)} ${unitOf(mate, t.dof)}` : ""}
              problem={played?.problems.get(key)}
              repeats={!!t.repeat}
              times={p?.times ?? t.keys.map((k) => k.t)}
              fixed={p?.derived}
              seconds={motion.seconds}
              now={player.time}
              selected={row === key}
              onSelect={() => setRow(row === key ? null : key)}
              onSeek={player.seek}
              onRetime={
                readOnly || t.repeat
                  ? undefined
                  : (i, at) =>
                      editTrack(
                        key,
                        (x) => ({
                          ...x,
                          keys: x.keys.map((k, j) => (j === i ? { ...k, t: between(x.keys, i, at, p?.times) } : k)),
                        }),
                        `time:${key}:${i}`,
                      )
              }
              onRemove={
                readOnly
                  ? undefined
                  : () =>
                      player.edit((m) => ({
                        ...m,
                        tracks: m.tracks.filter(
                          (x) => trackKey(x) !== key && !(x.repeat && trackKey(x.repeat) === key),
                        ),
                      }))
              }
            />
          );
        })}
        {motion.visibility?.map((v) => (
          <Row
            key={`show:${v.instanceId}`}
            name={partName(v.instanceId)}
            value={v.keys.reduce((on, k) => (k.t <= player.time ? k.visible : on), true) ? "shown" : "hidden"}
            times={v.keys.map((k) => k.t)}
            seconds={motion.seconds}
            now={player.time}
            selected={row === `show:${v.instanceId}`}
            onSelect={() => setRow(row === `show:${v.instanceId}` ? null : `show:${v.instanceId}`)}
            onSeek={player.seek}
            onRemove={
              readOnly
                ? undefined
                : () =>
                    player.edit((m) => ({
                      ...m,
                      visibility: m.visibility?.filter((x) => x.instanceId !== v.instanceId),
                    }))
            }
          />
        ))}
        {!motion.tracks.length && !motion.visibility?.length && (
          <p className="ed-hint">Nothing moves yet. Add a mate, then key where it is at each moment.</p>
        )}
      </div>
      {track && !readOnly && (
        <TrackKeys
          assembly={assembly}
          track={track}
          player={player}
          edit={(fn, coalesce) => editTrack(trackKey(track), fn, coalesce)}
        />
      )}
      {shown && !readOnly && (
        <div className="asm-motion-keys">
          {shown.keys.map((k, i) => (
            <div key={i} className="asm-motion-key">
              <TimeField
                value={k.t}
                onChange={(t) =>
                  player.edit((m) => ({
                    ...m,
                    visibility: m.visibility!.map((v) =>
                      v === shown ? { ...v, keys: v.keys.map((x, j) => (j === i ? { ...x, t } : x)) } : v,
                    ),
                  }))
                }
              />
              <button
                type="button"
                className="asm-motion-toggle"
                title="Change to the other"
                onClick={() =>
                  player.edit((m) => ({
                    ...m,
                    visibility: m.visibility!.map((v) =>
                      v === shown
                        ? { ...v, keys: v.keys.map((x, j) => (j === i ? { ...x, visible: !x.visible } : x)) }
                        : v,
                    ),
                  }))
                }
              >
                {k.visible ? "Show" : "Hide"}
              </button>
              <button
                type="button"
                className="bool-operand-x"
                title="Remove this key"
                onClick={() =>
                  player.edit((m) => ({
                    ...m,
                    visibility: m.visibility!.map((v) =>
                      v === shown ? { ...v, keys: v.keys.filter((_, j) => j !== i) } : v,
                    ),
                  }))
                }
              >
                ✕
              </button>
            </div>
          ))}
          <button
            type="button"
            className="asm-motion-add-key"
            onClick={() => {
              const t = Math.round(player.time * 100) / 100;
              const on = shown.keys.reduce((s, k) => (k.t <= t ? k.visible : s), true);
              player.edit((m) => ({
                ...m,
                visibility: m.visibility!.map((v) =>
                  v === shown ? { ...v, keys: [...v.keys.filter((k) => k.t !== t), { t, visible: !on }] } : v,
                ),
              }));
            }}
          >
            ＋ {shown.keys.reduce((s, k) => (k.t <= player.time ? k.visible : s), true) ? "Hide" : "Show"} at{" "}
            {secs(player.time)}
          </button>
        </div>
      )}
      {!readOnly && (
        <div className="asm-motion-add">
          <PickMenu
            className="asm-motion-add-track"
            title="Move a mate in this motion"
            disabled={!untracked.length}
            button="＋ Mate"
            items={untracked.map(({ mate, dof }) => ({
              id: trackKey({ mateId: mate.id, dof }),
              content: (
                <>
                  <MateIcon type={mate.type} />
                  <span className="asm-mate-type-name">{trackName(mate, dof)}</span>
                </>
              ),
              onPick: () => {
                player.addTrack(mate.id, dof);
                setRow(trackKey({ mateId: mate.id, dof }));
              },
            }))}
          />
          <PickMenu
            className="asm-motion-add-show"
            title="Hide or show a part during this motion"
            disabled={!unhidden.length}
            button="＋ Show/hide"
            items={unhidden.map((inst) => ({
              id: inst.id,
              content: inst.name,
              onPick: () => {
                const t = Math.round(player.time * 100) / 100;
                player.edit((m) => ({
                  ...m,
                  visibility: [...(m.visibility ?? []), { instanceId: inst.id, keys: [{ t, visible: false }] }],
                }));
                setRow(`show:${inst.id}`);
              },
            }))}
          />
        </div>
      )}
      {!readOnly && (
        <>
          <NumberField
            label="Seconds"
            value={motion.seconds}
            min={0.1}
            onChange={(seconds) => player.edit((m) => ({ ...m, seconds }))}
          />
          <div className="ed-modes">
            {MODES.map((x) => (
              <button
                key={x.mode}
                className={motion.mode === x.mode ? "active" : ""}
                title={
                  { once: "Play it, then stop", loop: "Again and again", bounce: "There and back, again and again" }[
                    x.mode
                  ]
                }
                onClick={() => player.edit((m) => ({ ...m, mode: x.mode }))}
              >
                {x.label}
              </button>
            ))}
          </div>
          <div className="ed-modes" title="Playback speed: slower than real is slow motion. Exports play at it too">
            {SPEEDS.map((s) => (
              <button
                key={s}
                className={(motion.speed ?? 1) === s ? "active" : ""}
                onClick={() => player.edit((m) => ({ ...m, speed: s }))}
              >
                {s}×
              </button>
            ))}
          </div>
        </>
      )}
      {!readOnly && !!assembly.paths?.length && (
        <label className="ed-field ed-flip" title="Draw the paths while it plays, and in the video or GIF">
          <span>Show paths</span>
          <input
            type="checkbox"
            className="asm-motion-show-paths"
            checked={player.showPaths}
            disabled={!!player.exporting}
            onChange={(e) => player.setShowPaths(e.target.checked)}
          />
        </label>
      )}
      {player.error ? <p className="ed-warning">{player.error}</p> : jam}
      {late && (
        <p className="ed-warning asm-motion-late">
          {mateOf(lateTrack.mateId)?.name} gets there at{" "}
          {secs(Math.max(...late.times.filter((_, i) => late.derived[i])))}, after the motion ends. Give it more
          seconds.
        </p>
      )}
      {player.exporting ? (
        <div className="asm-export-progress">
          <span>
            Exporting {player.exporting.format === "gif" ? "GIF" : "video"}… {player.exporting.done}/
            {player.exporting.total}
          </span>
          <button className="asm-export-cancel" onClick={player.cancelExport}>
            Cancel
          </button>
        </div>
      ) : (
        <div className="ed-modes">
          <button
            className="asm-export-video"
            disabled={!canVideo || player.checking || !!player.jam || !motion.tracks.length}
            title={canVideo ? "Save it as a video" : "This browser can't record video"}
            onClick={() => player.exportAs("video")}
          >
            Export video
          </button>
          <button
            className="asm-export-gif"
            disabled={player.checking || !!player.jam || !motion.tracks.length}
            title="Save it as an animated GIF"
            onClick={() => player.exportAs("gif")}
          >
            Export GIF
          </button>
        </div>
      )}
      <div className="ed-actions">
        {player.playing ? (
          <button className="ed-primary asm-animate-pause" title="Hold it where it is" onClick={player.pause}>
            ❚❚ Pause
          </button>
        ) : (
          <button
            className="ed-primary asm-animate-play"
            disabled={!!player.exporting || !motion.tracks.length}
            onClick={player.play}
          >
            ▶ Play
          </button>
        )}
        {(player.playing || player.time > 0) && (
          <button className="asm-animate-stop" title="Back to the start" onClick={() => player.seek(0)}>
            ■ Stop
          </button>
        )}
        <button className="asm-animate-close" title="Close, and put every part back" onClick={player.close}>
          Close
        </button>
      </div>
    </DraggableDialog>
  );
}

/** A key's new time, dragged to where it shows at `at`: kept between its
 *  neighbours. What a gravity stretch before it added comes off again. */
function between(keys: MotionKey[], i: number, at: number, times?: number[]): number {
  const shift = times ? times[i] - keys[i].t : 0;
  const lo = i > 0 ? keys[i - 1].t : 0;
  const hi = i + 1 < keys.length ? keys[i + 1].t : Infinity;
  return Math.round(Math.min(hi, Math.max(lo, at - shift)) * 100) / 100;
}

/** One row of the timeline: what it is, its value now, and its keys. */
function Row({
  icon,
  name,
  value,
  problem,
  repeats,
  times,
  fixed,
  seconds,
  now,
  selected,
  onSelect,
  onSeek,
  onRetime,
  onRemove,
}: {
  icon?: React.ReactNode;
  name: string;
  value: string;
  problem?: string;
  repeats?: boolean;
  times: number[];
  /** Keys whose time isn't theirs to choose. */
  fixed?: boolean[];
  seconds: number;
  now: number;
  selected: boolean;
  onSelect: () => void;
  onSeek: (t: number) => void;
  onRetime?: (i: number, t: number) => void;
  onRemove?: () => void;
}) {
  const lane = useRef<HTMLDivElement>(null);
  const timeAt = (x: number) => {
    const r = lane.current!.getBoundingClientRect();
    return Math.min(seconds, Math.max(0, ((x - r.left) / r.width) * seconds));
  };
  const pct = (t: number) => `${Math.min(100, Math.max(0, (t / seconds) * 100))}%`;
  return (
    <div className={"asm-motion-row" + (selected ? " selected" : "")}>
      <div className="asm-motion-row-head">
        <button type="button" className="asm-motion-row-name" aria-expanded={selected} onClick={onSelect}>
          {icon && <span className="asm-mate-icon">{icon}</span>}
          <span className="asm-mate-type-name">{name}</span>
        </button>
        <span className="asm-motion-value">{value}</span>
        {onRemove && (
          <button type="button" className="bool-operand-x" title="Take it out of the motion" onClick={onRemove}>
            ✕
          </button>
        )}
      </div>
      <div
        className={"asm-motion-lane" + (repeats ? " repeats" : "")}
        ref={lane}
        onPointerDown={(e) => {
          if (e.target === lane.current) onSeek(timeAt(e.clientX));
        }}
      >
        <span className="asm-motion-playhead" style={{ left: pct(now) }} />
        {times.map((t, i) => (
          <button
            key={i}
            type="button"
            className={"asm-motion-dot" + (fixed?.[i] ? " derived" : "")}
            style={{ left: pct(repeats ? ((t % seconds) + seconds) % seconds : t) }}
            title={`${secs(t)}${fixed?.[i] ? ", worked out from the drop" : onRetime ? ". Drag to move it" : ""}`}
            onPointerDown={(e) => {
              e.currentTarget.setPointerCapture(e.pointerId);
            }}
            onPointerMove={(e) => {
              if (!e.currentTarget.hasPointerCapture(e.pointerId) || !onRetime || fixed?.[i]) return;
              const to = timeAt(e.clientX);
              // A press that hardly moves is a click.
              if (Math.abs(to - t) > seconds * 0.01) onRetime(i, to);
            }}
            onClick={() => onSeek(Math.min(seconds, t))}
          />
        ))}
      </div>
      {problem && <p className="ed-warning">{problem}</p>}
    </div>
  );
}

/** The picked track's keys, one a line, or the track it repeats. */
function TrackKeys({
  assembly,
  track,
  player,
  edit,
}: {
  assembly: AssemblyDoc;
  track: MotionTrack;
  player: MotionPlayer;
  edit: (fn: (t: MotionTrack) => MotionTrack, coalesce?: string) => void;
}) {
  const mateOf = (id: string) => assembly.mates.find((m) => m.id === id);
  const mate = mateOf(track.mateId);
  if (!mate) return null;
  const played = player.played?.tracks.get(trackKey(track));
  // Tracks with keys of their own, moving the same kind of way.
  const sources = player.motion!.tracks.filter(
    (t) => t !== track && !t.repeat && isRotation(t.dof) === isRotation(track.dof),
  );
  const repeated = player.motion!.tracks.some((t) => t.repeat && trackKey(t.repeat) === trackKey(track));
  const setKey = (i: number, change: Partial<MotionKey>, coalesce?: string) =>
    edit((t) => ({ ...t, keys: t.keys.map((k, j) => (j === i ? { ...k, ...change } : k)) }), coalesce);
  const canRepeat = sources.length > 0 && !repeated;
  return (
    <div className="asm-motion-keys">
      {(canRepeat || track.repeat) && (
        <PickMenu
          className="asm-motion-repeat"
          title="Its own keys, or the same as another track a while later: the next ball down the same path"
          button={
            <span className="asm-mate-type-name">
              {track.repeat ? `Same as ${mateOf(track.repeat.mateId)?.name ?? "?"}, later` : "Its own keys"}
            </span>
          }
          items={[
            {
              id: "own",
              content: "Its own keys",
              active: !track.repeat,
              onPick: () =>
                track.repeat &&
                edit(({ repeat: _repeat, ...t }) => ({
                  ...t,
                  keys: [{ t: 0, value: played ? String(+played.at(0).toFixed(3)) : "0" }],
                })),
            },
            ...sources.map((s) => {
              const m = mateOf(s.mateId);
              return {
                id: trackKey(s),
                content: `Same as ${m ? trackName(m, s.dof) : "?"}, later`,
                active: !!track.repeat && trackKey(track.repeat) === trackKey(s),
                onPick: () =>
                  edit((t) => ({
                    ...t,
                    keys: [],
                    repeat: { mateId: s.mateId, dof: s.dof, delay: t.repeat?.delay ?? 1 },
                  })),
              };
            }),
          ]}
        />
      )}
      {track.repeat ? (
        <NumberField
          label="Seconds later"
          value={track.repeat.delay}
          onChange={(delay) => edit((t) => ({ ...t, repeat: { ...t.repeat!, delay } }))}
        />
      ) : (
        <>
          {track.keys.map((k, i) => {
            const derived = played?.derived[i];
            const ease = EASES.find((e) => e.ease === (k.ease ?? "linear"))!;
            const isLast = i === track.keys.length - 1;
            return (
              <div key={i} className="asm-motion-keyline">
                <div className="asm-motion-key">
                  <TimeField
                    value={played?.times[i] ?? k.t}
                    derived={derived}
                    onChange={(at) => setKey(i, { t: between(track.keys, i, at, played?.times) })}
                  />
                  <ExprInput
                    aria-label={`Key ${i + 1} value`}
                    value={k.value}
                    onFocus={(e) => {
                      e.target.select();
                      if (played) player.seek(played.times[i]);
                    }}
                    onChange={(e) => setKey(i, { value: e.target.value }, `value:${trackKey(track)}:${i}`)}
                  />
                  <span className="asm-motion-unit">{unitOf(mate, track.dof)}</span>
                  <button
                    type="button"
                    className="bool-operand-x"
                    title="Remove this key"
                    disabled={track.keys.length === 1}
                    onClick={() => edit((t) => ({ ...t, keys: t.keys.filter((_, j) => j !== i) }))}
                  >
                    ✕
                  </button>
                </div>
                {!isLast && (
                  <div className="asm-motion-ease">
                    <PickMenu
                      title={`How it gets to the next key. ${ease.title}`}
                      button={<span className="asm-mate-type-name">{ease.label}</span>}
                      items={EASES.filter((e) => e.ease !== "gravity" || mate.type === "path").map((e) => ({
                        id: e.ease,
                        content: e.label,
                        title: e.title,
                        active: e.ease === ease.ease,
                        onPick: () => setKey(i, { ease: e.ease, ...(e.ease === "gravity" ? {} : { roll: undefined }) }),
                      }))}
                    />
                    {k.ease === "gravity" && (
                      <PickMenu
                        title="How the part goes, which sets how fast it speeds up"
                        button={
                          <span className="asm-mate-type-name">
                            {ROLLS.find((r) => r.roll === (k.roll ?? "solid"))!.label}
                          </span>
                        }
                        items={ROLLS.map((r) => ({
                          id: r.roll,
                          content: r.label,
                          title: r.title,
                          active: r.roll === (k.roll ?? "solid"),
                          onPick: () => setKey(i, { roll: r.roll }),
                        }))}
                      />
                    )}
                  </div>
                )}
              </div>
            );
          })}
          <button type="button" className="asm-motion-add-key" onClick={() => player.addKey(track)}>
            ＋ Key at {secs(player.time)}
          </button>
        </>
      )}
    </div>
  );
}

/** A key's time, kept on Enter or leaving the field. One worked out from a
 *  drop is only shown. */
function TimeField({ value, derived, onChange }: { value: number; derived?: boolean; onChange: (t: number) => void }) {
  const text = String(Math.round(value * 1000) / 1000);
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <span className="asm-motion-at" title={derived ? "Worked out from the drop before it" : "Seconds from the start"}>
      <input
        aria-label="Key time"
        inputMode="decimal"
        value={draft ?? text}
        readOnly={derived}
        onFocus={(e) => e.target.select()}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => {
          const t = Number(draft);
          if (draft !== null && draft.trim() && Number.isFinite(t) && t >= 0 && draft !== text) onChange(t);
          setDraft(null);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
        }}
      />
      s
    </span>
  );
}
