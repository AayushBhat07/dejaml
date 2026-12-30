import { useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from "react";

import { useSeen } from "../../lib/use-seen";
import { RESULTS } from "../live/Completion";

export type Study = {
  name: string;
  /** What the test asks of the program, in everyday words. */
  about: string;
  measures: string;
  /** All three in percent: the paper's number, what the rerun measured, and how far off still counts. */
  paper: number;
  rerun: number;
  allowed: number;
  status: string;
};

/**
 * Real studies whose agents never saw the paper's number. Values and verdicts are copied from the reports in
 * acceptance/blinding/results, linked under the chart. In order: runs 168baafd, d838f9c7, a1fe5e96, 1a387043,
 * 9ae593cb and 890835bd. What each test is about comes from the case files, the reports and the datasets' own pages
 * (UCI Urban Land Cover; ECG200 and GunPoint at timeseriesclassification.com).
 */
export const STUDIES: Study[] = [
  {
    name: "Urban Land Cover",
    about: "Naming what aerial images show",
    measures: "Random forest, accuracy",
    paper: 81.66,
    rerun: 79.88,
    allowed: 1,
    status: "not_reproduced",
  },
  {
    name: "ROCKET, 2nd study",
    about: "Spotting heart attacks in heartbeats",
    measures: "ECG200, mean accuracy",
    paper: 90.6,
    rerun: 90,
    allowed: 0.53,
    status: "not_reproduced",
  },
  {
    name: "r-STSF",
    about: "Spotting heart attacks in heartbeats",
    measures: "ECG200, mean accuracy",
    paper: 89.7,
    rerun: 90.1,
    allowed: 1,
    status: "partially_reproduced",
  },
  {
    name: "ROCKET",
    about: "Spotting heart attacks in heartbeats",
    measures: "ECG200, mean accuracy",
    paper: 90.6,
    rerun: 90.5,
    allowed: 0.53,
    status: "partially_reproduced",
  },
  {
    name: "GCM",
    about: "How often two rain-forecast scores disagree",
    measures: "Weather data, inconsistency rate",
    paper: 96.5,
    rerun: 96.53,
    allowed: 0.1,
    status: "partially_reproduced",
  },
  {
    name: "pyts BOSS",
    about: "Telling a gun draw from a pointed finger",
    measures: "GunPoint, accuracy",
    paper: 100,
    rerun: 100,
    allowed: 2,
    status: "partially_reproduced",
  },
];

const DOMAIN = [77, 102.5] as const;
const TICKS = [80, 85, 90, 95, 100];
const HEADER = 34;
const ROW = 60;

export const gapOf = (study: Study) => Math.round((study.rerun - study.paper) * 100) / 100;
/** A gap in words, such as "1.78 lower". */
const inWords = (gap: number) => (gap === 0 ? "Same" : `${Math.abs(gap)} ${gap < 0 ? "lower" : "higher"}`);
const percent = (value: number) => `${value}%`;
const at = (value: number) => `${((value - DOMAIN[0]) / (DOMAIN[1] - DOMAIN[0])) * 100}%`;

const SORTS = {
  gap: { label: "Difference", compare: (a: Study, b: Study) => Math.abs(gapOf(b)) - Math.abs(gapOf(a)) },
  paper: { label: "Paper's result", compare: (a: Study, b: Study) => b.paper - a.paper },
  name: { label: "Name", compare: (a: Study, b: Study) => a.name.localeCompare(b.name) },
};
type Sort = keyof typeof SORTS;
const SORT_IDS = Object.keys(SORTS) as Sort[];

/** Each study on one line: a tall mark for the paper's number, a block for the rerun, and the distance between them shaded. */
export function ResultsChart() {
  const chart = useRef<HTMLDivElement | null>(null);
  const [sort, setSort] = useState<Sort>("gap");
  const [picked, setPicked] = useState<number | null>(null);
  const [said, setSaid] = useState("");

  // The gaps grow out of the paper's marks once, when the reader first reaches the chart.
  const drawn = useSeen(chart);

  /** Which study is in which row, from the top. Rows stay put in the page and move by transform, so a sort can glide. */
  const order = STUDIES.map((_, index) => index).sort((a, b) => SORTS[sort].compare(STUDIES[a]!, STUDIES[b]!));

  const changeSort = (next: Sort) => {
    setSort(next);
    setSaid(`Sorted by ${SORTS[next].label.toLowerCase()}`);
  };
  const point = (event: PointerEvent<HTMLDivElement>) => {
    const row = Math.floor((event.clientY - event.currentTarget.getBoundingClientRect().top - HEADER) / ROW);
    setPicked(order[row] ?? null);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const last = order.length - 1;
    const now = picked === null ? -1 : order.indexOf(picked);
    const rows: Record<string, number> = {
      ArrowDown: Math.min(last, now + 1),
      ArrowRight: Math.min(last, now + 1),
      ArrowUp: now < 0 ? last : Math.max(0, now - 1),
      ArrowLeft: now < 0 ? last : Math.max(0, now - 1),
      Home: 0,
      End: last,
    };
    const row = rows[event.key];
    if (row !== undefined) {
      const study = STUDIES[order[row]!]!;
      setPicked(order[row]!);
      setSaid(
        `${study.name}: paper's result ${percent(study.paper)}, our result ${percent(study.rerun)}, ${inWords(gapOf(study)).toLowerCase()}, ${RESULTS[study.status]!.label}`,
      );
    } else if (event.key === "Escape" && picked !== null) setPicked(null);
    else if (event.key.toLowerCase() === "s" && !event.metaKey && !event.ctrlKey && !event.altKey)
      changeSort(SORT_IDS[(SORT_IDS.indexOf(sort) + 1) % SORT_IDS.length]!);
    else return;
    event.preventDefault();
  };

  const study = picked === null ? null : STUDIES[picked]!;
  return (
    <div className="dumbbell">
      <div className="dumbbell-bar">
        <div className="dumbbell-key" aria-hidden="true">
          <span data-kind="paper">Paper's result</span>
          <span data-kind="rerun">Our result</span>
          <span data-kind="missed">Our result, too far off</span>
        </div>
        <div className="dumbbell-sort" role="group" aria-label="Sort the studies">
          <span aria-hidden="true">Sort</span>
          {SORT_IDS.map((id) => (
            <button key={id} type="button" aria-pressed={sort === id} onClick={() => changeSort(id)}>
              {SORTS[id].label}
            </button>
          ))}
        </div>
      </div>
      <div
        ref={chart}
        className="dumbbell-chart"
        role="group"
        aria-roledescription="chart"
        aria-label="The paper's result and ours for each study. Arrow keys move between rows, S changes the sort."
        tabIndex={0}
        data-drawn={drawn}
        data-picked={picked !== null}
        style={{ height: HEADER + ROW * STUDIES.length }}
        onPointerMove={point}
        onPointerDown={point}
        onPointerLeave={(event) => event.pointerType !== "touch" && setPicked(null)}
        onBlur={() => setPicked(null)}
        onKeyDown={onKeyDown}
      >
        <div aria-hidden="true">
          <div className="dumbbell-heads">
            <span>Study</span>
            <span>Difference</span>
          </div>
          <div className="dumbbell-grid">
            {TICKS.map((tick) => (
              <span key={tick} style={{ left: at(tick) }}>
                <span>{percent(tick)}</span>
              </span>
            ))}
          </div>
          {STUDIES.map((item, index) => {
            const row = order.indexOf(index);
            const gap = gapOf(item);
            return (
              <div
                key={item.name}
                className="dumbbell-row"
                data-picked={picked === index}
                data-missed={item.status === "not_reproduced"}
                style={{ transform: `translateY(${HEADER + row * ROW}px)`, "--row": row } as CSSProperties}
              >
                <span className="dumbbell-name">
                  <strong>{item.name}</strong>
                  <span>{item.about}</span>
                </span>
                <div className="dumbbell-plot" style={{ "--paper": at(item.paper), "--rerun": at(item.rerun) } as CSSProperties}>
                  {gap !== 0 && (
                    <span
                      className="dumbbell-span"
                      data-side={gap < 0 ? "left" : "right"}
                      style={{ left: at(Math.min(item.paper, item.rerun)), width: `${(Math.abs(gap) / (DOMAIN[1] - DOMAIN[0])) * 100}%` }}
                    />
                  )}
                  <span className="dumbbell-paper" />
                  <span className="dumbbell-rerun" />
                  {/* The lower number is written on the left and the higher on the right, so they never collide. */}
                  <span className="dumbbell-value" data-kind="paper" data-side={gap < 0 ? "right" : "left"}>
                    {percent(item.paper)}
                  </span>
                  <span className="dumbbell-value" data-kind="rerun" data-side={gap < 0 ? "left" : "right"}>
                    {percent(item.rerun)}
                  </span>
                </div>
                <span className="dumbbell-gap">
                  <strong>{inWords(gap)}</strong>
                  <span>{item.status === "not_reproduced" ? "Didn't match" : "Matched"}</span>
                </span>
              </div>
            );
          })}
          {study && (
            <div
              className="dumbbell-card"
              data-missed={study.status === "not_reproduced"}
              data-side={study.paper > 92 ? "left" : "right"}
              style={
                {
                  "--from": (Math.min(study.paper, study.rerun) - DOMAIN[0]) / (DOMAIN[1] - DOMAIN[0]),
                  "--to": (Math.max(study.paper, study.rerun) - DOMAIN[0]) / (DOMAIN[1] - DOMAIN[0]),
                  "--middle": `${HEADER + (order.indexOf(picked!) + 0.5) * ROW}px`,
                } as CSSProperties
              }
            >
              <strong>{study.name}</strong>
              <p>{study.about}</p>
              <p>{study.measures}</p>
              <dl>
                <div data-kind="rerun">
                  <dt>Our result</dt>
                  <dd>{percent(study.rerun)}</dd>
                </div>
                <div data-kind="paper">
                  <dt>Paper's result</dt>
                  <dd>{percent(study.paper)}</dd>
                </div>
                <div>
                  <dt>Difference</dt>
                  <dd>{inWords(gapOf(study))}</dd>
                </div>
                <div>
                  <dt>Allowed</dt>
                  <dd>±{study.allowed}</dd>
                </div>
              </dl>
              <p className="dumbbell-verdict">{RESULTS[study.status]!.label}</p>
            </div>
          )}
        </div>
      </div>
      <div className="visually-hidden">
        <table>
          <caption>What each study measured, in percent</caption>
          <thead>
            <tr>
              {["Study", "What it tests", "Measures", "Paper's result", "Our result", "Difference", "Allowed", "Verdict"].map((head) => (
                <th key={head} scope="col">
                  {head}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {order.map((index) => {
              const item = STUDIES[index]!;
              return (
                <tr key={item.name}>
                  <th scope="row">{item.name}</th>
                  <td>{item.about}</td>
                  <td>{item.measures}</td>
                  <td>{percent(item.paper)}</td>
                  <td>{percent(item.rerun)}</td>
                  <td>{inWords(gapOf(item))}</td>
                  <td>±{item.allowed}</td>
                  <td>{RESULTS[item.status]!.label}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="visually-hidden" role="status">
        {said}
      </p>
    </div>
  );
}
