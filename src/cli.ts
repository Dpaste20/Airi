#!/usr/bin/env node
import { execSync } from "node:child_process";
import { basename, join, resolve } from "node:path";
import {
  formatAiriError,
  formatCliHelp,
  PRODUCT_NAME,
  PRODUCT_VERSION,
} from "./engine/branding.ts";
import type { ImageAttachment } from "./engine/events.ts";
import { loadImageFromFile } from "./engine/images.ts";
import { resolveAiriPaths } from "./engine/paths.ts";
import { AiriRuntime } from "./engine/runtime.ts";
import { AiriSttClient, parseHotwords } from "./engine/stt.ts";
import { AiriTtsClient } from "./engine/tts.ts";
import { startAiriTui } from "./ui/app.ts";
import { pickSessionInteractive, startBootSpinner } from "./ui/prompts.ts";

// Load local .env automatically on Node 24+ when present (no external dotenv needed).
try {
  process.loadEnvFile();
} catch {
  // Ignore missing .env file
}

interface CliArgs {
  help: boolean;
  version: boolean;
  newSession: boolean;
  pickSessions: boolean;
  sessionFile?: string;
  cwd: string;
  enableCodemode: boolean;
  enableMcp: boolean;
  enableAgentMcp: boolean;
  enableTts?: boolean;
  ttsUrl?: string;
  ttsModel?: string;
  ttsVoice?: string;
  ttsLanguage?: string;
  sttUrl?: string;
  sttModel?: string;
  sttLanguage?: string;
  sttHotwords?: string;
  sttHotwordsFile?: string;
  imagePaths: string[];
  prompt?: string;
}

function detectRepoLabel(cwd: string): string {
  const folder = basename(cwd) || cwd;
  try {
    const branch = execSync("git rev-parse --abbrev-ref HEAD", {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
    }).trim();
    return branch ? `${folder} · ${branch}` : folder;
  } catch {
    return folder;
  }
}

function parseCliArgs(argv: string[]): CliArgs {
  const result: CliArgs = {
    help: false,
    version: false,
    newSession: true,
    pickSessions: false,
    cwd: process.cwd(),
    enableCodemode: true,
    enableMcp: true,
    enableAgentMcp: false,
    imagePaths: [],
  };

  const positional: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      result.help = true;
    } else if (arg === "-v" || arg === "--version") {
      result.version = true;
    } else if (arg === "-n" || arg === "--new") {
      result.newSession = true;
    } else if (arg === "-s" || arg === "--sessions") {
      result.pickSessions = true;
    } else if (arg === "--codemode") {
      result.enableCodemode = true;
    } else if (arg === "--no-codemode") {
      result.enableCodemode = false;
    } else if (arg === "--mcp") {
      result.enableMcp = true;
    } else if (arg === "--no-mcp") {
      result.enableMcp = false;
    } else if (arg === "--agent-mcp") {
      result.enableAgentMcp = true;
    } else if (arg === "--tts") {
      result.enableTts = true;
    } else if (arg === "--no-tts") {
      result.enableTts = false;
    } else if (arg === "--tts-url") {
      const next = argv[++i];
      if (!next) {
        throw new Error("Missing URL after --tts-url");
      }
      result.ttsUrl = next;
    } else if (arg === "--tts-model") {
      const next = argv[++i];
      if (!next) {
        throw new Error("Missing model name after --tts-model");
      }
      result.ttsModel = next;
    } else if (arg === "--tts-language") {
      const next = argv[++i];
      if (!next) {
        throw new Error("Missing language code after --tts-language");
      }
      result.ttsLanguage = next;
    } else if (arg === "--stt-url") {
      const next = argv[++i];
      if (!next) {
        throw new Error("Missing URL after --stt-url");
      }
      result.sttUrl = next;
    } else if (arg === "--stt-model") {
      const next = argv[++i];
      if (!next) {
        throw new Error("Missing model name after --stt-model");
      }
      result.sttModel = next;
    } else if (arg === "--stt-language") {
      const next = argv[++i];
      if (!next) {
        throw new Error("Missing language code after --stt-language");
      }
      result.sttLanguage = next;
    } else if (arg === "--stt-hotwords") {
      const next = argv[++i];
      if (next === undefined) {
        throw new Error("Missing comma-separated terms after --stt-hotwords");
      }
      result.sttHotwords = next;
    } else if (arg === "--stt-hotwords-file") {
      const next = argv[++i];
      if (!next) {
        throw new Error("Missing path after --stt-hotwords-file");
      }
      result.sttHotwordsFile = resolve(next);
    } else if (arg === "-i" || arg === "--image") {
      const next = argv[++i];
      if (!next) {
        throw new Error(`Missing path after ${arg}`);
      }
      result.imagePaths.push(next);
    } else if (arg === "--tts-voice") {
      const next = argv[++i];
      if (!next) {
        throw new Error("Missing voice name after --tts-voice");
      }
      result.ttsVoice = next;
    } else if (arg === "--session") {
      const next = argv[++i];
      if (!next) {
        throw new Error("Missing path after --session");
      }
      result.sessionFile = resolve(next);
    } else if (arg === "--cwd") {
      const next = argv[++i];
      if (!next) {
        throw new Error("Missing directory after --cwd");
      }
      result.cwd = resolve(next);
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}. Run "airi --help" for usage.`);
    } else {
      positional.push(arg);
    }
  }

  if (positional.length > 0) {
    result.prompt = positional.join(" ");
  }

  return result;
}

async function main(): Promise<void> {
  let args: CliArgs;
  try {
    args = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${PRODUCT_NAME}: ${formatAiriError(err)}\n`);
    process.exit(1);
  }

  if (args.help) {
    process.stdout.write(formatCliHelp());
    process.exit(0);
  }

  if (args.version) {
    process.stdout.write(`${PRODUCT_NAME} v${PRODUCT_VERSION}\n`);
    process.exit(0);
  }

  const initialImages: ImageAttachment[] = [];
  for (const imagePath of args.imagePaths) {
    try {
      initialImages.push(await loadImageFromFile(imagePath, args.cwd));
    } catch (err) {
      process.stderr.write(`${PRODUCT_NAME}: ${formatAiriError(err)}\n`);
      process.exit(1);
    }
  }

  let selectedSessionFile = args.sessionFile;
  let forceNew = args.newSession;

  const runtime = new AiriRuntime({
    cwd: args.cwd,
    newSession: forceNew,
    sessionFile: selectedSessionFile,
    enableCodemode: args.enableCodemode,
    enableMcp: args.enableMcp,
  });

  if (args.pickSessions) {
    const sessions = await runtime.listSessions();
    const picked = await pickSessionInteractive(sessions);
    if (picked === null) {
      process.exit(130);
    }
    if (picked === "new") {
      forceNew = true;
    } else {
      selectedSessionFile = picked;
    }
  }

  const finalRuntime =
    selectedSessionFile !== args.sessionFile || forceNew !== args.newSession
      ? new AiriRuntime({
          cwd: args.cwd,
          newSession: forceNew,
          sessionFile: selectedSessionFile,
          enableCodemode: args.enableCodemode,
          enableMcp: args.enableMcp,
        })
      : runtime;

  const boot = startBootSpinner("Initializing Airi workspace");
  try {
    await finalRuntime.start();
    boot.stop(`${PRODUCT_NAME} ready (${finalRuntime.modelLabel})`);
  } catch (err) {
    boot.fail(`Failed to start ${PRODUCT_NAME}: ${formatAiriError(err)}`);
    finalRuntime.dispose();
    process.exit(1);
  }

  const tts = new AiriTtsClient({
    ...(args.enableTts !== undefined ? { enabled: args.enableTts } : {}),
    ...(args.ttsUrl ? { baseUrl: args.ttsUrl } : {}),
    ...(args.ttsModel ? { model: args.ttsModel } : {}),
    ...(args.ttsVoice ? { voice: args.ttsVoice } : {}),
    ...(args.ttsLanguage ? { language: args.ttsLanguage } : {}),
  });

  const paths = resolveAiriPaths();
  const envHotwordsFile = process.env.AIRI_STT_HOTWORDS_FILE?.trim();
  const sttHotwordsFile =
    args.sttHotwordsFile ?? (envHotwordsFile ? resolve(envHotwordsFile) : join(paths.agentDir, "hotwords.txt"));

  const stt = new AiriSttClient({
    ...(args.sttUrl ? { baseUrl: args.sttUrl } : {}),
    ...(args.sttModel ? { model: args.sttModel } : {}),
    ...(args.sttLanguage ? { language: args.sttLanguage } : {}),
    ...(args.sttHotwords !== undefined ? { hotwords: parseHotwords(args.sttHotwords) } : {}),
    hotwordsFile: sttHotwordsFile,
  });

  startAiriTui({
    controller: finalRuntime,
    repoLabel: detectRepoLabel(args.cwd),
    initialPrompt: args.prompt,
    initialImages,
    enableAgentMcp: args.enableAgentMcp,
    tts,
    stt,
  });
}

void main();
