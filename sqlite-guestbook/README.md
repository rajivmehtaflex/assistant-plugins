# SQLite Guestbook

A small Pi Roam plugin for notes shared inside one session. It stores one Guestbook entry Thing per note in Pi Roam's
SQLite-backed Things store, so normal session access rules and live updates apply.

## Open the Guestbook

- People who can send messages can open it from the **Guestbook** button below the composer.
- Session readers who do not have a composer can open the same popup from the page title bar.
- The popup is read-only for Viewers. Participants can add notes up to 500 characters. Notes cannot be edited or deleted
  in this first version.
- Each session has its own list. The plugin is available across the Pi where it is installed, but it does not change any
  Place's **Opens with** choice.

## Install on the stage Pi

From the workspace root, install the folder source and apply it:

```sh
pi-roam plugin install ./sqlite-guestbook --yes
pi-roam --pi stage apply
pi-roam --pi stage plugin list --json
```

The source is registered for the whole stage Pi. Consumers can use the composer/header launchers wherever sessions are
shown; no Place default app needs to be changed.

## Develop

```sh
npm install --ignore-scripts
npm run format
npm run check
npm test
npm run test:page
```

`npm run test:page` uses Chrome or Chromium. Set `CHROMIUM_BIN` if the test runner cannot find it automatically.
