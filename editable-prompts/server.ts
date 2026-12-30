// The plugin serves nothing of its own yet: the editor is page-only (AgentConversation's Send tick carries the
// submission, and the session access rules admit it). The facet stays, so the plugin loads a server side.
import { defineFacet } from "@earendil-works/pi-roam/v1";

export default defineFacet(() => {});
