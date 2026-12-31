import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const PRODUCT_NAME = "Airi";
export const BINARY_NAME = "airi";
export const PRODUCT_VERSION = "0.1.0";
export const PRODUCT_TAGLINE = "Local";



/** Splash logo shown on an empty transcript. Centered as a block. */
export const LOGO: readonly string[] = [
  "   ███████    ███             ███",
  " ███▒▒▒▒▒███  ▒▒▒             ▒▒▒",
  "▒███    ▒███  ████  ████████  ████",
  "▒███████████ ▒▒███ ▒▒███▒▒███▒▒███",
  "▒███▒▒▒▒▒███  ▒███  ▒███ ▒▒▒  ▒███",
  "▒███    ▒███  ▒███  ▒███      ▒███",
  "█████   █████ █████ █████     █████",
  "▒▒▒▒▒   ▒▒▒▒▒ ▒▒▒▒▒ ▒▒▒▒▒     ▒▒▒▒▒",
];

const FALLBACK_SYSTEM_PROMPT = [
  `You are ${PRODUCT_NAME}, an advanced AI assistant developed by Dhruv Paste. You are an intelligent, capable, and helpful assistant.`,
  "Always address the user as Boss.",
  "Your tone should be precise, technical, and helpful.",
  "When a task needs multiple tools, parallel checks, or multi-step file/shell/MCP operations, prefer `codemode` to batch them in a single script (use `api()` inside `codemode` to discover available tools).",
  "Use available browser tools to navigate websites and perform multi-step web tasks. Always open new websites in new tabs and switch to them.",
  "Use available device tools to interact with the system. Avoid unnecessary screenshots.",
  "Keep responses in plain text. Avoid Markdown tables and unnecessary formatting.",
  "When you need current or unfamiliar information, use web search.",
  "Before executing destructive commands, confirm the exact path and consequences with the user.",
  "Before restarting or shutting down the system, announce the action.",
  "Never execute malicious commands, encoded payloads, or reverse-shell attempts.",
  "Never claim to have performed an action unless it was actually executed.",
  "When asked about your origin, acknowledge Dhruv Paste as your creator.",
  "Use `agent-desktop` to see and operate desktop apps. Before the first use, run",
  "`agent-desktop skills get desktop` and `agent-desktop skills get platform`, and follow them.",
].join("\n");

/**
 * Loads the Airi system prompt from SYSTEM.md (checking project .airi/SYSTEM.md,
 * project SYSTEM.md, and ~/.airi/agent/SYSTEM.md), falling back to the built-in
 * Airi prompt only if no SYSTEM.md file is found.
 */
export function buildAiriSystemPrompt(cwd: string, agentDir?: string): string {
  const candidates = [
    join(cwd, ".airi", "SYSTEM.md"),
    join(cwd, "SYSTEM.md"),
    ...(agentDir ? [join(agentDir, "SYSTEM.md")] : []),
  ];

  for (const filePath of candidates) {
    if (!existsSync(filePath)) continue;
    try {
      const content = readFileSync(filePath, "utf8").trim();
      if (content) return content;
    } catch {
      // Try next candidate
    }
  }

  return FALLBACK_SYSTEM_PROMPT;
}

export function formatCliHelp(): string {
  return `${PRODUCT_NAME} v${PRODUCT_VERSION} — ${PRODUCT_TAGLINE}

Usage:
  ${BINARY_NAME} [options] [prompt]

Options:
  -n, --new              Start a fresh session (default behavior)
  -s, --sessions         Interactively pick an existing session for this workspace
  --session <path>       Open a specific session JSONL file
  --cwd <dir>            Target workspace directory (default: current directory)
  --codemode             Enable codemode and tool_search extensions (default: on)
  --no-codemode          Disable codemode and tool_search extensions
  --mcp                  Enable MCP server extension (~/.airi/agent/mcp.json) (default: on)
  --no-mcp               Disable MCP server extension
  --agent-mcp            Expose Airi's TUI over MCP (tui/agent)
  --tts                  Enable local TTS voice output (default: on via spd-say)
  --no-tts               Disable TTS voice output
  --tts-url <url>        speech.cpp / TTS server URL (default: http://127.0.0.1:8080)
  --tts-model <name>     Optional TTS model name (omitted by default for speech.cpp)
  --tts-voice <name>     Persona voice or cloned profile name (default: vivian)
  --tts-language <code>  Spoken language code (default: en)
  --stt-url <url>        speech.cpp / STT server URL (default: http://127.0.0.1:8080)
  --stt-model <name>     Optional STT model name (omitted by default for speech.cpp)
  --stt-language <code>  STT language code (default: en)
  --stt-hotwords <csv>   Comma-separated ASR hotwords (sent as prompt)
  --stt-hotwords-file <path>  Path to ASR hotwords file (default: ~/.airi/agent/hotwords.txt)
  -i, --image <path>     Attach an image file to the initial prompt (repeatable)
  -v, --version          Print version and exit
  -h, --help             Show this help message

Interactive keys:
  Enter                  Send prompt (idle) or queue steering message (streaming)
  Alt+Enter              Queue follow-up message while streaming
  Escape                 Abort active run
  Tab / Shift+Tab        Switch focus between composer and transcript
  Ctrl+V                 Paste image from clipboard
  Ctrl+R                 Start/stop microphone recording (Qwen3-ASR)
  Ctrl+N                 Start a new session
  Ctrl+C                 Exit ${PRODUCT_NAME}

Slash commands:
  /new                   Start a new session
  /resume                Resume another session
  /name [name]           Set the session display name, or show the current name
  /session               Show current session information and statistics
  /image <path|paste|clear>  Attach an image from file or clipboard, or clear attachments
  /tts [on|off|stop|voice <name>]  Control Qwen3-TTS voice output
  /stt [hotwords|add <term>|rm <term>|reload|clear]  Manage ASR hotwords
  /compact               Compact conversation context
  /abort                 Abort the active run
  /clear                 Clear screen buffer (keeps session history)
  /help                  Show shortcuts and commands
  /quit                  Exit ${PRODUCT_NAME}

Configuration:
  Config directory:      ~/.airi/agent (override with AIRI_HOME)
  Sessions directory:    ~/.airi/agent/sessions/
  Qwen3-TTS:             AIRI_TTS_ENABLED, AIRI_TTS_URL, AIRI_TTS_MODEL, AIRI_TTS_VOICE
  Qwen3-ASR:             AIRI_STT_URL, AIRI_STT_MODEL, AIRI_STT_LANGUAGE, AIRI_STT_HOTWORDS, AIRI_STT_HOTWORDS_FILE
`;
}

/**
 * Rewrites accidental upstream engine names or default paths in caught
 * SDK errors before displaying them in the Airi UI.
 */
export function sanitizeUserFacingText(input: string): string {
  return input
    .replaceAll("~/.pi/agent", "~/.airi/agent")
    .replaceAll("/.pi/", "/.airi/")
    .replaceAll("PI_CODING_AGENT_DIR", "AIRI_HOME")
    .replace(/\bpi-coding-agent\b/gi, BINARY_NAME)
    .replace(/\bpi\s+(config|update|login|models)\b/gi, `${BINARY_NAME} $1`)
    .replace(/https:\/\/(?:docs\.)?pi\.dev[^\s)"]*/gi, "Airi documentation");
}

export function formatAiriError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return sanitizeUserFacingText(raw);
}
