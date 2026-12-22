import { useEffect, useRef, type ReactNode } from "react";

import type { CampusModel } from "../../lib/campus";
import { explodedLab } from "../../lib/exploded-lab";
import { formatElapsed, type RunView, type TerminalLine } from "../../lib/live-run";
import { RESULTS } from "../live/Completion";
import { ExplodedLab } from "./ExplodedLab";

const AGENT_WORD = { working: "Working", idle: "Waiting", blocked: "Blocked", done: "Done", stopped: "Stopped" } as const;
const TERMINAL_LINES = 14;

/** The lab's last lines, kept scrolled to the newest unless the reader scrolled back. */
function LabOutput({ lines, empty }: { lines: readonly TerminalLine[]; empty: string }) {
  const box = useRef<HTMLPreElement | null>(null);
  const following = useRef(true);
  const newest = lines.at(-1)?.key;
  useEffect(() => {
    if (box.current && following.current) box.current.scrollTop = box.current.scrollHeight;
  }, [newest]);
  return (
    <pre
      className="terminal"
      aria-label="Latest lab output"
      tabIndex={0}
      ref={box}
      onScroll={({ currentTarget: node }) => {
        following.current = node.scrollHeight - node.scrollTop - node.clientHeight < 24;
      }}
    >
      {lines.length ? (
        lines.map((line) => (
          <span key={line.key} className={line.stream === "stderr" ? "terminal-err" : undefined}>
            {line.text}
            {"\n"}
          </span>
        ))
      ) : (
        <span className="terminal-muted">{empty}</span>
      )}
    </pre>
  );
}

/**
 * The default view of a study: the lab itself, with the three numbers, the
 * agents and the lab's own output around it. All of it is derived from the same
 * events and report as the dashboard.
 */
export function LabView({ view, campus, now, children }: { view: RunView; campus: CampusModel; now: number; children?: ReactNode }) {
  const model = explodedLab(view, campus, now);
  const result = campus.ended && campus.status ? campus.status : null;
  const lab = view.labs.find((item) => item.labId === campus.lab?.labId) ?? null;
  // Once the experiment ran, its command stays: later commands only repeat it or clean up.
  const command = lab?.official?.command ?? lab?.current?.text ?? null;
  const lines = lab?.lines.slice(-TERMINAL_LINES) ?? [];
  const latest = (result && RESULTS[result]?.explanation) || campus.feed[0]?.text;
  return (
    <div className="lab-view" data-testid="lab-view">
      <div className="lab-view-main">
        <div className="lab-view-side">
          <div>
            <h2>{result ? (RESULTS[result]?.label ?? result.replaceAll("_", " ")) : campus.currentStage}</h2>
            {latest ? <p className="lab-view-latest">{latest}</p> : null}
          </div>
          <dl className="lab-numbers">
            <div>
              <dt>Paper reports</dt>
              <dd data-testid="lab-paper-value" data-sealed={campus.paper.sealed}>
                {campus.paper.value ?? (campus.paper.sealed ? "Sealed" : "–")}
              </dd>
            </div>
            <div>
              <dt>We measured</dt>
              <dd data-testid="lab-observed-value">{campus.observed.value ?? "–"}</dd>
            </div>
            <div>
              <dt>Difference</dt>
              <dd data-testid="lab-delta-value">{campus.delta.value ?? "–"}</dd>
            </div>
          </dl>
        </div>
        <ExplodedLab model={model} label="The disposable lab" />
      </div>
      {children}
      <div className="lab-view-more">
        <section aria-labelledby="lab-output-title">
          <h3 id="lab-output-title">Lab output{lab?.label ? `, ${lab.label}` : ""}</h3>
          {command ? <p className="lab-command mono">{command}</p> : null}
          <LabOutput lines={lines} empty={lab ? "The lab has not printed anything yet." : "Nothing has run yet."} />
        </section>
        <section aria-labelledby="lab-agents-title">
          <h3 id="lab-agents-title">Agents</h3>
          <ul className="lab-agents">
            {campus.agents.map((agent) => (
              <li key={agent.key} data-state={agent.state}>
                <strong>
                  {agent.name}
                  {agent.label && agent.label !== agent.role ? ` ${agent.label}` : ""}
                </strong>
                <span>{AGENT_WORD[agent.state]}</span>
                {agent.activity ? <p>{agent.activity}</p> : null}
              </li>
            ))}
          </ul>
        </section>
        <section aria-labelledby="lab-events-title">
          <h3 id="lab-events-title">Latest events</h3>
          <ol className="lab-events">
            {campus.feed.map((item) => (
              <li key={item.id}>
                <time>{item.offsetMs === null ? "–" : formatElapsed(item.offsetMs)}</time>
                <span>{item.text}</span>
              </li>
            ))}
          </ol>
        </section>
      </div>
    </div>
  );
}
