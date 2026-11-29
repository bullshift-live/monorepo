# Live meeting demo implementation plan

Start with the reusable MeetingFeed and capture lifecycle extracted from VoiceMeetingPanel. Verify existing unit and live failure scenarios before merging.

- Exercise a throttled clock with Playwright fastForward. In use-meeting-capture, derive elapsed seconds from the recording start using performance.now(). Keep calibration timeout independent.
- Implement G2 actions from the approved specification. Test a swipe, an action, continued microphone capture, pause, cancellation and explicit end.
- Extend the live hint event type and render references through MeetingFeed. Cover material excerpts, unavailable evidence and references with no excerpt.
- Reuse MeetingFeed for read-only web viewing. Verify replay, received events, reconnection and absence of capture controls.
- Pull backend main, verify its dev-account.cjs in the isolated e2e-local environment, and run lint, typecheck, unit tests, Playwright, Vite build and Even Hub packaging. Merge verified branches into feat/live-meeting-demo.
