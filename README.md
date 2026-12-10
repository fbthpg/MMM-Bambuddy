# MMM-Bambuddy

A minimal [MagicMirror²](https://magicmirror.builders/) module showing your 3D printer fleet from [Bambuddy](https://wiki.bambuddy.cool/).

For each printer, shows:

- Printer name
- Current print name / file (optional — see `showPrintName`)
- Status: **Online**, **Printing**, **Offline**, or **Error**
- Print progress (while printing)
- HMS errors in plain English (when Bambuddy provides a description)
- A camera snapshot, when enabled by `previewMode`

## Dependencies / external API

This module depends on the [Bambuddy REST API](https://wiki.bambuddy.cool/reference/api/), which you must be running yourself (Bambuddy is a self-hosted Bambu Lab printer manager). No external key is required beyond your own Bambuddy instance's optional API key.

## Installation

```sh
cd ~/MagicMirror/modules
git clone https://github.com/fbthpg/MMM-Bambuddy.git
cd MMM-Bambuddy
```

No `npm install` is required — the module only uses Node's built-in `fetch`.

## Configuration

Add to `config/config.js`:

```js
{
	module: "MMM-Bambuddy",
	position: "top_right",
	config: {
		apiBase: "http://192.168.1.50:8000/api/v1", // your Bambuddy server
		apiKey: "your-api-key-here",                 // leave "" if auth disabled
		updateInterval: 15 * 1000,                    // poll every 15s
		showOfflinePrinters: true,
		previewMode: "error",                          // never | printing | error | always
		showPrintName: false,                            // show the file being printed
		previewFadeAfterMs: 180000,                        // fade-out duration when hidden
		previewWidth: 220,                                 // camera frame width (px)
		previewHeight: 124                                  // camera frame height (px)
	}
}
```

### Options

| Option                | Type    | Default                             | Description                                            |
| ---------------------- | ------- | ------------------------------------ | -------------------------------------------------------- |
| `apiBase`               | String  | `http://localhost:8000/api/v1`       | Base URL of your Bambuddy API                            |
| `apiKey`                | String  | `""`                                  | `X-API-Key` value. Needs Read Status scope; add Camera scope to allow snapshots. |
| `updateInterval`        | Number  | `15000`                               | Poll interval in ms                                       |
| `showOfflinePrinters`   | Boolean | `true`                                | Set `false` to hide offline printers from the list        |
| `previewMode`           | String  | `"error"`                             | When camera previews are shown: `"never"`, `"printing"` (any active/expected job state, incl. errors), `"error"` (only while a printer is in an error state), or `"always"`. Offline printers are always an exit condition — even in `"always"` mode |
| `showPrintName`         | Boolean | `false`                             | Show the name of the file currently being printed, on its own indented line under the printer name (see version note below) |
| `previewFadeAfterMs`    | Number  | `180000`                              | Fade-out duration once a preview's hidden condition begins (printer goes offline, stops erroring, mode change…). The frame then collapses vertically. Per-printer; while visible, frames persist until replaced |
| `previewWidth`          | Number  | `220`                                 | Camera frame width in px |
| `previewHeight`         | Number  | `124`                                 | Camera frame height in px |

## Getting an API key

See [Bambuddy: API Keys & Webhooks](https://wiki.bambuddy.cool/features/api-keys/). Go to **Settings → API Keys → Create API Key** and enable at minimum **Read Status** (`can_read_status`). This single permission covers both the printer list/status endpoints and minting the short-lived camera token used for error snapshots — no separate camera scope is needed.

## Notes

- All requests to Bambuddy (including the API key) are made from `node_helper.js`, server-side — your API key is never exposed to the browser.
- Camera snapshots require a short-lived token rather than the API key directly (Bambuddy's snapshot/stream routes are built for `<img>`/`<video>` tags, which can't send custom headers). The module mints one automatically via `POST /printers/camera/stream-token`, caches it server-side until shortly before expiry, and proxies the image through its own Express route (`/MMM-Bambuddy/snapshot/:id`), so the browser never sees either the API key or the token.
- **No-flash, no-jump layout:** after start-up this module never calls MagicMirror's `updateDom()` — each printer's row (and its preview frame) is a cached DOM node updated strictly in place (text, classes, inline widths), so polls cause zero DOM replacement and zero fade/blink. Frames are double-buffered (the visible one is replaced only after the next has fully downloaded and decoded), and all size/opacity animation runs on a JS ticker writing directly to the cached nodes. A hidden preview fades over `previewFadeAfterMs` starting at the moment its hidden condition begins, then the reserved space collapses — per printer only. Fetch failures never hide or remove anything; the last good frame persists until replaced.
- **HMS errors in plain English:** each entry in Bambuddy's `hms_errors` list carries a `description` field sourced from Bambu Studio's HMS catalogue (e.g. "Filament ran out. Please load new filament."). The module shows that text when it is reasonably short (≤ 80 chars); otherwise it falls back to a warning glyph (and "⚠️ Print stopped" for severity-1 errors that halt the print). Hovering an error shows the raw HMS code as a tooltip. Descriptions can be `null` on older Bambuddy versions or for notices Bambu publishes no text for — that's expected, not a fault in the module.
- **Print name availability by Bambuddy version:** `showPrintName` resolves the current file via (in order) the full status endpoint, then the compact status route `GET /webhook/printer/{id}/status` (`current_print`), then an archive lookup by `current_archive_id`. The compact status route with `current_print` only exists on recent Bambuddy releases (**v1.3.x and later**; earlier versions, e.g. the v0.2.x line this module was originally verified against, don't expose it). On older versions the column simply stays blank rather than erroring — update Bambuddy if you want print names.
- Status is derived from the real `GET /printers/{id}/status` response: `connected` (bool), `state` (`IDLE` / `RUNNING` / `PAUSE` / `PREPARE` / `SLICING` / `FINISH` / `FAILED` / etc.), and `hms_errors` (a list of error objects, not a single string). These are normalized into `online / printing / offline / error` in `classifyState()` inside `node_helper.js` — tweak that function if your printer reports a state string not covered here. Preview visibility for `previewMode: "printing"` uses the same job-state list (`JOB_STATES`).
- Verified against Bambuddy **v0.2.4.9**'s OpenAPI schema; newer features (`current_print`, `hms_errors[].description`) require v1.3.x+. Endpoint paths and response shapes can change between versions; if something breaks after an update, check `http://your-server:PORT/openapi.json` for the current schema.

## License

MIT