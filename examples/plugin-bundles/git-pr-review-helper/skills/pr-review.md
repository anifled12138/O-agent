# Review a pull request

1. Confirm the base commit, change intent and affected packages. Generate a unified diff against the merge base and redact secrets.
2. Pass the diff as `diffText` to `analyze_diff_risk`. Check each finding against the full file and its callers. Inspect omitted or binary files separately.
3. Follow the returned checklist. Reproduce the old failure and run the relevant tests on the proposed change. Record commands and outcomes.
4. Report blockers first with file, line, impact and a concrete fix. List unverified assumptions and remaining test gaps even when the score is low.
