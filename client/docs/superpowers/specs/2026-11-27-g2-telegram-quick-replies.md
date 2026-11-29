# Telegram quick replies during a live meeting

Implement the four states of LensMessage.dc.html on the G2 display (576 × 288 logical pixels). The live meeting owns the microphone, audio transport and elapsed time throughout. Telegram owns only the foreground display and gestures while its card or reply screen is active. Closing it restores the current meeting state and elapsed time.

- L13 displays the sender, message and press-to-reply card. During a visible meeting hint, L14 displays a queued-message count and preserves the hint. Present the waiting card when the hint clears.
- L15 displays the recipient, position and selectable reply rows. Swipe to navigate; press to choose. Populate from the authenticated notification and options API. Preserve selection as contextual options arrive, and allow the supplied quick replies when generation fails.
- L16 uses the supplied confirmation layout, selected text in the outlined card and swipe-down undo for five seconds. Delay the reply request until the window closes. Undo returns to selection without sending. Distinguish pending, confirmed and failed delivery in the status line. Keep newer incoming messages queued during this interaction.
- Consume telegram.message SSE with the device bearer and deduplicate replayed IDs after reconnect. Dispose subscriptions and timers when the device session ends. Send a selected fixed reply with its revision or a contextual reply with its draft ID and text. Avoid duplicate dispatch. After an uncertain response retain the original payload for explicit retry.
- Reuse the existing G2 text layout and localization. Verify long Cyrillic strings within screen bounds. Test gestures, queue ordering, reconnection, cancellation and failure using synthetic notifications. On the simulator exercise the live recording path and check that audio packets continue across notification, selection, undo and confirmation.

A swipe on the incoming card opens meeting actions; End meeting requires confirmation and capture continues until confirmation. Reply options include Back to meeting.
