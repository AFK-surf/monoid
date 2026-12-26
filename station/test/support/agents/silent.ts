// What a subagent is kept from, as the station tells the Copilot bridge as it starts it (pion/station-main
// station_drivers `types.pion` `speaks`, `slack_spoken`): the tools a session speaks by, and the Slack methods that
// write, each a method or the start of some.
export const SILENT = {
  tools: ["chat_post", "chat_state", "session_send", "chat_create", "chat_leave", "chat_archive", "chat_configure"],
  slackWrites: [
    "chat.postMessage",
    "chat.postEphemeral",
    "chat.scheduleMessage",
    "chat.update",
    "chat.delete",
    "chat.meMessage",
    "reactions.add",
    "reactions.remove",
    "pins.add",
    "pins.remove",
    "files.completeUploadExternal",
    "assistant.threads.",
    "chat.startStream",
    "chat.appendStream",
    "chat.stopStream",
  ],
};
