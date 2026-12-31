import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

export type VoiceInputState = "idle" | "recording" | "transcribing";

export interface AiriSttOptions {
  /** OpenAI-compatible speech.cpp server base URL (default: AIRI_STT_URL || AIRI_TTS_URL || http://127.0.0.1:8080). */
  baseUrl?: string;
  /** Optional model name sent to /v1/audio/transcriptions (omitted by default for speech.cpp). */
  model?: string;
  /** Spoken language code (default: en). */
  language?: string;
  /** Optional extra hotwords merged with hotwordsFile (default: parsed from AIRI_STT_HOTWORDS). */
  hotwords?: string[];
  /** Optional path to a persisted hotwords file (default: AIRI_STT_HOTWORDS_FILE). Pass "" to disable file loading/saving. */
  hotwordsFile?: string;
  /** Transcription request timeout in ms (default: 60000). */
  timeoutMs?: number;
}

export const DEFAULT_STT_BASE_URL = "http://127.0.0.1:8080";
export const DEFAULT_STT_LANGUAGE = "en";

function normalizeBaseUrl(raw: string): string {
  return raw
    .replace(/[\u0000-\u001F\u007F\u200B-\u200D\uFEFF]/g, "")
    .trim()
    .replace(/^['"]|['"]$/g, "")
    .replace(/\/+$/, "");
}

function dedupeHotwords(terms: Iterable<string>): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of terms) {
    const term = raw.trim();
    if (!term) continue;
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(term);
  }
  return result;
}

/**
 * Parses comma- or newline-separated hotword entries, ignoring blank lines
 * and `#` comment lines, and deduplicates case-insensitively.
 */
export function parseHotwords(raw: string): string[] {
  const terms: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    for (const part of trimmed.split(",")) {
      const term = part.trim();
      if (term) terms.push(term);
    }
  }
  return dedupeHotwords(terms);
}

function formatHotwordsFile(terms: string[]): string {
  return terms.length > 0 ? `${terms.join("\n")}\n` : "";
}

function recorderCandidates(outputPath: string): Array<[string, string[]]> {
  if (process.platform === "darwin") {
    return [
      ["sox", ["-d", "-r", "16000", "-c", "1", "-b", "16", outputPath]],
      ["ffmpeg", ["-y", "-f", "avfoundation", "-i", ":0", "-ac", "1", "-ar", "16000", outputPath]],
    ];
  }
  if (process.platform === "win32") {
    return [
      ["ffmpeg", ["-y", "-f", "dshow", "-i", "audio=default", "-ac", "1", "-ar", "16000", outputPath]],
    ];
  }
  return [
    ["pw-record", ["--rate", "16000", "--channels", "1", "--format", "s16", outputPath]],
    [
      "parecord",
      ["--rate=16000", "--channels=1", "--format=s16le", "--file-format=wav", outputPath],
    ],
    ["arecord", ["-q", "-f", "S16_LE", "-r", "16000", "-c", "1", "-t", "wav", outputPath]],
    ["ffmpeg", ["-y", "-f", "pulse", "-i", "default", "-ac", "1", "-ar", "16000", outputPath]],
  ];
}

/**
 * Push-to-toggle speech-to-text client for Qwen3-ASR 0.6B via speech.cpp
 * (OpenAI-compatible POST /v1/audio/transcriptions).
 */
export class AiriSttClient {
  readonly baseUrl: string;
  readonly model?: string;
  readonly language: string;
  readonly hotwordsFile?: string;
  readonly timeoutMs: number;

  state: VoiceInputState = "idle";
  private fileHotwords: string[] = [];
  private extraHotwords: string[] = [];
  private recorder: ChildProcess | null = null;
  private tempDir: string | null = null;
  private wavPath: string | null = null;
  private activeAbort: AbortController | null = null;
  private recorderExitPromise: Promise<void> | null = null;
  private recorderError: Error | null = null;

  constructor(options: AiriSttOptions = {}) {
    this.baseUrl = normalizeBaseUrl(
      options.baseUrl ??
        process.env.AIRI_STT_URL ??
        process.env.AIRI_TTS_URL ??
        DEFAULT_STT_BASE_URL,
    );
    const rawModel = (options.model ?? process.env.AIRI_STT_MODEL ?? "").trim();
    this.model = rawModel || undefined;
    this.language =
      (options.language ?? process.env.AIRI_STT_LANGUAGE ?? DEFAULT_STT_LANGUAGE).trim() ||
      DEFAULT_STT_LANGUAGE;
    const rawHotwordsFile =
      options.hotwordsFile !== undefined
        ? options.hotwordsFile.trim()
        : (process.env.AIRI_STT_HOTWORDS_FILE ?? "").trim();
    this.hotwordsFile = rawHotwordsFile ? resolve(rawHotwordsFile) : undefined;
    this.extraHotwords =
      options.hotwords !== undefined
        ? dedupeHotwords(options.hotwords)
        : parseHotwords(process.env.AIRI_STT_HOTWORDS ?? "");
    if (this.hotwordsFile) {
      this.fileHotwords = this.readHotwordsFileSync(this.hotwordsFile);
    }
    this.timeoutMs = Math.max(5000, options.timeoutMs ?? 60000);
  }

  get endpoint(): string {
    return `${this.baseUrl}/v1/audio/transcriptions`;
  }

  get hotwords(): string[] {
    return dedupeHotwords([...this.fileHotwords, ...this.extraHotwords]);
  }

  get prompt(): string {
    return this.hotwords.join(", ");
  }

  /**
   * Reloads persisted hotwords from `hotwordsFile` (missing file clears file-backed terms).
   */
  async reloadHotwords(): Promise<string[]> {
    if (!this.hotwordsFile) return this.hotwords;
    try {
      const contents = await readFile(this.hotwordsFile, "utf8");
      this.fileHotwords = parseHotwords(contents);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        this.fileHotwords = [];
      } else {
        throw err;
      }
    }
    return this.hotwords;
  }

  /**
   * Adds one or more hotword terms (comma/newline-separated) and persists to `hotwordsFile` when configured.
   */
  async addHotwords(raw: string): Promise<{ added: string[]; hotwords: string[] }> {
    const incoming = parseHotwords(raw);
    const existingKeys = new Set(this.hotwords.map((term) => term.toLowerCase()));
    const added: string[] = [];
    for (const term of incoming) {
      const key = term.toLowerCase();
      if (existingKeys.has(key)) continue;
      existingKeys.add(key);
      this.fileHotwords.push(term);
      added.push(term);
    }
    if (added.length > 0 && this.hotwordsFile) {
      await this.saveHotwordsFile();
    }
    return { added, hotwords: this.hotwords };
  }

  /**
   * Removes matching hotword terms (case-insensitive) and persists `hotwordsFile` when modified.
   */
  async removeHotwords(raw: string): Promise<{ removed: string[]; hotwords: string[] }> {
    const targets = new Set(parseHotwords(raw).map((term) => term.toLowerCase()));
    if (targets.size === 0) return { removed: [], hotwords: this.hotwords };

    const removedKeys = new Set<string>();
    const removed: string[] = [];

    const nextFile: string[] = [];
    for (const term of this.fileHotwords) {
      const key = term.toLowerCase();
      if (targets.has(key)) {
        if (!removedKeys.has(key)) {
          removedKeys.add(key);
          removed.push(term);
        }
      } else {
        nextFile.push(term);
      }
    }

    const fileChanged = nextFile.length !== this.fileHotwords.length;
    this.fileHotwords = nextFile;

    const nextExtra: string[] = [];
    for (const term of this.extraHotwords) {
      const key = term.toLowerCase();
      if (targets.has(key)) {
        if (!removedKeys.has(key)) {
          removedKeys.add(key);
          removed.push(term);
        }
      } else {
        nextExtra.push(term);
      }
    }
    this.extraHotwords = nextExtra;

    if (fileChanged && this.hotwordsFile) {
      await this.saveHotwordsFile();
    }
    return { removed, hotwords: this.hotwords };
  }

  /**
   * Clears all active hotwords and updates `hotwordsFile` when configured.
   */
  async clearHotwords(): Promise<void> {
    this.fileHotwords = [];
    this.extraHotwords = [];
    if (this.hotwordsFile) {
      await this.saveHotwordsFile();
    }
  }

  private readHotwordsFileSync(filePath: string): string[] {
    try {
      return parseHotwords(readFileSync(filePath, "utf8"));
    } catch {
      return [];
    }
  }

  private async saveHotwordsFile(): Promise<void> {
    if (!this.hotwordsFile) return;
    await mkdir(dirname(this.hotwordsFile), { recursive: true });
    await writeFile(this.hotwordsFile, formatHotwordsFile(this.fileHotwords), "utf8");
  }

  /**
   * Starts microphone recording into a temporary 16 kHz mono WAV file.
   */
  async startRecording(): Promise<void> {
    if (this.state !== "idle") return;

    this.recorderError = null;
    const tempDir = await mkdtemp(join(tmpdir(), "airi-stt-"));
    const wavPath = join(tempDir, "recording.wav");
    this.tempDir = tempDir;
    this.wavPath = wavPath;

    const candidates = recorderCandidates(wavPath);
    let started: ChildProcess | null = null;
    let lastError: Error | null = null;

    for (const [cmd, args] of candidates) {
      try {
        const child = await new Promise<ChildProcess>((resolve, reject) => {
          const proc = spawn(cmd, args, { stdio: "ignore" });
          let settled = false;

          const onSpawn = () => {
            if (settled) return;
            settled = true;
            proc.removeListener("error", onError);
            resolve(proc);
          };

          const onError = (err: Error) => {
            if (settled) return;
            settled = true;
            proc.removeListener("spawn", onSpawn);
            reject(err);
          };

          proc.once("spawn", onSpawn);
          proc.once("error", onError);
        });

        started = child;
        break;
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
      }
    }

    if (!started) {
      await this.cleanupTemp();
      throw new Error(
        `No microphone recorder found (tried ${candidates.map((c) => c[0]).join(", ")}). ${lastError?.message ?? ""}`.trim(),
      );
    }

    this.recorder = started;
    this.state = "recording";

    this.recorderExitPromise = new Promise<void>((resolve) => {
      started.once("error", (err) => {
        this.recorderError = err;
        resolve();
      });
      started.once("close", () => {
        resolve();
      });
    });
  }

  /**
   * Stops the active recording and sends the WAV to POST /v1/audio/transcriptions.
   * Returns the trimmed transcription text.
   */
  async stopAndTranscribe(): Promise<string> {
    if (this.state !== "recording") return "";

    this.state = "transcribing";
    const proc = this.recorder;
    const exitPromise = this.recorderExitPromise;
    const wavPath = this.wavPath;
    this.recorder = null;
    this.recorderExitPromise = null;

    try {
      if (proc && proc.exitCode === null) {
        try {
          // SIGINT lets pw-record / parecord / arecord / ffmpeg finalize the WAV header cleanly.
          proc.kill("SIGINT");
        } catch {
          // Process may have already exited.
        }

        const exitedCleanly = await Promise.race([
          (exitPromise ?? Promise.resolve()).then(() => true),
          new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1800)),
        ]);

        if (!exitedCleanly) {
          try {
            proc.kill("SIGTERM");
          } catch {
            // Ignore.
          }
          await Promise.race([
            exitPromise ?? Promise.resolve(),
            new Promise<void>((resolve) => setTimeout(resolve, 1000)),
          ]);
        }
      }

      if (this.recorderError) {
        throw this.recorderError;
      }

      if (!wavPath) {
        throw new Error("No recorded audio file available.");
      }

      const info = await stat(wavPath).catch(() => null);
      if (!info || info.size <= 44) {
        throw new Error("Recording is empty. Check your microphone input device.");
      }

      const audioBytes = await readFile(wavPath);
      return await this.transcribeWav(audioBytes);
    } finally {
      await this.cleanupTemp();
      this.state = "idle";
    }
  }

  /**
   * Sends WAV bytes to POST /v1/audio/transcriptions, attaching the current
   * hotwords as the `prompt` form field when configured.
   */
  async transcribeWav(audioBytes: Uint8Array): Promise<string> {
    if (this.hotwordsFile) {
      await this.reloadHotwords().catch(() => {});
    }

    const form = new FormData();
    form.append("file", new Blob([audioBytes as Uint8Array<ArrayBuffer>], { type: "audio/wav" }), "recording.wav");
    form.append("language", this.language);
    if (this.model) {
      form.append("model", this.model);
    }
    const prompt = this.prompt;
    if (prompt) {
      form.append("prompt", prompt);
    }

    const controller = new AbortController();
    this.activeAbort = controller;
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await fetch(this.endpoint, {
        method: "POST",
        body: form,
        signal: controller.signal,
      });

      if (!response.ok) {
        const errText = await response.text().catch(() => "");
        throw new Error(
          `Qwen3-ASR HTTP ${response.status}${errText ? `: ${errText.slice(0, 160)}` : ""}`,
        );
      }

      const contentType = response.headers.get("content-type") ?? "";
      if (contentType.includes("application/json")) {
        const data = (await response.json()) as { text?: string };
        return (data.text ?? "").trim();
      }
      return (await response.text()).trim();
    } finally {
      clearTimeout(timer);
      if (this.activeAbort === controller) {
        this.activeAbort = null;
      }
    }
  }

  /**
   * Cancels any active recording or in-flight transcription and removes temp files.
   */
  stop(): void {
    if (this.activeAbort) {
      this.activeAbort.abort();
      this.activeAbort = null;
    }
    if (this.recorder) {
      try {
        this.recorder.kill("SIGTERM");
      } catch {
        // Ignore already-exited process.
      }
      this.recorder = null;
    }
    this.recorderExitPromise = null;
    this.state = "idle";
    void this.cleanupTemp();
  }

  private async cleanupTemp(): Promise<void> {
    const dir = this.tempDir;
    this.tempDir = null;
    this.wavPath = null;
    if (dir) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
