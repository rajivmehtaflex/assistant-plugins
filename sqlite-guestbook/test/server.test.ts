// Guestbook creation, read access, validation and workspace isolation on a real Things store.
import assert from "node:assert/strict";
import { after, before, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	BACKGROUND_CONTEXT as context,
	defineFacet,
	type PiRoamPrincipal,
	plugin,
	SelectionList,
	until,
	viewer,
	Workspace,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { thingServer, workspaceServer } from "@earendil-works/pi-roam/v1/server";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { ids, type KindServer, kindServer, refused, within } from "@earendil-works/pi-roam/v1/testing";
import { GuestbookEntries, GuestbookEntry } from "../contract.ts";
import { sqliteGuestbookPlugin } from "../plugin.ts";
import server from "../server.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

// Give Viewers a make endpoint so the server must deny their attempt for the guestbook kind itself.
const fixture = plugin("test.guestbook-make");
const ViewerKind = fixture.thing("viewer-kind", { version: 1, make: { atLeast: viewer }, ticks: {} });
const fixtureServer = defineFacet((host) => thingServer(host, ViewerKind, { implement: () => ({}) }));
const sessionServer = defineFacet((host) => workspaceServer(host, SessionWorkspace, {}));

let k: KindServer<typeof GuestbookEntry>;
before(async () => {
	k = await kindServer({ name: sqliteGuestbookPlugin.name, root: ROOT, server }, GuestbookEntry, context, [
		{ name: fixture.name, facet: fixtureServer },
		{ name: "pi.sessions", facet: sessionServer },
	]);
});
after(() => k?.close());

function session(name: string) {
	return k.things.makeWorkspace(
		{ kind: SessionWorkspace.name, workspace: k.pi, name, input: {}, by: { kind: "plugin", plugin: fixture.name } },
		context,
	);
}

async function personIn(name: string, workspace: WorkspaceId, role: "participant" | "viewer") {
	const person = await k.person(name, workspace);
	await k.role(workspace, workspace, { kind: "person", person: person.person }, role);
	return person;
}

function post(principal: PiRoamPrincipal, workspace: WorkspaceId, text: string) {
	return k.host.root(
		async (ctx) => {
			const ref = await ctx.get(Workspace, { workspace });
			return ref.makeThing!({ kind: GuestbookEntry.name, name: "Guestbook entry", input: { text } }, ctx);
		},
		context,
		{ principal },
	);
}

function entries(principal: PiRoamPrincipal, workspace: WorkspaceId) {
	return k.host.root(
		async (ctx) => {
			const ref = await ctx.get(SelectionList, { workspace, selection: GuestbookEntries.name, screen: "test" });
			(await ref.list.watch(ctx)).start(async () => {});
			const { rows } = await until(ref.list, (list) => list !== undefined, within("the guestbook listing", ctx));
			return rows.map(({ row }) => row);
		},
		context,
		{ principal },
	);
}

it("lets a session Participant post and read a trimmed note with its server-recorded author and time", async () => {
	const workspace = await session("Participant");
	const ann = await personIn("Ann", workspace, "participant");
	const beforePost = Date.now();
	const { thing } = await post(ann, workspace, "  Thanks for the help! \n");
	const afterPost = Date.now();
	await k.holding(ann, workspace, thing, async (ref, ctx) => {
		const { text, author, postedAt } = await ref.entry!(ctx);
		assert.equal(text, "Thanks for the help!");
		assert.deepEqual(author, { kind: "person", person: ann.person });
		assert.ok(postedAt >= beforePost && postedAt <= afterPost);
	});
});

it("rejects posting in a workspace outside a session", async () => {
	const workspace = await k.workspace(ids.session("place"));
	const ann = await personIn("Ann", workspace, "participant");
	await assert.rejects(post(ann, workspace, "Outside a session"), {
		code: "invalid",
		message: "Guestbook entries can only be posted in a session.",
	});
	assert.deepEqual(await entries(ann, workspace), []);
});

it("lets a Viewer read an entry and withholds its creation", async () => {
	const workspace = await session("Viewer");
	const ann = await personIn("Ann", workspace, "participant");
	const ben = await personIn("Ben", workspace, "viewer");
	const { thing } = await post(ann, workspace, "Welcome");
	await k.holding(ben, workspace, thing, async (ref, ctx) => {
		const { text, author, postedAt } = await ref.entry!(ctx);
		assert.equal(text, "Welcome");
		assert.deepEqual(author, { kind: "person", person: ann.person });
		assert.ok(postedAt > 0);
	});
	await refused(post(ben, workspace, "This should be denied"));
	assert.deepEqual(await entries(ben, workspace), [thing]);
});

it("rejects whitespace-only and over-limit notes and accepts the 500-character limit", async () => {
	const workspace = await session("Validation");
	const ann = await personIn("Ann", workspace, "participant");
	await refused(post(ann, workspace, " \t\n "), "invalid", "textRequired");
	await refused(post(ann, workspace, "a".repeat(501)), "invalid");
	const { thing } = await post(ann, workspace, "a".repeat(500));
	assert.deepEqual(await entries(ann, workspace), [thing]);
});

it("counts astral characters as one code point each after trimming the note", async () => {
	const workspace = await session("Unicode");
	const ann = await personIn("Ann", workspace, "participant");
	const text = "\u{1F600}".repeat(500);
	await refused(post(ann, workspace, ` \t${text}\u{1F600}\n `), "invalid", "tooLong");
	const { thing } = await post(ann, workspace, ` \t${text}\n `);
	await k.holding(ann, workspace, thing, async (ref, ctx) => {
		assert.equal((await ref.entry!(ctx)).text, text);
	});
});

it("lists each session workspace's own entries", async () => {
	const first = await session("First");
	const second = await session("Second");
	const ann = await personIn("Ann", first, "participant");
	await k.role(second, second, { kind: "person", person: ann.person }, "participant");
	const firstEntry = await post(ann, first, "First session");
	const secondEntry = await post(ann, second, "Second session");
	assert.deepEqual(await entries(ann, first), [firstEntry.thing]);
	assert.deepEqual(await entries(ann, second), [secondEntry.thing]);
	await refused(k.holding(ann, first, secondEntry.thing, async () => {}));
});

it("denies listing, reading and posting to a Participant from a different session", async () => {
	const target = await session("Target");
	const other = await session("Other");
	const ann = await personIn("Ann", target, "participant");
	const ben = await personIn("Ben", other, "participant");
	const { thing } = await post(ann, target, "Target note");
	const otherEntry = await post(ben, other, "Other note");
	assert.deepEqual(await entries(ben, other), [otherEntry.thing]);

	await refused(entries(ben, target));
	await refused(k.holding(ben, target, thing, (ref, ctx) => ref.entry!(ctx)));
	await refused(post(ben, target, "This should be denied"));
	assert.deepEqual(await entries(ann, target), [thing]);
});
