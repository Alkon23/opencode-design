import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

// The canvas scripts run in the browser; these tests evaluate them in a minimal
// fake DOM so the focus-mode message contract is checked without a browser.

const ASSET_DIR = fileURLToPath(new URL("../assets/design-canvas/", import.meta.url));
const read = (name: string) => readFileSync(join(ASSET_DIR, name), "utf8");

type Listener = (event: any) => void;
// postMessage clones its message; the copy also leaves the vm realm's prototypes behind.
const structuredCopy = (message: unknown) => JSON.parse(JSON.stringify(message));
type Rect = { left: number; top: number; width: number; height: number };

class FakeElement {
	localName: string;
	id = "";
	children: FakeElement[] = [];
	parentElement: FakeElement | null = null;
	attributes = new Map<string, string>();
	classes = new Set<string>();
	listeners = new Map<string, Listener[]>();
	style: Record<string, any> = { setProperty(name: string, value: string) { this[name] = value; } };
	dataset: Record<string, string> = {};
	textContent = "";
	title = "";
	hidden = false;
	disabled = false;
	required = false;
	inert = false;
	value = "";
	// Set by the canvas on iframes, the Open in new tab link and the Scale to fit checkbox.
	src = "";
	href = "";
	checked = false;
	rect: Rect = { left: 0, top: 0, width: 0, height: 0 };
	contentWindow: { posted: any[]; postMessage(message: any): void } | null = null;
	doc: FakeDocument;

	constructor(tag: string, doc: FakeDocument) {
		this.localName = tag;
		this.doc = doc;
		if (tag === "iframe") {
			const posted: any[] = [];
			this.contentWindow = { posted, postMessage: (message) => posted.push(structuredCopy(message)) };
		}
	}

	get className() { return [...this.classes].join(" "); }
	set className(value: string) { this.classes = new Set(value.split(/\s+/).filter(Boolean)); }
	get classList() {
		const classes = this.classes;
		return {
			add: (name: string) => classes.add(name),
			remove: (name: string) => classes.delete(name),
			contains: (name: string) => classes.has(name),
			toggle: (name: string, force?: boolean) => {
				const on = force === undefined ? !classes.has(name) : force;
				if (on) classes.add(name);
				else classes.delete(name);
				return on;
			},
		};
	}

	// Layout offsets inside the offset parent; unlike rects, the world's transform never changes them.
	offsetLeft = 0;
	offsetTop = 0;
	get offsetWidth() { return 0; }
	get offsetHeight() { return 0; }
	setAttribute(name: string, value: unknown) { this.attributes.set(name, String(value)); }
	getAttribute(name: string) { return this.attributes.get(name) ?? null; }
	hasAttribute(name: string) { return this.attributes.has(name); }
	removeAttribute(name: string) { this.attributes.delete(name); }
	append(...nodes: FakeElement[]) {
		for (const node of nodes) {
			node.parentElement = this;
			this.children.push(node);
		}
	}
	replaceChildren(...nodes: FakeElement[]) {
		for (const child of this.children) child.parentElement = null;
		this.children = [];
		this.append(...nodes);
	}
	contains(node: FakeElement | null) {
		for (let current = node; current; current = current.parentElement) if (current === this) return true;
		return false;
	}
	matches(selector: string) {
		return selector.startsWith(".") ? this.classes.has(selector.slice(1)) : this.localName === selector;
	}
	closest(selector: string) {
		for (let current: FakeElement | null = this; current; current = current.parentElement) if (current.matches(selector)) return current;
		return null;
	}
	querySelector() { return null; }
	addEventListener(type: string, listener: Listener) {
		this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
	}
	/** Bubbles from this element through its ancestors, like a DOM event. */
	dispatch(type: string, init: Record<string, unknown> = {}) {
		const event: any = { type, target: this, defaultPrevented: false, ...init, preventDefault() { event.defaultPrevented = true; }, stopPropagation() {}, stopImmediatePropagation() {} };
		for (let current: FakeElement | null = this; current; current = current.parentElement) {
			for (const listener of current.listeners.get(type) ?? []) listener(event);
		}
		return event;
	}
	focus() { this.doc.activeElement = this; }
	getBoundingClientRect() { return this.rect; }
	remove() { if (this.parentElement) this.parentElement.children = this.parentElement.children.filter((child) => child !== this); this.parentElement = null; }
	setPointerCapture() {}
	showModal() { this.setAttribute("open", ""); }
	close() { this.removeAttribute("open"); }
	scrollIntoView() {}
}

class FakeDocument {
	activeElement: FakeElement | null = null;
	body: FakeElement;
	documentElement: FakeElement;
	title = "";
	byId = new Map<string, FakeElement>();
	listeners = new Map<string, Listener[]>();

	constructor() {
		this.documentElement = new FakeElement("html", this);
		this.body = new FakeElement("body", this);
		this.documentElement.append(this.body);
		this.activeElement = this.body;
	}
	createElement(tag: string) { return new FakeElement(tag, this); }
	getElementById(id: string) {
		let element = this.byId.get(id);
		if (!element) {
			element = new FakeElement(id === "gd-back" ? "button" : "div", this);
			element.id = id;
			this.byId.set(id, element);
		}
		return element;
	}
	addEventListener(type: string, listener: Listener) {
		this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
	}
	querySelectorAll() { return []; }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

async function loadCanvas(firstHeight = 300, extraReplies: Record<string, unknown> = {}, legacyToastPlacement = false, confirm: (message: string) => boolean = () => false) {
	const document = new FakeDocument();
	document.getElementById("gd-config").textContent = JSON.stringify({ base: "/t/", slug: "alpha" });
	document.getElementById("gd-merge-dialog").hidden = true;
	document.getElementById("gd-designs").hidden = true;
	document.getElementById("gd-delete-dialog").hidden = true;
	const viewport = document.getElementById("gd-viewport");
	const world = document.getElementById("gd-world");
	viewport.append(world);
	if (legacyToastPlacement) document.getElementById("gd-panel").append(document.getElementById("gd-request-toasts"));
	viewport.rect = { left: 0, top: 50, width: 1000, height: 700 };
	const windowListeners = new Map<string, Listener[]>();
	const replies: Record<string, unknown> = {
		"/t/api/system": { exists: false },
		"/t/api/designs": { designs: [{ slug: "alpha", title: "Alpha", valid: true }] },
		"/t/api/designs/alpha": {
			slug: "alpha",
			title: "Alpha",
			brief: "",
			artboards: [
				{ file: "01-a.html", title: "First", tradeoff: "", width: 400, height: firstHeight },
				{ file: "02-b.html", title: "Second", tradeoff: "", width: 400, height: 300 },
			],
		},
		"/t/api/designs/alpha/comments": { comments: [] },
		"/t/api/designs/alpha/handoffs": { version: 1, chosen: null, handoffs: {} },
		"/t/api/designs/beta": {
			slug: "beta",
			title: "Beta",
			brief: "",
			artboards: [{ file: "01-only.html", title: "Only", tradeoff: "", width: 500, height: 400 }],
		},
		"/t/api/designs/beta/comments": { comments: [] },
		"/t/api/designs/beta/handoffs": { version: 1, chosen: null, handoffs: {} },
		...extraReplies,
	};
	const fetched: string[] = [];
	const posts: Array<{ url: string; body: unknown }> = [];
	const urls: string[] = [];
	const sourceListeners = new Map<string, Listener[]>();
	const context: Record<string, any> = {
		document,
		console,
		confirm,
		// Canvas timers (toasts, the preview load timeout) must not keep the test process alive.
		setTimeout: (callback: () => void, ms?: number) => { const timer = setTimeout(callback, ms); timer.unref(); return timer; },
		clearTimeout,
		location: { port: "4100", origin: "http://127.0.0.1:4100" },
		URL,
		innerWidth: 1200,
		innerHeight: 800,
		CSS: { escape: (value: string) => value },
		history: { replaceState(_state: unknown, _title: string, url: string) { urls.push(url); } },
		localStorage: { getItem: () => null, setItem() {} },
		requestAnimationFrame: (callback: () => void) => { callback(); return 0; },
		fetch: async (url: string, init?: { method?: string; body?: string }) => {
			if (init?.method === "POST") posts.push({ url, body: JSON.parse(init.body ?? "null") });
			fetched.push(url);
			return { ok: url in replies, status: url in replies ? (url === "/t/api/comments" && init?.method === "POST" ? (JSON.parse(init.body ?? "{}").mode === "collect" ? 201 : 202) : 200) : 404, json: async () => replies[url] ?? {} };
		},
		EventSource: class {
			addEventListener(type: string, listener: Listener) {
				sourceListeners.set(type, [...(sourceListeners.get(type) ?? []), listener]);
			}
		},
		addEventListener(type: string, listener: Listener) {
			windowListeners.set(type, [...(windowListeners.get(type) ?? []), listener]);
		},
	};
	context.window = context;
	vm.runInNewContext(read("canvas.js"), context);
	for (let i = 0; i < 10; i++) await flush();
	const boards = withClass(world, "gd-artboard").map((wrapper) => {
		const box = wrapper.children.find((child) => child.classes.has("gd-frame-box"))!;
		const frame = box.children.find((child) => child.localName === "iframe")!;
		const shield = box.children.find((child) => child.classes.has("gd-shield"));
		return { wrapper, frame, shield };
	});
	const message = (source: unknown, data: unknown) => {
		for (const listener of windowListeners.get("message") ?? []) listener({ source, data });
	};
	const windowEvent = (type: string) => {
		for (const listener of windowListeners.get(type) ?? []) listener({ type });
	};
	/** A server-sent event on the canvas's live-reload stream, then the async work it starts. */
	const serverEvent = async (type: string, data: unknown) => {
		for (const listener of sourceListeners.get(type) ?? []) listener({ type, data: JSON.stringify(data) });
		for (let i = 0; i < 10; i++) await flush();
	};
	const frames = () => withClass(world, "gd-artboard").map((wrapper) => wrapper.children.find((child) => child.classes.has("gd-frame-box"))!.children.find((child) => child.localName === "iframe")!);
	return { document, viewport, world, boards, message, windowEvent, serverEvent, frames, fetched, posts, urls, replies, zoomLevel: document.getElementById("gd-zoom-level"), navMode: document.getElementById("gd-nav-mode") };
}

function click(target: FakeElement, x: number, y: number) {
	target.dispatch("pointerdown", { button: 0, pointerId: 1, clientX: x, clientY: y });
	target.dispatch("pointerup", { button: 0, pointerId: 1, clientX: x, clientY: y });
}

test("area selection reviews exact scope, validates the preview and submits independently of page selection", async () => {
	const path = "/t/api/designs/alpha/implementation-scopes";
	const canvas = await loadCanvas(300, { [path]: { request: { id: "scope-test-1", queued: true } }, [path + "/history"]: { requests: [] } });
	const el = (id: string) => canvas.document.getElementById(id);
	const frame = canvas.boards[0].frame.contentWindow!;
	el("gd-select-areas").dispatch("click");
	const pick = { type: "gd:pick", selector: "#pricing", excerpt: "Plans", revision: "a".repeat(64), rect: { x: 0, y: 0, width: 100, height: 50 } };
	canvas.message(frame, pick);
	assert.equal(el("gd-add-area").hidden, false);
	el("gd-add-area").dispatch("click");
	assert.equal(el("gd-review-scope").textContent, "Review areas (1)");
	canvas.message(frame, pick); el("gd-add-area").dispatch("click");
	assert.equal(el("gd-review-scope").textContent, "Review areas (1)", "deduplicates selectors");
	canvas.message(frame, { ...pick, revision: "b".repeat(64), selector: "#other" }); el("gd-add-area").dispatch("click");
	assert.match(el("gd-toast").textContent, /revision/);
	el("gd-review-scope").dispatch("click");
	assert.match(el("gd-scope-reference").textContent, /alpha\/01-a.html/);
	assert.match(el("gd-scope-areas").children[0].children[0].textContent, /#pricing/);
	el("gd-scope-changes").value = "Spacing only";
	el("gd-scope-preserve").value = "Existing colors, behavior and all unselected UI";
	el("gd-scope-form").dispatch("submit");
	el("gd-scope-form").dispatch("submit");
	assert.equal(canvas.posts.length, 0, "waits for current preview validation");
	const validation = frame.posted.findLast(message => message.type === "gd:validate-scope");
	canvas.message(canvas.boards[1].frame.contentWindow, { type: "gd:scope-validation", id: validation.id, valid: true });
	assert.equal(canvas.posts.length, 0, "ignores another artboard's reply");
	canvas.message(frame, { type: "gd:scope-validation", id: validation.id, valid: true });
	for (let i = 0; i < 5; i++) await flush();
	assert.equal(canvas.posts.length, 1);
	const posted = canvas.posts[0].body as Record<string, unknown>;
	assert.equal(canvas.posts[0].url, path);
	assert.equal(posted.changes, "Spacing only");
	assert.equal(posted.preserve, el("gd-scope-preserve").value);
	assert.deepEqual(posted.areas, [{ selector: "#pricing", excerpt: "Plans" }]);
	assert.match(String(posted.requestId), /^scope-/);
	assert.match(el("gd-scope-message").textContent, /Whole-page progress is unchanged/);
	assert.equal(el("gd-review-scope").textContent, "Review areas (0)");
});

test("changed live selections refuse scoped submission and keep the draft for correction", async () => {
	const canvas = await loadCanvas();
	const el = (id: string) => canvas.document.getElementById(id);
	const frame = canvas.boards[0].frame.contentWindow!;
	el("gd-select-areas").dispatch("click");
	canvas.message(frame, { type: "gd:pick", selector: "section", excerpt: "Plans", revision: "a".repeat(64) });
	el("gd-add-area").dispatch("click");
	el("gd-scope-changes").value = "Layout only"; el("gd-scope-preserve").value = "Everything else";
	el("gd-scope-form").dispatch("submit");
	const validation = frame.posted.findLast(message => message.type === "gd:validate-scope");
	canvas.message(frame, { type: "gd:scope-validation", id: validation.id, valid: false });
	for (let i = 0; i < 5; i++) await flush();
	assert.equal(canvas.posts.length, 0);
	assert.match(el("gd-scope-message").textContent, /reselect/);
	assert.equal(el("gd-review-scope").textContent, "Review areas (1)");
	el("gd-scope-clear").dispatch("click");
	assert.equal(el("gd-review-scope").textContent, "Review areas (0)");
});

test("merge picks areas across proposals, blocks stale picks and sends one reviewed request", async () => {
	const path = "/t/api/designs/alpha/merge";
	const canvas = await loadCanvas(300, {
		[path]: { ok: true },
		"/t/api/designs/alpha": { slug: "alpha", title: "Alpha", artboards: ["base", "hero", "pricing"].map(name => ({ file: `${name}.html`, title: name, width: 400, height: 300 })) },
	});
	const el = (id: string) => canvas.document.getElementById(id);
	const [base, hero, pricing] = canvas.boards.map(board => board.frame.contentWindow!);
	withClass(canvas.world, "gd-create-merge")[0].dispatch("click");
	assert.equal(el("gd-merge-base").textContent, "Base: base");
	assert.equal(el("gd-merge-source").value, "hero.html");
	const revision = "a".repeat(64);
	const pick = { type: "gd:pick", selector: "#section", excerpt: "Hero", revision };
	canvas.message(base, pick);
	canvas.message(hero, pick);
	canvas.message(hero, pick);
	el("gd-merge-source").value = "pricing.html";
	el("gd-merge-source").dispatch("change");
	canvas.message(pricing, { ...pick, excerpt: "Plans" });
	assert.equal(el("gd-merge-review").textContent, "Review merge (2)");
	assert.equal(el("gd-review-scope").disabled, true, "merge picking is separate from implementation scope");
	el("gd-merge-review").dispatch("click");
	assert.deepEqual(el("gd-merge-areas").children.filter(node => node.localName === "h3").map(node => node.textContent), ["hero", "pricing"]);
	el("gd-merge-notes").value = "Use the corresponding slots.";
	const answer = (frame: typeof hero, valid: boolean) => {
		const check = frame.posted.findLast(message => message.type === "gd:validate-scope");
		assert.ok(check);
		canvas.message(frame, { type: "gd:scope-validation", id: check.id, valid });
	};
	el("gd-merge-form").dispatch("submit");
	answer(hero, false);
	await flush();
	assert.equal(canvas.posts.length, 0);
	assert.match(el("gd-merge-message").textContent, /hero.html.*reselect/);
	el("gd-merge-form").dispatch("submit");
	el("gd-merge-form").dispatch("submit");
	answer(hero, true);
	await flush();
	answer(pricing, true);
	await flush();
	assert.equal(canvas.posts.length, 1);
	assert.equal(canvas.posts[0].url, path);
	const { id, ...payload } = canvas.posts[0].body as Record<string, unknown>;
	assert.match(String(id), /^m-/);
	assert.deepEqual(payload, { file: "base.html", brief: "Use the corresponding slots.", sources: [
		{ file: "hero.html", revision, areas: [{ selector: "#section", excerpt: "Hero" }] },
		{ file: "pricing.html", revision, areas: [{ selector: "#section", excerpt: "Plans" }] },
	] });
	assert.equal(el("gd-merge-dialog").hidden, true);
	assert.equal(el("gd-merge-bar").hidden, true);
	assert.equal(el("gd-review-scope").disabled, false);
});

test("startup repairs toast placement from a running server's cached legacy template", async () => {
	const canvas = await loadCanvas(300, {}, true);
	const viewport = canvas.document.getElementById("gd-viewport");
	const toasts = canvas.document.getElementById("gd-request-toasts");
	assert.equal(toasts.parentElement, viewport);
	assert.equal(canvas.document.getElementById("gd-panel").contains(toasts), false);
});

test("toolbar sync queues once, needs no existing system board and permits a new intentional request", async () => {
	const canvas = await loadCanvas(300, { "/t/api/system/sync": { ok: true, queued: true } });
	const button = canvas.document.getElementById("gd-system-sync");
	assert.match(read("index.html"), /id="gd-system-sync"[^>]*>Sync design system<\/button>/);
	assert.equal(button.disabled, false);
	button.dispatch("click"); button.dispatch("click");
	assert.equal(button.disabled, true);
	for (let i = 0; i < 5; i++) await flush();
	assert.equal(canvas.posts.length, 1);
	assert.equal(canvas.posts[0].url, "/t/api/system/sync");
	assert.match((canvas.posts[0].body as { id: string }).id, /^sync-/);
	assert.equal(button.disabled, false);
	assert.equal(button.textContent, "Sync design system");
	assert.match(canvas.document.getElementById("gd-toast").textContent, /sync requested/);
	button.dispatch("click");
	for (let i = 0; i < 5; i++) await flush();
	assert.equal(canvas.posts.length, 2);
	assert.notDeepEqual(canvas.posts[0].body, canvas.posts[1].body);
});

test("toolbar sync retries the same request after failure without reporting completion", async () => {
	const canvas = await loadCanvas();
	const button = canvas.document.getElementById("gd-system-sync");
	button.dispatch("click");
	for (let i = 0; i < 5; i++) await flush();
	assert.equal(button.textContent, "Retry sync");
	assert.equal(button.disabled, false);
	canvas.replies["/t/api/system/sync"] = { ok: true, queued: true };
	button.dispatch("click");
	for (let i = 0; i < 5; i++) await flush();
	assert.deepEqual(canvas.posts[0], canvas.posts[1]);
	assert.equal(button.textContent, "Sync design system");
	assert.doesNotMatch(canvas.document.getElementById("gd-toast").textContent, /completed/i);
});

test("system board comments and standalone feedback use system-only payloads and scoped sidebar routes", async () => {
	const canvas = await loadCanvas(300, {
		"/t/api/system": { exists: true, file: "system.html", width: 1440, height: 900 },
		"/t/api/system/comments": { comments: [{ id: "sameid", scope: "system", comment: "Blue", status: "open", sentAt: null, screenshot: ".system-screenshots/sameid.png" }] },
		"/t/api/comments": { ok: true },
		"/t/api/system/comments/send-all": { sent: 1 },
	});
	const get = (id: string) => canvas.document.getElementById(id);
	assert.equal(get("gd-system-comment").disabled, false);
	get("gd-system-comment").dispatch("click");
	assert.equal(get("gd-comment-scope").value, "system");
	get("gd-popover-text").value = "Change palette";
	get("gd-popover-form").dispatch("submit");
	for (let i = 0; i < 5; i++) await flush();
	assert.deepEqual(canvas.posts[0].body, { scope: "system", comment: "Change palette", mode: "collect" });
	assert.equal(get("gd-feedback-scope").value, "system");
	const shot = withClass(get("gd-comment-list"), "gd-comment-shot")[0];
	assert.equal(shot.src, "/t/api/system/comments/sameid/screenshot");
	get("gd-send-all").dispatch("click");
	for (let i = 0; i < 5; i++) await flush();
	assert.equal(canvas.posts[1].url, "/t/api/system/comments/send-all");
	get("gd-popover-cancel").dispatch("click");
	get("gd-comment").dispatch("click");
	canvas.message(canvas.boards[0].frame.contentWindow, { type: "gd:pick", selector: "h2", excerpt: "Colors", rect: { x: 0, y: 0, width: 20, height: 20 } });
	assert.equal(get("gd-comment-scope").value, "system");
	get("gd-popover-text").value = "Change this color";
	get("gd-popover-form").dispatch("submit");
	for (let i = 0; i < 5; i++) await flush();
	assert.deepEqual(canvas.posts[2].body, { scope: "system", selector: "h2", excerpt: "Colors", comment: "Change this color", mode: "collect" });
	await canvas.serverEvent("show", { slug: null });
	assert.equal(get("gd-system-comment").disabled, false);
	assert.equal(get("gd-general-comment").disabled, true);
	get("gd-system-comment").dispatch("click");
	get("gd-popover-text").value = "System-only feedback";
	get("gd-popover-form").dispatch("submit");
	for (let i = 0; i < 5; i++) await flush();
	assert.deepEqual(canvas.posts[3].body, { scope: "system", comment: "System-only feedback", mode: "collect" });
});

test("comments always collect until Send feedback explicitly submits the batch", async () => {
	assert.doesNotMatch(read("index.html"), /gd-mode-send|gd-mode-collect|Send now/);
	const canvas = await loadCanvas(300, {
		"/t/api/comments": { ok: true },
		"/t/api/designs/alpha/comments/send-all": { sent: 2 },
	});
	const get = (id: string) => canvas.document.getElementById(id);
	assert.equal(get("gd-popover-send").textContent, "Save");
	for (const comment of ["First suggestion", "Second suggestion"]) {
		get("gd-general-comment").dispatch("click");
		get("gd-popover-text").value = comment;
		get("gd-popover-form").dispatch("submit");
		for (let i = 0; i < 5; i++) await flush();
		get("gd-popover-cancel").dispatch("click");
	}
	assert.equal(canvas.posts.length, 2);
	assert.ok(canvas.posts.every(post => post.url === "/t/api/comments" && (post.body as any).mode === "collect"));
	assert.match(get("gd-status").textContent, /Saved; click Send feedback/);
	get("gd-send-all").dispatch("click");
	for (let i = 0; i < 5; i++) await flush();
	assert.deepEqual(canvas.posts[2], { url: "/t/api/designs/alpha/comments/send-all", body: {} });
});

test("General comment opens without selecting an element and saves design-wide feedback", async () => {
	const canvas = await loadCanvas(300, { "/t/api/comments": { ok: true, id: "general1" } });
	const get = (id: string) => canvas.document.getElementById(id);
	get("gd-popover").append(get("gd-popover-text"));
	assert.equal(get("gd-general-comment").disabled, false);
	get("gd-general-comment").dispatch("click");
	assert.equal(get("gd-popover").hidden, false);
	assert.equal(get("gd-comment-scope").value, "general");
	assert.equal(get("gd-scope-element").disabled, true);
	assert.equal(get("gd-popover-target").textContent, "All proposals in this design");
	get("gd-popover-text").value = "Add testimonials to all proposals";
	get("gd-popover-form").dispatch("submit");
	for (let i = 0; i < 5; i++) await flush();
	assert.deepEqual(canvas.posts[0], { url: "/t/api/comments", body: {
		slug: "alpha", scope: "general", comment: "Add testimonials to all proposals", mode: "collect",
	} });
	get("gd-popover-cancel").dispatch("click");
	assert.equal(canvas.document.activeElement?.id, "gd-general-comment");
});

test("element composer can switch to general scope and back without losing its draft", async () => {
	const canvas = await loadCanvas(300, { "/t/api/comments": { ok: true } });
	const get = (id: string) => canvas.document.getElementById(id);
	get("gd-comment").dispatch("click");
	canvas.message(canvas.boards[0].frame.contentWindow, { type: "gd:pick", selector: "#hero", excerpt: "Hello", rect: { x: 10, y: 10, width: 100, height: 20 } });
	assert.equal(get("gd-comment-scope").value, "element");
	assert.equal(get("gd-scope-element").disabled, false);
	get("gd-popover-text").value = "A retained draft";
	get("gd-comment-scope").value = "general";
	get("gd-comment-scope").dispatch("change");
	assert.equal(get("gd-popover-target").textContent, "All proposals in this design");
	assert.equal(get("gd-popover-text").value, "A retained draft");
	get("gd-comment-scope").value = "element";
	get("gd-comment-scope").dispatch("change");
	assert.match(get("gd-popover-target").textContent, /01-a.html.*#hero/);
	get("gd-comment-scope").value = "general";
	get("gd-comment-scope").dispatch("change");
	get("gd-popover-form").dispatch("submit");
	for (let i = 0; i < 5; i++) await flush();
	assert.deepEqual(canvas.posts[0].body, { slug: "alpha", scope: "general", comment: "A retained draft", mode: "collect" });
});

test("general comments appear as All proposals without pins, detached badges, or artboard navigation", async () => {
	const shared = { comment: "Add a footer", status: "open", sentAt: null, createdAt: "2026-11-03T10:00:00Z", resolvedAt: null };
	const canvas = await loadCanvas(300, { "/t/api/designs/alpha/comments": { comments: [
		{ ...shared, id: "general1", scope: "general" },
		{ ...shared, id: "element1", file: "01-a.html", selector: "#hero", excerpt: "Hello" },
	] } });
	const list = canvas.document.getElementById("gd-comment-list");
	const general = list.children[0];
	assert.match(withClass(general, "gd-comment-meta")[0].children.map((c) => c.textContent).join(" "), /All proposals/);
	assert.deepEqual(withClass(general, "gd-badge-detached"), []);
	canvas.boards[0].frame.dispatch("load");
	const pinMessages = canvas.boards[0].frame.contentWindow!.posted.filter((p) => p.type === "gd:pins");
	assert.deepEqual(pinMessages.at(-1).pins, [{ id: "element1", selector: "#hero" }]);
	const before = canvas.world.style.transform;
	withClass(general, "gd-comment-show")[0].dispatch("click");
	assert.equal(canvas.world.style.transform, before);
	assert.equal(canvas.boards[0].frame.contentWindow!.posted.some((p) => p.type === "gd:highlight"), false);
	assert.equal(canvas.document.getElementById("gd-send-all").textContent, "Send feedback (2)");
});

test("the Show pins toggle hides overlays without removing comments or losing updated pin positions", async () => {
	const comment = { id: "element1", file: "01-a.html", selector: "#hero", comment: "Adjust the heading", status: "open", sentAt: null };
	const canvas = await loadCanvas(300, { "/t/api/designs/alpha/comments": { comments: [comment] } });
	const get = (id: string) => canvas.document.getElementById(id);
	const toggle = get("gd-pins-toggle");
	const { frame, wrapper } = canvas.boards[0];
	const pins = () => withClass(wrapper, "gd-pin");
	const movePin = (x: number) => canvas.message(frame.contentWindow, {
		type: "gd:pin-rects", rects: [{ id: comment.id, rect: { x, y: 10, width: 20, height: 20 } }],
	});

	movePin(20);
	assert.equal(pins().length, 1);
	toggle.dispatch("click");
	assert.equal(toggle.getAttribute("aria-pressed"), "false");
	assert.equal(pins().length, 0);
	movePin(40);
	assert.equal(pins().length, 0);
	assert.equal(get("gd-comment-list").children[0].dataset.id, comment.id);
	assert.equal(get("gd-send-all").textContent, "Send feedback (1)");
	withClass(get("gd-comment-list"), "gd-comment-show")[0].dispatch("click");
	assert.equal(pins().length, 0);

	toggle.dispatch("click");
	assert.equal(toggle.getAttribute("aria-pressed"), "true");
	assert.equal(pins()[0].style.left, "40px");
});

test("removing an unsent comment updates the list, pins and Send feedback count", async () => {
	const path = "/t/api/designs/alpha/comments";
	const draft = { id: "element1", file: "01-a.html", selector: "#hero", comment: "Remove this", status: "open", sentAt: null };
	const sent = { id: "general1", scope: "general", comment: "Keep this", status: "open", sentAt: "2026-11-03T10:00:00Z" };
	const canvas = await loadCanvas(300, { [path]: { comments: [draft, sent] }, [`${path}/${draft.id}/remove`]: { ok: true } });
	const get = (id: string) => canvas.document.getElementById(id);
	const list = get("gd-comment-list");
	const send = get("gd-send-all");
	const remove = withClass(list.children[0], "gd-comment-actions")[0].children.find((button) => button.textContent === "Remove");
	assert.ok(remove);
	assert.deepEqual(withClass(list.children[1], "gd-comment-actions")[0].children.map((button) => button.textContent), ["Resolve"]);
	canvas.boards[0].frame.dispatch("load");
	const pins = () => canvas.boards[0].frame.contentWindow!.posted.filter((message) => message.type === "gd:pins").at(-1).pins;
	assert.deepEqual(pins(), [{ id: draft.id, selector: "#hero" }]);

	canvas.replies[path] = { comments: [sent] };
	remove.dispatch("click");
	assert.equal(send.disabled, true, "feedback cannot be sent while removal is pending");
	for (let i = 0; i < 5; i++) await flush();

	assert.deepEqual(canvas.posts, [{ url: `${path}/${draft.id}/remove`, body: {} }]);
	assert.deepEqual(list.children.map((item) => item.dataset.id), [sent.id]);
	assert.deepEqual(pins(), []);
	assert.equal(send.textContent, "Send feedback (0)");
	assert.equal(send.disabled, true);
	assert.match(get("gd-status").textContent, /Comment removed/);
});

test("unsent feedback can be edited in place, survives refresh and is only saved on submit", async () => {
	const path = "/t/api/designs/alpha/comments";
	const draft = { id: "element1", file: "01-a.html", selector: "#hero", comment: "Original", screenshot: ".screenshots/element1.png", status: "open", sentAt: null };
	const updated = { ...draft, comment: "Revised" };
	const canvas = await loadCanvas(300, { [path]: { comments: [draft] }, [`${path}/${draft.id}/edit`]: { ok: true, comment: updated } });
	const list = canvas.document.getElementById("gd-comment-list");
	const send = canvas.document.getElementById("gd-send-all");
	const actions = () => withClass(list, "gd-comment-actions")[0].children;
	const editor = () => withClass(list, "gd-comment-edit")[0];
	assert.deepEqual(actions().map(button => button.textContent), ["Resolve", "Edit", "Remove"]);
	actions()[1].dispatch("click");
	assert.equal(send.disabled, true);
	assert.equal(editor().children[0].value, draft.comment);
	editor().children[0].value = "Discard this edit";
	actions()[1].dispatch("click");
	assert.equal(withClass(list, "gd-comment-text")[0].textContent, draft.comment);
	assert.equal(canvas.posts.length, 0);

	actions()[1].dispatch("click");
	editor().children[0].value = " Revised ";
	await canvas.serverEvent("change", { slug: "alpha", file: "comments.json" });
	assert.equal(editor().children[0].value, " Revised ");
	assert.equal(withClass(list, "gd-comment-shot")[0].src, `${path}/${draft.id}/screenshot`);
	editor().dispatch("submit");
	await flush();
	assert.deepEqual(canvas.posts, [{ url: `${path}/${draft.id}/edit`, body: { original: "Original", comment: "Revised" } }]);
	assert.equal(withClass(list, "gd-comment-text")[0].textContent, updated.comment);
	assert.equal(send.disabled, false);
	assert.equal(send.textContent, "Send feedback (1)");
});

test("changing designs closes a general draft and system-only views disable general comments", async () => {
	const canvas = await loadCanvas();
	const get = (id: string) => canvas.document.getElementById(id);
	get("gd-general-comment").dispatch("click");
	get("gd-popover-text").value = "Do not send to another design";
	await canvas.serverEvent("show", { slug: "beta" });
	assert.equal(get("gd-popover").hidden, true);
	get("gd-popover-form").dispatch("submit");
	assert.deepEqual(canvas.posts, []);
	await canvas.serverEvent("show", { slug: null });
	assert.equal(get("gd-general-comment").disabled, true);
	get("gd-general-comment").dispatch("click");
	assert.equal(get("gd-popover").hidden, true);
});

test("a click on an artboard's shield fits the desktop viewport and only that artboard can end focus", async () => {
	const canvas = await loadCanvas();
	assert.equal(canvas.boards.length, 2);
	const [first, second] = canvas.boards;
	assert.ok(first.shield && second.shield, "every artboard has an interaction shield");
	assert.equal(canvas.navMode.textContent, "Navigating");

	// Start from a non-default view so restoring it is observable.
	canvas.viewport.dispatch("wheel", { deltaX: 0, deltaY: 40, deltaMode: 0, ctrlKey: true, metaKey: false, shiftKey: false, clientX: 300, clientY: 300 });
	canvas.viewport.dispatch("wheel", { deltaX: 30, deltaY: 20, deltaMode: 0, ctrlKey: false, metaKey: false, shiftKey: false, clientX: 300, clientY: 300 });
	const before = canvas.world.style.transform;
	const zoomBefore = canvas.zoomLevel.textContent;
	assert.notEqual(zoomBefore, "100%");

	first.frame.rect = { left: 120, top: 140, width: 268, height: 201 };
	click(first.shield!, 200, 200);
	assert.equal(canvas.zoomLevel.textContent, "67%");
	assert.equal(first.frame.style.width, "1440px");
	assert.equal(first.frame.style.height, "900px");
	assert.equal(first.shield!.hidden, true, "the focused artboard loses its shield");
	assert.equal(second.shield!.hidden, false);
	assert.equal(second.wrapper.inert, true, "the other artboards are inert");
	assert.equal(canvas.document.activeElement, first.frame, "keyboard focus moves into the artboard");
	assert.equal(canvas.navMode.textContent, "Using: First · ← 1/2 → · Esc to exit");
	assert.deepEqual(first.frame.contentWindow!.posted.at(-1), { type: "gd:focus", enabled: true, navigate: true });

	// Canvas pan and zoom are off while focused.
	const focusedTransform = canvas.world.style.transform;
	canvas.viewport.dispatch("wheel", { deltaX: 0, deltaY: 80, deltaMode: 0, ctrlKey: false, metaKey: false, shiftKey: false, clientX: 10, clientY: 10 });
	canvas.message(first.frame.contentWindow, { type: "gd:wheel", deltaX: 0, deltaY: 80, deltaMode: 0, zoom: true, shift: false, x: 5, y: 5 });
	assert.equal(canvas.world.style.transform, focusedTransform);

	// gd:exit-focus is accepted only from the focused artboard's own window.
	canvas.message(second.frame.contentWindow, { type: "gd:exit-focus" });
	canvas.message({}, { type: "gd:exit-focus" });
	assert.equal(canvas.zoomLevel.textContent, "67%");
	canvas.message(first.frame.contentWindow, { type: "gd:exit-focus" });
	assert.equal(canvas.world.style.transform, before, "the previous zoom and pan return exactly");
	assert.equal(canvas.zoomLevel.textContent, zoomBefore);
	assert.equal(first.shield!.hidden, false);
	assert.equal(second.wrapper.inert, false);
	assert.equal(canvas.navMode.textContent, "Navigating");
});

test("a tall desktop artboard fits in focus without changing its iframe height", async () => {
	const canvas = await loadCanvas(1600);
	const [first] = canvas.boards;
	assert.equal(first.frame.style.height, "1600px");
	// In world coordinates the frame box sits at (480, 20), under a 20 px label.
	first.frame.parentElement!.offsetLeft = 480;
	first.frame.parentElement!.offsetTop = 20;
	click(first.shield!, 200, 200);
	assert.equal(first.frame.style.height, "1600px");
	// Fit 1600 px into the 600 px available below the label and above the Back button.
	assert.equal(canvas.world.style.transform, "translate(50px, 29px) scale(0.375)");
	// Re-centering (window resize, panel toggle) is idempotent.
	canvas.windowEvent("resize");
	assert.equal(canvas.world.style.transform, "translate(50px, 29px) scale(0.375)");
	canvas.document.getElementById("gd-back").dispatch("click");
	assert.equal(first.frame.style.height, "1600px");
});

test("entering focus hides an open panel and exiting restores it; a closed panel stays closed", async () => {
	const canvas = await loadCanvas();
	const [first] = canvas.boards;
	const panel = canvas.document.getElementById("gd-panel");
	const toggle = canvas.document.getElementById("gd-panel-toggle");
	assert.equal(panel.hidden, false);
	click(first.shield!, 200, 200);
	assert.equal(panel.hidden, true, "focus mode hides the open panel to gain width");
	assert.equal(toggle.getAttribute("aria-pressed"), "false");
	canvas.message(first.frame.contentWindow, { type: "gd:exit-focus" });
	assert.equal(panel.hidden, false, "exiting reopens it");
	assert.equal(toggle.getAttribute("aria-pressed"), "true");

	toggle.dispatch("click");
	assert.equal(panel.hidden, true);
	click(first.shield!, 200, 200);
	assert.equal(panel.hidden, true);
	canvas.document.getElementById("gd-back").dispatch("click");
	assert.equal(panel.hidden, true, "a closed panel stays closed");
	assert.equal(toggle.getAttribute("aria-pressed"), "false");
});

test("focused arrows cycle within the page, reject stale messages and preserve the original view", async () => {
	const alpha = { slug: "alpha", title: "Home", artboards: ["A", "B", "C"].map(title => ({ file: `${title}.html`, title, width: 1440, height: 900 })) };
	const child = { slug: "child", title: "Pricing", parent: { slug: "alpha", file: "A.html" }, artboards: [{ file: "price.html", title: "Price", width: 1440, height: 900 }] };
	const canvas = await loadCanvas(300, {
		"/t/api/designs/alpha": alpha,
		"/t/api/designs/alpha/family": { designs: [{ ...alpha, captures: [{ id: "original", name: "Original" }] }, child] },
	});
	const [reference, first, second, third, only] = canvas.boards;
	const before = canvas.world.style.transform;
	const step = (board: typeof first, direction: number) => canvas.message(board.frame.contentWindow, { type: "gd:step-proposal", direction });
	click(first.shield!, 200, 200);
	step(first, -1);
	assert.equal(canvas.document.activeElement, third.frame);
	step(first, 1);
	step(third, 2);
	assert.equal(canvas.document.activeElement, third.frame);
	step(third, 1);
	assert.equal(canvas.document.activeElement, first.frame);
	const keydown = canvas.document.listeners.get("keydown") ?? [];
	let handled = false;
	keydown.forEach(listener => listener({ key: "ArrowRight", target: canvas.viewport, preventDefault() { handled = true; } }));
	assert.ok(handled);
	assert.equal(canvas.document.activeElement, second.frame);
	assert.match(canvas.navMode.textContent, /2\/3/);
	canvas.message(second.frame.contentWindow, { type: "gd:exit-focus" });
	assert.equal(canvas.world.style.transform, before);
	for (const board of [reference, only]) {
		click(board.shield!, 200, 200);
		assert.equal(board.frame.contentWindow!.posted.at(-1).navigate, false);
		step(board, 1);
		assert.equal(canvas.document.activeElement, board.frame);
		canvas.document.getElementById("gd-back").dispatch("click");
	}
});

test("the Back to canvas button, Esc and Shift+Esc leave focus mode", async () => {
	const canvas = await loadCanvas();
	const [first] = canvas.boards;
	const back = canvas.document.getElementById("gd-back");
	assert.equal(back.hidden, true);
	click(first.shield!, 200, 200);
	assert.equal(back.hidden, false);
	back.dispatch("click");
	assert.equal(canvas.navMode.textContent, "Navigating");
	assert.equal(back.hidden, true);

	click(first.shield!, 200, 200);
	const keydown = canvas.document.listeners.get("keydown") ?? [];
	const plain: any = { key: "Escape", shiftKey: false, target: back, defaultPrevented: false, preventDefault() { plain.defaultPrevented = true; } };
	keydown.forEach((listener) => listener(plain));
	assert.equal(canvas.navMode.textContent, "Navigating");
	assert.equal(plain.defaultPrevented, true);
	assert.equal(canvas.document.activeElement, canvas.viewport);

	click(first.shield!, 200, 200);
	const chord: any = { key: "Escape", shiftKey: true, target: back, defaultPrevented: false, preventDefault() { chord.defaultPrevented = true; } };
	keydown.forEach((listener) => listener(chord));
	assert.equal(canvas.navMode.textContent, "Navigating");
});

test("discard control requires confirmation and sends only its own proposal target", async () => {
	const canvas = await loadCanvas();
	const start = withClass(canvas.boards[0].wrapper, "gd-discard-start")[0];
	const confirm = canvas.document.getElementById("gd-discard-dialog");
	const cancel = canvas.document.getElementById("gd-discard-cancel");
	start.dispatch("click");
	assert.equal(confirm.hidden, false); assert.equal(canvas.posts.length, 0);
	assert.equal(confirm.hasAttribute("open"), true);
	assert.ok(canvas.document.activeElement === cancel, "safe action receives focus");
	assert.equal(withClass(canvas.world, "gd-discard-confirm").length, 0, "confirmation is outside scaled proposal controls");
	cancel.dispatch("click"); assert.equal(confirm.hidden, true);
	assert.ok(canvas.document.activeElement === start, "Cancel returns focus to trigger");
	start.dispatch("click"); confirm.dispatch("keydown", { key: "Escape" });
	assert.equal(confirm.hidden, true); assert.equal(canvas.posts.length, 0);
	start.dispatch("click"); canvas.document.getElementById("gd-discard-confirm").dispatch("click");
	for (let i = 0; i < 5; i++) await flush();
	assert.deepEqual(canvas.posts[0], { url: "/t/api/designs/alpha/discard", body: { file: "01-a.html" } });
	assert.match(read("index.html"), /<dialog id="gd-discard-dialog"/);
});

test("multi-page selection chooses one alternative per page and submits together", async () => {
	const alpha = { slug: "alpha", title: "Home", artboards: [1, 2].map(i => ({ file: `${i}.html`, title: `Home ${i}`, width: 400, height: 300 })) };
	const beta = { slug: "beta", title: "Pricing", parent: { slug: "alpha", file: "1.html" }, artboards: [{ file: "price.html", title: "Price", width: 400, height: 300 }] };
	const canvas = await loadCanvas(300, { "/t/api/designs/alpha": alpha, "/t/api/designs/alpha/family": { designs: [alpha, beta], warnings: [] }, "/t/api/implement": { queued: true } });
	const choices = withClass(canvas.world, "gd-implementation-choice").map(label => label.children[0]);
	choices[0].checked = true; choices[0].dispatch("change");
	choices[1].checked = true; choices[1].dispatch("change");
	assert.equal(choices[0].checked, false, "only one alternative per page");
	choices[2].checked = true; choices[2].dispatch("change");
	assert.equal(canvas.document.getElementById("gd-implement-selected").textContent, "Implement selected (2)");
	const down = choices[1].dispatch("pointerdown", { button: 0, pointerId: 1 });
	assert.equal(down.defaultPrevented, false, "selection controls do not start canvas panning");
	canvas.document.getElementById("gd-implement-selected").dispatch("click");
	for (let i = 0; i < 10; i++) await flush();
	assert.deepEqual(canvas.posts[0], { url: "/t/api/implement", body: { targets: [{ slug: "alpha", file: "2.html" }, { slug: "beta", file: "price.html" }] } });
	assert.equal(canvas.document.getElementById("gd-implement-selected").disabled, true);
});

test("floating plus uses a centered geometric icon rather than a font baseline", () => {
	const css = read("canvas.css");
	const button = css.match(/\.gd-new-page\s*\{([^}]+)\}/)![1];
	assert.match(button, /display:\s*grid/);
	assert.match(button, /place-items:\s*center/);
	assert.match(button, /padding:\s*0/);
	assert.match(button, /font-size:\s*0/);
	const icon = css.match(/\.gd-new-page::before\s*\{([^}]+)\}/)![1];
	assert.match(icon, /position:\s*absolute/);
	assert.match(icon, /left:\s*50%/);
	assert.match(icon, /top:\s*50%/);
	assert.match(icon, /transform:\s*translate\(-50%,\s*-50%\)/);
});

test("refresh icon uses a single centered SVG rather than disconnected CSS shapes", () => {
	const css = read("canvas.css");
	const icon = css.match(/\.gd-variations::before\s*\{([^}]+)\}/)![1];
	assert.match(icon, /background:\s*currentColor/);
	assert.match(icon, /mask:\s*url\("data:image\/svg\+xml,/);
	assert.match(icon, /stroke-linecap='round'/);
	assert.match(icon, /center\s*\/\s*contain\s+no-repeat/);
	assert.doesNotMatch(css, /\.gd-variations::after/);
});

test("new page action opens a reference-bound brief dialog and retains request identity on retry", async () => {
	const canvas = await loadCanvas();
	const button = withClass(canvas.boards[0].wrapper, "gd-new-page")[0];
	assert.ok(button, "proposal has a keyboard-accessible floating plus");
	button.dispatch("click");
	const get = (id: string) => canvas.document.getElementById(id);
	assert.equal(get("gd-page-dialog").hidden, false);
	assert.match(get("gd-page-reference").textContent, /alpha.*01-a.html/);
	get("gd-page-brief").value = "Pricing page with annual plans";
	get("gd-page-count").value = "4";
	get("gd-page-form").dispatch("submit");
	for (let i = 0; i < 5; i++) await flush();
	get("gd-page-form").dispatch("submit");
	for (let i = 0; i < 5; i++) await flush();
	assert.equal(canvas.posts.length, 2);
	assert.deepEqual(canvas.posts[0], canvas.posts[1], "failed request retry is identical");
	assert.equal(canvas.posts[0].url, "/t/api/designs/alpha/pages");
	assert.equal((canvas.posts[0].body as any).file, "01-a.html");
	assert.equal((canvas.posts[0].body as any).count, 4);
});

test("related page proposals render together with parent edges and resize together", async () => {
	const parent = { slug: "alpha", title: "Home", brief: "", artboards: [{ file: "01-a.html", title: "Home A", width: 400, height: 300 }] };
	const child = { slug: "pricing", title: "Pricing", brief: "", parent: { slug: "alpha", file: "01-a.html" }, artboards: [1,2,3].map((i) => ({ file: `0${i}-a.html`, title: `Pricing ${i}`, width: 400, height: 300 })) };
	const canvas = await loadCanvas(300, { "/t/api/designs/alpha": parent, "/t/api/designs/alpha/family": { designs: [parent, child], warnings: [] } });
	assert.equal(canvas.frames().length, 4);
	assert.equal(withClass(canvas.world, "gd-panel-connection").length, 1);
	assert.match(canvas.frames()[1].src, /files\/pricing\//);
	canvas.document.getElementById("gd-device-mobile").dispatch("click");
	for (const frame of canvas.frames()) assert.equal(frame.style.width, "390px");
	assert.ok(Number.parseFloat(canvas.world.children[1].style.top) > Number.parseFloat(canvas.world.children[0].style.top));
	const childBoard = canvas.world.children[1];
	const shield = withClass(childBoard, "gd-shield")[0];
	click(shield, 10, 10);
	assert.equal(withClass(canvas.document.getElementById("gd-design-tree"), "gd-design-link")[0].getAttribute("aria-current"), "page", "entering a child keeps the selected root");
	assert.match(canvas.fetched.at(-1)!, /pricing/);
	const parentFrame = canvas.frames()[0];
	parentFrame.dispatch("load");
	assert.deepEqual(parentFrame.contentWindow!.posted.filter((p) => p.type === "gd:pins").at(-1).pins, [], "same filename from child cannot leak pins onto parent");
});

test("refresh action requests same-page variations with optional instructions and stable retries", async () => {
  const canvas = await loadCanvas();
  const button = withClass(canvas.boards[0].wrapper, "gd-variations")[0];
  assert.ok(button, "each proposal has a refresh action next to plus");
	assert.match(button.getAttribute("aria-label")!, /same-page variations/);
  button.dispatch("click");
  const get = (id: string) => canvas.document.getElementById(id);
  assert.equal(get("gd-page-dialog").hidden, false);
  assert.equal(get("gd-page-title").textContent, "Generate same-page variations");
  assert.equal(get("gd-page-brief").required, false);
  assert.equal(get("gd-page-count").value, "3");
  assert.equal(get("gd-page-count").getAttribute("min"), "1");
  get("gd-page-count").value = "1";
  get("gd-page-form").dispatch("submit");
  for (let i = 0; i < 5; i++) await flush();
  get("gd-page-form").dispatch("submit");
  for (let i = 0; i < 5; i++) await flush();
  assert.equal(canvas.posts.length, 2);
  assert.deepEqual(canvas.posts[0], canvas.posts[1]);
  assert.equal(canvas.posts[0].url, "/t/api/designs/alpha/variations");
  assert.equal((canvas.posts[0].body as any).count, 1);
  assert.equal((canvas.posts[0].body as any).brief, "");
  assert.equal((canvas.posts[0].body as any).file, "01-a.html");
  get("gd-page-cancel").dispatch("click");
  withClass(canvas.boards[0].wrapper, "gd-new-page")[0].dispatch("click");
  assert.equal(get("gd-page-brief").required, true, "new page keeps its required brief");
  assert.equal(get("gd-page-count").getAttribute("min"), "3");
  assert.equal(get("gd-page-title").textContent, "Design a connected page");
});

test("page panels collapse whole subtrees and retain nested state across refresh", async () => {
	const design = (slug: string, parent?: { slug: string; file: string }) => ({ slug, title: slug, parent, artboards: [1, 2].map(i => ({ file: `${i}.html`, title: `${slug} ${i}`, width: 400, height: 300 })) });
	const alpha = design("alpha"), child = design("child", { slug: "alpha", file: "1.html" }), grandchild = design("grandchild", { slug: "child", file: "2.html" });
	const canvas = await loadCanvas(300, { "/t/api/designs/alpha": alpha, "/t/api/designs/alpha/family": { designs: [alpha, child, grandchild] } });
	const panels = () => withClass(canvas.world, "gd-page-panel");
	const panel = (slug: string) => panels().find(p => p.dataset.slug === slug)!;
	const toggle = (slug: string) => withClass(panel(slug), "gd-panel-toggle")[0];
	assert.equal(panels().length, 3, "one container per page, not per alternative");
	assert.equal(withClass(panel("alpha"), "gd-panel-toggle").length, 0, "selected root cannot collapse");
	assert.equal(withClass(canvas.world, "gd-panel-connection").length, 2, "one connection per child panel");
	const colors = panels().map(p => p.style["--gd-panel-color"]);
	assert.equal(new Set(colors).size, 3, "each panel receives a distinct runtime accent");
	for (const edge of withClass(canvas.world, "gd-panel-connection")) {
		assert.equal(edge.style["--gd-panel-color"], panel(edge.dataset.child).style["--gd-panel-color"], "connection matches its child panel");
	}
	const childEdge = withClass(canvas.world, "gd-panel-connection").find(edge => edge.dataset.child === "child")!;
	assert.equal(withClass(childEdge, "gd-panel-toggle").length, 0, "connection no longer owns the collapse control");
	assert.equal(toggle("child").parentElement, panel("child"), "collapse control belongs to its child panel");
	const toggleStyle = read("canvas.css").match(/\.gd-panel-toggle\s*\{([^}]+)\}/)![1];
	assert.match(toggleStyle, /left:\s*16px/);
	assert.match(toggleStyle, /top:\s*16px/);
	toggle("grandchild").dispatch("click");
	assert.equal(toggle("grandchild").textContent, "+");
	toggle("child").dispatch("click");
	assert.equal(panel("grandchild").hidden, true);
	assert.equal(withClass(panel("child"), "gd-panel-body")[0].hidden, true);
	assert.equal(toggle("child").getAttribute("aria-expanded"), "false");
	await canvas.serverEvent("change", { slug: "alpha", file: "design.json" });
	assert.equal(panel("grandchild").hidden, true, "ancestor collapse survives manifest refresh");
	toggle("child").dispatch("click");
	assert.equal(panel("grandchild").hidden, false);
	assert.equal(toggle("grandchild").textContent, "+", "descendant retains its own collapsed state");
	assert.equal(withClass(panel("grandchild"), "gd-panel-body")[0].hidden, true);
});

test("child selection shows system, exact reference and selected subtree only", async () => {
	const design = (slug: string, parent?: { slug: string; file: string }) => ({ slug, title: slug, parent, artboards: [1, 2].map(i => ({ file: `${i}.html`, title: `${slug} ${i}`, width: 400, height: 300 })) });
	const alpha = design("alpha"), child = design("child", { slug: "alpha", file: "2.html" }), other = design("other", { slug: "alpha", file: "1.html" }), grandchild = design("grandchild", { slug: "child", file: "1.html" });
	const family = { designs: [alpha, child, other, grandchild] };
	const canvas = await loadCanvas(300, {
		"/t/api/system": { exists: true, file: "system.html", width: 1440, height: 900 },
		"/t/api/designs": { designs: [alpha, child, other, grandchild].map(d => ({ ...d, valid: true })) },
		"/t/api/designs/alpha": alpha, "/t/api/designs/alpha/family": family,
		"/t/api/designs/child": child, "/t/api/designs/child/family": family,
	});
	assert.doesNotMatch(read("index.html"), /id="gd-design"/);
	canvas.document.getElementById("gd-designs-toggle").dispatch("click");
	assert.equal(canvas.document.getElementById("gd-panel").hidden, true);
	assert.equal(canvas.document.getElementById("gd-designs").hidden, false);
	const tree = canvas.document.getElementById("gd-design-tree");
	assert.equal(tree.children.length, 1);
	const toggle = withClass(tree, "gd-design-expand")[0];
	toggle.dispatch("click");
	assert.equal(toggle.getAttribute("aria-expanded"), "false");
	toggle.dispatch("click");
	const childLink = () => withClass(tree, "gd-design-link").find(link => link.parentElement?.dataset.slug === "child")!;
	assert.match(childLink().title, /alpha\/2.html/);
	childLink().dispatch("click");
	for (let i = 0; i < 10; i++) await flush();
	assert.equal(childLink().getAttribute("aria-current"), "page");
	const sources = canvas.frames().map(f => f.src.replace(/\?v=.*$/, ""));
	assert.ok(sources.some(s => s.endsWith("system.html")));
	assert.equal(sources.filter(s => s.includes("files/alpha/")).length, 1);
	assert.ok(sources.some(s => s.endsWith("files/alpha/2.html")));
	assert.ok(!sources.some(s => s.includes("files/other/")));
	assert.equal(withClass(canvas.world, "gd-page-panel").length, 2);
	assert.equal(withClass(canvas.world, "gd-parent-reference").length, 1);
	assert.equal(withClass(canvas.world, "gd-panel-toggle").length, 1, "only descendant panel can collapse");
});

test("branch confirmation lists descendants, supports cancellation and returns to a surviving parent", async () => {
	const beta = { slug: "beta", title: "Beta", valid: true, mtime: 1 };
	const alpha = { ...beta, slug: "alpha", title: "Alpha", parent: { slug: "beta", file: "01-only.html" } };
	const child = { ...alpha, slug: "child", title: "Child", parent: { slug: "alpha", file: "01-a.html" } };
	const canvas = await loadCanvas(300, {
		"/t/api/designs": { designs: [child, alpha, beta] },
		"/t/api/designs/alpha/delete": { deleted: ["alpha", "child"] },
	});
	const el = (id: string) => canvas.document.getElementById(id);
	const remove = withClass(el("gd-design-tree"), "gd-delete-reference")[1];
	remove.dispatch("click");
	assert.deepEqual(el("gd-delete-list").children.map(li => li.textContent), ["Alpha — .design/alpha/", "Child — .design/child/"]);
	el("gd-delete-cancel").dispatch("click");
	assert.equal(canvas.posts.length, 0);
	remove.dispatch("click");
	canvas.replies["/t/api/designs"] = { designs: [beta] };
	el("gd-delete-confirm").dispatch("click");
	await flush();
	assert.deepEqual(canvas.posts, [{ url: "/t/api/designs/alpha/delete", body: { expected: [{ slug: "alpha", mtime: 1 }, { slug: "child", mtime: 1 }] } }]);
	assert.equal(canvas.urls.at(-1), "/t/d/beta/");
	assert.equal(withClass(el("gd-design-tree"), "gd-design-link").length, 1);
	canvas.replies["/t/api/designs"] = { designs: [] };
	await canvas.serverEvent("deleted", { deleted: ["beta"] });
	assert.equal(canvas.urls.at(-1), "/t/");
	assert.equal(canvas.frames().length, 0);
	assert.equal(el("gd-no-designs").hidden, false);
});

test("cyclic references keep the selected proposals visible", async () => {
	const design = (slug: string, parent: { slug: string; file: string }) => ({
		slug, title: slug, brief: "", parent,
		artboards: [1, 2].map(i => ({ file: `${i}.html`, title: `${slug} ${i}`, width: 400, height: 300 })),
	});
	const alpha = design("alpha", { slug: "beta", file: "1.html" });
	const beta = design("beta", { slug: "alpha", file: "2.html" });
	const canvas = await loadCanvas(300, {
		"/t/api/designs/alpha": alpha,
		"/t/api/designs/alpha/family": {
			designs: [{ ...beta, artboards: [beta.artboards[0]] }, alpha],
			warnings: ["Missing or cyclic reference: showing available proposals only."],
		},
	});
	const selected = canvas.boards.filter(board => board.frame.src.includes("/files/alpha/"));
	assert.equal(selected.length, 2);
	for (const board of selected) {
		for (let node: FakeElement | null = board.wrapper; node; node = node.parentElement) {
			assert.equal(node.hidden, false, `selected proposal hidden by ${node.className}`);
		}
	}
});

test("family branches use vertical space without widening original proposal gaps", async () => {
	const artboard = (file: string) => ({ file, title: file, width: 400, height: 300 });
	const parent = { slug: "alpha", title: "Home", artboards: [artboard("01-a.html"), artboard("02-b.html")] };
	const children = ["pricing", "about"].map((slug, index) => ({ slug, title: slug, parent: { slug: "alpha", file: parent.artboards[index].file }, artboards: [1, 2, 3].map((i) => artboard(`${i}.html`)) }));
	const canvas = await loadCanvas(300, { "/t/api/designs/alpha": parent, "/t/api/designs/alpha/family": { designs: [parent, ...children], warnings: [] } });
	const nodes = withClass(canvas.world, "gd-page-panel");
	assert.equal(withClass(nodes[0], "gd-artboard").length, 2, "root alternatives share one panel");
	assert.ok(parseFloat(nodes[1].style.top) >= 700, "child group has a generous vertical gap");
	assert.ok(parseFloat(nodes[2].style.top) > parseFloat(nodes[1].style.top) + 400, "separate branches occupy separate vertical rows");
	assert.equal(withClass(canvas.world, "gd-panel-connection").length, 2);
	const routes = withClass(canvas.world, "gd-parent-route");
	for (const route of routes) {
		const x = parseFloat(route.style.left);
		const y = parseFloat(route.style.top);
		const width = parseFloat(route.style.width);
		const height = parseFloat(route.style.height);
		for (const node of nodes) {
			const left = parseFloat(node.style.left), top = parseFloat(node.style.top);
			const panelWidth = parseFloat(node.style.width), panelHeight = 504;
			const intersects = width === 0
				? x > left && x < left + panelWidth && y < top + panelHeight && y + height > top
				: y > top && y < top + panelHeight && x < left + panelWidth && x + width > left;
			assert.equal(intersects, false, "connector routes never cross proposal rectangles");
		}
	}
});

test("child Compare restores focus by slug and file", async () => {
	const design = (slug: string) => ({ slug, title: slug, brief: "", artboards: [{ file: "same.html", title: slug, tradeoff: "", width: 400, height: 300 }] });
	const alpha = design("alpha");
	const beta = { ...design("beta"), parent: { slug: "alpha", file: "same.html" } };
	const handoffs = { version: 1, chosen: "same.html", handoffs: { "same.html": { status: "implemented", previewUrl: "http://127.0.0.1:9999/", sentAt: null, startedAt: null, implementedAt: "2026-01-01" } } };
	const canvas = await loadCanvas(300, {
		"/t/api/designs/alpha": alpha,
		"/t/api/designs/alpha/family": { designs: [alpha, beta], warnings: [] },
		"/t/api/designs/alpha/handoffs": handoffs,
		"/t/api/designs/beta/handoffs": handoffs,
	});
	const buttons = withClass(canvas.world, "gd-compare-start");
	assert.equal(buttons.length, 2);
	buttons[1].dispatch("click");
	canvas.document.getElementById("gd-compare-back").dispatch("click");
	assert.ok(canvas.document.activeElement === buttons[1]);
});

test("device toolbar uses three accessible icon buttons with desktop selected initially", () => {
	const html = read("index.html");
	assert.doesNotMatch(html, /<select[^>]*id="gd-device"/);
	for (const device of ["mobile", "tablet", "desktop"]) {
		const button = html.match(new RegExp(`<button[^>]*id="gd-device-${device}"[\\s\\S]*?</button>`))![0];
		assert.match(button, /aria-label="(?:Mobile|Tablet|Desktop)"/);
		assert.match(button, new RegExp(`aria-pressed="${device === "desktop"}"`));
		assert.match(button, /<svg[^>]*aria-hidden="true"/);
	}
});

test("device buttons enforce desktop minimums and preserve larger authored dimensions", async () => {
	const canvas = await loadCanvas(500, {
		"/t/api/system": { exists: true, file: "system.html", width: 1440, height: 900 },
		"/t/api/designs/alpha": {
			slug: "alpha", title: "Alpha", artboards: [
				{ file: "01-a.html", title: "First", width: 400, height: 500 },
				{ file: "02-b.html", title: "Second", width: 1920, height: 300 },
			],
		},
	});
	const device = (name: string) => canvas.document.getElementById(`gd-device-${name}`);
	device("mobile").dispatch("click");
	assert.equal(device("mobile").getAttribute("aria-pressed"), "true");
	assert.equal(device("tablet").getAttribute("aria-pressed"), "false");
	assert.equal(device("desktop").getAttribute("aria-pressed"), "false");
	assert.equal(canvas.boards[0].frame.style.width, "1440px", "system board is unchanged");
	for (const board of canvas.boards.slice(1)) {
		assert.equal(board.frame.style.width, "390px");
		assert.equal(board.wrapper.style.width, "390px", "mobile proposal wrapper cannot grow wider than panel geometry allows");
		assert.equal(board.frame.style.height, "844px");
	}
	device("tablet").dispatch("click");
	assert.equal(device("tablet").getAttribute("aria-pressed"), "true");
	assert.equal(device("mobile").getAttribute("aria-pressed"), "false");
	for (const board of canvas.boards.slice(1)) {
		assert.equal(board.frame.style.width, "768px");
		assert.equal(board.wrapper.style.width, "768px");
		assert.equal(board.frame.style.height, "1024px");
	}
	device("desktop").dispatch("click");
	assert.equal(device("desktop").getAttribute("aria-pressed"), "true");
	assert.equal(device("tablet").getAttribute("aria-pressed"), "false");
	assert.equal(canvas.boards[1].frame.style.width, "1440px");
	assert.equal(canvas.boards[1].wrapper.style.width, "1440px");
	assert.equal(canvas.boards[1].frame.style.height, "900px");
	assert.equal(canvas.boards[2].frame.style.width, "1920px");
	assert.equal(canvas.boards[2].frame.style.height, "900px");
	assert.deepEqual(canvas.posts, [], "device changes never persist manifest edits");
});

test("device choice survives proposal reloads and design switches", async () => {
	const canvas = await loadCanvas();
	canvas.document.getElementById("gd-device-mobile").dispatch("click");
	await canvas.serverEvent("show", { slug: "alpha" });
	assert.equal(canvas.frames()[0].style.width, "390px");
	await canvas.serverEvent("show", { slug: "beta" });
	assert.equal(canvas.frames()[0].style.width, "390px");
	assert.equal(canvas.frames()[0].style.height, "844px");
});

test("device sizes remain active in focus mode and resize both Compare frames", async () => {
	const canvas = await loadCanvas(300, { "/t/api/designs/alpha/handoffs": handoffDoc("01-a.html", { "01-a.html": { status: "implemented", previewUrl: "http://localhost:5173/" } }) });
	click(canvas.boards[0].shield!, 10, 10);
	canvas.document.getElementById("gd-device-mobile").dispatch("click");
	assert.equal(canvas.boards[0].frame.style.width, "390px");
	canvas.document.getElementById("gd-back").dispatch("click");
	assert.equal(canvas.boards[0].frame.style.height, "844px");
	withClass(canvas.boards[0].wrapper, "gd-compare-start")[0].dispatch("click");
	const panes = canvas.document.getElementById("gd-compare-panes");
	const frames = panes.children.map((pane) => pane.children.find((child) => child.localName === "iframe")!);
	assert.equal(frames[0].style.width, "390px");
	assert.equal(frames[1].style.width, "390px");
	canvas.document.getElementById("gd-device-tablet").dispatch("click");
	for (const frame of frames) {
		assert.equal(frame.style.width, "768px");
		assert.equal(frame.style.height, "1024px");
	}
});

test("pan gestures cancel native selection and clean up on cancellation or lost capture", async () => {
	const canvas = await loadCanvas();
	const down = (target: FakeElement, button = 0) => target.dispatch("pointerdown", { button, pointerId: 1, clientX: 10, clientY: 10 });
	assert.equal(down(canvas.viewport).defaultPrevented, true);
	assert.equal(canvas.viewport.classes.has("gd-panning"), true);
	canvas.viewport.dispatch("lostpointercapture", { pointerId: 1 });
	assert.equal(canvas.viewport.classes.has("gd-panning"), false);
	const before = canvas.world.style.transform;
	canvas.viewport.dispatch("pointermove", { pointerId: 1, clientX: 80, clientY: 80 });
	assert.equal(canvas.world.style.transform, before);
	assert.equal(down(canvas.boards[0].shield!).defaultPrevented, true);
	canvas.viewport.dispatch("pointercancel", { pointerId: 1 });
	assert.equal(canvas.viewport.classes.has("gd-panning"), false);
	assert.equal(down(canvas.viewport, 2).defaultPrevented, false);
	const button = canvas.document.createElement("button");
	canvas.viewport.append(button);
	assert.equal(down(button).defaultPrevented, false);
	click(canvas.boards[0].shield!, 10, 10);
	assert.equal(down(canvas.viewport).defaultPrevented, false, "focused views retain native interaction");
	assert.match(read("canvas.css"), /\.gd-viewport:not\(\.gd-focused\)\s*\{[^}]*user-select:\s*none/s);
});

test("a drag over an artboard pans the canvas, and in comment mode a click is routed to the inspector as a pick", async () => {
	const canvas = await loadCanvas();
	const [first] = canvas.boards;
	first.frame.rect = { left: 100, top: 100, width: 720, height: 450 };
	const before = canvas.world.style.transform;
	first.shield!.dispatch("pointerdown", { button: 0, pointerId: 1, clientX: 150, clientY: 150 });
	first.shield!.dispatch("pointermove", { pointerId: 1, clientX: 190, clientY: 170 });
	first.shield!.dispatch("pointerup", { button: 0, pointerId: 1, clientX: 190, clientY: 170 });
	assert.notEqual(canvas.world.style.transform, before, "the drag panned");
	assert.equal(canvas.navMode.textContent, "Navigating", "a drag never enters focus mode");

	canvas.document.getElementById("gd-comment").dispatch("click");
	click(first.shield!, 150, 130);
	assert.equal(canvas.navMode.textContent, "Navigating", "comment mode picks instead of focusing");
	// The frame shows a 1440x900 artboard at half size: (150-100)/0.5, (130-100)/0.5.
	assert.deepEqual(first.frame.contentWindow!.posted.at(-1), { type: "gd:pick-at", x: 100, y: 60 });
});

// S14: `open` while a canvas page is connected sends it a show event instead of opening a tab.

test("a show event for the same design re-fetches its manifest and reloads its artboards, keeping zoom, pan and focus", async () => {
	const canvas = await loadCanvas();
	// A laid-out world, so a fit() during the refresh would visibly change the view.
	Object.defineProperty(canvas.world, "offsetWidth", { get: () => 2000 });
	Object.defineProperty(canvas.world, "offsetHeight", { get: () => 900 });
	canvas.viewport.dispatch("wheel", { deltaX: 0, deltaY: 40, deltaMode: 0, ctrlKey: true, metaKey: false, shiftKey: false, clientX: 300, clientY: 300 });
	const view = canvas.world.style.transform;
	const zoom = canvas.zoomLevel.textContent;
	const before = canvas.frames();
	const manifestFetches = canvas.fetched.filter((url) => url === "/t/api/designs/alpha").length;
	// A file written while the page missed the change event: the refresh must still pick it up.
	(canvas.replies["/t/api/designs/alpha"] as { artboards: unknown[] }).artboards.push({ file: "03-c.html", title: "Third", tradeoff: "", width: 400, height: 300 });
	await canvas.serverEvent("show", { slug: "alpha" });
	assert.equal(canvas.fetched.filter((url) => url === "/t/api/designs/alpha").length, manifestFetches + 1, "the manifest is fetched again");
	const after = canvas.frames();
	assert.equal(after.length, 3, "the new artboard appears");
	assert.ok(after.every((frame) => !before.includes(frame)), "every artboard is reloaded");
	assert.equal(canvas.world.style.transform, view, "pan and zoom stay");
	assert.equal(canvas.zoomLevel.textContent, zoom);
	assert.equal(canvas.urls.at(-1), "/t/d/alpha/");

	// Focus mode survives a refresh of the same design, on the same artboard.
	const shield = canvas.frames()[0].parentElement!.children.find((child) => child.classes.has("gd-shield"))!;
	click(shield, 200, 200);
	assert.match(canvas.navMode.textContent, /^Using: First/);
	await canvas.serverEvent("show", { slug: "alpha" });
	assert.match(canvas.navMode.textContent, /^Using: First/, "focus stays on the same artboard");
	assert.equal(canvas.zoomLevel.textContent, "67%");
});

test("a show event for another design leaves focus, loads that design and replaces the URL", async () => {
	const canvas = await loadCanvas(300, { "/t/api/designs": { designs: [
		{ slug: "alpha", title: "Alpha", valid: true }, { slug: "beta", title: "Beta", valid: true },
	] } });
	const [first] = canvas.boards;
	click(first.shield!, 200, 200);
	assert.match(canvas.navMode.textContent, /^Using:/);
	await canvas.serverEvent("show", { slug: "beta" });
	assert.ok(canvas.fetched.includes("/t/api/designs/beta"), "the other design's manifest is loaded");
	assert.ok(canvas.fetched.includes("/t/api/designs/beta/comments"), "and its comments");
	assert.equal(canvas.urls.at(-1), "/t/d/beta/");
	assert.equal(canvas.document.getElementById("gd-title").textContent, "Beta");
	assert.equal(withClass(canvas.document.getElementById("gd-design-tree"), "gd-design-link")[1].getAttribute("aria-current"), "page");
	assert.equal(canvas.navMode.textContent, "Navigating", "focus mode ends when the design changes");
	assert.deepEqual(canvas.frames().map((frame) => frame.title), ["Only artboard"]);

	await canvas.serverEvent("show", { slug: null });
	assert.equal(canvas.urls.at(-1), "/t/", "null shows the system-only view at the root URL");
	assert.equal(canvas.document.getElementById("gd-title").textContent, "OpenCode Design");
	assert.deepEqual(canvas.frames(), []);

	const fetches = canvas.fetched.length;
	for (const data of [{ slug: 3 }, {}, "beta", { slug: "../x" }]) await canvas.serverEvent("show", data);
	assert.equal(canvas.fetched.length, fetches, "a malformed show event is ignored");
});

function loadInspector(revision = "") {
	const posted: any[] = [];
	const listeners = new Map<string, Listener[]>();
	class Element {}
	const style = () => ({ cursor: "" });
	const makeNode = () => Object.assign(new Element(), {
		style: style(),
		isConnected: false,
		setAttribute() {},
		hasAttribute: () => false,
		getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10 }),
	});
	const button = Object.assign(new Element(), {
		id: "cta",
		localName: "button",
		innerText: "Buy now",
		parentElement: null,
		hasAttribute: () => false,
		getAttribute: () => null,
		getBoundingClientRect: () => ({ left: 4, top: 8, width: 60, height: 20 }),
	});
	const scrolling = { scrollTop: 0, scrollLeft: 0, clientHeight: 100, scrollHeight: 100, clientWidth: 100, scrollWidth: 100, parentElement: null };
	const documentElement = Object.assign(makeNode(), { append() {} });
	const document = {
		currentScript: { dataset: { revision } },
		documentElement,
		body: makeNode(),
		scrollingElement: scrolling,
		createElement: makeNode,
		elementFromPoint: () => button,
		querySelectorAll: (selector: string) => (selector === "#cta" ? [button] : selector === ".ambiguous" ? [button, button] : []),
		querySelector: () => null,
	};
	const parent = { postMessage: (message: any) => posted.push(structuredCopy(message)) };
	const context: Record<string, any> = {
		document,
		Element,
		CSS: { escape: (value: string) => value },
		getComputedStyle: () => ({ overflowX: "hidden", overflowY: "hidden" }),
		requestAnimationFrame: () => 0,
		MutationObserver: class { observe() {} },
		parent,
		addEventListener(type: string, listener: Listener) {
			listeners.set(type, [...(listeners.get(type) ?? []), listener]);
		},
	};
	context.window = context;
	vm.runInNewContext(read("inspector.js"), context);
	const fire = (type: string, init: Record<string, unknown>) => {
		const event: any = { defaultPrevented: false, propagationStopped: false, ...init, preventDefault() { event.defaultPrevented = true; }, stopPropagation() { event.propagationStopped = true; }, stopImmediatePropagation() { event.propagationStopped = true; } };
		for (const listener of listeners.get(type) ?? []) listener(event);
		return event;
	};
	const fromParent = (data: unknown) => fire("message", { source: parent, data });
	return { posted, fire, fromParent };
}

test("only unused plain arrows leave a focused proposal via the inspector", () => {
	const inspector = loadInspector();
	const arrow = (extra = {}) => inspector.fire("keydown", { key: "ArrowRight", ...extra });
	assert.equal(arrow().defaultPrevented, false);
	inspector.fromParent({ type: "gd:focus", enabled: true, navigate: true });
	for (const extra of [{ shiftKey: true }, { ctrlKey: true }, { isComposing: true }, { target: { isContentEditable: true } }, { target: { closest: () => ({}) } }]) {
		assert.equal(arrow(extra).defaultPrevented, false);
	}
	arrow({ defaultPrevented: true });
	assert.equal(arrow().defaultPrevented, true);
	assert.equal(arrow({ key: "ArrowLeft" }).defaultPrevented, true);
	inspector.fromParent({ type: "gd:focus", enabled: false });
	assert.equal(arrow().defaultPrevented, false);
	assert.deepEqual(inspector.posted, [{ type: "gd:step-proposal", direction: 1 }, { type: "gd:step-proposal", direction: -1 }]);
});

test("the inspector forwards Esc in focus mode and Shift+Esc in Compare", () => {
	const inspector = loadInspector();
	const pressEsc = (shiftKey = false) => inspector.fire("keydown", { key: "Escape", shiftKey });
	assert.equal(pressEsc().defaultPrevented, false);
	assert.deepEqual(inspector.posted, []);

	inspector.fromParent({ type: "gd:focus", enabled: true });
	assert.equal(pressEsc().defaultPrevented, true);
	assert.deepEqual(inspector.posted, [{ type: "gd:exit-focus" }]);
	inspector.fromParent({ type: "gd:focus", enabled: false });
	assert.equal(pressEsc().defaultPrevented, false);
	assert.equal(inspector.posted.length, 1);

	inspector.fromParent({ type: "gd:focus", enabled: true, escapeExitsFocus: false });
	assert.equal(pressEsc().defaultPrevented, false);
	assert.equal(inspector.posted.length, 1);
	assert.equal(pressEsc(true).defaultPrevented, true);
	assert.deepEqual(inspector.posted.at(-1), { type: "gd:exit-focus" });
	inspector.fire("keydown", { key: "Enter", shiftKey: true });
	assert.equal(inspector.posted.length, 2);
});

test("the inspector picks the element under a routed point only in comment mode", () => {
	const inspector = loadInspector();
	inspector.fromParent({ type: "gd:pick-at", x: 10, y: 12 });
	assert.deepEqual(inspector.posted, [], "no pick outside comment mode");
	inspector.fromParent({ type: "gd:mode", enabled: true });
	inspector.fromParent({ type: "gd:pick-at", x: 10, y: 12 });
	assert.deepEqual(inspector.posted, [{ type: "gd:pick", selector: "#cta", excerpt: "Buy now", rect: { x: 4, y: 8, width: 60, height: 20 } }]);
	inspector.fromParent({ type: "gd:pick-at", x: "10", y: 12 });
	assert.equal(inspector.posted.length, 1, "non-numeric points are ignored");
});

test("inspector binds selections to served revision and revalidates unique selector and excerpt", () => {
	const revision = "a".repeat(64);
	const inspector = loadInspector(revision);
	inspector.fromParent({ type: "gd:mode", enabled: true });
	inspector.fromParent({ type: "gd:pick-at", x: 10, y: 12 });
	assert.equal(inspector.posted[0].revision, revision);
	const input = { type: "gd:validate-scope", id: 1, revision, areas: [{ selector: "#cta", excerpt: "Buy now" }] };
	inspector.fromParent(input);
	assert.deepEqual(inspector.posted.at(-1), { type: "gd:scope-validation", id: 1, valid: true });
	for (const invalid of [{ ...input, revision: "b".repeat(64) }, { ...input, areas: [{ selector: "#missing", excerpt: "" }] }, { ...input, areas: [{ selector: ".ambiguous", excerpt: "Buy now" }] }, { ...input, areas: [{ selector: "#cta", excerpt: "Different element" }] }]) {
		inspector.fromParent(invalid);
		assert.equal(inspector.posted.at(-1).valid, false);
	}
	const count = inspector.posted.length;
	inspector.fire("message", { source: {}, data: input });
	assert.equal(inspector.posted.length, count, "untrusted frame cannot request validation");
});

test("in focus mode the inspector leaves the wheel to the artboard and never pans the canvas", () => {
	const inspector = loadInspector();
	const wheel = { deltaX: 0, deltaY: 50, deltaMode: 0, shiftKey: false, clientX: 1, clientY: 1, target: null };
	const unfocused = inspector.fire("wheel", { ...wheel, ctrlKey: false, metaKey: false });
	assert.equal(unfocused.defaultPrevented, true);
	assert.equal(inspector.posted.at(-1).type, "gd:wheel");
	inspector.posted.length = 0;
	inspector.fromParent({ type: "gd:focus", enabled: true });
	const plain = inspector.fire("wheel", { ...wheel, ctrlKey: false, metaKey: false });
	assert.equal(plain.defaultPrevented, false, "the artboard scrolls natively");
	const zoom = inspector.fire("wheel", { ...wheel, ctrlKey: true, metaKey: false });
	assert.equal(zoom.defaultPrevented, true, "Ctrl/Cmd+wheel never zooms the browser page");
	assert.deepEqual(inspector.posted, []);
});

test("child view shows the parent's read-only captures beside its proposal and keeps child captures separate", async () => {
	const artboards = [{ file: "01.html", title: "Home", width: 1440, height: 900 }];
	const parent = { slug: "home", title: "Home", artboards, captures: [{ id: "first", name: "Home" }, { id: "second", name: "Menu" }] };
	const child = { slug: "alpha", title: "Variation", artboards, parent: { slug: "home", file: "01.html" } };
	const canvas = await loadCanvas(300, {
		"/t/api/designs/alpha": child,
		"/t/api/designs/alpha/family": { designs: [parent, { ...child, captures: [{ id: "local", name: "Local" }] }] },
	});
	const [original, local] = withClass(canvas.world, "gd-current");
	const [proposal] = withClass(canvas.world, "gd-parent-reference");
	assert.equal(original.hidden, false);
	assert.equal(original.style.top, proposal.style.top);
	assert.ok(parseFloat(original.style.left) + parseFloat(original.style.width) < parseFloat(proposal.style.left));
	const [frame] = withClass(original, "gd-artboard-frame");
	assert.match(frame.src, /home\/references\/first$/);
	assert.equal(withClass(original, "gd-delete-reference").length, 0);
	const [select] = withClass(original, "gd-capture-controls")[0].children;
	select.value = "second";
	select.dispatch("change");
	assert.match(frame.src, /home\/references\/second\?v=/);
	assert.match(withClass(local, "gd-artboard-frame")[0].src, /alpha\/references\/local$/);
	assert.equal(withClass(local, "gd-delete-reference").length, 1);
});

test("grandchild view loads inherited captures from the original owner beside the immediate parent", async () => {
	const artboards = [{ file: "01.html", title: "Home", width: 1440, height: 900 }];
	const parent = { slug: "variation", title: "Variation", artboards, parent: { slug: "home", file: "01.html" },
		captureSlug: "home", captureSources: ["variation", "home"], captures: [{ id: "original", name: "Original" }] };
	const child = { slug: "alpha", title: "Detail", artboards, parent: { slug: "variation", file: "01.html" } };
	const canvas = await loadCanvas(300, {
		"/t/api/designs/alpha": child,
		"/t/api/designs/alpha/family": { designs: [parent, child] },
	});
	const [original] = withClass(canvas.world, "gd-current");
	assert.equal(original.hidden, false);
	assert.match(withClass(original, "gd-artboard-frame")[0].src, /home\/references\/original$/);
	assert.equal(withClass(original, "gd-delete-reference").length, 0);
	assert.equal(canvas.frames().length, 3);
});

test("the selected design keeps its family's named captures outside proposal controls", async () => {
	const alpha = { slug: "alpha", title: "Home", artboards: [{ file: "01.html", title: "Home", width: 1440, height: 900 }] };
	const captures = [{ id: "first", name: "Home" }, { id: "second", name: "Menu" }];
	const canvas = await loadCanvas(300, {
		"/t/api/designs/alpha": alpha,
		"/t/api/designs/alpha/family": { designs: [{ ...alpha, captures }] },
	}, false, message => message.includes("“Menu”"));
	const [board] = withClass(canvas.world, "gd-current");
	assert.ok(board);
	const [panel] = withClass(canvas.world, "gd-page-panel");
	assert.ok(canvas.world.children.includes(board));
	assert.equal(withClass(panel, "gd-current").length, 0);
	assert.ok(parseFloat(board.style.left) + parseFloat(board.style.width) < parseFloat(panel.style.left));
	assert.equal(withClass(canvas.world, "gd-implementation-choice").length, 1);
	assert.equal(withClass(board, "gd-new-page").length, 0);
	const [frame] = withClass(board, "gd-artboard-frame");
	assert.equal(frame.getAttribute("sandbox"), "");
	assert.match(frame.src, /references\/first$/);
	const controls = withClass(board, "gd-capture-controls")[0];
	assert.equal(controls.children.length, 2);
	const [select, remove] = controls.children;
	assert.equal(remove.getAttribute("aria-label"), "Delete selected reference");
	remove.dispatch("click");
	assert.equal(canvas.posts.length, 0, "cancel keeps the reference");
	assert.equal(select.children.length, 2);
	select.value = "second";
	select.dispatch("change");
	assert.match(frame.src, /references\/second\?v=/);
	canvas.replies["/t/api/designs/alpha/references"] = { removed: "second" };
	captures.pop();
	remove.dispatch("click");
	for (let i = 0; i < 10; i++) await flush();
	assert.deepEqual(canvas.posts, [{ url: "/t/api/designs/alpha/references", body: { action: "remove", id: "second" } }]);
	assert.match(withClass(withClass(canvas.world, "gd-current")[0], "gd-artboard-frame")[0].src, /references\/first$/);
});

test("canvas assets keep the sandbox, the source check and no remote URLs", () => {
	const canvas = read("canvas.js");
	assert.match(canvas, /frame\.setAttribute\("sandbox", "allow-scripts"\)/);
	assert.match(canvas, /candidate\.frame\.contentWindow === event\.source/);
	// Only the Compare preview of the running app (another loopback origin) may keep its own origin.
	assert.equal(canvas.split("allow-same-origin").length - 1, 1);
	assert.match(canvas, /const PREVIEW_SANDBOX = "allow-scripts allow-same-origin allow-forms allow-popups";/);
	for (const name of ["index.html", "canvas.css", "canvas.js", "inspector.js"]) {
		const source = read(name);
		assert.ok(!source.includes("allow-top-navigation"), `${name} must not grant top navigation`);
		if (name !== "canvas.js") assert.ok(!source.includes("allow-same-origin"), `${name} must not grant allow-same-origin`);
		assert.ok(!/https?:\/\//i.test(source), `${name} must not reference remote URLs`);
		assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML/.test(source), `${name} must not parse HTML strings`);
	}
	const html = read("index.html");
	assert.match(html, /id="gd-back"[^>]*>Back to canvas</);
	assert.match(html, /id="gd-nav-mode"[^>]*>Navigating</);
});

// S15: handoff badges, the chosen artboard, and Compare.

/** Every element under `root` (itself included) that matches `test`. */
function findAll(root: FakeElement, test: (element: FakeElement) => boolean): FakeElement[] {
	const found: FakeElement[] = test(root) ? [root] : [];
	for (const child of root.children) found.push(...findAll(child, test));
	return found;
}

const withClass = (root: FakeElement, name: string) => findAll(root, (element) => element.classes.has(name));
const texts = (root: FakeElement, name: string) => withClass(root, name).map((element) => element.textContent);

function handoffDoc(chosen: string | null, handoffs: Record<string, Record<string, unknown>>) {
	const entries = Object.fromEntries(Object.entries(handoffs).map(([file, entry]) => [file, { status: "sent", queued: false, sentAt: "2026-10-26T10:00:00.000Z", startedAt: null, implementedAt: null, ...entry }]));
	return { version: 1, chosen, handoffs: entries };
}

async function setHandoffs(canvas: Awaited<ReturnType<typeof loadCanvas>>, document: unknown) {
	canvas.replies["/t/api/designs/alpha/handoffs"] = document;
	await canvas.serverEvent("change", { slug: "alpha", file: "handoffs.json" });
}

const boardsOf = (canvas: Awaited<ReturnType<typeof loadCanvas>>) => withClass(canvas.world, "gd-artboard");

test("the handoff badge follows the state live", async () => {
	const canvas = await loadCanvas(300, { "/t/api/designs/alpha/handoffs": handoffDoc("01-a.html", { "01-a.html": { queued: true } }) });
	const [first, second] = boardsOf(canvas);
	assert.deepEqual(texts(first, "gd-handoff-badge"), ["Queued"]);
	assert.deepEqual(texts(second, "gd-handoff-badge"), [], "an artboard never handed off has no badge");
	const states: Array<[Record<string, unknown>, string]> = [
		[{ queued: false }, "Implementing…"],
		[{ status: "in_progress", startedAt: "2026-10-26T10:01:00.000Z" }, "In progress"],
		[{ status: "implemented", implementedAt: "2026-10-26T10:02:00.000Z", note: "Done with the header" }, "Implemented ✓"],
	];
	for (const [entry, label] of states) {
		await setHandoffs(canvas, handoffDoc("01-a.html", { "01-a.html": entry }));
		assert.deepEqual(texts(boardsOf(canvas)[0], "gd-handoff-badge"), [label], label);
	}
	assert.deepEqual(texts(boardsOf(canvas)[0], "gd-handoff-note"), ["Done with the header"]);
	assert.ok(canvas.fetched.filter((url) => url === "/t/api/designs/alpha/handoffs").length >= 4, "every handoffs.json change is fetched");
	assert.equal(boardsOf(canvas)[0], first, "a handoffs.json change does not reload the artboards");
});

test("the chosen artboard gets a Chosen badge and an accent frame; the others are labeled Alternative", async () => {
	const canvas = await loadCanvas(300, { "/t/api/designs/alpha/handoffs": handoffDoc(null, {}) });
	for (const board of boardsOf(canvas)) {
		assert.deepEqual(texts(board, "gd-choice"), [], "nothing is chosen yet");
		assert.equal(board.classes.has("gd-chosen"), false);
	}
	await setHandoffs(canvas, handoffDoc("02-b.html", { "02-b.html": {} }));
	const [first, second] = boardsOf(canvas);
	assert.deepEqual(texts(second, "gd-choice"), ["Chosen"]);
	assert.equal(second.classes.has("gd-chosen"), true);
	assert.deepEqual(texts(first, "gd-choice"), ["Alternative"]);
	assert.equal(first.classes.has("gd-chosen"), false);
	await setHandoffs(canvas, handoffDoc("01-a.html", { "02-b.html": {}, "01-a.html": {} }));
	assert.deepEqual(boardsOf(canvas).map((board) => texts(board, "gd-choice")[0]), ["Chosen", "Alternative"], "a new handoff moves Chosen");
});

test("Compare appears only on an implemented artboard with a loopback previewUrl other than the canvas", async () => {
	const canvas = await loadCanvas();
	const compareButtons = () => boardsOf(canvas).map((board) => withClass(board, "gd-compare-start").length);
	const cases: Array<[Record<string, unknown>, number]> = [
		[{ status: "implemented" }, 0],
		[{ status: "in_progress", previewUrl: "http://localhost:3000/" }, 0],
		[{ status: "implemented", previewUrl: "http://example.com/" }, 0],
		[{ status: "implemented", previewUrl: "http://localhost:4100/" }, 0],
		[{ status: "implemented", previewUrl: "javascript:alert(1)" }, 0],
		[{ status: "implemented", previewUrl: "http://localhost:3000/" }, 1],
		[{ status: "implemented", previewUrl: "http://[::1]:3000/" }, 1],
	];
	for (const [entry, count] of cases) {
		await setHandoffs(canvas, handoffDoc("01-a.html", { "01-a.html": entry }));
		assert.deepEqual(compareButtons(), [count, 0], JSON.stringify(entry));
	}
});

test("Compare shows the artboard and the sandboxed app side by side at the artboard size, and Shift+Esc or Back exits", async () => {
	const canvas = await loadCanvas(300, { "/t/api/designs/alpha/handoffs": handoffDoc("01-a.html", { "01-a.html": { status: "implemented", previewUrl: "http://localhost:5173/login" } }) });
	const overlay = canvas.document.getElementById("gd-compare");
	const panes = canvas.document.getElementById("gd-compare-panes");
	const open = () => withClass(boardsOf(canvas)[0], "gd-compare-start")[0].dispatch("click");
	open();
	assert.equal(overlay.hidden, false);
	const frames = findAll(panes, (element) => element.localName === "iframe");
	assert.equal(frames.length, 2);
	const [artboard, preview] = frames;
	assert.equal(artboard.getAttribute("sandbox"), "allow-scripts", "the artboard stays sandboxed as on the canvas");
	assert.equal(artboard.src, "/t/files/alpha/01-a.html");
	artboard.dispatch("load");
	assert.deepEqual(artboard.contentWindow!.posted.at(-1), { type: "gd:focus", enabled: true, escapeExitsFocus: false });
	assert.equal(preview.getAttribute("sandbox"), "allow-scripts allow-same-origin allow-forms allow-popups");
	assert.equal(preview.getAttribute("referrerpolicy"), "no-referrer");
	assert.equal(preview.src, "http://localhost:5173/login");
	for (const frame of frames) assert.deepEqual([frame.style.width, frame.style.height], ["1440px", "900px"]);
	const link = canvas.document.getElementById("gd-compare-open");
	assert.equal(link.href, "http://localhost:5173/login");
	assert.equal(link.getAttribute("rel"), "noopener noreferrer");
	assert.equal(link.getAttribute("target"), "_blank");
	assert.equal(canvas.viewport.inert, true, "the canvas underneath is inert");

	const keydown = canvas.document.listeners.get("keydown") ?? [];
	const press = (shiftKey: boolean) => {
		const event: any = { key: "Escape", shiftKey, target: canvas.document.body, defaultPrevented: false, preventDefault() { event.defaultPrevented = true; } };
		keydown.forEach((listener) => listener(event));
	};
	press(false);
	assert.equal(overlay.hidden, false, "plain Esc stays");
	press(true);
	assert.equal(overlay.hidden, true, "Shift+Esc exits Compare");
	assert.deepEqual(panes.children, [], "the app frame is removed");
	assert.equal(canvas.viewport.inert, false);

	open();
	canvas.document.getElementById("gd-compare-back").dispatch("click");
	assert.equal(overlay.hidden, true, "Back to canvas exits Compare");

	open();
	const [shownArtboard] = findAll(panes, (element) => element.localName === "iframe");
	canvas.message({}, { type: "gd:exit-focus" });
	assert.equal(overlay.hidden, false, "only the compared artboard may ask to exit");
	canvas.message(shownArtboard.contentWindow, { type: "gd:exit-focus" });
	assert.equal(overlay.hidden, true, "Shift+Esc inside the artboard exits Compare");
});

test("Compare offers scale to fit when the pair is wider than the window", async () => {
	const canvas = await loadCanvas(300, { "/t/api/designs/alpha/handoffs": handoffDoc("01-a.html", { "01-a.html": { status: "implemented", previewUrl: "http://localhost:3000/" } }) });
	const stage = canvas.document.getElementById("gd-compare-stage");
	stage.rect = { left: 0, top: 0, width: 500, height: 600 };
	withClass(boardsOf(canvas)[0], "gd-compare-start")[0].dispatch("click");
	const fit = canvas.document.getElementById("gd-compare-fit");
	const field = canvas.document.getElementById("gd-compare-fit-field");
	const panes = canvas.document.getElementById("gd-compare-panes");
	assert.equal(field.hidden, false, "two desktop boards do not fit in 500 px");
	assert.equal(panes.style.transform, "none", "Compare starts at 100%");
	fit.checked = true;
	fit.dispatch("change");
	assert.match(panes.style.transform, /^scale\(0\.\d+\)$/);
	canvas.document.getElementById("gd-compare-back").dispatch("click");
	stage.rect = { left: 0, top: 0, width: 3200, height: 600 };
	withClass(boardsOf(canvas)[0], "gd-compare-start")[0].dispatch("click");
	assert.equal(field.hidden, true, "no toggle when the pair fits");
	assert.equal(panes.style.transform, "none");
});

test("proposal controls expose selection, merge and discard, with implementation only in the toolbar", async () => {
	const canvas = await loadCanvas(300, { "/t/api/implement": { queued: true } });
	const toast = canvas.document.getElementById("gd-toast");
	assert.match(read("index.html"), /<div id="gd-toast" class="gd-toast" role="status" aria-live="polite" hidden><\/div>/, "the toast starts hidden");
	assert.equal(withClass(canvas.world, "gd-implement-start").length, 0);
	assert.equal(withClass(canvas.world, "gd-implement-confirm").length, 0);
	assert.equal(withClass(canvas.world, "gd-discard-start").length, 2);
	for (const row of withClass(canvas.world, "gd-proposal-controls")) {
		assert.equal(row.children.length, 3);
		assert.equal(row.children[0].className, "gd-implement");
		assert.equal(row.children[1].className, "gd-create-merge");
		assert.equal(row.children[2].className, "gd-discard");
	}
	assert.match(read("canvas.css"), /\.gd-proposal-controls\s*\{[^}]*display:\s*flex;[^}]*align-items:\s*center/);
	const choice = withClass(canvas.world, "gd-implementation-choice")[0].children[0];
	choice.checked = true; choice.dispatch("change");
	canvas.document.getElementById("gd-implement-selected").dispatch("click");
	for (let i = 0; i < 10; i++) await flush();
	assert.deepEqual(canvas.posts.at(-1), { url: "/t/api/implement", body: { targets: [{ slug: "alpha", file: "01-a.html" }] } });
	assert.equal(toast.hidden, false);
	assert.equal(toast.textContent, "Sent 1 selected page together for implementation.");
});

test("an [::1] preview says browsers refuse to frame it, and keeps Open in new tab", async () => {
	const canvas = await loadCanvas(300, { "/t/api/designs/alpha/handoffs": handoffDoc("01-a.html", { "01-a.html": { status: "implemented", previewUrl: "http://[::1]:3000/" } }) });
	withClass(boardsOf(canvas)[0], "gd-compare-start")[0].dispatch("click");
	const message = canvas.document.getElementById("gd-compare-message");
	assert.equal(message.textContent, "Browsers do not frame [::1] under the canvas policy (CSP has no IPv6 sources): use Open in new tab, or report the preview on localhost.");
	assert.equal(canvas.document.getElementById("gd-compare-open").href, "http://[::1]:3000/");
});
