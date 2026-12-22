import type { Role } from "./types";

export const ROLE_LABELS: Record<Role, string> = {
  system: "DéjàML",
  paper_analyst: "Paper Analyst",
  code_analyst: "Code Analyst",
  lead_researcher: "Lead Researcher",
  lab_engineer: "Lab Engineer",
  lab_reviewer: "Lab Reviewer",
  result_verifier: "Result Verifier",
  audit_agent: "Audit Agent",
  repository_analyst: "Repository Analyst",
  reproduction_planner: "Reproduction Planner",
  debugger: "Debugger",
  independent_reviewer: "Independent Reviewer",
  supervisor: "Supervisor",
};

export function shortAgentId(agentId: string): string {
  return agentId.startsWith("agt_") ? `agt_${agentId.slice(4, 10)}` : agentId.slice(0, 10);
}

export function roleLabel(role: Role): string {
  return ROLE_LABELS[role];
}
