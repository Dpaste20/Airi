import { defineTool } from "@earendil-works/pi-coding-agent";
import { spawn } from "node:child_process";

function spawnDetached(cmd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, {
      detached: true,
      stdio: "ignore",
    });
    proc.once("error", reject);
    proc.once("spawn", () => {
      proc.unref();
      resolve();
    });
  });
}

export const launchAppTool = defineTool({
  name: "launch_app",
  label: "Launch App / Open",
  description:
    "Open a desktop application (via gtk-launch or command name), URL, file, or folder (via xdg-open) detached from the terminal so Airi never hangs.",
  parameters: {
    type: "object",
    properties: {
      target: {
        type: "string",
        description: "Application name / desktop ID, URL (https://...), file path, or folder path.",
      },
      kind: {
        type: "string",
        enum: ["auto", "app", "url", "path"],
        description: "How to open the target (default: auto).",
      },
      args: {
        type: "array",
        items: { type: "string" },
        description: "Optional arguments when launching a command-line app binary.",
      },
    },
    required: ["target"],
    additionalProperties: false,
  } as const,
  async execute(_toolCallId, params) {
    const target = params.target.trim();
    if (!target) {
      return {
        content: [{ type: "text", text: "launch_app failed: target is required." }],
        details: { ok: false, error: "empty_target" },
      };
    }

    const kind =
      params.kind && params.kind !== "auto"
        ? params.kind
        : /^https?:\/\//i.test(target)
          ? "url"
          : target.startsWith("/") || target.startsWith("~/") || target.startsWith("./")
            ? "path"
            : "app";

    try {
      if (kind === "url" || kind === "path") {
        await spawnDetached("xdg-open", [target]);
        return {
          content: [{ type: "text", text: `Opened ${kind}: ${target}` }],
          details: { ok: true, kind, target, launcher: "xdg-open" },
        };
      }

      // Try direct command first when args are provided; otherwise gtk-launch then direct binary.
      if (params.args?.length) {
        await spawnDetached(target, params.args);
        return {
          content: [{ type: "text", text: `Launched app: ${target} ${params.args.join(" ")}` }],
          details: { ok: true, kind, target, launcher: "direct" },
        };
      }

      try {
        await spawnDetached("gtk-launch", [target]);
        return {
          content: [{ type: "text", text: `Launched desktop app: ${target}` }],
          details: { ok: true, kind, target, launcher: "gtk-launch" },
        };
      } catch {
        await spawnDetached(target, []);
        return {
          content: [{ type: "text", text: `Launched app: ${target}` }],
          details: { ok: true, kind, target, launcher: "direct" },
        };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        content: [{ type: "text", text: `Failed to open "${target}": ${msg}` }],
        details: { ok: false, target, error: msg },
      };
    }
  },
});
