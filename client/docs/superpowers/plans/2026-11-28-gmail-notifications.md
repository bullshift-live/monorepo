# Gmail and glasses notification implementation

Use the approved Gmail and glasses notification design as the acceptance criteria.

1. Persist account alert preferences separately from access grants. Validate partial updates, serialize concurrent changes, and publish Telegram eligibility with inbox snapshots. Test mute, re-enable and revoked grants.
2. Add independent Gmail consent, mailbox synchronization, plain-text reading, model-backed summaries, threaded options and idempotent dispatch. Exercise provider behavior with isolated fixtures.
3. Add master and per-service controls, Telegram selection and Gmail filters in Integrations for web and Companion. Test configuration and recovery.
4. Extend the glasses inbox, home and recording flows for both providers. Test rotation, counts, original reading, confirmations and recording continuity.
5. Build both worktrees, run regression and integration checks, inspect diffs, and open feature PRs against dev. Report what requires live mailbox consent or hardware verification.
