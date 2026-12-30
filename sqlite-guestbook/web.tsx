import { ButtonLink } from "@earendil-works/elanor-react";
import { defineFacet, mayMake, type SessionId, sessionOf, Translations } from "@earendil-works/pi-roam/v1";
import { CodingApp } from "@earendil-works/pi-roam/v1/coding";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	MenuBookIcon,
	pageHold,
	thingPage,
	useMessages,
	usePageView,
	useWorkspace,
} from "@earendil-works/pi-roam/v1/web";
import { TitleBarItem } from "@earendil-works/pi-roam/v1/web/chrome";
import { modalRouteView, useModalRouteHref } from "@earendil-works/pi-roam/v1/web/kit";
import { type ComposerButtonProps, composerPart, SessionParts } from "@earendil-works/pi-roam/v1/web/transcript";
import { GuestbookEntry } from "./contract.ts";
import { GuestbookModal } from "./guestbook.tsx";
import { GuestbookModalRoute, guestbookRoute } from "./guestbook-route.ts";
import { messages } from "./messages.ts";
import { sqliteGuestbookPlugin } from "./plugin.ts";

export default defineFacet((_host, self) => {
	thingPage(self, GuestbookEntry, { title: messages.message("kindTitle"), icon: MenuBookIcon, views: [] });
	modalRouteView(self, { id: GuestbookModalRoute, route: guestbookRoute, component: GuestbookModal });
	composerPart(self, { slot: "footer", part: sqliteGuestbookPlugin.id("composer"), component: ComposerGuestbook });
	self.contribute(SessionParts, [
		{ slot: "header", part: sqliteGuestbookPlugin.id("header"), component: GuestbookLink },
	]);
	pageHold(self, CodingGuestbook);
	self.contribute(Translations, messages.translations);
});

function ComposerGuestbook({ where }: ComposerButtonProps) {
	return where.session === undefined ? null : <GuestbookLink session={where.session} />;
}

const MAKE_READ = ["makes"] as const;

// Coding’s top-level session draws no SessionParts header. Its readers need an opener when they have no composer.
function CodingGuestbook() {
	const page = usePageView();
	const current =
		page.kind === "app" && page.app.id === CodingApp && page.target?.kind === "workspace"
			? page.path.at(-1)
			: undefined;
	const session =
		current?.kind === SessionWorkspace.name && current.present ? sessionOf(current.workspace) : undefined;
	const workspace = useWorkspace(session, MAKE_READ);
	if (session === undefined || workspace.kind !== "ready" || mayMake(workspace.held.data.makes, GuestbookEntry)) {
		return null;
	}
	return (
		<TitleBarItem id={sqliteGuestbookPlugin.id("title-bar")}>
			<GuestbookLink session={session} />
		</TitleBarItem>
	);
}

function GuestbookLink({ session }: { readonly session: SessionId }) {
	const { t } = useMessages(messages);
	const href = useModalRouteHref();
	return (
		<ButtonLink
			aria-haspopup="dialog"
			density="compact"
			hierarchy="tertiary"
			href={href(GuestbookModalRoute, guestbookRoute.format(session))}
			iconStart={<MenuBookIcon />}
		>
			{t("guestbook")}
		</ButtonLink>
	);
}
