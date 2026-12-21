# DéjàML Research Runtime

Runs Paper Analyst and Code Analyst concurrently, reconciles their validated outputs through Lead Researcher, and applies a deterministic experiment-policy gate without exposing private reasoning.

## Runtime choices

- This package defines the `StructuredModelClient` interface only. The API
  serves it through DéjàML's native provider adapters in
  `@dejaml/agent-runtime` (OpenAI or Anthropic), with separate in-process
  transcripts per run/role.
- OpenClaw is not required and not used: no OpenClaw binary, Gateway, SDK,
  agent, session, or localhost compatibility bridge. The former
  `OpenClaw*StructuredClient` and `HostedModelClient` adapters were removed on
  2026-09-30; `npm run check:native` fails if such a path returns.
- The Lab Agent chooses bounded lab actions through the application loop;
  the Lab Manager owns execution and validates the approved plan.

Curated examples may provide a visible model/dataset/metric target hint to both concurrent analysts. The hint narrows selection but never overrides evidence; either analyst must return `inconclusive` when the target is unsupported.

## Evidence limits

- prioritized paper evidence: 180,000 characters total, 24,000 per page;
- repository evidence: 500,000 transmitted characters and 80 files; ordinary files are capped at 250,000 raw bytes, while notebooks may be up to 10 MiB before outputs are stripped;
- ignore symlinks, data/output/build directories, credential-like files, and binary files;
- strip notebook outputs and redact common token formats;
- cross-check returned page references, repository identity, commit, file paths, and file hashes.

## Verification

```bash
npm run check
```
