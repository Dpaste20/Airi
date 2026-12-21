import { defineTool } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

interface MatchedProc {
  pid: number;
  command: string;
}

async function findMatchesByName(name: string, signal?: AbortSignal): Promise<MatchedProc[]> {
  const { stdout } = await execFileAsync("ps", ["-eo", "pid,comm"], {
    timeout: 5000,
    maxBuffer: 2 * 1024 * 1024,
    signal,
  });
  const needle = name.toLowerCase();
  const matches: MatchedProc[] = [];
  for (const line of stdout.split(/\r?\n/).slice(1)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^(\d+)\s+(.+)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    const command = match[2]!.trim();
    if (!Number.isFinite(pid) || pid <= 1 || pid === process.pid) continue;
    if (command.toLowerCase().includes(needle)) {
      matches.push({ pid, command });
    }
  }
  return matches;
}

export const killProcessTool = defineTool({
  name: "kill_process",
  label: "Kill Process",
  description:
    "Safely terminate a hung app or process by PID or name. Always set confirm=true only after the user explicitly requests or confirms termination.",
  parameters: {
    type: "object",
    properties: {
      pid: {
        type: "number",
        description: "Exact process ID to terminate.",
      },
      name: {
        type: "string",
        description: "Process name substring to match (from get_processes).",
      },
      force: {
        type: "boolean",
        description: "Use SIGKILL instead of SIGTERM (default: false).",
      },
      confirm: {
        type: "boolean",
        description: "Must be true to actually send the termination signal.",
      },
    },
    required: ["confirm"],
    additionalProperties: false,
  } as const,
  async execute(_toolCallId, params, signal) {
    const sig: NodeJS.Signals = params.force ? "SIGKILL" : "SIGTERM";

    if (!params.confirm) {
      return {
        content: [
          {
            type: "text",
            text: "Termination cancelled: confirm=true is required after confirming with the user.",
          },
        ],
        details: { executed: false, reason: "missing_confirmation" },
      };
    }

    if (params.pid === undefined && !params.name?.trim()) {
      return {
        content: [{ type: "text", text: "kill_process failed: provide either pid or name." }],
        details: { executed: false, reason: "missing_target" },
      };
    }

    try {
      if (params.pid !== undefined) {
        const pid = Math.round(params.pid);
        if (!Number.isFinite(pid) || pid <= 1 || pid === process.pid) {
          return {
            content: [{ type: "text", text: `Refusing to terminate protected PID ${pid}.` }],
            details: { executed: false, pid, reason: "protected_pid" },
          };
        }
        process.kill(pid, sig);
        return {
          content: [{ type: "text", text: `Sent ${sig} to PID ${pid}.` }],
          details: { executed: true, signal: sig, killed: [pid] },
        };
      }

      const name = params.name!.trim();
      const matches = await findMatchesByName(name, signal);
      if (matches.length === 0) {
        return {
          content: [{ type: "text", text: `No running process matched "${name}".` }],
          details: { executed: false, name, matches: [] },
        };
      }

      const killed: number[] = [];
      const failed: Array<{ pid: number; error: string }> = [];
      for (const proc of matches) {
        try {
          process.kill(proc.pid, sig);
          killed.push(proc.pid);
        } catch (err) {
          failed.push({ pid: proc.pid, error: err instanceof Error ? err.message : String(err) });
        }
      }

      const lines = [
        `Sent ${sig} to ${killed.length}/${matches.length} process(es) matching "${name}":`,
        ...matches.map((m) => `- PID ${m.pid} (${m.command})`),
      ];
      if (failed.length > 0) {
        lines.push(`Failed: ${failed.map((f) => `${f.pid} (${f.error})`).join(", ")}`);
      }
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: { executed: killed.length > 0, signal: sig, matches, killed, failed },
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        content: [{ type: "text", text: `Failed to terminate process: ${msg}` }],
        details: { executed: false, error: msg },
      };
    }
  },
});
