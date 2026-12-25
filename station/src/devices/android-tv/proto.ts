// The Android TV Remote Protocol v2's messages (test/support/devices/android-tv/proto.ts), given on here: the remote
// names itself by the station's product where it is told no other name.
import { productName } from "../../ops/i18n.ts";
import { encodeRemoteConfigure as configure } from "../../../test/support/devices/android-tv/proto.ts";

export * from "../../../test/support/devices/android-tv/proto.ts";

export const encodeRemoteConfigure = (opts?: Partial<Parameters<typeof configure>[0]>): Buffer =>
  configure({ ...opts, model: opts?.model ?? productName(), vendor: opts?.vendor ?? productName() });
