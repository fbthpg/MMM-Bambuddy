/* MMM-Bambuddy — node_helper.js
 * Polls the Bambuddy REST API server-side (so the API key never reaches
 * the browser) and pushes a compact printer list to the front-end module.
 */

const NodeHelper = require("node_helper");

// Raw firmware states that mean "a print job is active or expected".
// Used by previewMode: "printing" — the preview shows for any of these,
// plus anything classifyState() has already marked as an error.
const JOB_STATES = ["RUNNING", "PAUSE", "PREPARE", "SLICING"];

module.exports = NodeHelper.create({
	start: function () {
		this.config = null;
		this.pollTimer = null;
		this.streamTokenCache = null; // { token, expiresAt }
		this.printNameCache = new Map(); // printerId -> { key, name, failedAt }
		this.setupRoutes();
	},

	stop: function () {
		if (this.pollTimer) {
			clearInterval(this.pollTimer);
			this.pollTimer = null;
		}
	},

	socketNotificationReceived: function (notification, payload) {
		if (notification === "BAMBUDDY_CONFIG") {
			console.log("[MMM-Bambuddy] Received config:", JSON.stringify(payload));
			this.config = payload;

			if (this.pollTimer) {
				clearInterval(this.pollTimer);
			}

			this.fetchAll();
			this.pollTimer = setInterval(() => {
				this.fetchAll();
			}, this.config.updateInterval);
		}
	},

	// Build the headers object, adding X-API-Key only if one was configured.
	authHeaders: function () {
		const headers = { Accept: "application/json" };
		if (this.config.apiKey) {
			headers["X-API-Key"] = this.config.apiKey;
		}
		return headers;
	},

	apiUrl: function (path) {
		return this.config.apiBase.replace(/\/$/, "") + path;
	},

	fetchJson: async function (path) {
		const res = await fetch(this.apiUrl(path), { headers: this.authHeaders() });
		if (!res.ok) {
			throw new Error(`${path} -> HTTP ${res.status}`);
		}
		return res.json();
	},

	// Fetch the printer list, then enrich each entry with per-printer
	// status (progress / HMS), the current print name (if requested),
	// and whether a camera snapshot should be shown.
	// NOTE: the trailing slash on /printers/ matches this Bambuddy
	// version's OpenAPI route (list_printers_api_v1_printers__get).
	fetchAll: async function () {
		try {
			const printers = await this.fetchJson("/printers/");

			const enriched = await Promise.all(
				printers.map((p) => this.enrichPrinter(p))
			);

			this.sendSocketNotification("BAMBUDDY_DATA", {
				printers: enriched,
				fetchedAt: Date.now()
			});
		} catch (err) {
			this.sendSocketNotification("BAMBUDDY_ERROR", {
				message: err.message || String(err)
			});
		}
	},

	enrichPrinter: async function (printer) {
		const result = {
			id: printer.id,
			name: printer.name,
			connected: false,
			state: null, // raw PrinterStatus.state string, e.g. RUNNING/IDLE/FAILED
			progress: null,
			hmsErrors: [],
			printName: null,
			showPreview: false,
			snapshotUrl: null
		};

		// Pull live status (connected/state/progress/hms_errors).
		// PrinterStatus.hms_errors is a list of HMSErrorResponse objects
		// ({code, full_code, severity, description, ...}). We keep the
		// fields the front-end needs to render errors in plain English;
		// Bambuddy sources `description` from Bambu Studio's HMS files.
		let status = null;
		try {
			status = await this.fetchJson(`/printers/${printer.id}/status`);
			result.connected = !!status.connected;
			result.state = status.state || null;
			if (typeof status.progress === "number") {
				result.progress = status.progress;
			}
			if (Array.isArray(status.hms_errors)) {
				result.hmsErrors = status.hms_errors.map((e) => ({
					code: e.code || null,
					fullCode: e.full_code || null,
					description: e.description || null,
					severity: typeof e.severity === "number" ? e.severity : null
				}));
			}
		} catch (err) {
			// Status endpoint failing (printer unreachable, etc.) — fall
			// through to classifyState(), which treats this as offline.
		}

		result.uiState = this.classifyState(result);

		// Visibility is decided front-end-side (it also depends on `connected`,
		// which makes offline an exit condition in every mode). The helper only
		// exposes the proxy URL when previews are enabled at all.
		result.showPreview = this.computeShowPreview(result);
		if (String(this.config.previewMode || "error").toLowerCase() !== "never") {
			result.snapshotUrl = "/" + this.name + "/snapshot/" + printer.id;
		}

		if (this.config.showPrintName) {
			result.printName = await this.resolvePrintName(
				printer.id,
				result.state,
				result.uiState,
				status
			);
		}

		return result;
	},

	// Normalizes the real PrinterStatus fields into one of:
	// online | offline | printing | error
	classifyState: function (enriched) {
		if (enriched.hmsErrors.length > 0) {
			return "error";
		}
		if (!enriched.connected) {
			return "offline";
		}

		const state = (enriched.state || "").toUpperCase();
		if (state === "FAILED") {
			return "error";
		}
		if (state === "RUNNING" || state === "PAUSE" || state === "PREPARE") {
			return "printing";
		}
		// IDLE, FINISH, or unknown-but-connected -> online.
		return "online";
	},

	// Decides whether this printer's camera preview should be shown,
	// per the `previewMode` config flag:
	//   "never"    — no preview, ever.
	//   "error"    — only while the printer is in an error state (default).
	//   "printing" — whenever a job is active or expected (RUNNING/PAUSE/
	//                PREPARE/SLICING) or the printer is in an error state.
	//   "always"   — for every printer, all the time.
	computeShowPreview: function (enriched) {
		const mode = String(this.config.previewMode || "error").toLowerCase();
		switch (mode) {
			case "never":
				return false;
			case "always":
				return true;
			case "printing":
				return (
					JOB_STATES.includes((enriched.state || "").toUpperCase()) ||
					enriched.uiState === "error"
				);
			case "error":
			default:
				return enriched.uiState === "error";
		}
	},

	// Resolves the name of the file currently being printed (or that last
	// failed), for the optional print-name column. Tries, in order:
	//   1. `current_print` straight off the full status endpoint (when a
	//      Bambuddy version provides it — zero extra requests).
	//   2. The compact status route GET /webhook/printer/{id}/status,
	//      which carries `current_print` on recent Bambuddy (v1.3.x+).
	//      Older versions 404 here; we fall through silently.
	//   3. An archive lookup by `current_archive_id`, when present.
	// Results are cached per printer and only re-resolved when the cache
	// key changes (new archive = new print) or after a failed attempt.
	resolvePrintName: async function (printerId, state, uiState, status) {
		const st = (state || "").toUpperCase();
		const active = JOB_STATES.includes(st) || uiState === "error";
		if (!active) {
			return null;
		}

		// 1. Already in the status payload we fetched?
		if (status && typeof status.current_print === "string" && status.current_print) {
			return status.current_print;
		}

		const archiveId = status ? status.current_archive_id : null;
		const key = archiveId != null ? "a:" + archiveId : "live";
		const now = Date.now();
		const cached = this.printNameCache.get(printerId);
		if (
			cached &&
			cached.key === key &&
			(cached.name != null || now - (cached.failedAt || 0) > 60000)
		) {
			return cached.name;
		}

		// 2. Compact webhook status route (recent Bambuddy versions).
		try {
			const compact = await this.fetchJson(`/webhook/printer/${printerId}/status`);
			if (compact && typeof compact.current_print === "string" && compact.current_print) {
				this.printNameCache.set(printerId, { key: key, name: compact.current_print });
				return compact.current_print;
			}
		} catch (err) {
			// Route missing on older Bambuddy, or no active print — try 3.
		}

		// 3. Archive lookup by current_archive_id.
		if (archiveId != null) {
			try {
				const archive = await this.fetchJson(`/archives/${archiveId}`);
				const name =
					(archive && (archive.print_name || archive.filename)) || null;
				this.printNameCache.set(printerId, { key: key, name: name });
				return name;
			} catch (err) {
				// Fall through to the failed-cache entry below.
			}
		}

		this.printNameCache.set(printerId, { key: key, name: null, failedAt: now });
		return null;
	},

	// Mint a short-lived (60 min) camera stream token via the API-key
	// authenticated endpoint. Snapshot/stream routes don't accept
	// X-API-Key directly (they're built for <img>/<video> tags, which
	// can't send custom headers) — they take ?token=... instead.
	// Tokens are cached server-side and reused until shortly before
	// expiry so polling doesn't mint one per request.
	getStreamToken: async function () {
		const now = Date.now();
		if (this.streamTokenCache && this.streamTokenCache.expiresAt > now + 60000) {
			return this.streamTokenCache.token;
		}

		const url = this.apiUrl("/printers/camera/stream-token");
		const res = await fetch(url, {
			method: "POST",
			headers: this.authHeaders()
		});
		if (!res.ok) {
			throw new Error(`stream-token -> HTTP ${res.status}`);
		}
		const data = await res.json();

		this.streamTokenCache = {
			token: data.token,
			expiresAt: now + 50 * 60 * 1000 // refresh 10 min early
		};
		return data.token;
	},

	// Proxies a camera snapshot through this node_helper so the front-end
	// <img> tag never needs to know the API key or the Bambuddy base URL.
	// Exposed at /MMM-Bambuddy/snapshot/:id via this.expressApp below.
	setupRoutes: function () {
		this.expressApp.get("/" + this.name + "/snapshot/:id", async (req, res) => {
			if (!this.config) {
				res.status(503).send("Not configured yet");
				return;
			}
			try {
				const token = await this.getStreamToken();
				const url = this.apiUrl(`/printers/${req.params.id}/camera/snapshot?token=${encodeURIComponent(token)}`);
				const upstream = await fetch(url);
				if (!upstream.ok) {
					res.status(upstream.status).send("Snapshot unavailable");
					return;
				}
				res.set("Content-Type", upstream.headers.get("content-type") || "image/jpeg");
				// The front-end fetches with cache: "no-store"; make sure
				// nothing in between holds a stale frame either.
				res.set("Cache-Control", "no-store");
				const buffer = Buffer.from(await upstream.arrayBuffer());
				res.send(buffer);
			} catch (err) {
				res.status(502).send("Snapshot fetch failed: " + (err.message || err));
			}
		});
	}
});