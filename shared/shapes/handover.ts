// An account going on in monoid from still.fail (the `handover` topic; pion/client-core's core_runtime handover_calls.pion).
import { opt, struct, type Shape } from "./dsl.ts";

export const HANDOVER_SHAPES: Record<string, Shape> = {
  HandoverGive: struct([
    ["step", "String", { doc: "Where it is." }],
    ["going", "bool", { doc: "A step of it is under way." }],
    ["id", "String", { doc: "The request's; empty before one." }],
    ["account", "String"],
    ["email", "String", { said: true }],
    ["exp", "i64", { client: "I54", doc: "When its intent is over (s)." }],
    ["end", opt("String"), { doc: "How its answer ended, once there is one." }],
    ["intent", opt("String"), { doc: "The text its host hands monoid; absent once it is used." }],
  ], { doc: "still.fail's side of an account handed to monoid." }),
  HandoverTake: struct([
    ["step", "String", { doc: "Where it is; `offered` before the person takes it." }],
    ["going", "bool", { doc: "A step of it is under way." }],
    ["id", "String", { doc: "The request's; empty before one." }],
    ["account", "String"],
    ["email", "String", { said: true }],
    ["end", opt("String"), { doc: "How its answer ended, once there is one." }],
    ["standing", "String", { doc: "Where this device is on the person's own lock, once it joined; empty before." }],
  ], { doc: "monoid's side of it." }),
  HandoverView: struct([
    ["give", opt("HandoverGive")],
    ["take", opt("HandoverTake")],
    ["shut", "bool", { doc: "Its account does not sync here now." }],
    ["said", "String", { doc: "What failed last, by its code; empty where nothing did." }],
  ], { doc: "An account going on in monoid (the `handover` topic): each side absent where there is none. Never kept: an intent holds the nonce a request is made of." }),
};
