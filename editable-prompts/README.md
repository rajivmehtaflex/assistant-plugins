# Editable Prompts

The **Edit prompt** control in the title bar of a Coding session opens an editor prefilled with the conversation's
latest prompt of yours — words and mentions — and **Send edited prompt** places the revision as a new message the
session's agent answers right away (or queues as a follow-up while the agent works). The transcript is append-only:
the original message stays, so nothing of the conversation's history is lost.

The editor is per conversation (its latest prompt of yours); chat messages and other plugins' sends are not editable.
Only your own typed prompts prefill; a reader without Send can open the editor but not send. The design's per-message
hover Edit needs the transcript's `MessageFoot` token, which ships in a newer Pi Roam than the 1.12.0 this plugin
builds against — the control moves onto the messages themselves when that lands.

## Develop

```sh
npm install --ignore-scripts
npm run format
npm run check
npm test
npm run test:page
```

`npm run test:page` runs the view in a page of a real browser: it needs Chrome or Chromium (`CHROMIUM_BIN` names one it
doesn't find by itself).
