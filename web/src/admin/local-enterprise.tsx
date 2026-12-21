import { Building } from "@stillfail/ui/icons.tsx";
import { lazy, Suspense, useState } from "preact/compat";
import { t } from "../i18n.ts";
import type { AdminEnterprisePlugin } from "./enterprise.ts";
import { ORG_RUNTIME } from "./org-api.ts";

export const LOCAL_ADMIN_ENTERPRISE: AdminEnterprisePlugin = {
  ...ORG_RUNTIME,
  navItem: { to: "/orgs", icon: Building, label: () => t("web-pages.admin.orgs") },
  route: { path: "/orgs", load: () => import("./orgs.tsx").then((m) => ({ default: m.OrgsPage })) },
  WorkspaceOrgActions(props) {
    // A retry remounts the pane and gives a rejected import another try.
    const [Actions] = useState(() => lazy(() => import("./org-migration-dialogs.tsx").then((m) => ({ default: m.WorkspaceOrgActions }))));
    return <Suspense fallback={null}><Actions {...props} /></Suspense>;
  },
};
