// still.fail's core in Hermes for the watch (apps/watch: the engine client/hermes-host/engine, prebuilt as
// libstillfail_hermes.so, under the watch's own JNI, apps/watch/app/src/main/cpp): as hermes.ts, with the watch's
// profile (core.ts Profile: the chats and a chat's messages as it is opened, no station's history behind). Bundled and
// compiled to bytecode by `ENTRY=client/hermes-host/core/watch-hermes.ts pion/app/scripts/core.sh hermes`
// (apps/watch/build.sh).
import { takeClock } from "./clock.ts";
import { startHermes } from "@core/hosts/hermes-start.ts";

startHermes("watch");
takeClock();
