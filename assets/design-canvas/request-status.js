// File-backed request notifications. The host owns status; the browser owns only
// presentation and dismissal, never agent state.
"use strict";
window.createDesignRequestToasts = function ({ container, read, refresh, reportError }) {
	const cards = new Map();
	const seen = new Map();
	const dismissed = new Map();
	let revision = -1;
	let initialized = false;
	let loading = Promise.resolve();
	const labels = { working: "Working", queued: "Request queued", completed: "Request completed", failed: "Request failed", cancelled: "Request cancelled" };
	function animate(element, keyframes, duration) {
		if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return null;
		return element.animate?.(keyframes, { duration, easing: "ease-out" }) ?? null;
	}

	function removeCard(id) {
		const card = cards.get(id);
		if (!card) return;
		clearTimeout(card.timer);
		card.exit?.cancel();
		card.element.remove();
		cards.delete(id);
	}

	function render(request, status = request.status) {
		const { id } = request;
		// A new phase (or a new question) can notify the user again.
		const formID = request.status === "working" ? request.pendingFormIDs?.at(-1) : undefined;
		const phase = formID ? `waiting:${formID}` : request.status;
		if (dismissed.get(id) === phase) return;
		dismissed.delete(id);
		let card = cards.get(id);
		if (!card) {
			const element = document.createElement("div");
			element.className = "gd-request-toast";
			const icon = document.createElement("span");
			icon.className = "gd-request-icon";
			icon.setAttribute("aria-hidden", "true");
			const content = document.createElement("div");
			content.className = "gd-request-content";
			const title = document.createElement("strong");
			const body = document.createElement("small");
			const dismiss = document.createElement("button");
			dismiss.type = "button";
			dismiss.className = "gd-request-dismiss";
			dismiss.textContent = "×";
			dismiss.setAttribute("aria-label", "Dismiss notification");
			dismiss.onclick = () => {
				dismissed.set(id, card.phase);
				removeCard(id);
			};
			const track = document.createElement("div");
			track.className = "gd-request-track";
			track.setAttribute("aria-hidden", "true");
			track.append(document.createElement("i"));
			content.append(title, body, track);
			element.append(icon, content, dismiss);
			container.append(element);
			card = { element, icon, title, body, track, timer: null, exit: null };
			cards.set(id, card);
			animate(element, [{ transform: "translateX(32px)", opacity: 0 }, { transform: "translateX(0)", opacity: 1 }], 220);
		}
		clearTimeout(card.timer);
		card.exit?.cancel();
		card.exit = null;
		if (formID && phase === card.phase) return card;
		card.phase = phase;
		if (formID) status = "waiting";
		card.element.className = `gd-request-toast gd-request-${status}`;
		card.icon.hidden = status === "working";
		card.icon.textContent = status === "completed" ? "✓" : status === "queued" ? "◷" : status === "working" ? "" : "!";
		card.title.textContent = formID ? "Waiting for your input" : labels[status];
		card.body.textContent = formID ? "Answer the agent’s questions in your OpenCode session to continue."
			: status === "queued" ? "Waiting for the agent" : status === "completed" ? "Updated designs are ready." : request.body;
		card.track.hidden = status !== "working";
		return card;
	}

	async function apply(snapshot) {
		if (!snapshot || !Number.isSafeInteger(snapshot.revision) || snapshot.revision <= revision || !Array.isArray(snapshot.requests)) return;
		revision = snapshot.revision;
		const first = !initialized;
		initialized = true;
		const requests = snapshot.requests.filter(request => request && typeof request.id === "string" && Object.hasOwn(labels, request.status) && typeof request.body === "string");
		const ids = new Set(requests.map(request => request.id));
		for (const id of seen.keys()) {
			if (ids.has(id)) continue;
			removeCard(id);
			seen.delete(id);
			dismissed.delete(id);
		}
		// Render queued/working items first, even if a completion needs a slow refresh.
		for (const request of requests) {
			if (["working", "queued"].includes(request.status)) render(request);
		}
		for (const request of requests) {
			const previous = seen.get(request.id);
			seen.set(request.id, request.status);
			if (request.status === "working" || request.status === "queued") {
				continue;
			}
			// Do not replay historical notifications on page load or every SSE reconnect.
			if (first || previous === request.status) continue;
			if (request.status === "completed") {
				render({ ...request, body: "Loading updated designs…" }, "working");
				try { await refresh(); }
				catch (error) {
					// A later snapshot may retry the refresh; never claim completion early.
					seen.set(request.id, "working");
					revision = -1;
					reportError(error);
					continue;
				}
			}
			const card = render(request);
			if (!card) continue;
			card.timer = setTimeout(() => {
				const exit = animate(card.element, [{ transform: "translateY(0)", opacity: 1 }, { transform: "translateY(-20px)", opacity: 0 }], 180);
				card.exit = exit;
				const remove = () => {
					if (cards.get(request.id) !== card || card.exit !== exit) return;
					card.exit = null;
					removeCard(request.id);
				};
				if (exit) exit.finished.then(remove, () => {});
				else remove();
			}, request.status === "completed" ? 1000 : 5000);
		}
	}

	return {
		// Serialize reconnects and file notifications so stale fetches cannot regress cards.
		load() {
			loading = loading.catch(() => {}).then(async () => apply(await read())).catch(reportError);
			return loading;
		},
	};
};
