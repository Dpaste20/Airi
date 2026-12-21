import { defineTool } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

async function runCmd(cmd: string, args: string[], signal?: AbortSignal): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(cmd, args, {
      timeout: 15000,
      maxBuffer: 4 * 1024 * 1024,
      signal,
    });
    return stdout.trim();
  } catch {
    return null;
  }
}

export const systemUpdatesTool = defineTool({
  name: "system_updates",
  label: "System Updates",
  description:
    "Read-only check for available apt, flatpak, and snap updates without installing or modifying anything.",
  parameters: {
    type: "object",
    properties: {
      managers: {
        type: "array",
        items: { type: "string", enum: ["apt", "flatpak", "snap"] },
        description: "Optional subset of package managers to check (default: all available).",
      },
      limit: {
        type: "number",
        description: "Max package lines to show per manager (default: 20).",
      },
    },
    additionalProperties: false,
  } as const,
  async execute(_toolCallId, params, signal) {
    const managers = params.managers?.length ? params.managers : ["apt", "flatpak", "snap"];
    const limit = Math.max(1, Math.min(100, Math.round(params.limit ?? 20)));

    const sections: string[] = [];
    const details: Record<string, unknown> = {};

    const tasks = managers.map(async (mgr) => {
      if (mgr === "apt") {
        const out = await runCmd("apt", ["list", "--upgradable"], signal);
        if (out === null) {
          sections.push("apt: unavailable");
          details.apt = { available: false };
          return;
        }
        const pkgs = out
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l && !l.startsWith("Listing..."));
        const shown = pkgs.slice(0, limit);
        sections.push(
          pkgs.length
            ? `apt: ${pkgs.length} update(s)\n${shown.map((p) => `  - ${p}`).join("\n")}${pkgs.length > limit ? `\n  ... (+${pkgs.length - limit} more)` : ""}`
            : "apt: up to date",
        );
        details.apt = { available: true, count: pkgs.length, packages: shown };
        return;
      }

      if (mgr === "flatpak") {
        const out = await runCmd(
          "flatpak",
          ["remote-ls", "--updates", "--columns=application,version"],
          signal,
        );
        if (out === null) {
          sections.push("flatpak: unavailable");
          details.flatpak = { available: false };
          return;
        }
        const pkgs = out
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        const shown = pkgs.slice(0, limit);
        sections.push(
          pkgs.length
            ? `flatpak: ${pkgs.length} update(s)\n${shown.map((p) => `  - ${p}`).join("\n")}${pkgs.length > limit ? `\n  ... (+${pkgs.length - limit} more)` : ""}`
            : "flatpak: up to date",
        );
        details.flatpak = { available: true, count: pkgs.length, packages: shown };
        return;
      }

      if (mgr === "snap") {
        const out = await runCmd("snap", ["refresh", "--list"], signal);
        if (out === null) {
          sections.push("snap: unavailable");
          details.snap = { available: false };
          return;
        }
        if (/All snaps up to date/i.test(out) || !out) {
          sections.push("snap: up to date");
          details.snap = { available: true, count: 0, packages: [] };
          return;
        }
        const pkgs = out
          .split(/\r?\n/)
          .slice(1)
          .map((l) => l.trim())
          .filter(Boolean);
        const shown = pkgs.slice(0, limit);
        sections.push(
          pkgs.length
            ? `snap: ${pkgs.length} update(s)\n${shown.map((p) => `  - ${p}`).join("\n")}${pkgs.length > limit ? `\n  ... (+${pkgs.length - limit} more)` : ""}`
            : "snap: up to date",
        );
        details.snap = { available: true, count: pkgs.length, packages: shown };
      }
    });

    await Promise.all(tasks);

    return {
      content: [{ type: "text", text: sections.join("\n\n") }],
      details,
    };
  },
});
