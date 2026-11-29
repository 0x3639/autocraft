// Home, Items, Item, the queue and the agents read the new core once it is on (setting core_v2) and the old pages until then.
import type { ComponentType } from "react";
import { useQuery } from "../../../api/client";
import type { ViewProps } from "../../../registry/types";
import { lazyView } from "../../../registry/lazyView";
import { Pending } from "../../../ui/atoms/Pending";

const OldItems = lazyView(() => import("../items/views"), "ItemsView");
const OldItem = lazyView(() => import("../item/views"), "ItemView");
const NewItems = lazyView(() => import("./ItemsV2"), "ItemsV2View");
const NewItem = lazyView(() => import("./ItemV2"), "ItemV2View");
const OldHome = lazyView(() => import("../home/views"), "HomeView");
const OldQueue = lazyView(() => import("../queue/views"), "QueueView");
const OldAgents = lazyView(() => import("../../agents/views"), "AgentsView");
const OldPhoneAgents = lazyView(() => import("../../agents/views"), "PhoneAgents");
const OldRunDetail = lazyView(() => import("../../agents/views"), "DetailPanel");
const NewHome = lazyView(() => import("./PagesV2"), "HomeV2View");
const NewQueue = lazyView(() => import("./PagesV2"), "QueueV2View");
const NewAgents = lazyView(() => import("./PagesV2"), "AgentsV2View");
// A run's detail panel reads the old run tables; the new Agents page lists tasks with their outcome in the row.
const NoPanel = () => null;

function gate(Old: ComponentType<ViewProps>, New: ComponentType<ViewProps>) {
  return function Gate(props: ViewProps) {
    const { data, error } = useQuery("v2:enabled", (a) => a.v2.enabled(), { staleTime: 60_000 });
    if (!data) return <Pending error={error} />;
    return data.on ? <New {...props} /> : <Old {...props} />;
  };
}
export const ItemsGate = gate(OldItems, NewItems);
export const ItemGate = gate(OldItem, NewItem);
export const HomeGate = gate(OldHome, NewHome);
export const QueueGate = gate(OldQueue, NewQueue);
export const AgentsGate = gate(OldAgents, NewAgents);
export const PhoneAgentsGate = gate(OldPhoneAgents, NewAgents);
export const RunDetailGate = gate(OldRunDetail, NoPanel);
