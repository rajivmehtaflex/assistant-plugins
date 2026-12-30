import assert from "node:assert/strict";
import { it } from "node:test";
import { sessionOf, Workspace } from "@earendil-works/pi-roam/v1";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { type ComponentPageOptions, componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { useRegistry } from "@earendil-works/pi-roam/v1/web";
import { SessionFrame, StartComposer } from "@earendil-works/pi-roam/v1/web/coding";
import { PageRoot } from "@earendil-works/pi-roam/v1/web/kit";
import { waitFor, within } from "@testing-library/dom";
import { GuestbookEntry } from "../contract.ts";
import { GuestbookModalRoute } from "../guestbook-route.ts";
import { sqliteGuestbookPlugin } from "../plugin.ts";

function App() {
	const Root = useRegistry(PageRoot);
	return Root === undefined ? null : <Root />;
}

function sessionPage(options: ComponentPageOptions) {
	return componentPage({
		...options,
		address: async ({ pi, team }, things) => {
			const session = await things.makeWorkspace({
				workspace: team,
				kind: SessionWorkspace.name,
				name: "Guestbook session",
				input: { shared: true, location: null, model: null },
				by: { kind: "plugin", plugin: sqliteGuestbookPlugin.name },
			});
			return `/w/${pi}/${team}/${session}?app=pi.coding.app`;
		},
	});
}

it("posts trimmed notes in newest-first order and preserves the composer draft", async () => {
	const page = await sessionPage({ as: "participant" });
	page.render(<App />);
	const draft = "Unsent session message";
	await page.user.type(await page.screen.findByRole("textbox", { name: "Message" }), draft);
	await waitFor(() => assert.equal(page.screen.getByRole("textbox", { name: "Message" }).textContent, draft));
	const launcher = await page.screen.findByRole("link", { name: "Guestbook" });
	assert.ok(launcher.closest("[data-composer-footer]"));
	const address = location.pathname + location.search;
	await page.user.click(launcher);
	const dialog = await page.screen.findByRole("dialog", { name: "Guestbook" });
	assert.equal(dialog.dataset.guestbookFrame, "modal");
	assert.match(location.search, new RegExp(GuestbookModalRoute));
	const modal = within(dialog);
	await modal.findByText("No notes yet. Add the first one.");

	const note = (await modal.findByRole("textbox", { name: "Write a short note" })) as HTMLTextAreaElement;
	const add = await modal.findByRole("button", { name: "Add note" });
	await page.user.click(add);
	await modal.findByText("Write a note before adding it.");
	await page.user.type(note, "a".repeat(501));
	await page.user.click(add);
	await modal.findByText("Keep the note to 500 characters or fewer.");
	await page.user.clear(note);
	await page.user.type(note, "  First note  ");
	await page.user.click(add);
	await within(await modal.findByRole("list", { name: "Guestbook" })).findByText("First note");
	await waitFor(() => assert.equal(note.value, ""));

	await page.user.type(note, "Second note");
	await page.user.click(add);
	await within(modal.getByRole("list", { name: "Guestbook" })).findByText("Second note");
	assert.deepEqual(
		[...dialog.querySelectorAll("li p")].map((entry) => entry.textContent),
		["Second note", "First note"],
	);
	await waitFor(() => assert.equal(modal.getAllByText(page.name).length, 2));
	assert.equal(dialog.querySelectorAll("time[datetime]").length, 2);

	await page.user.keyboard("{Escape}");
	await waitFor(() => assert.equal(page.screen.queryByRole("dialog", { name: "Guestbook" }), null));
	assert.equal(location.pathname + location.search, address);
	assert.equal(page.screen.getByRole("textbox", { name: "Message" }).textContent, draft);
	window.history.forward();
	await page.screen.findByRole("dialog", { name: "Guestbook" });
	window.history.back();
	await waitFor(() => assert.equal(page.screen.queryByRole("dialog", { name: "Guestbook" }), null));
	assert.equal(location.pathname + location.search, address);
	assert.equal(page.screen.getByRole("textbox", { name: "Message" }).textContent, draft);
});

it("preserves phone drafts through posting errors, Close and Back, and gives Viewers a read-only drawer", async () => {
	const page = await sessionPage({ as: "participant", viewport: { width: 390, height: 844, phone: true } });
	page.render(<App />);
	const draft = "Unsent phone session message";
	await page.user.type(await page.screen.findByRole("textbox", { name: "Message" }), draft);
	await waitFor(() => assert.equal(page.screen.getByRole("textbox", { name: "Message" }).textContent, draft));
	const address = location.pathname + location.search;
	await page.user.click(await page.screen.findByRole("link", { name: "Guestbook" }));
	const drawer = await page.screen.findByRole("dialog", { name: "Guestbook" });
	assert.equal(drawer.dataset.guestbookFrame, "drawer");
	const modal = within(drawer);
	const note = (await modal.findByRole("textbox", { name: "Write a short note" })) as HTMLTextAreaElement;
	await page.user.type(note, "Keep this draft");
	page.calls.refuse(Workspace, "makeThing", new Error("The note was refused."));
	await page.user.click(await modal.findByRole("button", { name: "Add note" }));
	await modal.findByText("The note was refused.");
	assert.equal(note.value, "Keep this draft");
	await page.user.click(await modal.findByRole("button", { name: "Add note" }));
	await within(await modal.findByRole("list", { name: "Guestbook" })).findByText("Keep this draft");

	await page.user.click(await modal.findByRole("button", { name: "Close guestbook" }));
	await waitFor(() => assert.equal(page.screen.queryByRole("dialog", { name: "Guestbook" }), null));
	assert.equal(location.pathname + location.search, address);
	assert.equal(page.screen.getByRole("textbox", { name: "Message" }).textContent, draft);

	await page.user.click(await page.screen.findByRole("link", { name: "Guestbook" }));
	await page.screen.findByRole("dialog", { name: "Guestbook" });
	window.history.back();
	await waitFor(() => assert.equal(page.screen.queryByRole("dialog", { name: "Guestbook" }), null));
	assert.equal(location.pathname + location.search, address);
	assert.equal(page.screen.getByRole("textbox", { name: "Message" }).textContent, draft);

	await page.user.click(await page.screen.findByRole("link", { name: "Guestbook" }));
	const reopened = within(await page.screen.findByRole("dialog", { name: "Guestbook" }));
	await page.setRole("viewer");
	await reopened.findByText("You can read notes here, but you can’t add one.");
	assert.equal(reopened.queryByRole("textbox", { name: "Write a short note" }), null);
	await page.loaded();
	await page.user.click(await reopened.findByRole("button", { name: "Close guestbook" }));
	const launcher = await page.screen.findByRole("link", { name: "Guestbook" });
	assert.ok(launcher.closest("[data-title-bar-item]"));
	await page.user.click(launcher);
	await page.screen.findByText("Keep this draft");
	window.history.back();
	await waitFor(() => assert.equal(page.screen.queryByRole("dialog", { name: "Guestbook" }), null));
	assert.equal(location.pathname + location.search, address);
	assert.equal(
		page.calls.log.filter(
			(call) => call.method === "makeThing" && JSON.stringify(call.args).includes(GuestbookEntry.name),
		).length,
		2,
	);
});

it("hides the launcher in the new-session composer", async () => {
	const page = await componentPage({ as: "participant" });
	page.render(<StartComposer place={page.team} />);
	const composer = await page.screen.findByRole("textbox", { name: "Message" });
	assert.ok(composer.closest("[data-composer]"));
	await page.loaded();
	assert.equal(page.screen.queryByRole("link", { name: "Guestbook" }), null);
});

it("lets a Viewer open the guestbook from an embedded session header", async () => {
	const page = await componentPage({ as: "viewer" });
	const workspace = await page.things.makeWorkspace({
		workspace: page.team,
		kind: SessionWorkspace.name,
		name: "Embedded session",
		input: { shared: true, location: null, model: null },
		by: { kind: "plugin", plugin: sqliteGuestbookPlugin.name },
	});
	page.render(
		<>
			<App />
			<SessionFrame session={sessionOf(workspace)} />
		</>,
	);
	const launcher = await page.screen.findByRole("link", { name: "Guestbook" });
	assert.ok(launcher.closest("[data-coding-session-header]"));
	await page.user.click(launcher);
	const modal = within(await page.screen.findByRole("dialog", { name: "Guestbook" }));
	await modal.findByText("You can read notes here, but you can’t add one.");
});
