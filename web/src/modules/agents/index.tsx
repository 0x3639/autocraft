import type { FeatureModule } from "../../registry/types";
import { lazyView } from "../../registry/lazyView";

const AgentsView = lazyView(() => import("../maintain/core/gate"), "AgentsGate");
const DetailPanel = lazyView(() => import("../maintain/core/gate"), "RunDetailGate");
const PhoneAgents = lazyView(() => import("../maintain/core/gate"), "PhoneAgentsGate");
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
        phone: PhoneAgents,
        panels: [
          { id: "main", title: "Agents", component: AgentsView, defaultSize: 62, minSize: 40 },
          { id: "run", title: "Run", component: DetailPanel, defaultSize: 38, minSize: 24, collapsible: true },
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
