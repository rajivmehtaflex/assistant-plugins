import { Sidebar, Stack, Tooltip } from "@earendil-works/elanor-react";
import { defineFacet } from "@earendil-works/pi-roam/v1";
import {
	Components,
	componentOf,
	DockToRightIcon,
	homePath,
	InboxIcon,
	pageHold,
	SettingsIcon,
	useLinkHref,
} from "@earendil-works/pi-roam/v1/web";
import { TitleBarView, type TitleBarViewProps } from "@earendil-works/pi-roam/v1/web/chrome";
import { type RailFootModel, RailFootView } from "@earendil-works/pi-roam/v1/web/coding";
import { type ReactNode, useEffect } from "react";

const BRAND_NAME = "JunctionAI";
const RADIUS_TOKEN = "--semantic-dimension-radius-small";
const RADIUS_VALUE = "14px";
const JUNCTION_ICON_DATA_URI =
	"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAExklEQVR42tWXbYhUVRjH//9z7tyZ2V3XlRjFkEgt21p8SZGKMGf8VLLR2rZDQQhhGIERRNkHwWnsSxQkYS9ohUgf1Fm01XTBRGf0S0JbG7u+rFaoFVu4tau5s3de7jlPH2Zf2Bxt3d3Cng+Xyz3ncn7n//yfh3OAWy5ECBGFhKjrzCASNxz/v0YqpQFAtZx8TmW607qlcze2nw+NUgUAWk49wEM/HlX7Tx3FwdPzAACJxLjVcIbfIhECgMDWompKFJf/6EPlhZHxZhAANPwZNlwZE6Xh5PprfACoq+PEAYYzrD1krxqBXEFumlwzrlCk12+Qz4FQ/kSFvxZArAKpCWgp84MxJEENEkX6nChA2dzJ0LMmIuWQOYnWKwtAGYS43FN2LSuDEyzVpAOM+lBOAdFCQAgBtJODCCcVwMICBHg9oa0foFYUxwUKhfkgZaiCJikFalD/v22+Cba0W78N3sCv1BrUzmbsOT0T0agZby8onwJKyWnW1RjyHCloblZoWNJtjX1erAFD4enQxU9ACqLRyQGw1gKlLFs0RK4CEGQyGgAQjxuk0w5WLWgVz9sCEqqieiX2dqxDLOYjnXYmngKlXPi+hdbT1IEzawEAsZiPlGgkEgrRqEEqpTGter1k+0+JtUI38Db2tdchFvOHW/Z4AQjphlZKdKBanMBWHuw6rr84E0WcBsmkRTMU0ATEZufE2NXwCz5dNww4O7C1LYBm8GYqYwSgRE/bPv99ufJ7A0U6oBQYDC+zxBEc6NqBA2fnIE6DOA1azwXRuPBb8QsbAAVWVC1BxHkTcZrhlI0hrk/6XmtQzZm9TsjXEArNIAjJe30Uvmt7vc1YvSiLNglgCQxaOg+ryqoVUiiIFL0VWHV/BqmURjxuxgeQEo04Sz/vOTGLwZoNgKxBKByACFDIdQlVEivv2QUA2PfdbKpAO9xQteS9i3DchXjs7n4AAlJuuhUPLk6k0w4aH/xF6mtfFFN4BLncYRofCIZrqfROHjx7CPs7HsITi85LsbCWWpPhqjuRz20BaceSCo7piNYMNaSIOnD6GVBvRNCtFSgg5xWh1XbJZV+nYBOn1LwkViAD2aexav7u5em0czwW8+WmFBiFSEGcpnROTChbf99Omy0uRSGfQN7rQygUgBtaSzd8ktr5TXID5yFGlKM+DO85MetYLOaLCFOpJj0+BW7kj72dcxl0E7DmWVRWkZ4HFPIDUBK04ds0BrJfflX16up1qZm932zbVhQBydE9nuM+OWcyGrGYDwC6pTMmgUBS3OAy5edhcmLuws9qk/MZl+LcZcdh99V+k1zQ9HVKElBMwk4MYCgSCYW6Nzjij641Qm4MufqOz/tflsX4Ab16KitcBd8IvKJZXNfQ1i6SUGTSjs0DN4pk0iLOUmsWIeprPxWZt+jx/JGP7w32yCVMFRiRrGcKFWFtlbABAJDJqLGbcCwRjxuQ0phKuKhn3+7cC29ZUjkUIxArIlYBimDfxE34j9eLlP4gEuFHfet33R4JNF7pN6gIafT+WfxJ+/mlc5/s6CkVV8mMnPybXekw9X3ro642va8EAnzY93HByxXeqXuq/WK5SvgPr53Xbtj5NxfLZJbrnp7pEolcYiZzzJIj5XfLxF9EfCsI3T5+wwAAAABJRU5ErkJggg==";

function rebrandTitle(raw: string): string {
	const updated = raw.replace(/\bPi Roam\b/g, BRAND_NAME).replace(/\bPi\b/g, BRAND_NAME);
	return updated.trim().length > 0 ? updated : BRAND_NAME;
}

function JunctionThemeHold() {
	useEffect(() => {
		// 1. Apply global 14px rounded corners via CSS custom property (CSP-safe: no inline <style> tag)
		const root = document.documentElement;
		const previous = root.style.getPropertyValue(RADIUS_TOKEN);
		root.style.setProperty(RADIUS_TOKEN, RADIUS_VALUE);

		// 2. Keep document.title branded as JunctionAI
		const applyTitle = () => {
			const next = rebrandTitle(document.title);
			if (document.title !== next) {
				document.title = next;
			}
		};
		applyTitle();
		const titleEl = document.querySelector("title");
		const observer = titleEl ? new MutationObserver(applyTitle) : null;
		if (observer && titleEl) {
			observer.observe(titleEl, { childList: true, characterData: true, subtree: true });
		}

		// 3. Replace browser tab favicon with JunctionAI icon (CSP img-src allows data:)
		const iconLinks = Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel~="icon"]'));
		const prevIcons = iconLinks.map((link) => ({ link, href: link.href, type: link.type }));
		if (iconLinks.length > 0) {
			for (const link of iconLinks) {
				link.href = JUNCTION_ICON_DATA_URI;
				link.type = "image/png";
			}
		} else {
			const created = document.createElement("link");
			created.rel = "icon";
			created.type = "image/png";
			created.href = JUNCTION_ICON_DATA_URI;
			document.head.append(created);
			prevIcons.push({ link: created, href: "", type: "" });
		}

		// 4. Replace every inline <PiMark /> SVG (unique signature: viewBox="0 0 4 4" + shape-rendering="crispEdges")
		//    across StartComposer hero, ShowAround chip, CornerButton, PageSheets, etc.
		//    Hide the SVG instead of detaching it so React can still unmount it cleanly.
		const replacePiMarks = (scope: ParentNode) => {
			const marks = scope.querySelectorAll<SVGSVGElement>('svg[viewBox="0 0 4 4"][shape-rendering="crispEdges"]');
			for (const svg of marks) {
				if (svg.dataset.junctionaiReplaced === "1") continue;
				const size = svg.getAttribute("width") ?? svg.getAttribute("height") ?? "20";
				const img = document.createElement("img");
				img.src = JUNCTION_ICON_DATA_URI;
				img.alt = BRAND_NAME;
				img.width = Number.parseFloat(size) || 20;
				img.height = Number.parseFloat(size) || 20;
				img.style.display = "block";
				img.style.inlineSize = `${size}px`;
				img.style.blockSize = `${size}px`;
				img.style.objectFit = "contain";
				img.style.flexShrink = "0";
				img.dataset.junctionaiMark = "1";
				svg.dataset.junctionaiReplaced = "1";
				svg.style.display = "none";
				svg.after(img);
			}
		};
		// 5. Add a subtle copy-to-clipboard button below every user prompt bubble ([data-transcript-user])
		const attachCopyButtons = (scope: ParentNode) => {
			const userMessages = scope.querySelectorAll<HTMLElement>("[data-transcript-user]");
			for (const msg of userMessages) {
				if (msg.dataset.junctionaiCopyAttached === "1") continue;
				const bubble = msg.querySelector<HTMLElement>('[class*="bubble"]');
				if (bubble === null) continue;
				msg.dataset.junctionaiCopyAttached = "1";

				const bar = document.createElement("div");
				bar.dataset.junctionaiCopyBar = "1";
				bar.style.display = "flex";
				bar.style.justifyContent = msg.dataset.transcriptUser === "own" ? "flex-end" : "flex-start";
				bar.style.paddingInline = "6px";
				bar.style.marginBlockStart = "2px";
				bar.style.gridArea = "footer";

				const btn = document.createElement("button");
				btn.type = "button";
				btn.title = "Copy prompt";
				btn.setAttribute("aria-label", "Copy prompt to clipboard");
				btn.style.display = "inline-flex";
				btn.style.alignItems = "center";
				btn.style.gap = "4px";
				btn.style.padding = "2px 6px";
				btn.style.border = "0";
				btn.style.borderRadius = "var(--semantic-dimension-radius-small)";
				btn.style.background = "transparent";
				btn.style.color = "var(--semantic-color-icon-secondary)";
				btn.style.fontSize = "11px";
				btn.style.opacity = "0";
				btn.style.pointerEvents = "none";
				btn.style.transition = "opacity 150ms ease";
				btn.style.cursor = "pointer";

				const copySvg =
					'<svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
				const checkSvg =
					'<svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#22c55e" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>';
				btn.innerHTML = copySvg;

				let resetTimer: number | undefined;
				let hovered = false;
				let copied = false;
				const syncVisibility = () => {
					const show = hovered || copied || document.activeElement === btn;
					btn.style.opacity = show ? "1" : "0";
					btn.style.pointerEvents = show ? "auto" : "none";
				};

				msg.addEventListener("mouseenter", () => {
					hovered = true;
					syncVisibility();
				});
				msg.addEventListener("mouseleave", () => {
					hovered = false;
					syncVisibility();
				});
				btn.addEventListener("focus", syncVisibility);
				btn.addEventListener("blur", syncVisibility);

				btn.addEventListener("click", async () => {
					// Read bubble text without timestamp or hidden measurement spans
					const clone = bubble.cloneNode(true) as HTMLElement;
					for (const el of clone.querySelectorAll('time, [aria-hidden="true"]')) {
						el.remove();
					}
					const text = (clone.textContent ?? "").trim();
					if (!text) return;
					try {
						await navigator.clipboard.writeText(text);
					} catch {
						const ta = document.createElement("textarea");
						ta.value = text;
						ta.style.position = "fixed";
						ta.style.opacity = "0";
						document.body.append(ta);
						ta.select();
						document.execCommand("copy");
						ta.remove();
					}
					copied = true;
					btn.innerHTML = `${checkSvg}<span style="color:#22c55e">Copied</span>`;
					syncVisibility();
					if (resetTimer !== undefined) window.clearTimeout(resetTimer);
					resetTimer = window.setTimeout(() => {
						copied = false;
						btn.innerHTML = copySvg;
						syncVisibility();
					}, 1500);
				});

				bar.append(btn);
				msg.append(bar);
			}
		};
		replacePiMarks(document.body);
		attachCopyButtons(document.body);
		const markObserver = new MutationObserver(() => {
			replacePiMarks(document.body);
			attachCopyButtons(document.body);
		});
		markObserver.observe(document.body, { childList: true, subtree: true });

		return () => {
			if (previous) {
				root.style.setProperty(RADIUS_TOKEN, previous);
			} else {
				root.style.removeProperty(RADIUS_TOKEN);
			}
			observer?.disconnect();
			markObserver.disconnect();
			for (const { link, href, type } of prevIcons) {
				if (href) {
					link.href = href;
					link.type = type;
				} else {
					link.remove();
				}
			}
		};
	}, []);
	return null;
}

function JunctionIcon({ size = 20 }: { readonly size?: number }) {
	return (
		<img
			alt={BRAND_NAME}
			height={size}
			src={JUNCTION_ICON_DATA_URI}
			style={{ display: "block", inlineSize: `${size}px`, blockSize: `${size}px`, objectFit: "contain" }}
			width={size}
		/>
	);
}

function JunctionBrandMark() {
	const href = useLinkHref();
	return (
		<a
			href={href(homePath([]))}
			style={{
				display: "inline-flex",
				alignItems: "center",
				gap: "6px",
				paddingInline: "8px",
				fontWeight: 600,
				fontSize: "14px",
				color: "inherit",
				textDecoration: "none",
				whiteSpace: "nowrap",
			}}
		>
			<JunctionIcon size={18} />
			{BRAND_NAME}
		</a>
	);
}

function JunctionTitleBar(model: TitleBarViewProps) {
	const { BuiltIn } = model;
	return <BuiltIn {...model} home={model.home === null ? null : <JunctionBrandMark />} />;
}

const THINGS_PATHS = {
	none: "M480 -216L144 -480L480 -744L816 -480ZM480 -308L698.9 -480L480 -652L261.1 -480Z",
	content:
		"M480 -312L144 -576L480 -840L816 -576ZM480 -404L698.9 -576L480 -748L261.1 -576ZM480 -120L144 -384L202 -430L480 -211.6L758 -430L816 -384Z",
	all: "M480 -394L180 -630L480 -866L780 -630ZM480 -486L663.1 -630L480 -774L296.9 -630ZM480 -244L180 -480L238 -526L480 -335.6L722 -526L780 -480ZM480 -94L180 -330L238 -376L480 -185.6L722 -376L780 -330Z",
} as const;

const THINGS_TURN = {
	none: { next: "content", label: "Show content things" },
	content: { next: "all", label: "Show all things" },
	all: { next: "none", label: "Hide things" },
} as const;

function FootIconButton({
	label,
	onClick,
	pressed,
	children,
}: {
	readonly label: string;
	readonly onClick: () => void;
	readonly pressed?: boolean | undefined;
	readonly children: ReactNode;
}) {
	return (
		<button
			aria-label={label}
			aria-pressed={pressed}
			onClick={onClick}
			style={{
				display: "inline-flex",
				alignItems: "center",
				justifyContent: "center",
				inlineSize: "32px",
				blockSize: "32px",
				padding: 0,
				border: 0,
				borderRadius: "var(--semantic-dimension-radius-small)",
				background: pressed ? "var(--semantic-color-background-fill-ghost-neutral-active)" : "transparent",
				color: "var(--semantic-color-icon-primary)",
				cursor: "pointer",
			}}
			title={label}
			type="button"
		>
			{children}
		</button>
	);
}

function JunctionRailFoot({ model }: { readonly model: RailFootModel }) {
	const href = useLinkHref();
	const { frame, settings, inbox, things } = model;
	const compact = frame.kind === "sidebar" && frame.collapsed;
	const side = compact ? "inline-end" : "top";

	const mark = (
		<Tooltip.Root>
			<Tooltip.Trigger
				render={
					// biome-ignore lint/a11y/useAnchorContent: trigger renders the JunctionAI icon inside it; aria-label names it.
					<a
						aria-label={BRAND_NAME}
						href={href(homePath([]))}
						style={{
							display: "inline-flex",
							alignItems: "center",
							justifyContent: "center",
							inlineSize: "32px",
							blockSize: "32px",
							borderRadius: "var(--semantic-dimension-radius-small)",
							textDecoration: "none",
						}}
					/>
				}
			>
				<JunctionIcon size={20} />
			</Tooltip.Trigger>
			<Tooltip.Portal>
				<Tooltip.Positioner side={side}>
					<Tooltip.Popup>{BRAND_NAME}</Tooltip.Popup>
				</Tooltip.Positioner>
			</Tooltip.Portal>
		</Tooltip.Root>
	);

	const inboxButton =
		inbox === undefined ? null : (
			<FootIconButton label={inbox.label} onClick={inbox.toggle} pressed={inbox.pressed}>
				<span style={{ position: "relative", display: "inline-flex" }}>
					<InboxIcon />
					{inbox.waiting ? (
						<span
							aria-hidden="true"
							style={{
								position: "absolute",
								insetBlockStart: "-1px",
								insetInlineEnd: "-1px",
								inlineSize: "7px",
								blockSize: "7px",
								borderRadius: "999px",
								background: "var(--semantic-color-background-fill-information, #3b82f6)",
							}}
						/>
					) : null}
				</span>
			</FootIconButton>
		);

	const gear =
		settings === undefined ? null : (
			<FootIconButton label="Settings" onClick={settings.toggle} pressed={settings.pressed}>
				<SettingsIcon />
			</FootIconButton>
		);

	const thingsButton = compact ? null : (
		<FootIconButton
			label={THINGS_TURN[things.shown].label}
			onClick={() => things.show(THINGS_TURN[things.shown].next)}
		>
			<svg aria-hidden="true" fill="currentColor" focusable="false" height={20} viewBox="0 -960 960 960" width={20}>
				<path d={THINGS_PATHS[things.shown]} />
			</svg>
		</FootIconButton>
	);

	const collapse =
		frame.kind === "sidebar" ? (
			<Sidebar.Trigger
				aria-expanded={!compact}
				aria-label={compact ? "Expand sidebar" : "Collapse sidebar"}
				// biome-ignore lint/a11y/useValidAriaValues: disclosure announces aria-expanded instead of toggle state.
				aria-pressed={undefined}
				style={{
					display: "inline-flex",
					alignItems: "center",
					justifyContent: "center",
					inlineSize: "32px",
					blockSize: "32px",
					padding: 0,
					border: 0,
					borderRadius: "var(--semantic-dimension-radius-small)",
					background: "transparent",
					color: "var(--semantic-color-icon-primary)",
					cursor: "pointer",
					marginInlineEnd: compact ? undefined : "auto",
				}}
			>
				<DockToRightIcon aria-hidden="true" />
			</Sidebar.Trigger>
		) : null;

	return (
		<Stack
			align="center"
			direction={compact ? "column" : "row"}
			gap="small"
			style={{
				padding: "8px",
				inlineSize: "100%",
				boxSizing: "border-box",
			}}
		>
			{compact ? null : mark}
			{compact ? inboxButton : null}
			{compact ? gear : null}
			{collapse}
			{compact ? mark : null}
			{compact ? null : inboxButton}
			{thingsButton}
			{compact ? null : gear}
		</Stack>
	);
}

export default defineFacet((_host, self) => {
	pageHold(self, JunctionThemeHold);
	self.contribute(Components, [
		componentOf(TitleBarView, JunctionTitleBar, { replaces: true }),
		componentOf(RailFootView, JunctionRailFoot, { replaces: true }),
	]);
});
