# JunctionAI UI

Unified global Pi Roam UI plugin with zero core patches:

- Overrides `--semantic-dimension-radius-small` to `14px` via CSSOM (100% CSP-safe).
- Replaces visible Pi marks (`TitleBarView`, `RailFootView`, and inline `<PiMark />` SVGs) with the embedded JunctionAI icon (CSP-safe data URI).
- Rebrands `document.title` and the browser tab favicon to **JunctionAI**.
- Adds a **hover fade-in/out Copy prompt button** underneath every user prompt bubble (`[data-transcript-user]`), showing a brief green **✓ Copied** confirmation.
