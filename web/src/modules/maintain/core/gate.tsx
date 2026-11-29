// Home, Items, Item, the queue and the agents read the item core.
import { lazyView } from "../../../registry/lazyView";

export const ItemsGate = lazyView(() => import("./ItemsV2"), "ItemsV2View");
export const ItemGate = lazyView(() => import("./ItemV2"), "ItemV2View");
export const HomeGate = lazyView(() => import("./PagesV2"), "HomeV2View");
export const QueueGate = lazyView(() => import("./PagesV2"), "QueueV2View");
export const AgentsGate = lazyView(() => import("./PagesV2"), "AgentsV2View");
export const PhoneAgentsGate = AgentsGate;
// A run's detail panel read the old run tables; the Agents page lists tasks with their outcome in the row.
export const RunDetailGate = () => null;
