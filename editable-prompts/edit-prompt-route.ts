// The editor's address: `?modal=<route>/<session>`, so the control's link carries the session whose prompts it edits.
import { type SessionId, sessionOf, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import type { RouteShape } from "@earendil-works/pi-roam/v1/web";
import { editablePromptsPlugin } from "./plugin.ts";

export const EditPromptModalRoute = editablePromptsPlugin.modalRoute("edit-prompt");

export const editPromptRoute: RouteShape<SessionId> = {
	parse: ([session, ...inner]) =>
		session && inner.length === 0 ? { value: sessionOf(session as WorkspaceId), inner } : undefined,
	format: (session) => [session],
};
