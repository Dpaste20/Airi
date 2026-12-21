import { defineTool } from "@earendil-works/pi-coding-agent";
import { spawn } from "node:child_process";

interface ActiveTimer {
  id: string;
  label: string;
  firesAt: number;
  durationSeconds: number;
  handle: ReturnType<typeof setTimeout>;
}

const activeTimers = new Map<string, ActiveTimer>();
let nextTimerSeq = 1;

function sendDesktopNotification(title: string, body: string): void {
  try {
    const proc = spawn("notify-send", ["--", title, body], {
      detached: true,
      stdio: "ignore",
    });
    proc.once("error", () => {});
    proc.unref();
  } catch {
    // Ignore missing notify-send.
  }
}

function speakAlert(text: string): void {
  try {
    const proc = spawn("spd-say", ["-w", "--", text], {
      detached: true,
      stdio: "ignore",
    });
    proc.once("error", () => {});
    proc.unref();
  } catch {
    // Ignore missing spd-say.
  }
}

export const notifyAndTimerTool = defineTool({
  name: "notify_and_timer",
  label: "Notifications & Timers",
  description:
    "Send a desktop notification (notify-send) or manage local timers/reminders that alert with a desktop notification and optional spd-say voice alert when finished.",
  parameters: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["notify", "set_timer", "list_timers", "cancel_timer"],
        description: "Action to perform.",
      },
      title: {
        type: "string",
        description: "Notification title (for notify) or timer label (for set_timer).",
      },
      message: {
        type: "string",
        description: "Notification body message (for notify) or spoken reminder text (for set_timer).",
      },
      seconds: {
        type: "number",
        description: "Duration in seconds for set_timer (must be > 0).",
      },
      speak: {
        type: "boolean",
        description: "Also announce via spd-say when the timer finishes (default: true).",
      },
      timerId: {
        type: "string",
        description: "Timer ID to cancel (for cancel_timer).",
      },
    },
    required: ["action"],
    additionalProperties: false,
  } as const,
  async execute(_toolCallId, params) {
    if (params.action === "notify") {
      const title = params.title?.trim() || "Airi";
      const message = params.message?.trim() || "";
      if (!message) {
        return {
          content: [{ type: "text", text: "notify failed: message is required." }],
          details: { ok: false, error: "missing_message" },
        };
      }
      sendDesktopNotification(title, message);
      if (params.speak) speakAlert(`${title}. ${message}`);
      return {
        content: [{ type: "text", text: `Notification sent: "${title}" — ${message}` }],
        details: { ok: true, title, message },
      };
    }

    if (params.action === "set_timer") {
      const seconds = Math.round(params.seconds ?? 0);
      if (!Number.isFinite(seconds) || seconds <= 0) {
        return {
          content: [{ type: "text", text: "set_timer failed: seconds must be a positive number." }],
          details: { ok: false, error: "invalid_seconds" },
        };
      }
      const id = `t${nextTimerSeq++}`;
      const label = params.title?.trim() || params.message?.trim() || `${seconds}s timer`;
      const spoken = params.message?.trim() || `Timer finished: ${label}`;
      const shouldSpeak = params.speak ?? true;
      const firesAt = Date.now() + seconds * 1000;

      const handle = setTimeout(() => {
        activeTimers.delete(id);
        sendDesktopNotification("Airi Timer", spoken);
        if (shouldSpeak) speakAlert(spoken);
      }, seconds * 1000);
      handle.unref?.();

      activeTimers.set(id, { id, label, firesAt, durationSeconds: seconds, handle });
      return {
        content: [
          {
            type: "text",
            text: `Timer ${id} set for ${seconds}s ("${label}"), fires at ${new Date(firesAt).toLocaleTimeString()}.`,
          },
        ],
        details: { ok: true, id, label, seconds, firesAt, speak: shouldSpeak },
      };
    }

    if (params.action === "list_timers") {
      const now = Date.now();
      const timers = [...activeTimers.values()].map((t) => ({
        id: t.id,
        label: t.label,
        remainingSeconds: Math.max(0, Math.round((t.firesAt - now) / 1000)),
        firesAt: new Date(t.firesAt).toISOString(),
      }));
      const text = timers.length
        ? timers.map((t) => `${t.id}: "${t.label}" (${t.remainingSeconds}s left)`).join("\n")
        : "No active timers.";
      return {
        content: [{ type: "text", text }],
        details: { timers },
      };
    }

    const timerId = params.timerId?.trim();
    if (!timerId) {
      return {
        content: [{ type: "text", text: "cancel_timer failed: timerId is required." }],
        details: { ok: false, error: "missing_timer_id" },
      };
    }
    const existing = activeTimers.get(timerId);
    if (!existing) {
      return {
        content: [{ type: "text", text: `No active timer found with id "${timerId}".` }],
        details: { ok: false, timerId, reason: "not_found" },
      };
    }
    clearTimeout(existing.handle);
    activeTimers.delete(timerId);
    return {
      content: [{ type: "text", text: `Cancelled timer ${timerId} ("${existing.label}").` }],
      details: { ok: true, timerId, label: existing.label },
    };
  },
});
