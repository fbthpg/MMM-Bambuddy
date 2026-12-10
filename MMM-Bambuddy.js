/* global Module, Log */

/* MMM-Bambuddy — MMM-Bambuddy.js
 * Fleet overview from a Bambuddy server: printer name, status, a
 * full-module-width progress bar + numeric percentage, the print name
 * (own indented line, optional), HMS errors in plain English, and
 * camera previews gated by `previewMode`.
 *
 * Layout stability strategy — this module NEVER calls updateDom() after
 * start(). MagicMirror's updateDom() fades and replaces the entire
 * module DOM on every call, which is what makes modules "blink" on
 * refresh. Instead:
 *   - getDom() returns one persistent root element, built once;
 *   - each printer's row (and its preview frame) is a cached DOM node
 *     created on first sight and thereafter updated in place (textContent,
 *     className, inline style widths);
 *   - preview frames animate opacity/height from a JS ticker writing
 *     directly onto the cached nodes.
 * Polls therefore cause zero DOM replacement and zero layout jumps.
 */

Module.register("MMM-Bambuddy", {
	defaults: {
		apiBase: "http://localhost:8000/api/v1", // Bambuddy API base URL
		apiKey: "", // X-API-Key value, leave empty if auth is disabled
		updateInterval: 15 * 1000, // how often to poll Bambuddy
		showOfflinePrinters: true, // set false to hide offline printers entirely
		previewMode: "error", // never | printing | error | always — when camera previews show
		showPrintName: false, // show the name of the file currently being printed
		previewFadeAfterMs: 180000, // fade-out duration once a preview's hidden condition begins
		previewWidth: 220, // camera frame width in px
		previewHeight: 124 // camera frame height in px (default is 16:9-ish)
	},

	// Human-friendly labels + a css class per normalized state.
	stateMeta: {
		online: { label: "Online", className: "bam-online" },
		printing: { label: "Printing", className: "bam-printing" },
		offline: { label: "Offline", className: "bam-offline" },
		error: { label: "Error", className: "bam-error" }
	},

	// Raw firmware states meaning "a job is active or expected" (mirrors
	// JOB_STATES in node_helper.js). Used by previewMode: "printing".
	JOB_STATES: ["RUNNING", "PAUSE", "PREPARE", "SLICING"],

	SHRINK_MS: 600, // height collapse/grow duration
	TICK_MS: 100, // animation ticker interval

	start: function () {
		Log.info(`Starting module: ${this.name}`);
		this.printers = [];
		this.loaded = false;
		this.errorMessage = null;
		// printerId -> row cache (see buildRow). Rows are created once and
		// updated in place forever after — never torn down on refresh.
		this.rowCache = new Map();
		this.frameCache = new Map(); // printerId -> frame entry (see getFrameEntry)
		this._rowOrder = []; // ids in current DOM order, for cheap reorder checks
		this.sendSocketNotification("BAMBUDDY_CONFIG", this.config);

		if (this._ticker) {
			clearInterval(this._ticker);
		}
		this._ticker = setInterval(() => this.tickFrames(), this.TICK_MS);
	},

	stop: function () {
		if (this._ticker) {
			clearInterval(this._ticker);
			this._ticker = null;
		}
		this.frameCache.forEach((entry) => {
			if (entry.objectUrl) {
				URL.revokeObjectURL(entry.objectUrl);
				entry.objectUrl = null;
			}
		});
	},

	getStyles: function () {
		return [this.file("MMM-Bambuddy.css")];
	},

	socketNotificationReceived: function (notification, payload) {
		if (notification === "BAMBUDDY_DATA") {
			this.printers = payload.printers;
			this.loaded = true;
			this.errorMessage = null;
			this.syncRows(payload.printers);
			this.refreshSnapshots();
		} else if (notification === "BAMBUDDY_ERROR") {
			this.errorMessage = payload.message;
			this.loaded = true;
			this.showBanner(`Bambuddy error: ${this.errorMessage}`);
		}
	},

	// Returns the ONE persistent root element. MagicMirror may call this
	// more than once over the module's life (resize, config reload); we
	// hand back the same node every time, so nothing is ever replaced.
	getDom: function () {
		if (!this._root) {
			const root = document.createElement("div");
			root.className = "bambuddy-wrapper";

			this._banner = document.createElement("div");
			this._banner.className = "bambuddy-banner dimmed light small";
			this._banner.style.display = "none";
			root.appendChild(this._banner);

			this._rowsHost = document.createElement("div");
			root.appendChild(this._rowsHost);

			this._root = root;
		}
		return this._root;
	},

	showBanner: function (text) {
		if (!this._banner) {
			return;
		}
		this._banner.textContent = text;
		this._banner.style.display = "";
	},

	hideBanner: function () {
		if (this._banner) {
			this._banner.style.display = "none";
		}
	},

	// ------------------------------------------------------------------
	// Row lifecycle: build once per printer, update in place afterwards.
	// ------------------------------------------------------------------

	syncRows: function (printers) {
		let visible = printers;
		if (!this.config.showOfflinePrinters) {
			visible = printers.filter((p) => p.uiState !== "offline");
		}

		const seen = new Set();
		visible.forEach((printer) => {
			seen.add(printer.id);
			let row = this.rowCache.get(printer.id);
			if (!row) {
				row = this.buildRow(printer);
				this.rowCache.set(printer.id, row);
			}
			this.updateRow(row, printer);
		});

		// Remove rows for printers that disappeared (rare; not a refresh).
		Array.from(this.rowCache.keys()).forEach((id) => {
			if (!seen.has(id)) {
				const row = this.rowCache.get(id);
				if (row.block.parentNode) {
					row.block.parentNode.removeChild(row.block);
				}
				this.rowCache.delete(id);
			}
		});

		// Maintain DOM order cheaply: only re-append when it actually changed.
		const desiredOrder = visible.map((p) => p.id).join(",");
		if (desiredOrder !== this._rowOrder.join(",")) {
			this._rowOrder = visible.map((p) => p.id);
			this._rowOrder.forEach((id) => {
				const row = this.rowCache.get(id);
				if (row && row.block.parentNode !== this._rowsHost) {
					this._rowsHost.appendChild(row.block);
				}
			});
		}

		if (this.errorMessage) {
			this.hideBanner(); // data is flowing again
		}
	},

	buildRow: function (printer) {
		const block = document.createElement("div");
		block.className = "bambuddy-printer";

		// Line 1: printer name, status label, numeric progress.
		const line1 = document.createElement("div");
		line1.className = "bambuddy-line1";

		const nameEl = document.createElement("span");
		nameEl.className = "bambuddy-name";
		line1.appendChild(nameEl);

		const statusEl = document.createElement("span");
		statusEl.className = "bambuddy-status";
		line1.appendChild(statusEl);

		const progressEl = document.createElement("span");
		progressEl.className = "bambuddy-progress";
		line1.appendChild(progressEl);

		block.appendChild(line1);

		// Line 2: full-module-width progress bar (dimmed track always).
		const track = document.createElement("div");
		track.className = "bambuddy-bar-track";
		const fill = document.createElement("div");
		fill.className = "bambuddy-bar-fill";
		track.appendChild(fill);
		block.appendChild(track);

		// Line 3: print file name — own line, slightly indented (optional).
		let printEl = null;
		if (this.config.showPrintName) {
			printEl = document.createElement("div");
			printEl.className = "bambuddy-printname xsmall dimmed italic";
			block.appendChild(printEl);
		}

		// Line 4: HMS errors in plain English.
		const errText = document.createElement("div");
		errText.className = "bambuddy-error-text xsmall dimmed";
		block.appendChild(errText);

		// Line 5: camera preview frame (cached node; ticker owns its size).
		this.syncFrameState(printer.id, this.wantPreview(printer));
		const frame = this.ensureFrame(printer.id);
		block.appendChild(frame);

		return { block, nameEl, statusEl, progressEl, fill, printEl, errText, errKey: "" };
	},

	updateRow: function (row, printer) {
		const meta = this.stateMeta[printer.uiState] || this.stateMeta.offline;

		const className = `bambuddy-printer ${meta.className}`;
		if (row.block.className !== className) {
			row.block.className = className;
		}

		const name = String(printer.name == null ? "" : printer.name);
		if (row.nameEl.textContent !== name) {
			row.nameEl.textContent = name;
		}

		if (row.statusEl.textContent !== meta.label) {
			row.statusEl.textContent = meta.label;
		}

		const pct = this.progressPct(printer);
		const pctText = pct != null ? `${Math.round(pct)}%` : "";
		if (row.progressEl.textContent !== pctText) {
			row.progressEl.textContent = pctText;
		}

		const fillWidth = pct != null ? `${Math.max(0, Math.min(100, pct))}%` : "0%";
		if (row.fill.style.width !== fillWidth) {
			row.fill.style.width = fillWidth;
		}

		if (row.printEl) {
			const printName = String(printer.printName || "");
			if (row.printEl.textContent !== printName) {
				row.printEl.textContent = printName;
			}
		}

		// HMS errors: rebuild the small text node only when the set changes.
		const errKey = this.hmsKey(printer.hmsErrors);
		if (errKey !== row.errKey) {
			row.errKey = errKey;
			while (row.errText.firstChild) {
				row.errText.removeChild(row.errText.firstChild);
			}
			if (printer.hmsErrors && printer.hmsErrors.length > 0) {
				row.errText.appendChild(this.buildHmsErrorList(printer.hmsErrors));
			}
		}

		// Preview visibility transitions (fade start timestamps).
		this.syncFrameState(printer.id, this.wantPreview(printer));
	},

	hmsKey: function (hmsErrors) {
		if (!hmsErrors || hmsErrors.length === 0) {
			return "";
		}
		return hmsErrors.map((e) => e.fullCode || e.code || "").join("|");
	},

	progressPct: function (printer) {
		if (printer.uiState === "printing" && typeof printer.progress === "number") {
			return Math.max(0, Math.min(100, printer.progress));
		}
		return null;
	},

	// Single source of truth for preview visibility. Offline printers are
	// an exit condition in every mode (including "always"); in that case
	// the fade begins at the moment they go offline, per-printer only.
	wantPreview: function (printer) {
		if (!printer.connected) {
			return false;
		}
		switch (String(this.config.previewMode || "error").toLowerCase()) {
			case "never":
				return false;
			case "always":
				return true;
			case "printing":
				return (
					this.JOB_STATES.includes((printer.state || "").toUpperCase()) ||
					printer.uiState === "error"
				);
			case "error":
			default:
				return printer.uiState === "error";
		}
	},

	// Turns the raw HMS error objects (from PrinterStatus.hms_errors) into
	// plain-English text. Bambuddy fills `description` from Bambu Studio's
	// own HMS catalogue; we show it when it's reasonably short, and fall
	// back to a warning glyph otherwise. The full text stays in a title
	// tooltip; CSS truncates each line with an ellipsis.
	buildHmsErrorList: function (hmsErrors) {
		const MAX_DESC = 80;
		const frag = document.createDocumentFragment();
		const seen = new Set();

		hmsErrors.forEach((e) => {
			const key = e.fullCode || e.code || JSON.stringify(e);
			if (seen.has(key)) {
				return;
			}
			seen.add(key);

			let text;
			if (e.description && String(e.description).length <= MAX_DESC) {
				text = String(e.description);
			} else if (e.severity === 1) {
				text = "⚠️ Print stopped";
			} else {
				text = "⚠️";
			}

			const span = document.createElement("span");
			span.className = "bambuddy-hms-item";
			span.textContent = text;
			const code = e.fullCode || e.code;
			span.title = code ? `${text} (HMS ${code})` : text;
			frag.appendChild(span);
		});

		return frag;
	},

	// ------------------------------------------------------------------
	// Preview frame lifecycle: cached nodes + JS-ticker animation.
	// ------------------------------------------------------------------

	getFrameEntry: function (id) {
		if (!this.frameCache.has(id)) {
			this.frameCache.set(id, {
				frame: null, // persistent wrapper div
				img: null, // persistent <img> inside the frame
				objectUrl: null, // current blob URL shown in the img
				inflight: false,
				seen: false, // have we observed this printer before?
				wantVisible: false,
				anim: null // { mode:'show'|'hide', start, fromOpacity, fromHeight }
			});
		}
		return this.frameCache.get(id);
	},

	// Records visibility transitions. A hide transition starts the fade at
	// that moment; a show transition grows the frame back. Only affects the
	// one printer whose condition changed.
	syncFrameState: function (id, want) {
		const entry = this.getFrameEntry(id);
		if (!entry.seen) {
			entry.seen = true;
			entry.wantVisible = want;
			if (want) {
				entry.anim = { mode: "show", start: Date.now(), fromOpacity: 0, fromHeight: 0 };
			}
			return;
		}
		if (entry.wantVisible === want) {
			return;
		}
		entry.wantVisible = want;
		const frameEl = entry.frame;
		const curOpacity = frameEl ? parseFloat(frameEl.style.opacity || "1") : 1;
		const curHeight = frameEl ? parseFloat(frameEl.style.height || "0") : 0;
		if (want) {
			entry.anim = { mode: "show", start: Date.now(), fromOpacity: curOpacity, fromHeight: curHeight };
		} else {
			entry.anim = {
				mode: "hide",
				start: Date.now(),
				fromOpacity: curOpacity,
				fromHeight: isNaN(curHeight) ? this.config.previewHeight : curHeight
			};
		}
	},

	// Creates the persistent frame node once per printer. It lives inside
	// the row's block forever — rows are never torn down on refresh, so
	// frames can't flash or re-decode.
	ensureFrame: function (id) {
		const entry = this.getFrameEntry(id);
		if (!entry.frame) {
			const frame = document.createElement("div");
			frame.className = "bambuddy-frame";
			frame.style.width = `${this.config.previewWidth}px`;
			// Start collapsed; the ticker animates in/out from here.
			frame.style.height = "0px";
			frame.style.opacity = "0";
			frame.style.display = "none";

			const img = document.createElement("img");
			img.className = "bambuddy-snapshot";
			img.alt = "Camera snapshot";
			frame.appendChild(img);

			entry.frame = frame;
			entry.img = img;
		}
		const w = `${this.config.previewWidth}px`;
		if (entry.frame.style.width !== w) {
			entry.frame.style.width = w;
		}
		return entry.frame;
	},

	// The animation engine. Runs independently of MagicMirror's DOM cycle
	// and writes height/opacity directly onto the cached frame nodes, so
	// layout changes are always deliberate and smooth.
	tickFrames: function () {
		if (!this.loaded) {
			return;
		}
		const now = Date.now();
		this.frameCache.forEach((entry, id) => {
			if (!entry.frame) {
				return;
			}

			let opacity = 1;
			let height = this.config.previewHeight;
			let display = "";

			if (entry.anim) {
				const elapsed = now - entry.anim.start;
				if (entry.anim.mode === "hide") {
					// Phase 1: fade out over previewFadeAfterMs.
					// Phase 2: collapse the reserved height over SHRINK_MS.
					const fadeMs = Math.max(1, this.config.previewFadeAfterMs);
					const fromH = entry.anim.fromHeight;
					if (elapsed < fadeMs) {
						opacity = entry.anim.fromOpacity * (1 - elapsed / fadeMs);
						height = fromH;
					} else if (elapsed < fadeMs + this.SHRINK_MS) {
						opacity = 0;
						const p = (elapsed - fadeMs) / this.SHRINK_MS;
						height = fromH * (1 - p);
					} else {
						opacity = 0;
						height = 0;
						display = "none";
						entry.anim = null; // settled: collapsed until next show
					}
				} else {
					// Show: grow opacity + height back to full over SHRINK_MS.
					const p = Math.min(1, elapsed / this.SHRINK_MS);
					opacity = entry.anim.fromOpacity + (1 - entry.anim.fromOpacity) * p;
					height = entry.anim.fromHeight + (this.config.previewHeight - entry.anim.fromHeight) * p;
					if (p >= 1) {
						entry.anim = null; // settled: fully visible, persists
					}
				}
			} else if (!entry.wantVisible) {
				opacity = 0;
				height = 0;
				display = "none";
			}

			const h = `${height}px`;
			if (entry.frame.style.height !== h) {
				entry.frame.style.height = h;
			}
			const o = String(opacity);
			if (entry.frame.style.opacity !== o) {
				entry.frame.style.opacity = o;
			}
			if (entry.frame.style.display !== display) {
				entry.frame.style.display = display;
			}
		});
	},

	// ------------------------------------------------------------------
	// Snapshot fetching: double-buffered blobs, fetched only while the
	// frame is meant to be visible. Fetch failures never hide or remove
	// anything — the last good frame persists until replaced.
	// ------------------------------------------------------------------

	refreshSnapshots: function () {
		(this.printers || []).forEach((printer) => {
			if (printer.snapshotUrl && this.wantPreview(printer)) {
				this.fetchSnapshot(printer);
			}
		});
	},

	fetchSnapshot: function (printer) {
		const entry = this.getFrameEntry(printer.id);
		if (entry.inflight) {
			return;
		}
		entry.inflight = true;

		// Cache-bust every poll; the proxy sets Cache-Control: no-store,
		// but a unique query keeps intermediaries honest too.
		const sep = printer.snapshotUrl.indexOf("?") === -1 ? "?" : "&";
		const url = printer.snapshotUrl + sep + "t=" + Date.now();

		fetch(url, { cache: "no-store" })
			.then((res) => {
				if (!res.ok) {
					throw new Error(`HTTP ${res.status}`);
				}
				return res.blob();
			})
			.then((blob) => {
				const objectUrl = URL.createObjectURL(blob);
				// Decode off-screen first; only swap the visible frame once
				// the new one is fully loaded, so refreshes never flash.
				const probe = new Image();
				probe.onload = () => this.commitSnapshot(printer.id, objectUrl);
				probe.onerror = () => {
					URL.revokeObjectURL(objectUrl);
				};
				probe.src = objectUrl;
			})
			.catch(() => {
				// Stay silent: the frame persists until replaced. No layout
				// change, no broken-image icon — only the hide condition
				// starts a fade.
			})
			.finally(() => {
				entry.inflight = false;
			});
	},

	commitSnapshot: function (id, objectUrl) {
		const entry = this.getFrameEntry(id);
		const oldUrl = entry.objectUrl;
		entry.objectUrl = objectUrl;

		if (!entry.img) {
			this.ensureFrame(id);
		}
		// Swap only after the new frame is fully decoded (probe.onload), so
		// the visible image changes in one paint — never a flash. The img
		// element itself is persistent and attached; nothing re-renders.
		entry.img.src = objectUrl;

		// Release the previous frame once the browser has painted the new one.
		if (oldUrl) {
			setTimeout(() => URL.revokeObjectURL(oldUrl), 2000);
		}
	}
});