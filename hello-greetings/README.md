# Hello Greetings

Adds the `/hi-there <name>` prompt template and a deterministic greeting tool that uses the current India Standard Time (IST).

For example, when the current IST time is 09:30, `/hi-there Mantra` returns exactly:

```text
Hello Mantra Good Morning
```

The greeting periods are 05:00–11:59 Morning, 12:00–16:59 Afternoon, 17:00–20:59 Evening, and 21:00–04:59 Night, all interpreted in `Asia/Kolkata`.

## Use the slash command

Pi Roam's supported custom slash-command mechanism is a prompt template. The ready-to-use template is in `templates/hi-there.md`. Copy it to the project's `.pi/prompts/hi-there.md`, then enter `/hi-there Mantra` in a session working in that project. The plugin's worker facet supplies the direct greeting tool that the template calls.

The tool is deterministic and uses the worker's current clock at the moment it is called; no model-side time estimate is involved. It returns only the greeting text.

## Develop

```sh
npm install --ignore-scripts
npm run format
npm run check
npm test
```
