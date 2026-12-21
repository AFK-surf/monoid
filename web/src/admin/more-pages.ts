// The console's secondary pages and workspace dialogs share a file,
// fetched once the console is up (console.tsx), so what the first screen waits on is only its own.
export { WorkspaceDetail, NewWorkspaceDialog } from "./workspace.tsx";
export { OrgsPage } from "./orgs.tsx";
export { HubPage } from "./hub.tsx";
export { MetricsPage } from "./metrics.tsx";
export { RelaysPage } from "./relays.tsx";
