import { useEffect, useRef } from "react";

import { useSeen } from "../../lib/use-seen";
import type { DrawScene, Moment } from "./scenes";

type Props = {
  draw: DrawScene;
  /** How long it takes to play, once, when it is reached. */
  playMs: number;
  /** Whether the parts stand a little apart. */
  open?: boolean;
  /** The part that stands out, if any. Only for drawings that return where their parts are. */
  picked?: number | null;
  onPick?: (part: number | null) => void;
};

/** Moves a value towards its target; true while it is still on its way. */
const towards = (value: number, target: number, step: number): number =>
  Math.abs(target - value) < 0.004 ? target : value + (target - value) * (1 - Math.exp(-step / 130));

/** A line drawing that plays once when it is reached, and is redrawn only while something in it moves. */
export function Model({ draw, playMs, open = false, picked = null, onPick }: Props) {
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const seen = useSeen(canvas, 0.6);
  const live = useRef({ seen, open, picked });
  const wake = useRef<() => void>(() => undefined);
  const spots = useRef<ReturnType<DrawScene>>(undefined);

  useEffect(() => {
    const node = canvas.current;
    const g = node?.getContext("2d");
    if (!node || !g) return;
    const still = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    const now: Moment = { played: live.current.seen ? 1 : 0, open: 0, lit: [0, 0, 0, 0] };
    let frame = 0;
    let last = 0;
    const render = (time: number) => {
      frame = 0;
      const { seen, open, picked } = live.current;
      const step = still ? Infinity : last ? Math.min(64, time - last) : 16;
      last = time;
      now.played = still ? 1 : seen ? Math.min(1, now.played + step / playMs) : 0;
      now.open = towards(now.open, open ? 1 : 0, step);
      now.lit = now.lit.map((value, part) => towards(value, part === picked ? 1 : 0, step));
      const { clientWidth: width, clientHeight: height } = node;
      if (!width || !height) return;
      const ratio = Math.min(3, window.devicePixelRatio || 1);
      if (node.width !== Math.round(width * ratio) || node.height !== Math.round(height * ratio)) {
        node.width = Math.round(width * ratio);
        node.height = Math.round(height * ratio);
      }
      g.setTransform(ratio, 0, 0, ratio, 0, 0);
      spots.current = draw(g, width, height, now);
      const moving =
        (seen && now.played < 1) || now.open !== (open ? 1 : 0) || now.lit.some((value, part) => value !== (part === picked ? 1 : 0));
      if (moving) frame = requestAnimationFrame(render);
      else last = 0;
    };
    wake.current = () => {
      if (!frame) frame = requestAnimationFrame(render);
    };
    wake.current();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => wake.current());
    observer?.observe(node);
    return () => {
      observer?.disconnect();
      if (frame) cancelAnimationFrame(frame);
      wake.current = () => undefined;
    };
  }, [draw, playMs]);

  useEffect(() => {
    live.current = { seen, open, picked };
    wake.current();
  }, [seen, open, picked]);

  const find = (x: number, y: number) => {
    const part = spots.current?.findIndex((spot) => Math.hypot((x - spot.x) / 1.15, y - spot.y) < spot.r) ?? -1;
    return part < 0 ? null : part;
  };
  return (
    <canvas
      ref={canvas}
      className="model"
      aria-hidden="true"
      onPointerMove={(event) => event.pointerType === "mouse" && onPick?.(find(event.nativeEvent.offsetX, event.nativeEvent.offsetY))}
      onClick={(event) => onPick?.(find(event.nativeEvent.offsetX, event.nativeEvent.offsetY))}
      onPointerLeave={(event) => event.pointerType === "mouse" && onPick?.(null)}
    />
  );
}
