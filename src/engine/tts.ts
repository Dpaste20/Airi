import { spawn, type ChildProcess } from "node:child_process";
import type { AiriSessionEvent } from "./events.ts";

export interface SpeechCommandHooks {
  isCancelled: () => boolean;
  onChild: (child: ChildProcess | null) => void;
  setAbort: (abort: (() => void) | null) => void;
}

export type SpeakFn = (text: string, hooks: SpeechCommandHooks) => Promise<void>;
export type CancelFn = () => Promise<void>;

export interface AiriTtsOptions {
  /** Enable TTS playback (default: true for local spd-say; disable with --no-tts or AIRI_TTS_ENABLED=false). */
  enabled?: boolean;
  /** Kept for CLI/env compatibility (unused with local spd-say). */
  baseUrl?: string;
  /** Kept for CLI/env compatibility (unused with local spd-say). */
  model?: string;
  /** Kept for CLI/env compatibility (optional spd-say note). */
  voice?: string;
  /** Kept for CLI/env compatibility. */
  language?: string;
  /** Kept for CLI/env compatibility. */
  speed?: number;
  /** Kept for CLI/env compatibility. */
  refAudio?: string;
  /** Kept for CLI/env compatibility. */
  refText?: string;
  /** Kept for CLI/env compatibility. */
  timeoutMs?: number;
  /** Optional notification callback for errors/status. */
  onNotice?: (message: string, isError?: boolean) => void;
  /** Optional override for local speech execution (primarily for tests). */
  speak?: SpeakFn;
  /** Optional override for speech cancellation (primarily for tests). */
  cancel?: CancelFn;
}

export const DEFAULT_TTS_BASE_URL = "local://spd-say";
export const DEFAULT_TTS_MODEL = "";
export const DEFAULT_TTS_VOICE = "spd-say";
export const DEFAULT_TTS_LANGUAGE = "en";

/**
 * Strips Markdown formatting, fenced code blocks, and emojis so Airi speaks clean prose.
 */
export function cleanTextForSpeech(input: string): string {
  return input
    .replace(/```[\s\S]*?```/g, " Code block omitted. ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/[*_~]+/g, "")
    .replace(/[\p{Extended_Pictographic}\p{Emoji_Presentation}\u200D\uFE0F]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

function splitReadySentences(buffer: string): { sentences: string[]; rest: string } {
  const sentences: string[] = [];
  let cursor = 0;

  // Flush at sentence-ending punctuation followed by whitespace, or on blank lines.
  const boundary = /([.!?](?:\s+)|(?:\r?\n){2,})/g;
  let match: RegExpExecArray | null;
  while ((match = boundary.exec(buffer)) !== null) {
    const end = match.index + match[0].length;
    const chunk = buffer.slice(cursor, end).trim();
    if (chunk) {
      sentences.push(chunk);
    }
    cursor = end;
  }

  return {
    sentences,
    rest: buffer.slice(cursor),
  };
}

const CANCEL_TIMEOUT_MS = 2000;

function runSpdSayCancel(): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, CANCEL_TIMEOUT_MS);
    timer.unref?.();

    try {
      const cancelProc = spawn("spd-say", ["-C"], { stdio: "ignore" });
      cancelProc.once("error", finish);
      cancelProc.once("close", finish);
    } catch {
      finish();
    }
  });
}

function runSpeechCommand(
  cmd: string,
  args: string[],
  hooks: SpeechCommandHooks,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (hooks.isCancelled()) {
      resolve();
      return;
    }

    let settled = false;
    let stderr = "";
    const finish = (cb: () => void) => {
      if (settled) return;
      settled = true;
      hooks.onChild(null);
      hooks.setAbort(null);
      cb();
    };

    try {
      const child = spawn(cmd, args, { stdio: ["ignore", "ignore", "pipe"] });
      hooks.onChild(child);
      hooks.setAbort(() => {
        finish(resolve);
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderr.length < 300) stderr += chunk.toString("utf8");
      });

      child.once("error", (err) => {
        finish(() => (hooks.isCancelled() ? resolve() : reject(err)));
      });

      child.once("close", (code) => {
        if (hooks.isCancelled() || code === 0 || code === null) {
          finish(resolve);
        } else {
          const detail = stderr.trim();
          finish(() => reject(new Error(`${cmd} exited with code ${code}${detail ? `: ${detail}` : ""}`)));
        }
      });
    } catch (err) {
      finish(() =>
        hooks.isCancelled()
          ? resolve()
          : reject(err instanceof Error ? err : new Error(String(err))),
      );
    }
  });
}

async function speakWithSpdSay(text: string, hooks: SpeechCommandHooks): Promise<void> {
  // Primary: matches server.py (`spd-say -w -- <clean_text>`).
  // Fallbacks: espeak-ng / espeak if speech-dispatcher is missing or broken.
  const candidates: Array<[string, string[]]> = [
    ["spd-say", ["-w", "--", text]],
    ["espeak-ng", ["--", text]],
    ["espeak", ["--", text]],
  ];

  let lastError: Error | null = null;
  for (const [cmd, args] of candidates) {
    if (hooks.isCancelled()) return;
    try {
      await runSpeechCommand(cmd, args, hooks);
      return;
    } catch (err) {
      if (hooks.isCancelled()) return;
      lastError = err instanceof Error ? err : new Error(String(err));
    }
  }
  if (hooks.isCancelled()) return;
  throw lastError ?? new Error("No local TTS command available (tried spd-say, espeak-ng, espeak).");
}

interface QueuedUtterance {
  text: string;
  generation: number;
}

/**
 * Local TTS client using `spd-say` (matching server.py).
 * Streams sentence-by-sentence during assistant responses, strips emojis/Markdown,
 * interrupts stale speech when a newer response arrives, and cancels safely via `spd-say -C`
 * before starting the latest utterance.
 */
export class AiriTtsClient {
  enabled: boolean;
  readonly baseUrl: string;
  readonly model?: string;
  voice: string;
  readonly language: string;
  readonly speed: number;
  readonly refAudio?: string;
  readonly refText?: string;
  readonly timeoutMs: number;
  private onNotice?: (message: string, isError?: boolean) => void;
  private readonly speakFn: SpeakFn;
  private readonly cancelFn: CancelFn;

  private deltaBuffer = "";
  private sawDeltaThisTurn = false;
  private pendingInterrupt = false;
  private spokenSinceCancel = false;
  private queue: QueuedUtterance[] = [];
  private draining = false;
  private generation = 0;
  private pendingCancel: Promise<void> | null = null;
  private activePlayer: ChildProcess | null = null;
  private activeAbort: (() => void) | null = null;
  private errorReportedThisTurn = false;

  constructor(options: AiriTtsOptions = {}) {
    const envEnabled = process.env.AIRI_TTS_ENABLED?.trim().toLowerCase();
    const envDisabled = envEnabled === "0" || envEnabled === "false" || envEnabled === "no";
    this.enabled = options.enabled ?? !envDisabled;

    this.baseUrl = options.baseUrl ?? process.env.AIRI_TTS_URL ?? DEFAULT_TTS_BASE_URL;
    const rawModel = (options.model ?? process.env.AIRI_TTS_MODEL ?? DEFAULT_TTS_MODEL).trim();
    this.model = rawModel || undefined;
    this.voice = options.voice ?? process.env.AIRI_TTS_VOICE ?? DEFAULT_TTS_VOICE;
    this.language =
      (options.language ?? process.env.AIRI_TTS_LANGUAGE ?? DEFAULT_TTS_LANGUAGE).trim() ||
      DEFAULT_TTS_LANGUAGE;

    const envSpeed = process.env.AIRI_TTS_SPEED ? Number(process.env.AIRI_TTS_SPEED) : undefined;
    const rawSpeed = options.speed ?? envSpeed ?? 1.0;
    this.speed = Number.isFinite(rawSpeed) && rawSpeed > 0 ? rawSpeed : 1.0;

    this.refAudio = options.refAudio ?? process.env.AIRI_TTS_REF_AUDIO;
    this.refText = options.refText ?? process.env.AIRI_TTS_REF_TEXT;
    this.timeoutMs = Math.max(2000, options.timeoutMs ?? 60000);
    this.onNotice = options.onNotice;
    this.speakFn = options.speak ?? speakWithSpdSay;
    this.cancelFn = options.cancel ?? runSpdSayCancel;
  }

  get endpoint(): string {
    return "spd-say";
  }

  setNoticeHandler(handler: (message: string, isError?: boolean) => void): void {
    this.onNotice = handler;
  }

  handleSessionEvent(event: AiriSessionEvent): void {
    if (!this.enabled) return;

    if (event.type === "agent_start") {
      // Stop any lingering speech from a previous prompt immediately.
      this.interruptPlayback();
      this.deltaBuffer = "";
      this.sawDeltaThisTurn = false;
      this.pendingInterrupt = false;
      this.errorReportedThisTurn = false;
      return;
    }

    if (event.type === "message_start") {
      const msg = event.message as { role?: string } | undefined;
      if (msg?.role !== "assistant") return;
      // Defer interrupting the previous assistant turn until this message actually emits speakable text,
      // so tool-call-only assistant turns do not cut off speech into silence.
      this.deltaBuffer = "";
      this.sawDeltaThisTurn = false;
      this.pendingInterrupt = true;
      this.errorReportedThisTurn = false;
      return;
    }

    if (event.type === "message_update") {
      const deltaEvent = event.assistantMessageEvent as
        | { type?: string; delta?: string; content?: string }
        | undefined;
      if (deltaEvent?.type === "text_delta" && typeof deltaEvent.delta === "string") {
        this.sawDeltaThisTurn = true;
        this.deltaBuffer += deltaEvent.delta;
        const { sentences, rest } = splitReadySentences(this.deltaBuffer);
        this.deltaBuffer = rest;
        for (const sentence of sentences) {
          this.enqueue(sentence);
        }
      } else if (deltaEvent?.type === "text_end" && typeof deltaEvent.content === "string") {
        if (this.sawDeltaThisTurn) {
          const trailing = this.deltaBuffer.trim();
          this.deltaBuffer = "";
          if (trailing) this.enqueue(trailing);
        } else if (deltaEvent.content.trim()) {
          this.sawDeltaThisTurn = true;
          this.enqueue(deltaEvent.content);
        }
      }
      return;
    }

    if (event.type === "message_end") {
      const msg = event.message as { role?: string; content?: unknown; stopReason?: string } | undefined;
      if (msg?.role !== "assistant") return;

      if (msg.stopReason === "aborted") {
        this.stop();
        return;
      }

      if (this.sawDeltaThisTurn) {
        const trailing = this.deltaBuffer.trim();
        this.deltaBuffer = "";
        this.sawDeltaThisTurn = false;
        if (trailing) this.enqueue(trailing);
      } else {
        const fullText =
          typeof msg.content === "string"
            ? msg.content
            : Array.isArray(msg.content)
              ? msg.content
                  .filter(
                    (b): b is { type: string; text: string } =>
                      Boolean(b) &&
                      typeof (b as { type?: unknown }).type === "string" &&
                      (b as { type: string }).type === "text" &&
                      typeof (b as { text?: unknown }).text === "string",
                  )
                  .map((b) => b.text)
                  .join("")
              : "";
        if (fullText.trim()) {
          this.pendingInterrupt = true;
          this.enqueue(fullText);
        }
      }
      return;
    }

    if (event.type === "agent_settled" && event.aborted) {
      this.stop();
    }
  }

  enqueue(rawText: string): void {
    if (!this.enabled) return;
    const cleaned = cleanTextForSpeech(rawText);
    if (!cleaned) return;
    if (this.pendingInterrupt) {
      this.pendingInterrupt = false;
      this.interruptPlayback();
    }
    this.spokenSinceCancel = true;
    this.queue.push({ text: cleaned, generation: this.generation });
    if (!this.draining) {
      void this.drain();
    }
  }

  stop(): void {
    this.deltaBuffer = "";
    this.sawDeltaThisTurn = false;
    this.pendingInterrupt = false;
    this.cancelActiveAndQueue(true);
  }

  private hasActiveOrPendingSpeech(): boolean {
    return (
      this.queue.length > 0 ||
      this.activePlayer !== null ||
      this.activeAbort !== null ||
      this.draining ||
      this.spokenSinceCancel
    );
  }

  private interruptPlayback(): void {
    if (!this.hasActiveOrPendingSpeech()) return;
    this.cancelActiveAndQueue(false);
  }

  private cancelActiveAndQueue(resetBuffers = false): void {
    if (resetBuffers) {
      this.deltaBuffer = "";
      this.sawDeltaThisTurn = false;
    }
    this.generation++;
    this.queue = [];
    this.spokenSinceCancel = false;

    const player = this.activePlayer;
    this.activePlayer = null;
    if (player) {
      try {
        player.kill("SIGTERM");
      } catch {
        // Ignore already-exited player.
      }
    }

    const abort = this.activeAbort;
    this.activeAbort = null;
    abort?.();

    // Ensure every cancel finishes before the next `spd-say -w` is spawned,
    // otherwise an async `spd-say -C` can cancel the latest utterance.
    const prevCancel = this.pendingCancel;
    const currentCancel = Promise.resolve().then(() => this.cancelFn()).catch(() => {});
    const combined = prevCancel
      ? Promise.allSettled([prevCancel, currentCancel]).then(() => undefined)
      : currentCancel;
    this.pendingCancel = combined;
    void combined.then(() => {
      if (this.pendingCancel === combined) {
        this.pendingCancel = null;
      }
    });
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;

    try {
      while (this.queue.length > 0 && this.enabled) {
        const item = this.queue.shift()!;
        if (item.generation !== this.generation) continue;

        const cancelWait = this.pendingCancel;
        if (cancelWait) {
          await cancelWait;
        }
        if (item.generation !== this.generation || !this.enabled) continue;
        if (this.pendingCancel !== null && this.pendingCancel !== cancelWait) {
          this.queue.unshift(item);
          continue;
        }

        try {
          await this.speakFn(item.text, {
            isCancelled: () => item.generation !== this.generation || !this.enabled,
            onChild: (child) => {
              if (item.generation === this.generation) {
                this.activePlayer = child;
              }
            },
            setAbort: (abort) => {
              if (item.generation === this.generation) {
                this.activeAbort = abort;
              }
            },
          });
        } catch (error) {
          if (item.generation === this.generation && !this.errorReportedThisTurn) {
            this.errorReportedThisTurn = true;
            const msg = error instanceof Error ? error.message : String(error);
            this.onNotice?.(`TTS unavailable (${msg})`, true);
          }
        }
      }
    } finally {
      this.draining = false;
    }
  }
}
