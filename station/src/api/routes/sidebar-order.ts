import { type SidebarOrders, mergeSidebarOrders, sidebarOrdersOf } from "../../../../shared/sidebar-order.ts";
import type { Store } from "../../store/store.ts";
import type { Route } from "../admin.ts";
import { error, genericError, json } from "../request.ts";

type Kept = Pick<Store, "sidebarOrders" | "putSidebarOrders">;

// One synchronous turn on the station writer, including the read. Never save over
// a row we cannot read, or announce a change before the write succeeds.
export function routes({ kept, told }: { kept: Kept; told: (ws: string, sub: string) => void }): Route[] {
  return ["GET", "PUT"].map((method): Route => ({
    method,
    pattern: /^\/sidebar-order$/,
    handle: async r => {
      const { workspace, sub } = r.viewer;
      if (!sub || !workspace) return error(403, "sidebar order is personal");
      if (r.body.length > 1048576) return genericError(413, "request too large");
      let before: SidebarOrders;
      try {
        const raw = kept.sidebarOrders(workspace, sub);
        before = raw === null ? {} : sidebarOrdersOf({ orders: JSON.parse(raw) });
      } catch {
        return error(500, "cannot read sidebar order");
      }
      let orders = before;
      if (method === "PUT") {
        try {
          const doc = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(r.body));
          orders = mergeSidebarOrders(before, sidebarOrdersOf(doc));
        } catch {
          return error(400, "invalid sidebar order");
        }
        const text = JSON.stringify(orders);
        if (text !== JSON.stringify(before)) {
          try {
            kept.putSidebarOrders(workspace, sub, text);
          } catch {
            return error(500, "cannot save sidebar order");
          }
          told(workspace, sub);
        }
      }
      return json(200, JSON.stringify({ orders }));
    },
  }));
}
