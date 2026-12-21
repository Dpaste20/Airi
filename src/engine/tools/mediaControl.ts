import { defineTool } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

async function runPlayerctl(args: string[], signal?: AbortSignal): Promise<string> {
  const { stdout } = await execFileAsync("playerctl", args, {
    timeout: 6000,
    maxBuffer: 1024 * 1024,
    signal,
  });
  return stdout.trim();
}

export const mediaControlTool = defineTool({
  name: "media_control",
  label: "Media Control",
  description:
    "Control media playback (play, pause, play_pause, next, previous, stop) or check what is currently playing via playerctl.",
  parameters: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["status", "play", "pause", "play_pause", "next", "previous", "stop", "list_players"],
        description: "Media playback action.",
      },
      player: {
        type: "string",
        description: "Optional specific player name (e.g. spotify, chromium, vlc).",
      },
    },
    required: ["action"],
    additionalProperties: false,
  } as const,
  async execute(_toolCallId, params, signal) {
    const playerArgs = params.player ? ["-p", params.player.trim()] : [];
    try {
      if (params.action === "list_players") {
        const out = await runPlayerctl(["-l"], signal);
        const players = out ? out.split(/\r?\n/).filter(Boolean) : [];
        return {
          content: [
            {
              type: "text",
              text: players.length ? `Active players: ${players.join(", ")}` : "No active media players found.",
            },
          ],
          details: { players },
        };
      }

      if (params.action === "status") {
        const [status, meta] = await Promise.all([
          runPlayerctl([...playerArgs, "status"], signal).catch(() => "Stopped"),
          runPlayerctl(
            [...playerArgs, "metadata", "--format", "{{artist}} - {{title}} ({{album}}) [{{playerName}}]"],
            signal,
          ).catch(() => ""),
        ]);
        const text = meta ? `${status}: ${meta}` : `Status: ${status}`;
        return {
          content: [{ type: "text", text }],
          details: { status, metadata: meta || null, player: params.player ?? null },
        };
      }

      const cmdMap: Record<string, string> = {
        play: "play",
        pause: "pause",
        play_pause: "play-pause",
        next: "next",
        previous: "previous",
        stop: "stop",
      };
      const cmd = cmdMap[params.action]!;
      await runPlayerctl([...playerArgs, cmd], signal);
      return {
        content: [{ type: "text", text: `Media command "${cmd}" sent${params.player ? ` to ${params.player}` : ""}.` }],
        details: { ok: true, action: cmd, player: params.player ?? null },
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        content: [
          {
            type: "text",
            text: `Media control failed (is playerctl installed and a player active?): ${msg}`,
          },
        ],
        details: { ok: false, error: msg },
      };
    }
  },
});
