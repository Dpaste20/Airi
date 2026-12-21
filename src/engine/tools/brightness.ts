import { defineTool } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

async function runBrightnessctl(args: string[], signal?: AbortSignal): Promise<string> {
  const { stdout } = await execFileAsync("brightnessctl", args, {
    timeout: 6000,
    maxBuffer: 1024 * 1024,
    signal,
  });
  return stdout.trim();
}

export const brightnessTool = defineTool({
  name: "brightness",
  label: "Brightness",
  description: "Get, set, or adjust screen brightness percentage via brightnessctl.",
  parameters: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["get", "set", "adjust"],
        description: "Brightness action to perform.",
      },
      percent: {
        type: "number",
        description: "Target percentage (1-100) for set, or delta (e.g. 10 or -10) for adjust.",
      },
    },
    required: ["action"],
    additionalProperties: false,
  } as const,
  async execute(_toolCallId, params, signal) {
    try {
      if (params.action === "get") {
        const [current, max] = await Promise.all([
          runBrightnessctl(["get"], signal),
          runBrightnessctl(["max"], signal),
        ]);
        const curNum = Number(current);
        const maxNum = Number(max);
        const pct = maxNum > 0 ? Math.round((curNum / maxNum) * 100) : null;
        return {
          content: [{ type: "text", text: `Screen brightness: ${pct ?? "unknown"}% (${current}/${max})` }],
          details: { percent: pct, current: curNum, max: maxNum },
        };
      }

      if (typeof params.percent !== "number" || !Number.isFinite(params.percent)) {
        throw new Error("percent is required for set/adjust.");
      }

      if (params.action === "set") {
        const pct = Math.max(1, Math.min(100, Math.round(params.percent)));
        await runBrightnessctl(["set", `${pct}%`], signal);
        return {
          content: [{ type: "text", text: `Screen brightness set to ${pct}%.` }],
          details: { ok: true, percent: pct },
        };
      }

      const delta = Math.round(params.percent);
      const spec = delta >= 0 ? `+${delta}%` : `${Math.abs(delta)}%-`;
      await runBrightnessctl(["set", spec], signal);
      return {
        content: [{ type: "text", text: `Screen brightness adjusted by ${delta >= 0 ? "+" : ""}${delta}%.` }],
        details: { ok: true, delta },
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        content: [
          {
            type: "text",
            text: `Brightness control failed (is brightnessctl installed?): ${msg}`,
          },
        ],
        details: { ok: false, error: msg },
      };
    }
  },
});
