// folders_organize: inspect the chat starter's personal folders and local pins (action: "list"),
// or propose a personal folder reorganization via an in-chat approval card (action: "propose"),
// or withdraw a pending proposal (cancel: "fo_...").
import type { Tool } from "../tools/mcp.ts";

export const FOLDERS_ORGANIZE = {
  name: "folders_organize",
  description:
    "List starter's personal folders/pins (action: list) or post an approval card proposing folder creates/updates/deletes and chat pin moves (action: propose). Applied only if owner approves in app; pass cancel to withdraw.",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["list", "propose"], description: "list or propose." },
      reason: { type: "string", description: "Why proposed (card text, max 400 chars)." },
      create: {
        type: "array",
        description: "Folders to create (max 20).",
        items: {
          type: "object",
          properties: {
            name: { type: "string", description: "Folder name." },
            prompt: { type: "string", description: "Instructions (max 4000 chars)." },
            icon: { type: "string", description: "Emoji or glyph:<name>[:<colour>]." },
          },
          required: ["name"],
          additionalProperties: false,
        },
      },
      update: {
        type: "array",
        description: "Folders to update (max 50).",
        items: {
          type: "object",
          properties: {
            id: { type: "string", description: "Folder id." },
            name: { type: "string", description: "New name." },
            prompt: { type: "string", description: "New prompt (empty clears)." },
            icon: { type: "string", description: "New icon (empty clears)." },
          },
          required: ["id"],
          additionalProperties: false,
        },
      },
      delete: {
        type: "array",
        description: "Folder ids to delete (max 50).",
        items: { type: "string" },
      },
      moves: {
        type: "array",
        description: "Chats to pin/move/unpin (max 200).",
        items: {
          type: "object",
          properties: {
            station: { type: "string", description: "ws/sid or sid (default: here)." },
            session: { type: "string", description: "Chat session key." },
            title: { type: "string", description: "Chat title for preview." },
            folder: { type: "string", description: "Target folder id/name; omit for top pin." },
            pinned: { type: "boolean", description: "true (default) or false to unpin." },
          },
          required: ["session"],
          additionalProperties: false,
        },
      },
      person: { type: "string", description: "Owner email (default: starter)." },
      cancel: { type: "string", description: "Proposal id (fo_...) to withdraw." },
    },
    additionalProperties: false,
  },
};

export type FolderOrganizeUse = {
  list(session: string): string;
  propose(session: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<string>;
  cancel(session: string, id: string): string;
};

export function folderOrganizeTools(use: FolderOrganizeUse): Tool[] {
  return [{
    ...FOLDERS_ORGANIZE,
    run: async (session, args, signal) => {
      const cancelId = typeof args.cancel === "string" ? args.cancel.trim() : "";
      if (cancelId !== "") return use.cancel(session, cancelId);
      const action = typeof args.action === "string" ? args.action.trim() : "";
      if (action === "list") return use.list(session);
      if (action === "" && args.reason === undefined && args.create === undefined && args.update === undefined && args.delete === undefined && args.moves === undefined) {
        return use.list(session);
      }
      return use.propose(session, args, signal);
    },
  }];
}
