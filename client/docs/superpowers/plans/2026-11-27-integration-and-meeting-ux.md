# Integration and meeting UX implementation plan

Use subagent-driven development with isolated feature worktrees. Target both integration branches named feat/integration-and-meeting-ux.

- [x] Telegram QR. Extend account-telegram.controller and telegram-client.service with account-bound expiring login attempts. Add locally rendered QR to TelegramIntegration with renewal, password challenge, cancellation and phone fallback. Test lifecycle and ownership.
- [x] Chat permissions. Replace TelegramChats inline layout with an accessible searchable selection dialog and compact CSS module. Exercise filtering, pagination, save, cancel and conflicts.
- [x] Meeting materials. Share the material action and list UI between MeetingFormPage and MeetingBriefPage. Queue source references, files and Drive selections until a new draft has an ID. Exercise partial retry and Drive visibility.
- [x] Report attribution. Extend report history and speaker labels where needed, including single versus session-scoped group edits, count and authorization after live session expiry. Render review controls in ReportTranscript and remove live assignment. Verify conflict and report update behavior.
- [x] Merge verified feature branches, run type checks, lint, affected suites and browser flows. Keep provider and simulator verification results explicit.
