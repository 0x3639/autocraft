import type { FeatureModule } from "../../registry/types";
import { lazyView } from "../../registry/lazyView";

const AgentsView = lazyView(() => import("../maintain/core/PagesV2"), "AgentsV2View");
const TranscriptPage = lazyView(() => import("./transcript"), "TranscriptPage");

export const agentsModule: FeatureModule = {
  id: "agents",
  permission: "viewer",
  routes: [
    {
      path: "agents/:id?",
      view: {
        id: "agents",
        title: "Agents",
        phone: AgentsView,
        panels: [
          { id: "main", title: "Agents", component: AgentsView, defaultSize: 100 },
        ],
      },
    },
    {
      path: "agents/:id/transcripts/:tid",
      permission: "staff",
      view: { id: "agent-transcript", title: "Transcript", panels: [{ id: "main", title: "Transcript", component: TranscriptPage, defaultSize: 100 }] },
    },
  ],
};
