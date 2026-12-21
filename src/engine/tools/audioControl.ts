import { defineTool } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

async function runCmd(cmd: string, args: string[], signal?: AbortSignal): Promise<string> {
  const { stdout } = await execFileAsync(cmd, args, {
    timeout: 8000,
    maxBuffer: 2 * 1024 * 1024,
    signal,
  });
  return stdout.trim();
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(150, Math.round(value)));
}

export const audioControlTool = defineTool({
  name: "audio_control",
  label: "Audio Control",
  description:
    "Get or set system audio volume, mute/unmute, list output devices (sinks), or switch audio output device via wpctl (PipeWire) or pactl (PulseAudio).",
  parameters: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: [
          "get",
          "set_volume",
          "adjust_volume",
          "mute",
          "unmute",
          "toggle_mute",
          "list_sinks",
          "set_sink",
        ],
        description: "Audio action to perform.",
      },
      volume: {
        type: "number",
        description: "Target volume percentage (0-150) for set_volume, or delta (e.g. +10 or -10) for adjust_volume.",
      },
      sink: {
        type: "string",
        description: "Output device ID or name for set_sink (from list_sinks).",
      },
    },
    required: ["action"],
    additionalProperties: false,
  } as const,
  async execute(_toolCallId, params, signal) {
    try {
      switch (params.action) {
        case "get": {
          try {
            const out = await runCmd("wpctl", ["get-volume", "@DEFAULT_AUDIO_SINK@"], signal);
            const match = out.match(/Volume:\s*([0-9.]+)/i);
            const percent = match ? Math.round(Number(match[1]) * 100) : null;
            const muted = /MUTED/i.test(out);
            return {
              content: [{ type: "text", text: `Volume: ${percent ?? "unknown"}%${muted ? " (muted)" : ""}\nRaw: ${out}` }],
              details: { backend: "wpctl", volumePercent: percent, muted, raw: out },
            };
          } catch {
            const [volOut, muteOut] = await Promise.all([
              runCmd("pactl", ["get-sink-volume", "@DEFAULT_SINK@"], signal),
              runCmd("pactl", ["get-sink-mute", "@DEFAULT_SINK@"], signal),
            ]);
            const match = volOut.match(/(\d+)%/);
            const percent = match ? Number(match[1]) : null;
            const muted = /yes/i.test(muteOut);
            return {
              content: [{ type: "text", text: `Volume: ${percent ?? "unknown"}%${muted ? " (muted)" : ""}` }],
              details: { backend: "pactl", volumePercent: percent, muted, raw: `${volOut} | ${muteOut}` },
            };
          }
        }

        case "set_volume": {
          if (typeof params.volume !== "number" || !Number.isFinite(params.volume)) {
            throw new Error("volume (number 0-150) is required for set_volume.");
          }
          const pct = clampPercent(params.volume);
          try {
            await runCmd("wpctl", ["set-volume", "@DEFAULT_AUDIO_SINK@", `${pct}%`], signal);
            return {
              content: [{ type: "text", text: `Volume set to ${pct}%.` }],
              details: { backend: "wpctl", volumePercent: pct },
            };
          } catch {
            await runCmd("pactl", ["set-sink-volume", "@DEFAULT_SINK@", `${pct}%`], signal);
            return {
              content: [{ type: "text", text: `Volume set to ${pct}%.` }],
              details: { backend: "pactl", volumePercent: pct },
            };
          }
        }

        case "adjust_volume": {
          if (typeof params.volume !== "number" || !Number.isFinite(params.volume)) {
            throw new Error("volume delta (e.g. 10 or -10) is required for adjust_volume.");
          }
          const delta = Math.round(params.volume);
          const sign = delta >= 0 ? "+" : "-";
          const abs = Math.abs(delta);
          try {
            await runCmd("wpctl", ["set-volume", "-l", "1.5", "@DEFAULT_AUDIO_SINK@", `${abs}%${sign}`], signal);
            return {
              content: [{ type: "text", text: `Volume adjusted by ${delta >= 0 ? "+" : ""}${delta}%.` }],
              details: { backend: "wpctl", delta },
            };
          } catch {
            await runCmd("pactl", ["set-sink-volume", "@DEFAULT_SINK@", `${delta >= 0 ? "+" : ""}${delta}%`], signal);
            return {
              content: [{ type: "text", text: `Volume adjusted by ${delta >= 0 ? "+" : ""}${delta}%.` }],
              details: { backend: "pactl", delta },
            };
          }
        }

        case "mute":
        case "unmute":
        case "toggle_mute": {
          const wpArg = params.action === "mute" ? "1" : params.action === "unmute" ? "0" : "toggle";
          const paArg = params.action === "mute" ? "1" : params.action === "unmute" ? "0" : "toggle";
          try {
            await runCmd("wpctl", ["set-mute", "@DEFAULT_AUDIO_SINK@", wpArg], signal);
            return {
              content: [{ type: "text", text: `Audio ${params.action.replace("_", " ")} applied.` }],
              details: { backend: "wpctl", action: params.action },
            };
          } catch {
            await runCmd("pactl", ["set-sink-mute", "@DEFAULT_SINK@", paArg], signal);
            return {
              content: [{ type: "text", text: `Audio ${params.action.replace("_", " ")} applied.` }],
              details: { backend: "pactl", action: params.action },
            };
          }
        }

        case "list_sinks": {
          try {
            const out = await runCmd("wpctl", ["status"], signal);
            const sinkSection = out.split("Sinks:")[1]?.split("Sources:")[0]?.trim() || out;
            return {
              content: [{ type: "text", text: `Audio output devices (PipeWire):\n${sinkSection}` }],
              details: { backend: "wpctl", sinks: sinkSection },
            };
          } catch {
            const out = await runCmd("pactl", ["list", "short", "sinks"], signal);
            return {
              content: [{ type: "text", text: `Audio output devices (PulseAudio):\n${out}` }],
              details: { backend: "pactl", sinks: out },
            };
          }
        }

        case "set_sink": {
          const sink = params.sink?.trim();
          if (!sink) throw new Error("sink (device ID or name) is required for set_sink.");
          try {
            await runCmd("wpctl", ["set-default", sink], signal);
            return {
              content: [{ type: "text", text: `Default audio output switched to ${sink}.` }],
              details: { backend: "wpctl", sink },
            };
          } catch {
            await runCmd("pactl", ["set-default-sink", sink], signal);
            return {
              content: [{ type: "text", text: `Default audio output switched to ${sink}.` }],
              details: { backend: "pactl", sink },
            };
          }
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        content: [{ type: "text", text: `Audio control failed: ${msg}` }],
        details: { ok: false, error: msg },
      };
    }
  },
});
