// Items and Item read the new core once it is on (setting core_v2) and the old pages until then.
import type { ComponentType } from "react";
import { useQuery } from "../../../api/client";
import type { ViewProps } from "../../../registry/types";
import { lazyView } from "../../../registry/lazyView";
import { Pending } from "../../../ui/atoms/Pending";

const OldItems = lazyView(() => import("../items/views"), "ItemsView");
const OldItem = lazyView(() => import("../item/views"), "ItemView");
const NewItems = lazyView(() => import("./ItemsV2"), "ItemsV2View");
const NewItem = lazyView(() => import("./ItemV2"), "ItemV2View");

function gate(Old: ComponentType<ViewProps>, New: ComponentType<ViewProps>) {
  return function Gate(props: ViewProps) {
    const { data, error } = useQuery("v2:enabled", (a) => a.v2.enabled(), { staleTime: 60_000 });
    if (!data) return <Pending error={error} />;
    return data.on ? <New {...props} /> : <Old {...props} />;
  };
}
export const ItemsGate = gate(OldItems, NewItems);
export const ItemGate = gate(OldItem, NewItem);
