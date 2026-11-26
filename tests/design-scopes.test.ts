import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createDesignScopeStore, designScopeMessage, designScopeRevision, validateDesignScope } from "../lib/design-scopes.ts";
import { createDesignHandoffStore } from "../lib/design-handoffs.ts";
import { runDesignTool, type DesignCanvas } from "../lib/design.ts";
import { trySymlink } from "./helpers.ts";

async function fixture(t: TestContext) {
	const cwd = mkdtempSync(join(tmpdir(), "design-scopes-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const root = join(cwd, ".design");
	mkdirSync(join(root, "alpha"), { recursive: true });
	writeFileSync(join(root, "alpha", "page.html"), '<section id="pricing">Plans</section>');
	writeFileSync(join(root, "alpha", "design.json"), JSON.stringify({ title: "Alpha", artboards: [{ file: "page.html", title: "Page", width: 1280, height: 800 }] }));
	const input = { file: "page.html", revision: await designScopeRevision(root, "alpha", "page.html"), areas: [{ selector: "#pricing", excerpt: "Plans" }], changes: "Layout only; defer colors", preserve: "Header, footer, colors and behavior" };
	return { cwd, root, input, store: createDesignScopeStore(root) };
}

test("scoped requests persist independently, preserve whole-page choice and update by exact request ID", async t => {
	const { cwd, root, input, store } = await fixture(t);
	const pages = createDesignHandoffStore(root);
	await pages.markSent("alpha", "page.html", { queued: false });
	const before = readFileSync(join(root, "alpha", "handoffs.json"), "utf8");
	const first = await store.send("alpha", input, async request => {
		assert.equal((await store.list("alpha"))[0].id, request.id, "recorded before delivery");
		return { queued: true };
	});
	const second = await store.send("alpha", { ...input, changes: "Colors only" }, async () => {});
	assert.notEqual(first.id, second.id);
	const canvas = {} as DesignCanvas;
	await runDesignTool(cwd, { action: "handoff", target: "alpha/page.html", requestId: first.id, status: "in_progress" }, canvas);
	await runDesignTool(cwd, { action: "handoff", target: "alpha/page.html", requestId: first.id, status: "implemented", note: "Verified unchanged header", previewUrl: "http://localhost:3000" }, canvas);
	const requests = await createDesignScopeStore(root).list("alpha");
	assert.equal(requests[0].status, "implemented");
	assert.equal(requests[0].queued, false);
	assert.equal(requests[1].status, "sent");
	assert.equal(readFileSync(join(root, "alpha", "handoffs.json"), "utf8"), before);
	await assert.rejects(store.progress("alpha", "other.html", first.id, "implemented"), /Unknown scoped request/);
	await assert.rejects(store.progress("alpha", input.file, "missing-id", "implemented"), /Unknown scoped request/);
	await assert.rejects(store.progress("alpha", input.file, first.id, "implemented", undefined, "https://example.com"), /preview URL/);
});

test("stale revisions, malformed areas and unsafe paths refuse without delivery or history writes", async t => {
	const { root, input, store } = await fixture(t);
	for (const value of [{ ...input, areas: [] }, { ...input, areas: [...input.areas, ...input.areas] }, { ...input, file: "../page.html" }, { ...input, changes: " " }, { ...input, preserve: "x".repeat(2001) }, { ...input, areas: [{ selector: "x".repeat(501), excerpt: "" }] }]) {
		assert.throws(() => validateDesignScope(value));
	}
	writeFileSync(join(root, "alpha", "page.html"), "<section>Changed</section>");
	await assert.rejects(store.send("alpha", input, async () => { assert.fail("must not deliver"); }), /reselect/);
	assert.equal(existsSync(join(root, "alpha", "implementation-scopes.json")), false);
});

test("failed delivery rolls back only its request; retries and concurrent duplicate submits deliver once", async t => {
	const { input, store } = await fixture(t);
	const kept = await store.send("alpha", input, async () => {});
	await assert.rejects(store.send("alpha", input, async () => { throw new Error("offline"); }, "retry-request"), /offline/);
	assert.deepEqual((await store.list("alpha")).map(item => item.id), [kept.id]);
	let calls = 0;
	const deliver = async () => { calls++; return { queued: true }; };
	const [first, second] = await Promise.all([store.send("alpha", input, deliver, "retry-request"), store.send("alpha", input, deliver, "retry-request")]);
	assert.equal(first.id, second.id);
	assert.equal(calls, 1);
	await assert.rejects(store.send("alpha", { ...input, changes: "different" }, deliver, "retry-request"), /different scope/);
});

test("broken scoped history is never overwritten", async t => {
	const { root, store, input } = await fixture(t);
	const path = join(root, "alpha", "implementation-scopes.json");
	for (const raw of ["{bad", '{"version":2,"requests":[]}', '{"version":1,"requests":[{}]}']) {
		writeFileSync(path, raw);
		await assert.rejects(store.send("alpha", input, async () => {}));
		assert.equal(readFileSync(path, "utf8"), raw);
	}
});

test("scoped source and history reject symlink escapes", async t => {
	const { root, input, store } = await fixture(t);
	const outside = join(root, "outside"); mkdirSync(outside);
	writeFileSync(join(outside, "page.html"), "<p>private</p>");
	if (!trySymlink(outside, join(root, "alpha", "linked"))) { t.skip("Symlinks unavailable"); return; }
	await assert.rejects(designScopeRevision(root, "alpha", "linked/page.html"), /escapes/);
	writeFileSync(join(outside, "history.json"), '{"version":1,"requests":[]}');
	if (!trySymlink(join(outside, "history.json"), join(root, "alpha", "implementation-scopes.json"))) { t.diagnostic("File symlinks unavailable"); return; }
	await assert.rejects(store.send("alpha", input, async () => { assert.fail("must not deliver"); }));
	assert.equal(readFileSync(join(outside, "history.json"), "utf8"), '{"version":1,"requests":[]}');
});

test("scoped handoff names changes, preservation, source revision and scoped progress without unrelated feedback", async t => {
	const { store, input } = await fixture(t);
	const request = await store.send("alpha", input, async () => {});
	const message = designScopeMessage("alpha", request);
	for (const expected of [input.changes, input.preserve, input.revision, "#pricing", request.id, "requestId", "context only", "shared components", "Design agent", "Do not apply or resolve unrelated"]) assert.ok(message.includes(expected), expected);
});
