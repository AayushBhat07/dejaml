import type { ExplodedLabModel, LayerId, LayerState } from "../../lib/exploded-lab";

type Point = readonly [number, number];

/** Muted greys on the page's own charcoal: brightness is the only signal in the drawing. */
const INK: Record<LayerState, { stroke: string; width: number; dash: number[] }> = {
  waiting: { stroke: "#6d7378", width: 1, dash: [4, 5] },
  removed: { stroke: "#6d7378", width: 1, dash: [2, 5] },
  set: { stroke: "#a9afb3", width: 1.2, dash: [] },
  active: { stroke: "#ffffff", width: 1.6, dash: [] },
  failed: { stroke: "#f0a196", width: 1.6, dash: [] },
};
const PAPER = "#1a1c1e";

export type Frame = {
  /** Turn around the vertical axis, in radians. */
  yaw: number;
  /** 0 is a closed box, 1 is fully apart. */
  apart: number;
  /** 0 to 1, a slow breath on the running blocks. */
  pulse: number;
  selected: LayerId | null;
};

/** Where each layer meets its label, in CSS pixels. */
export type Anchors = Record<LayerId, { x: number; y: number }>;

/** Draws the lab bottom layer first, so nearer plates cover the ones behind them. */
export function drawLab(g: CanvasRenderingContext2D, width: number, height: number, model: ExplodedLabModel, frame: Frame): Anchors {
  const { yaw, apart, pulse, selected } = frame;
  const cos = Math.cos(yaw);
  const sin = Math.sin(yaw);
  const gap = 0.34 + apart * 1.05;
  const level = (index: number) => index * gap + (index ? 0.1 : 0);
  const paperAt = level(4) + 1.15 + apart * 0.35;
  // The box is about 5.7 units wide at any turn; the scale eases in as it closes.
  const scale = Math.min((height - 28) / (paperAt + 0.2 + 2.6), (width - 12) / 5.7, 92);
  const cx = width / 2;
  const cy = height / 2 + (paperAt * scale) / 2;
  const at = (x: number, y: number, z: number): Point => [
    cx + (x * cos - z * sin) * scale,
    cy + (x * sin + z * cos) * scale * 0.42 - y * scale,
  ];

  const ink = (id: LayerId, state: LayerState) =>
    selected === id && state !== "failed" ? { ...INK[state], stroke: "#ffffff", width: 2 } : INK[state];
  const path = (points: readonly Point[], style: { stroke: string; width: number; dash: number[] }, fill: string | null, closed = true) => {
    g.beginPath();
    points.forEach(([x, y], index) => (index ? g.lineTo(x, y) : g.moveTo(x, y)));
    if (closed) g.closePath();
    if (fill) {
      g.fillStyle = fill;
      g.fill();
    }
    g.strokeStyle = style.stroke;
    g.lineWidth = style.width;
    g.setLineDash(style.dash);
    g.stroke();
    g.setLineDash([]);
  };
  const box = (
    [x, y, z]: readonly [number, number, number],
    [a, b, d]: readonly [number, number, number],
    style: { stroke: string; width: number; dash: number[] },
    fill: string = PAPER,
  ) => {
    const corners: ReadonlyArray<readonly [number, number]> = [
      [-a, -d],
      [a, -d],
      [a, d],
      [-a, d],
    ];
    const near = corners
      .map((from, index) => [from, corners[(index + 1) % 4]!] as const)
      .sort(([m, n], [o, q]) => (m[0] + n[0]) * sin + (m[1] + n[1]) * cos - ((o[0] + q[0]) * sin + (o[1] + q[1]) * cos))
      .slice(2);
    for (const [m, n] of near)
      path(
        [at(x + m[0], y, z + m[1]), at(x + n[0], y, z + n[1]), at(x + n[0], y + b, z + n[1]), at(x + m[0], y + b, z + m[1])],
        style,
        fill,
      );
    path(
      corners.map(([m, n]) => at(x + m, y + b, z + n)),
      style,
      fill,
    );
  };
  const farFirst = <T extends { x: number; z: number }>(items: T[]) =>
    items.sort((a, b) => a.x * sin + a.z * cos - (b.x * sin + b.z * cos));
  const stateOf = (id: LayerId) => model.layers.find((layer) => layer.id === id)!.state;

  g.clearRect(0, 0, width, height);
  g.lineJoin = "round";

  // Fixed system image, with a grid on its face.
  const image = ink("image", stateOf("image"));
  box([0, level(0), 0], [2, 0.28, 2], image);
  for (let index = -3; index <= 3; index += 1) {
    const line = { stroke: "#44494d", width: 1, dash: [] };
    path([at(index * 0.5, level(0) + 0.28, -2), at(index * 0.5, level(0) + 0.28, 2)], line, null, false);
    path([at(-2, level(0) + 0.28, index * 0.5), at(2, level(0) + 0.28, index * 0.5)], line, null, false);
  }

  // Verified inputs: one block per package (up to eleven drawn) and one for the dataset.
  const inputs = ink("inputs", stateOf("inputs"));
  box([0, level(1), 0], [2, 0.05, 2], inputs);
  const known = model.packages > 0 || model.dataset;
  const planned = !known && (stateOf("inputs") === "waiting" || stateOf("inputs") === "active");
  const packages = planned ? 7 : Math.min(model.packages, 11);
  const crates = packages + (model.dataset || planned ? 1 : 0);
  const columns = crates > 8 ? 4 : Math.max(2, Math.ceil(crates / 2));
  const rows = Math.max(1, Math.ceil(crates / columns));
  const isDataset = (index: number) => index >= packages;
  farFirst(
    Array.from({ length: crates }, (_, index) => ({
      x: ((index % columns) - (columns - 1) / 2) * (3.8 / columns),
      z: (Math.floor(index / columns) - (rows - 1) / 2) * (3.6 / rows),
      index,
    })),
  ).forEach(({ x, z, index }) =>
    box(
      [x, level(1) + 0.05, z],
      [1.4 / columns, isDataset(index) ? 0.62 : 0.3, 1.1 / rows],
      isDataset(index) && model.dataset ? { ...inputs, stroke: "#ffffff" } : inputs,
    ),
  );

  // The runs: one block per engineer. A running block's height is its share of the CPU limit.
  const runs = ink("runs", stateOf("runs"));
  const floor = level(2) + 0.12;
  box([0, floor, 0], [2, 0.05, 2], runs);
  const blocks = model.runs.length
    ? model.runs
    : [
        { key: "a", state: "waiting" as const, load: 0 },
        { key: "b", state: "waiting" as const, load: 0 },
      ];
  farFirst(blocks.map((block, index) => ({ ...block, x: (index - (blocks.length - 1) / 2) * (3.6 / blocks.length), z: 0 }))).forEach(
    (block) => {
      const active = block.state === "active";
      const tall = active ? 0.2 + 0.4 * Math.max(block.load, pulse * 0.6) : 0.5;
      const style = stateOf("runs") === "removed" ? runs : ink("runs", block.state);
      box(
        [block.x, floor + 0.05, 0],
        [1.4 / blocks.length, tall, 1.5],
        style,
        active ? `rgb(${26 + pulse * 40} ${28 + pulse * 40} ${30 + pulse * 40})` : PAPER,
      );
    },
  );

  // Read-only system: a see-through tray over the runs.
  const system = ink("system", stateOf("system"));
  box([0, level(3) + 0.2, 0], [2, 0.5, 2], system, "rgb(26 28 30 / 55%)");
  box([0, level(3) + 0.7, 0], [1.55, 0.02, 1.55], system, "rgb(26 28 30 / 40%)");

  // No network: the lid, crossed out.
  const network = ink("network", stateOf("network"));
  const lid = level(4) + 0.45;
  box([0, lid, 0], [2, 0.14, 2], network);
  const cross = { ...network, width: network.width + 1 };
  path([at(-0.5, lid + 0.14, -0.5), at(0.5, lid + 0.14, 0.5)], cross, null, false);
  path([at(0.5, lid + 0.14, -0.5), at(-0.5, lid + 0.14, 0.5)], cross, null, false);

  // Guide lines down the near edges while the box is open.
  if (apart > 0.12) {
    for (const [x, z] of [
      [2, 2],
      [-2, 2],
      [2, -2],
    ] as const)
      path([at(x, 0, z), at(x, lid, z)], { stroke: "#565b60", width: 1, dash: [2, 6] }, null, false);
  }

  // The paper lies above the lid. Its number is a solid bar until the study reveals it.
  const paper = ink("paper", stateOf("paper"));
  const sheet = (x: number, z: number) => at(x, paperAt, z);
  path([sheet(-0.95, -1.25), sheet(0.95, -1.25), sheet(0.95, 1.25), sheet(-0.95, 1.25)], paper, PAPER);
  for (const [z, end] of [
    [-0.85, 0.3],
    [-0.5, 0.65],
    [-0.2, 0.65],
    [0.75, 0.65],
  ] as const)
    path([sheet(-0.65, z), sheet(end, z)], { ...paper, width: 1 }, null, false);
  path([sheet(-0.65, 0.12), sheet(0.45, 0.12), sheet(0.45, 0.45), sheet(-0.65, 0.45)], paper, model.revealed ? null : paper.stroke);

  const right = Math.max(...[2, -2].flatMap((x) => [2, -2].map((z) => at(x, 0, z)[0])));
  const anchor = (y: number, x = right) => ({ x, y: at(0, y, 0)[1] });
  return {
    paper: anchor(paperAt, Math.max(...[0.95, -0.95].flatMap((x) => [1.25, -1.25].map((z) => sheet(x, z)[0])))),
    network: anchor(lid + 0.07),
    system: anchor(level(3) + 0.45),
    runs: anchor(floor + 0.1),
    inputs: anchor(level(1) + 0.1),
    image: anchor(level(0) + 0.14),
  };
}

/** Spreads labels so none overlap, moving each as little as possible from its layer. */
export function spreadLabels(wanted: readonly number[], heights: readonly number[], top: number, bottom: number): number[] {
  const centres = [...wanted];
  const space = (index: number) => (heights[index - 1]! + heights[index]!) / 2;
  let floor = top;
  centres.forEach((value, index) => {
    const least = index === 0 ? top + heights[0]! / 2 : floor + space(index);
    centres[index] = Math.max(value, least);
    floor = centres[index]!;
  });
  let ceiling = bottom;
  for (let index = centres.length - 1; index >= 0; index -= 1) {
    const most = index === centres.length - 1 ? bottom - heights[index]! / 2 : ceiling - space(index + 1);
    centres[index] = Math.min(centres[index]!, most);
    ceiling = centres[index]!;
  }
  return centres;
}
