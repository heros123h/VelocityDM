# UI-QA01 — Add Download dialog: desktop smoke (manual)

**Status: NOT RUN.** Nobody has run any step in this checklist yet. No app or
browser was started, and no network was used to write it.

`src/ui/windows/add-download-shell.test.mjs` only checks the shape of the JSX
source. It does **not** render anything, open a dialog, or test focus or
top-layer behaviour. This checklist covers the behaviour that test leaves out.
It must be run by hand in the real Windows WebView2 desktop shell.

## Scope (from source as read)

- `src/ui/App.tsx`: the toolbar Add action calls `openAddDialog`. That function
  records the focused element and mounts `AddDownloadWindow` inside a native
  `<dialog>`, then opens it with `showModal()`. Every way of closing the dialog
  (Escape or Cancel) goes through the dialog's `close` event, which runs
  `handleAddDialogClosed`. That function unmounts the window (throwing away the
  draft) and puts focus back on the element that opened the dialog.
- `src/ui/windows/AddDownloadWindow.tsx`: App passes no `onProbe`. So the
  "Check link" button is disabled, a "not connected" notice is shown, and
  nothing calls IPC or the network.

## Preconditions

- [ ] Use a real Windows machine (or VM) with the WebView2 Runtime installed.
- [ ] Use a **dedicated test Windows user profile** with no personal accounts,
      saved credentials, or real download history.
- [ ] Build and start the desktop app from this worktree using the project's
      own documented procedure. This file does not give a launch command, so
      don't make one up. If no procedure is documented, stop and mark the run
      **BLOCKED**.
- [ ] Use English UI (the expected strings below are English).
- [ ] Only enter the reserved, non-resolving test URL
      `https://example.invalid/qa.bin`. Never enter a real or signed link.

## Cases

Record **PASS / FAIL / BLOCKED** and notes for each case. All cases start as
**NOT RUN**.

### QA-1 Open and initial focus — NOT RUN
1. Press Tab until the toolbar Add action has a visible focus ring, then press
   Enter.

Expected:
- A modal titled **"Add download"** appears above the main window, and the
  background is dimmed by the dialog backdrop.
- The **"Download address (URL)"** field is focused, with a caret in an empty
  field.
- The notice reads *"Link checking isn't connected yet, so this window can't
  contact the download engine."*
- **"Check link"** looks disabled. **"Cancel"** is enabled.

### QA-2 Tab focus stays in the dialog — NOT RUN
1. Starting with focus in the URL field, press Tab repeatedly (at least 6
   times), then press Shift+Tab repeatedly.

Expected:
- From the URL field, Tab goes to **Cancel**. The disabled **Check link** is
  skipped.
- Focus never lands on anything behind the dialog: the skip link, title bar,
  sidebar categories, toolbar, or downloads list.
- Shift+Tab from **Cancel** goes back to the URL field.
- Clicking a sidebar category while the dialog is open does nothing (the
  background is inert).
- If focus briefly leaves the web content (for example to the window frame),
  write that down as an observation. It only counts as a FAIL if focus reaches
  a page element behind the dialog.

### QA-3 Escape dismiss — NOT RUN
1. Open the dialog with the keyboard (as in QA-1).
2. With focus in the URL field, press Escape.
3. Open it again, Tab to **Cancel**, press Escape.

Expected:
- One Escape closes the dialog each time. The backdrop goes away and the main
  window responds again.
- No error, toast, or status text appears after it closes.

### QA-4 Focus restoration — NOT RUN
1. Open the dialog with the keyboard from the Add action, then press Escape.
2. Without pressing Tab or clicking, press Enter.
3. Close with the **Cancel** button (click it), then repeat step 2.

Expected:
- After each close, the Add action has focus again, and with keyboard use the
  focus ring is visible on it.
- Step 2 opens the dialog again straight away. This shows focus went back to
  the Add action and not to `<body>` or the first element on the page.
- Cancel and Escape restore focus the same way.

### QA-5 Draft reset — NOT RUN
1. Open the dialog and type `not a url`, then press Tab so the field loses
   focus.
2. Check that an error message appears under the hint and that the field
   border turns the caution colour.
3. Press Escape, then open the dialog again.
4. Type `https://example.invalid/qa.bin`, close with **Cancel**, and open it
   again.

Expected:
- After step 3: the URL field is empty, there is no error message, the border
  is normal, and the status line is empty.
- After step 4: the field is empty again. Nothing from earlier sessions comes
  back (no autofill suggestion dropdown either, because `autoComplete="off"`).

### QA-6 No real probe or backend — NOT RUN
1. Open the dialog and type `https://example.invalid/qa.bin`.
2. Press Enter in the field. Try clicking **Check link**.

Expected:
- Nothing happens. **Check link** stays disabled. The status line never shows
  "Checking link…", "Link checked.", or "Couldn't check this link…".
- No "Link details" section appears.
- No other window, process prompt, firewall prompt, or file save dialog
  appears.
- Optional: if the build under test already exposes WebView2 DevTools, the
  Network panel shows no request to `example.invalid` or any other host. Do
  not change the build just to turn DevTools on.

## Sign-off

| Case | Result | Tester | Date | Notes |
|------|--------|--------|------|-------|
| QA-1 | NOT RUN | | | |
| QA-2 | NOT RUN | | | |
| QA-3 | NOT RUN | | | |
| QA-4 | NOT RUN | | | |
| QA-5 | NOT RUN | | | |
| QA-6 | NOT RUN | | | |
