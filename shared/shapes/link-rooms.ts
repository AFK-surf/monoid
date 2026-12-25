// Where this person's AI says each monoid.link chat stands (the `linkRooms` topic; pion/client-core's cc_link_rooms.pion).
import { struct, vec, type Shape } from "./dsl.ts";

export const LINK_ROOM_SHAPES: Record<string, Shape> = {
  LinkRoom: struct([
    ["channel", "String", { doc: "The chat's id on monoid.link: one row a chat, the latest any station says of it." }],
    ["waiting", vec("String"), { said: true, doc: "What waits for this person." }],
    ["done", vec("String"), { said: true, doc: "What is done." }],
    ["open", vec("String"), { said: true, doc: "What is not done yet." }],
    ["at", "i64", { client: "I54", doc: "When their AI wrote it (ms)." }],
    ["upTo", "i64", { client: "I54", doc: "The last message it had read then, by its number in the chat." }],
  ], { doc: "Where one monoid.link chat stands, as this person's own AI in it says: for them alone." }),
  LinkRoomsView: struct([
    ["items", vec("LinkRoom"), { doc: "The latest written first; a chat nothing is said of has none." }],
  ], { doc: "What this person's AIs say of their monoid.link chats, of every station of a workspace (the `linkRooms` topic)." }),
};
