# VelocityDM 1.0.0 — Known issues

Release Freeze: Windows x64 candidate-12. These review findings are tracked for v1.0.1 and were not reproduced in candidate QA.

- **Full reload or navigation while a browser handoff is pending.** The old page registration may remain current until the next page registers. In a narrow window, the browser may keep the download or the Add dialog may disappear and the request may need to be repeated. Avoid reloading the app during a browser handoff. If the dialog disappears, check Downloads in both apps before retrying. For v1.0.1, verify the navigation lifecycle on WebView2 and bind invalidation to the registration that was active before navigation.
- **Handoff request identifiers are single-use.** The shipping extension allocates a new ID per attempt; no reuse was observed. A custom Native Messaging integration must not reuse an ID still associated with an outstanding dialog. Track a stronger ownership token for v1.0.1.

The static review found no P0 in its packet. This note is not a replacement for the candidate-12 QA reports.
