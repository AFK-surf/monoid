// Words of the station module others match by.
import { t } from "../i18n.ts";

/// What a write waits on while its station is asked again whether it was done (a status wait's `what`).
export function RECHECKING(): string {
  return t("core-logic.status.rechecking");
}
