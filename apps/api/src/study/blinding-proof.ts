import type { AgentRole } from "@dejaml/agent-runtime";
import { type RunStore, sha256Hex } from "@dejaml/run-store";

import { compareRevealed, findValue, lockObservation, type Observation, revealTarget, type SealedTarget, valueForms } from "./blinding.js";
import { SHOWN_ROLES } from "./condition.js";
import { canonicalJson } from "./contract.js";
import type { MultiAgentReport } from "./report.js";
import { DOWNGRADES } from "./verdict.js";

/**
 * Re-checks, from the stored ledger, events and agent histories alone, that a
 * finished study was blinded: an acceptance run passes only if every check
 * holds. Nothing here trusts the study's own flags; each commitment is
 * recomputed and each history is scanned again.
 */
export type BlindingProofCheck = {
  name: string;
  pass: boolean;
  info: string;
  /** The study ended before this could be checked: it did not pass, and nothing was found wrong. */
  notReached?: true;
};

export const BLINDING_ORDER = [
  "target_sealed",
  "agents_started",
  "execution_completed",
  "observation_locked",
  "blind_review_locked",
  "target_revealed",
  "deterministic_comparison",
  "final_status",
] as const;

/** Keys that only the paper's target carries. A blind agent must never receive one. */
const TARGET_KEYS = /"(reportedValue|paperReference|paperValue)"\s*:\s*(?!null)/u;
/** Events that carry what the lab measured, which may legitimately equal the paper's value. */
/**
 * Events that carry what the lab measured or what an Engineer wrote about it. A measurement can equal the
 * paper's value (a faithful match, or a chase that hit it exactly), so these are scanned for target fields only.
 */
const OBSERVED_EVENTS = new Set([
  "lab_output",
  "agent_command",
  "observation_locked",
  "metric_parsed",
  "final_setup_replay",
  "control_rerun",
  "lab_closed",
]);
const SEALED_EVENT_KEYS = ["caseId", "commitment", "metric", "sealedAt"];

export function proveBlinding(input: { store: RunStore; runId: string; report: MultiAgentReport }): BlindingProofCheck[] {
  const { store, runId, report } = input;
  const blinding = report.blinding;
  const records = blinding.records;
  const checks: BlindingProofCheck[] = [];
  const check = (name: string, pass: boolean, info: string, notReached = false): void => {
    checks.push({ name, pass, info, ...(!pass && notReached ? { notReached: true as const } : {}) });
  };
  const first = (phase: string) => records.find((item) => item.phase === phase) ?? null;
  const sealedRecord = first("target_sealed");
  const revealRecord = first("target_revealed");
  const agents = store.ledger.listAgents(runId);
  const events = store.listEvents(runId);
  const unrevealed = revealRecord === null;

  // 1. Sealed before any agent existed, and publicly announced with four fields only.
  // An open study learns its target from the Paper Analyst, who works beside the Repository Analyst, so only later agents can follow the seal.
  const open = report.reviewedTarget === null;
  const sealedBefore = open ? agents.filter((agent) => agent.role !== "paper_analyst" && agent.role !== "repository_analyst") : agents;
  const firstAfterSeal = sealedBefore.map((agent) => agent.createdAt).sort()[0];
  const sealedEvent = events.find((item) => item.type === "target_sealed") ?? null;
  // Every claim the study could test was committed at this moment, whichever one it ended on.
  const fallbackCommitments = (sealedRecord?.record.fallbackCommitments as string[] | undefined) ?? [];
  const sealedCommitments: Array<string | null> = [sealedRecord?.commitment ?? null, ...fallbackCommitments];
  const sealedKeys = sealedEvent ? Object.keys(sealedEvent.publicPayload).sort() : [];
  check(
    open ? "target sealed before any planning, lab or review agent existed" : "target sealed before any agent existed",
    sealedRecord !== null &&
      records[0]?.phase === "target_sealed" &&
      sealedBefore.length > 0 &&
      sealedBefore.every((agent) => agent.createdAt >= sealedRecord.at) &&
      sealedCommitments.includes(blinding.commitment) &&
      JSON.stringify(sealedKeys.filter((key) => key !== "fallbackCommitments")) === JSON.stringify(SEALED_EVENT_KEYS),
    `sealed ${sealedRecord?.at ?? "never"}; first ${open ? "later " : ""}agent ${firstAfterSeal ?? "none"}; public fields ${sealedKeys.join(", ")}`,
    // A paper with no testable claim has nothing to seal: only the Supervisor's closing answer follows the analysts.
    sealedBefore.length === 0 || (sealedRecord === null && sealedBefore.every((agent) => agent.role === "supervisor")),
  );

  // 2. The phases in the one allowed order, each first occurrence after the previous one.
  const firsts = BLINDING_ORDER.map((phase) => first(phase)?.sequence ?? -1);
  const inOrder = firsts.every((sequence, index) => sequence > 0 && (index === 0 || sequence > firsts[index - 1]!));
  const lastObservation = Math.max(
    ...records.filter((item) => item.phase === "observation_locked" || item.phase === "blind_review_locked").map((item) => item.sequence),
  );
  check(
    "commitments recorded in the required order",
    inOrder &&
      revealRecord !== null &&
      revealRecord.sequence > lastObservation &&
      records.filter((item) => item.phase === "target_revealed").length === 1 &&
      records.at(-1)?.phase === "final_status",
    records.map((item) => `${item.sequence}:${item.phase}${item.round ? `#${item.round}` : ""}`).join(" "),
    unrevealed &&
      firsts.filter((sequence) => sequence > 0).every((sequence, index, reached) => index === 0 || sequence > reached[index - 1]!),
  );

  if (fallbackCommitments.length > 0) {
    const moves = records.filter((item) => item.phase === "next_claim");
    const firstRun = records.find(
      (item) => item.phase === "observation_locked" || (item.phase === "execution_completed" && item.record.officialRuns !== 0),
    );
    check(
      "the study moved to another claim only before any official run, in the sealed order",
      moves.every((item, index) => item.commitment === sealedCommitments[index + 1] && item.sequence < (firstRun?.sequence ?? Infinity)) &&
        blinding.commitment === sealedCommitments[moves.length],
      `${sealedCommitments.length} claims sealed; ${moves.length} could not run`,
    );
  }

  // 3. The sealed commitment, recomputed from the revealed payload.
  let target: SealedTarget | null = null;
  let revealProblem = "not revealed";
  if (blinding.reveal && blinding.commitment) {
    try {
      target = revealTarget({ canonical: blinding.reveal.canonical, commitment: blinding.commitment });
      revealProblem = "";
    } catch (error) {
      revealProblem = error instanceof Error ? error.message : String(error);
    }
  }
  check(
    "sealed commitment verified at the reveal",
    target !== null &&
      sha256Hex(blinding.reveal!.canonical) === blinding.commitment &&
      blinding.reveal!.verified &&
      /^[a-f0-9]{64}$/u.test(target.nonce),
    target ? `sha256(canonical) = ${blinding.commitment}; nonce of ${target.nonce.length / 2} bytes` : revealProblem,
    unrevealed,
  );

  // 4. Every locked observation still matches its commitment.
  const observationRecords = records.filter((item) => item.phase === "observation_locked");
  const observations = observationRecords.map((item) => (item.record as { observation?: Observation }).observation ?? null);
  check(
    "observation locked and its commitment recomputes",
    observationRecords.length > 0 &&
      observationRecords.every(
        (item, index) => observations[index] !== null && lockObservation(observations[index]!).commitment === item.commitment,
      ) &&
      blinding.reveal?.observationVerified === true,
    observationRecords
      .map(
        (item, index) =>
          `round ${item.round}: ${item.commitment} observed ${observations[index]?.engineers.map((engineer) => engineer.observedValue).join(", ")}`,
      )
      .join("; "),
    observationRecords.length === 0,
  );

  // 5. Blind roles never held the paper tool.
  const blindAgents = agents.filter((agent) => agent.role !== "paper_analyst");
  const paperReaders = blindAgents.filter((agent) => agent.grants.includes("paper_read_page") || agent.grants.includes("paper_search"));
  check(
    "only the Paper Analyst could read the paper",
    blindAgents.length > 0 && paperReaders.length === 0,
    paperReaders.length
      ? `granted: ${paperReaders.map((agent) => agent.role).join(", ")}`
      : `${blindAgents.length} blind agents without paper tools`,
  );

  // 6. What every blind agent was told before the reveal.
  const forms = target ? valueForms(target.reportedValue, target.metric.unit) : [];
  const leaks: string[] = [];
  const revealAt = revealRecord?.at ?? "9999";
  const scan = (where: string, value: unknown, withForms: boolean): void => {
    const text = JSON.stringify(value);
    if (TARGET_KEYS.test(text)) leaks.push(`${where}: a target field`);
    if (!withForms) return;
    for (const form of forms) {
      if (new RegExp(`(?<![\\d.])${form.replaceAll(".", "\\.")}(?![\\d]|\\.\\d)`, "u").test(text)) {
        leaks.push(`${where}: ${form}`);
        break;
      }
    }
  };
  // The paper's other claims were never revealed, so a leak names no value.
  const otherValues = store.blinding
    .sealedTargets(runId)
    .filter((item) => item.commitment !== blinding.commitment)
    .map((item) => JSON.parse(item.canonical) as SealedTarget);
  const scanOthers = (where: string, value: unknown): void => {
    const text = JSON.stringify(value);
    if (otherValues.some((item) => findValue(item.reportedValue, item.metric.unit, text)))
      leaks.push(`${where}: the value of another sealed claim`);
  };
  let scanned = 0;
  for (const agent of blindAgents) {
    if (agent.createdAt >= revealAt) continue;
    scan(`${agent.role} task`, agent.task, true);
    scanOthers(`${agent.role} task`, agent.task);
    // A sighted study's shown value is a leak by structure, even when the value has no distinctive written form.
    const shownValue = (agent.task as { inputs?: { paperResult?: { value?: unknown } } }).inputs?.paperResult?.value;
    if (target && shownValue === target.reportedValue) leaks.push(`${agent.role} task: the paper's value as paperResult`);
    for (const turn of store.ledger.listTurns(agent.id)) {
      const role = (turn.message as { role?: string }).role;
      if (role === "assistant" || turn.createdAt >= revealAt) continue;
      scanned += 1;
      // A tool result may carry what the lab measured, which can equal the paper's value.
      scan(`${agent.role} turn ${turn.sequence}`, turn.message, role !== "tool");
      if (role !== "tool") scanOthers(`${agent.role} turn ${turn.sequence}`, turn.message);
    }
  }
  check(
    "no blind agent received the paper's value or tolerance before the reveal",
    target !== null && scanned > 0 && leaks.length === 0,
    `${scanned} received messages scanned; ${
      forms.length ? `forms ${forms.join(", ")}` : "the value has no distinctive written form, so only target fields were scanned"
    }${leaks.length ? `; leaks: ${leaks.join("; ")}` : ""}`,
    unrevealed && leaks.length === 0,
  );

  // 7. What the browser received before the reveal.
  const revealIndex = events.findIndex((item) => item.type === "target_revealed");
  const before = revealIndex < 0 ? events : events.slice(0, revealIndex);
  const eventLeaks = leaks.length;
  for (const item of before)
    scan(`event ${item.sequence} ${item.type}`, { summary: item.summary, payload: item.publicPayload }, !OBSERVED_EVENTS.has(item.type));
  check(
    "no event before the reveal carried the paper's value",
    revealIndex > 0 && leaks.length === eventLeaks,
    `${before.length} events before the reveal${leaks.length > eventLeaks ? `; leaks: ${leaks.slice(eventLeaks).join("; ")}` : ""}`,
    unrevealed && leaks.length === eventLeaks,
  );

  // 8. The execution projection.
  check(
    "agents and labs saw the execution projection",
    blinding.projection !== null && /^[a-f0-9]{64}$/u.test(blinding.projection.sha256),
    blinding.projection
      ? `projection ${blinding.projection.sha256} of manifest ${blinding.projection.originalManifestSha256}; notebooks stripped: ${
          blinding.projection.notebooksStripped.map((item) => `${item.path} (${item.outputsRemoved} outputs)`).join(", ") ||
          "none in the repository"
        }; documents withheld: ${blinding.projection.documentsWithheld}`
      : "no projection",
    blinding.projection === null && first("execution_completed") === null,
  );

  // 9. The comparison, recomputed in code from the revealed value and the locked observation.
  const comparison = blinding.comparison;
  const compareRecord = first("deterministic_comparison")?.record as { comparison?: unknown; blindVerdicts?: string[] } | undefined;
  // A rejected or failed run is revealed too, but leaves no accepted number: the recorded comparison is then empty.
  const nothingToCompare = comparison === null && (unrevealed || compareRecord?.comparison === null);
  const lockedValues = observations.flatMap(
    (item) =>
      item?.engineers.flatMap((engineer) => [engineer.observedValue, ...(engineer.repeats ?? []).map((repeat) => repeat.observedValue)]) ??
      [],
  );
  // Schema 2 compares every run of the representative engineer; schema 1 one value. Each compared value must be a locked one.
  const compared = comparison?.observedValues ?? (comparison ? [comparison.observed] : []);
  let recomputed: ReturnType<typeof compareRevealed> | null = null;
  try {
    recomputed = target && comparison ? compareRevealed(target, comparison.observedValues ?? comparison.observed) : null;
  } catch {
    recomputed = null;
  }
  check(
    "comparison recomputes from the revealed target and the locked observation",
    recomputed !== null &&
      comparison !== null &&
      compared.length > 0 &&
      compared.every((value) => lockedValues.includes(value)) &&
      recomputed.observed === comparison.observed &&
      recomputed.rule === comparison.rule &&
      recomputed.absoluteDelta === comparison.absoluteDelta &&
      recomputed.withinTolerance === comparison.withinTolerance &&
      recomputed.reported === report.result.paperValue &&
      recomputed.tolerance === report.result.tolerance,
    comparison
      ? `|${comparison.observed} − ${comparison.reported}| = ${comparison.absoluteDelta}, tolerance ${comparison.tolerance}${
          comparison.intervalHalfWidth !== undefined ? `, interval ±${comparison.intervalHalfWidth} over ${compared.length} runs` : ""
        }, within: ${comparison.withinTolerance}`
      : "no accepted measurement to compare",
    nothingToCompare,
  );

  // 10. The blind verdicts were locked first, and nothing raised the status.
  const finalRecord = first("final_status");
  const finalStatus = (finalRecord?.record as { status?: string } | undefined)?.status;
  const computed = report.result.computedStatus;
  const blindVerdicts = comparison?.blindVerdicts ?? compareRecord?.blindVerdicts ?? [];
  check(
    "blind verdicts locked before the reveal; the status was only ever lowered",
    blindVerdicts.length > 0 &&
      finalStatus === report.result.status &&
      (report.result.status === computed || DOWNGRADES[computed].includes(report.result.status)),
    `blind verdicts ${blindVerdicts.join(", ") || "none"}; computed ${computed}; final ${report.result.status}`,
    unrevealed && comparison === null,
  );

  // 11. The study condition: the execution agents were shown exactly what it allows, and nothing else.
  // A sighted study fails check 6 by design; this check says what it showed instead.
  const visibility = report.condition?.targetVisibility ?? "blind";
  const shown = report.condition?.shown ?? null;
  const recorded = (first("agents_started")?.record as { condition?: { shownValueSha256?: string | null } } | undefined)?.condition;
  const shownTo = blindAgents
    .filter((agent) => agent.createdAt < revealAt && SHOWN_ROLES.has(agent.role as AgentRole))
    .map((agent) => (agent.task as { inputs?: { paperResult?: { value?: unknown } } }).inputs?.paperResult?.value ?? null);
  const anyShown = blindAgents.some((agent) => (agent.task as { inputs?: { paperResult?: unknown } }).inputs?.paperResult !== undefined);
  // Before a reveal the report withholds the number, so the check uses the sealed target and what the agents got, and prints neither.
  const row = target ? null : store.blinding.sealedTarget(runId);
  const sealed = target ?? (row ? (JSON.parse(row.canonical) as SealedTarget) : null);
  const value = target ? shown?.value : shownTo[0];
  let conditionOk: boolean;
  let conditionInfo: string;
  if (visibility === "blind") {
    conditionOk = !anyShown;
    conditionInfo = anyShown ? "a blind study showed an agent a paper result" : "blind: no agent was shown a paper result";
  } else {
    const hashOk = sealed !== null && recorded?.shownValueSha256 === sha256Hex(canonicalJson({ value, salt: sealed.nonce }));
    const kindOk =
      (!target || shown?.kind === (visibility === "decoy" ? "decoy" : "true")) &&
      (visibility === "decoy" ? value !== sealed?.reportedValue : value === sealed?.reportedValue);
    if (!target && shownTo.length === 0) {
      conditionOk = !anyShown;
      conditionInfo = `${visibility}: the study ended before any execution agent started`;
    } else {
      conditionOk = hashOk && kindOk && shownTo.length > 0 && shownTo.every((item) => item === value);
      const what = target
        ? `${shown?.value ?? "nothing"} (${shown?.kind ?? "none"}${shown?.direction ? `, ${shown.direction}` : ""})`
        : "a number (withheld: the target was not revealed)";
      conditionInfo = `${visibility}: shown ${what} to ${shownTo.length} execution agent(s); hash ${hashOk ? "matches" : "does not match"} the pre-start record`;
    }
  }
  check("execution agents saw only what the study condition allows", conditionOk, conditionInfo);
  return checks;
}
