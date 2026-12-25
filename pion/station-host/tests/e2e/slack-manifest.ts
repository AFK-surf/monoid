// The manifest a new Slack app of a connect is made of, as the stations make it: every permission group on, Socket Mode,
// cards and `/sf` over it. Written out here field by field, in the order it is sent, so a change of what a station makes
// is a change of this file. `slackManifest` gives one of its own each time: a test may change it.
export function slackManifest(name: string): any {
  return {
    display_information: {
      name,
      description: "Coding agent in your threads (still.fail)",
      background_color: "#7a2e0e",
    },
    features: {
      bot_user: { display_name: name, always_online: true },
      app_home: { home_tab_enabled: false, messages_tab_enabled: true, messages_tab_read_only_enabled: false },
      agent_view: { agent_description: "A coding agent in your threads (still.fail)" },
      slash_commands: [
        { command: "/sf", description: "Start a chat with a model you pick", usage_hint: "[what to say]", should_escape: false },
      ],
    },
    oauth_config: {
      scopes: {
        bot: [
          "app_mentions:read", "chat:write", "channels:history", "groups:history", "im:history", "mpim:history",
          "channels:read", "groups:read", "im:read", "mpim:read", "users:read", "assistant:write", "commands",
          "chat:write.public", "channels:join", "im:write", "mpim:write", "chat:write.customize", "files:read",
          "files:write", "remote_files:read", "remote_files:write", "remote_files:share", "reactions:read",
          "reactions:write", "pins:read", "pins:write", "bookmarks:read", "bookmarks:write", "channels:manage",
          "groups:write", "users:read.email", "users.profile:read", "usergroups:read", "team:read", "emoji:read",
          "links:read", "links:write", "reminders:read", "reminders:write", "dnd:read", "calls:read",
          "canvases:read", "canvases:write", "lists:read", "lists:write", "channels:write.invites",
          "channels:write.topic", "groups:write.invites", "groups:write.topic", "im:write.topic", "mpim:write.topic",
          "usergroups:write", "calls:write", "search:read.public", "search:read.files", "search:read.users",
          "conversations.connect:read", "conversations.connect:write", "conversations.connect:manage", "users:write",
          "metadata.message:read", "team.preferences:read", "links.embed:write",
        ],
      },
    },
    settings: {
      event_subscriptions: {
        bot_events: [
          "agent_session_stopped", "app_mention", "message.channels", "message.groups", "message.im", "message.mpim",
          "file_shared", "reaction_added", "reaction_removed", "member_joined_channel", "channel_created",
        ],
      },
      interactivity: { is_enabled: true },
      org_deploy_enabled: false,
      socket_mode_enabled: true,
      token_rotation_enabled: false,
    },
  };
}

// Slack's page for a new app, that manifest filled in.
export const createAppUrl = (name: string) => `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify(slackManifest(name)))}`;
