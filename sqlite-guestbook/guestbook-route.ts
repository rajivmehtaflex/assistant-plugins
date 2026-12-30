import { type SessionId, sessionOf, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import type { RouteShape } from "@earendil-works/pi-roam/v1/web";
import { sqliteGuestbookPlugin } from "./plugin.ts";

export const GuestbookModalRoute = sqliteGuestbookPlugin.modalRoute("guestbook");

export const guestbookRoute: RouteShape<SessionId> = {
	parse: ([session, ...inner]) =>
		session && inner.length === 0 ? { value: sessionOf(session as WorkspaceId), inner } : undefined,
	format: (session) => [session],
};
