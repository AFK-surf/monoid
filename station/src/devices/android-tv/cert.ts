// The client certificate a station pairs with an Android TV by (test/support/devices/android-tv/cert.ts), given on
// here: valid from the machine's time where it is told no other.
import { wall } from "../../ops/fibers.ts";
import { generateClientCert as certAt } from "../../../test/support/devices/android-tv/cert.ts";

export * from "../../../test/support/devices/android-tv/cert.ts";

export const generateClientCert = (opts?: Partial<Parameters<typeof certAt>[0]>): ReturnType<typeof certAt> =>
  certAt({ ...opts, nowMs: opts?.nowMs ?? wall.now() });
