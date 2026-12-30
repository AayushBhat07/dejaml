import { useEffect, useId, useRef, useState, type PointerEvent } from "react";

import { LAYER_PARTS, type ExplodedLabModel, type LayerId, type LayerState } from "../../lib/exploded-lab";
import { drawLab, spreadLabels, type Frame } from "./draw";

const STATE_WORD = {
  waiting: "Not made yet",
  active: "In use",
  set: "In place",
  failed: "Problem",
  removed: "Was in place, the lab is now destroyed",
} as const;

/** How long a layer takes to fade from one look to the next. */
const FADE_MS = 520;

type Look = { state: LayerState; revealed: boolean };

const reducedMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

/**
 * The lab, taken apart. The study opens and closes it; the slider lets the
 * reader do it instead, and dragging turns it. Labels are real text beside the
 * canvas, joined to their layers by lines.
 */
export function ExplodedLab({ model, label, controls = true }: { model: ExplodedLabModel; label: string; controls?: boolean }) {
  const stage = useRef<HTMLDivElement | null>(null);
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const list = useRef<HTMLUListElement | null>(null);
  const lines = useRef<SVGSVGElement | null>(null);
  const sliderId = useId();
  const [selected, setSelected] = useState<LayerId | null>(null);
  const [byHand, setByHand] = useState<number | null>(null);
  const apart = byHand ?? model.openness;
  const picked = model.layers.find((layer) => layer.id === selected && layer.state !== "failed") ?? null;

  // The draw loop reads the latest props from here, and runs only while something moves.
  const live = useRef({ model, selected, apart, yaw: 0.72, shown: apart });
  live.current = { ...live.current, model, selected, apart };
  const wake = useRef<() => void>(() => undefined);

  useEffect(() => {
    const node = canvas.current;
    const g = node?.getContext("2d");
    if (!node || !g) return;
    let frame = 0;
    let last = 0;
    const still = reducedMotion();
    // What each layer looked like in the last frame, and the fades under way.
    const looks = new Map<LayerId, Look>();
    const fades = new Map<LayerId, { from: Look; start: number }>();
    const render = (time: number) => {
      frame = 0;
      const state = live.current;
      const step = last ? Math.min(64, time - last) : 16;
      last = time;
      const distance = state.apart - state.shown;
      state.shown = still || Math.abs(distance) < 0.002 ? state.apart : state.shown + distance * (1 - Math.exp(-step / 190));

      const width = node.clientWidth;
      const height = node.clientHeight;
      if (!width || !height) return;
      const ratio = Math.min(2, window.devicePixelRatio || 1);
      if (node.width !== Math.round(width * ratio) || node.height !== Math.round(height * ratio)) {
        node.width = Math.round(width * ratio);
        node.height = Math.round(height * ratio);
      }
      g.setTransform(ratio, 0, 0, ratio, 0, 0);
      for (const { id, state: now } of state.model.layers) {
        const look = { state: now, revealed: id === "paper" && state.model.revealed };
        const was = looks.get(id);
        if (was && !still && (was.state !== look.state || was.revealed !== look.revealed)) fades.set(id, { from: was, start: time });
        looks.set(id, look);
      }
      const changing: Frame["changing"] = {};
      for (const [id, { from, start }] of fades) {
        const part = Math.min(1, Math.max(0, (time - start) / FADE_MS));
        if (part === 1) fades.delete(id);
        else changing[id] = { ...from, progress: part * part * (3 - 2 * part) };
      }
      const anchors = drawLab(g, width, height, state.model, {
        yaw: state.yaw,
        apart: state.shown,
        pulse: state.model.running && !still ? (1 - Math.cos(time / 700)) / 2 : 0.5,
        selected: state.selected,
        changing,
      });

      // Labels sit beside the drawing on wide screens, and are a plain list under it on narrow ones.
      const labels = [...(list.current?.children ?? [])] as HTMLElement[];
      const beside = list.current !== null && getComputedStyle(list.current).position === "absolute";
      if (beside && lines.current) {
        const left = list.current!.offsetLeft;
        const centres = spreadLabels(
          state.model.layers.map((layer) => anchors[layer.id].y),
          labels.map((item) => item.offsetHeight + 6),
          0,
          height,
        );
        labels.forEach((item, index) => {
          item.style.transform = `translateY(${Math.round(centres[index]! - item.offsetHeight / 2)}px)`;
          const anchor = anchors[state.model.layers[index]!.id];
          const elbow = left - 26;
          lines.current!.children[index]?.setAttribute(
            "points",
            `${anchor.x + 6},${anchor.y} ${Math.max(anchor.x + 6, elbow - 20)},${anchor.y} ${elbow},${centres[index]} ${left - 6},${centres[index]}`,
          );
        });
      } else {
        labels.forEach((item) => (item.style.transform = ""));
      }
      if (fades.size || state.shown !== state.apart || (state.model.running && !still)) frame = requestAnimationFrame(render);
      else last = 0;
    };
    wake.current = () => {
      if (!frame) frame = requestAnimationFrame(render);
    };
    wake.current();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => wake.current());
    if (stage.current) observer?.observe(stage.current);
    void document.fonts?.ready.then(() => wake.current());
    return () => {
      observer?.disconnect();
      if (frame) cancelAnimationFrame(frame);
      wake.current = () => undefined;
    };
  }, []);

  useEffect(() => wake.current());

  const drag = useRef<{ x: number; yaw: number } | null>(null);
  const onPointerDown = (event: PointerEvent<HTMLCanvasElement>) => {
    drag.current = { x: event.clientX, yaw: live.current.yaw };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const onPointerMove = (event: PointerEvent<HTMLCanvasElement>) => {
    if (!drag.current) return;
    live.current.yaw = drag.current.yaw + (event.clientX - drag.current.x) * 0.006;
    wake.current();
  };
  const onPointerEnd = () => {
    drag.current = null;
  };

  return (
    <section className="xlab" aria-label={label} data-testid="exploded-lab" data-openness={model.openness}>
      <div className="xlab-stage" ref={stage}>
        <canvas
          ref={canvas}
          aria-hidden="true"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerEnd}
          onPointerCancel={onPointerEnd}
        />
        <svg className="xlab-lines" ref={lines} aria-hidden="true">
          {model.layers.map((layer) => (
            <polyline key={layer.id} data-state={layer.state} data-selected={selected === layer.id} />
          ))}
        </svg>
        <ul className="xlab-labels" ref={list}>
          {model.layers.map((layer) => (
            <li key={layer.id} data-testid={`layer-${layer.id}`} data-state={layer.state}>
              <button
                type="button"
                aria-pressed={selected === layer.id}
                onClick={() => setSelected((current) => (current === layer.id ? null : layer.id))}
              >
                <strong>{layer.title}</strong>
                <span className="visually-hidden">. {STATE_WORD[layer.state]}. </span>
                <span className="xlab-detail">{layer.detail}</span>
              </button>
            </li>
          ))}
        </ul>
      </div>
      {controls ? (
        <div className="xlab-controls">
          <label htmlFor={sliderId}>Take the lab apart</label>
          <input
            id={sliderId}
            type="range"
            min="0"
            max="100"
            value={Math.round(apart * 100)}
            onChange={(event) => setByHand(Number(event.target.value) / 100)}
          />
          {byHand !== null ? (
            <button type="button" className="link-button" onClick={() => setByHand(null)}>
              {model.illustration ? "Put it back" : "Follow the study"}
            </button>
          ) : null}
        </div>
      ) : null}
      {picked ? (
        <div className="xlab-parts" role="status" data-testid="layer-parts">
          <h3>{picked.title}</h3>
          <ol>
            {LAYER_PARTS[picked.id].map((part) => (
              <li key={part.name}>
                <strong>{part.name}</strong> {part.text}
              </li>
            ))}
          </ol>
        </div>
      ) : controls ? (
        <p className="xlab-hint">Drag to turn it. Click a layer to see its parts.</p>
      ) : null}
    </section>
  );
}
