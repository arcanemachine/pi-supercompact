# Agent Instructions

## Workflow

Commit when a task is completed.

Do not push or publish unless explicitly authorized.

## Verification

Run before completion:

```bash
npm run format:check
npm run typecheck
npm run test
npm run build
npm pack --dry-run
```

Verify workflow changes against a running Pi session.

In real runs, check what it costs, not only that it works. The extension makes model calls that the user does not see, and in a long session a single one that misses the prompt cache is expensive. Include a session that has been compacted before, since short, fresh ones hide such problems. This lists the calls:

```bash
jq -r 'select(.type == "usage") | [.timestamp, .kind, "cached", .usage.cacheRead, "not cached", .usage.input + .usage.cacheWrite] | @tsv' "$PI_SESSION_FILE"
```

## Commit style

Use Conventional Commits:

- `feat: add supercompaction command`
- `fix: preserve continuation directive after compaction`
- `docs: clarify steering queue behavior`
