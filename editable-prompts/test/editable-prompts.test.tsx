// The Edit prompt control: the sender revises their conversation's latest prompt and sends it as a new message (the
// original stays), cancels back, and a conversation with nothing of theirs to edit says so.
import assert from "node:assert/strict";
import { it } from "node:test";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { type ComponentPageOptions, componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { useRegistry } from "@earendil-works/pi-roam/v1/web";
import { PageRoot } from "@earendil-works/pi-roam/v1/web/kit";
import { waitFor } from "@testing-library/dom";
import { editablePromptsPlugin } from "../plugin.ts";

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
				name: "Editable prompts session",
				input: { shared: true, location: null, model: null },
				by: { kind: "plugin", plugin: editablePromptsPlugin.name },
			});
			return `/w/${pi}/${team}/${session}?app=pi.coding.app`;
		},
	});
}

async function send(page: Awaited<ReturnType<typeof sessionPage>>, text: string) {
	const composer = await page.screen.findByRole("textbox", { name: "Message" });
	await page.user.type(composer, text);
	const button = await page.screen.findByRole("button", { name: "Send" }, { timeout: 10000 });
	// Send stays disabled until the session's agent hold is ready; a press before that does nothing.
	await waitFor(() => assert.equal((button as HTMLButtonElement).disabled, false), { timeout: 30000 });
	await page.user.click(button);
}

it("lets the sender edit their latest prompt and send the revision as a new message, the original kept", async () => {
	const page = await sessionPage({ as: "participant" });
	page.render(<App />);
	await send(page, "First version of my question");

	await page.user.click(await page.screen.findByRole("link", { name: "Edit prompt" }, { timeout: 30000 }));
	const field = (await page.screen.findByRole("textbox", { name: "Revised prompt" })) as HTMLTextAreaElement;
	await waitFor(() => assert.match(field.value, /First version of my question/), { timeout: 30000 });
	await page.user.clear(field);
	await page.user.type(field, "Revised version of my question");
	await page.user.click(await page.screen.findByRole("button", { name: "Send edited prompt" }));

	// The revision is placed as its own message; the original stays (the transcript is append-only).
	// Cold runs boot the session's worker for the first placement; warm ones are seconds.
	await waitFor(() => assert.ok(page.screen.getAllByText("Revised version of my question").length >= 1), {
		timeout: 60000,
	});
	assert.ok(page.screen.getAllByText("First version of my question").length >= 1);
	await waitFor(() => assert.equal(page.screen.queryByRole("textbox", { name: "Revised prompt" }), null));
});

it("closes the editor without sending, back to the conversation", async () => {
	const page = await sessionPage({ as: "participant" });
	page.render(<App />);
	await send(page, "A question to revise");

	await page.user.click(await page.screen.findByRole("link", { name: "Edit prompt" }, { timeout: 30000 }));
	await page.screen.findByRole("textbox", { name: "Revised prompt" });
	await page.user.click(await page.screen.findByRole("button", { name: "Cancel edit" }));
	await waitFor(() => assert.equal(page.screen.queryByRole("textbox", { name: "Revised prompt" }), null));
	assert.notEqual(page.screen.queryByRole("link", { name: "Edit prompt" }), null);
});

it("says when it has nothing of the reader's to edit", async () => {
	const page = await sessionPage({ as: "participant" });
	page.render(<App />);
	await page.user.click(await page.screen.findByRole("link", { name: "Edit prompt" }));
	await page.screen.findByText("This message can’t be edited here.");
});

it("prefills the conversation's latest own prompt, not the first", async () => {
	const page = await sessionPage({ as: "participant" });
	page.render(<App />);
	await send(page, "First question about apples");
	await send(page, "Second question about pears");

	await page.user.click(await page.screen.findByRole("link", { name: "Edit prompt" }, { timeout: 30000 }));
	const field = (await page.screen.findByRole(
		"textbox",
		{ name: "Revised prompt" },
		{ timeout: 10000 },
	)) as HTMLTextAreaElement;
	await waitFor(() => assert.match(field.value, /Second question about pears/), { timeout: 30000 });
});
