# Web APK Installer

Wraps the WebUSB APK Installer `index.html` UI inside a Pi Roam v1.12.0 plugin (`codespace.adb-installer`):

- **In-chat Open card:** Exposes an `open` agent tool whose standalone `toolCard` renders a **Web APK Installer** card with an **Open** button directly inside the chat transcript.
- **Modal pop-up:** Clicking **Open** opens an Elanor `Modal` overlay displaying `index.html` inside a same-origin `<iframe allow="usb" />` (served from `GET /x/codespace.adb-installer/app`).
- **Pop out fallback:** Includes a **Pop out ↗** button in the modal header to open the installer in a dedicated browser window.

## Install & Apply

```bash
pi-roam plugin install /home/codespace/content/pi-roam-exp/adb-installer-plugin
pi-roam apply
```

## Usage

In any Pi Roam chat session, ask `@Pi` to open the Web APK Installer. A card will appear in the chat stream with an **Open** button. Click **Open** to launch the pop-up overlay.

## Development Checks

```bash
npm run check
npm test
```
