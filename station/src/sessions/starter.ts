// Who a chat's agent works for, as the one who decides what it asks for: the vault's secrets and sign-ins, a phone, a
// rig, a password.

/// What `starterOf` needs of the hub: the store's starter of a session, and the email a platform said of it (hub.ts
/// `memberEmailOf`; a test's hub may have none).
export type StarterHub = {
  store: { starter(session: string): string | null };
  memberEmailOf?(session: string): string | null;
};

/// The person session `session` works for: whoever started its chat, by their email. A chat started on a platform
/// (`slack:<connect>:<user>`: Slack's, Feishu's or a group's) is its starter's by the email the platform said of them
/// (hub.ts `memberEmailOf`), as the agent's own person is (actor.ts `personOf`); where none is known here, as the store
/// names them, which no one's vault, phone or rig is under.
export function starterOf(hub: StarterHub, session: string): string | null {
  const by = hub.store.starter(session);
  if (by === null || !by.startsWith("slack:")) return by;
  return hub.memberEmailOf?.(session) ?? by;
}

/// Whether `person` is a platform's name for someone (`slack:<connect>:<user>`), not an email: no vault, phone or rig is
/// theirs, and a card asked of them would wait for no one.
export const isPlatformName = (person: string): boolean => person.startsWith("slack:");

/// Why nothing is asked of a platform starter whose email is not known here yet (the hub asks the platform as the chat
/// wakes, and once more as this is said: sessions/hub.ts `memberEmailOf`).
export const PLATFORM_STARTER_UNKNOWN =
  "Whoever started this chat wrote from Slack, Feishu or a group, and their still.fail account is not known here yet: nothing was asked of them. Try again in a moment, or pass person (their email) once they have written in this chat from the still.fail app.";

/// Whether `person` is a local guest (`guest:<token id>`, guest/api.ts): a program on this machine that started a chat
/// through the local guest API. No member's vault, password, phone, device, rig, sign-in or git identity is theirs, and
/// their chat's agent asks for none, whoever it names (`GUEST_ALLOWED_TOOLS`).
export const isGuestName = (person: string): boolean => person.trim().toLowerCase().startsWith("guest:");

/// The only tools a chat a guest started runs or is told of (tools/mcp.ts; Pion `station_ops::GUEST_ALLOWED_TOOLS`):
/// its own chat's words and state (no jobs: a job outlives a turn, and a web service's port is the workspace's). Everything else, `station_tool`, a third-party MCP server's and any
/// tool added later included, is refused: a list of what is allowed fails closed as tools are added.
export const GUEST_ALLOWED_TOOLS = ["chat_post", "chat_state", "chat_history"];
export const guestMayUse = (tool: string): boolean => GUEST_ALLOWED_TOOLS.includes(tool);

/// What a guest's chat is told when it asks for one of them.
export const GUEST_STARTER_REFUSED =
  "This chat was started by a local guest (a program on this machine through the station's guest API), not by a workspace member: it uses only its own chat: no member's secrets, passwords, sign-ins, phones, devices, rigs or git identities, no other chats or stations, no station-wide search. Ask a workspace member to do this in a chat of their own.";
