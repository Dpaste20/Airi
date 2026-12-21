import { defineTool } from "@earendil-works/pi-coding-agent";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

async function runRead(cmd: string, args: string[], signal?: AbortSignal): Promise<string> {
  const { stdout } = await execFileAsync(cmd, args, {
    timeout: 5000,
    maxBuffer: 4 * 1024 * 1024,
    signal,
  });
  return stdout;
}

function runWrite(cmd: string, args: string[], text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { stdio: ["pipe", "ignore", "pipe"] });
    let stderr = "";
    proc.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 300) stderr += chunk.toString("utf8");
    });
    proc.once("error", reject);
    proc.once("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} exited with code ${code}${stderr.trim() ? `: ${stderr.trim()}` : ""}`));
    });
    proc.stdin?.end(text, "utf8");
  });
}

export const clipboardTool = defineTool({
  name: "clipboard",
  label: "Clipboard",
  description:
    "Read, write, or clear the system clipboard via wl-paste/wl-copy (Wayland), xclip, or xsel.",
  parameters: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["read", "write", "clear"],
        description: "Clipboard action to perform.",
      },
      text: {
        type: "string",
        description: "Text to copy into the clipboard (required for write).",
      },
    },
    required: ["action"],
    additionalProperties: false,
  } as const,
  async execute(_toolCallId, params, signal) {
    if (params.action === "read") {
      const candidates: Array<[string, string[]]> = [
        ["wl-paste", ["--no-newline"]],
        ["xclip", ["-selection", "clipboard", "-o"]],
        ["xsel", ["--clipboard", "--output"]],
      ];
      let lastError: Error | null = null;
      for (const [cmd, args] of candidates) {
        try {
          const content = await runRead(cmd, args, signal);
          return {
            content: [
              {
                type: "text",
                text: content.length > 0 ? content : "(Clipboard is empty)",
              },
            ],
            details: { backend: cmd, length: content.length, empty: content.length === 0 },
          };
        } catch (err) {
          lastError = err instanceof Error ? err : new Error(String(err));
        }
      }
      return {
        content: [
          {
            type: "text",
            text: `Clipboard read failed (tried wl-paste, xclip, xsel): ${lastError?.message ?? "unknown error"}`,
          },
        ],
        details: { ok: false, error: lastError?.message ?? "no_backend" },
      };
    }

    const textToWrite = params.action === "clear" ? "" : (params.text ?? "");
    if (params.action === "write" && params.text === undefined) {
      return {
        content: [{ type: "text", text: "clipboard write failed: text is required." }],
        details: { ok: false, error: "missing_text" },
      };
    }

    const candidates: Array<[string, string[]]> = [
      ["wl-copy", []],
      ["xclip", ["-selection", "clipboard", "-i"]],
      ["xsel", ["--clipboard", "--input"]],
    ];
    let lastError: Error | null = null;
    for (const [cmd, args] of candidates) {
      try {
        await runWrite(cmd, args, textToWrite);
        return {
          content: [
            {
              type: "text",
              text:
                params.action === "clear"
                  ? "Clipboard cleared."
                  : `Copied ${textToWrite.length} characters to clipboard.`,
            },
          ],
          details: { ok: true, backend: cmd, action: params.action, length: textToWrite.length },
        };
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
      }
    }
    return {
      content: [
        {
          type: "text",
          text: `Clipboard ${params.action} failed (tried wl-copy, xclip, xsel): ${lastError?.message ?? "unknown error"}`,
        },
      ],
      details: { ok: false, error: lastError?.message ?? "no_backend" },
    };
  },
});
