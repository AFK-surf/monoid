import { createContext, type ComponentType } from "preact";
import { useContext } from "preact/hooks";
import type { Account } from "./auth.ts";
import type { WorkspacePage } from "./types.ts";

export interface AdminEnterprisePlugin {
  navItem?: { to: string; icon: ComponentType<any>; label: () => string };
  route?: { path: string; load(): Promise<{ default: ComponentType<{ account: Account }> }> };
  WorkspaceOrgActions?: ComponentType<{ account: Account; id: string; workspace: WorkspacePage; bones: boolean }>;
  listsForWrite?(path: string): string[] | null;
  extraErrorWords?: Readonly<Record<string, string>>;
}

export const NO_ADMIN_ENTERPRISE: AdminEnterprisePlugin = {};

let current: AdminEnterprisePlugin = NO_ADMIN_ENTERPRISE;
export function setAdminEnterprise(plugin: AdminEnterprisePlugin): void {
  current = plugin;
}
export function getAdminEnterprise(): AdminEnterprisePlugin {
  return current;
}

export const AdminEnterpriseContext = createContext<AdminEnterprisePlugin | null>(null);
export function useAdminEnterprise(): AdminEnterprisePlugin {
  return useContext(AdminEnterpriseContext) ?? getAdminEnterprise();
}
