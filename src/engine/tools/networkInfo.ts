import { defineTool } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import { networkInterfaces } from "node:os";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

async function runCmd(cmd: string, args: string[], signal?: AbortSignal): Promise<string> {
  const { stdout } = await execFileAsync(cmd, args, {
    timeout: 8000,
    maxBuffer: 1024 * 1024,
    signal,
  });
  return stdout.trim();
}

function getLocalIps(): Array<{ interface: string; address: string }> {
  const out: Array<{ interface: string; address: string }> = [];
  const ifaces = networkInterfaces();
  for (const [name, entries] of Object.entries(ifaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family === "IPv4" && !entry.internal) {
        out.push({ interface: name, address: entry.address });
      }
    }
  }
  return out;
}

export const networkInfoTool = defineTool({
  name: "network_info",
  label: "Network Info & Control",
  description:
    "Check Wi-Fi SSID, signal strength, local/public IP, and Bluetooth status, or toggle Wi-Fi and Bluetooth via nmcli and bluetoothctl.",
  parameters: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["status", "wifi_on", "wifi_off", "bt_on", "bt_off"],
        description: "Network action to perform (default: status).",
      },
      includePublicIp: {
        type: "boolean",
        description: "Also fetch public IP address via api.ipify.org (default: false).",
      },
    },
    additionalProperties: false,
  } as const,
  async execute(_toolCallId, params, signal) {
    const action = params.action ?? "status";

    try {
      if (action === "wifi_on" || action === "wifi_off") {
        const state = action === "wifi_on" ? "on" : "off";
        await runCmd("nmcli", ["radio", "wifi", state], signal);
        return {
          content: [{ type: "text", text: `Wi-Fi turned ${state}.` }],
          details: { ok: true, wifi: state },
        };
      }

      if (action === "bt_on" || action === "bt_off") {
        const state = action === "bt_on" ? "on" : "off";
        await runCmd("bluetoothctl", ["power", state], signal);
        return {
          content: [{ type: "text", text: `Bluetooth turned ${state}.` }],
          details: { ok: true, bluetooth: state },
        };
      }

      const localIps = getLocalIps();
      const [wifiRadio, wifiList, btShow] = await Promise.all([
        runCmd("nmcli", ["radio", "wifi"], signal).catch(() => "unknown"),
        runCmd("nmcli", ["-t", "-f", "ACTIVE,SSID,SIGNAL", "dev", "wifi"], signal).catch(() => ""),
        runCmd("bluetoothctl", ["show"], signal).catch(() => ""),
      ]);

      let activeSsid: string | null = null;
      let signalStrength: number | null = null;
      for (const line of wifiList.split(/\r?\n/)) {
        if (line.startsWith("yes:")) {
          const parts = line.split(":");
          activeSsid = parts[1] || null;
          signalStrength = parts[2] ? Number(parts[2]) : null;
          break;
        }
      }

      const btPowered = btShow ? /Powered:\s*yes/i.test(btShow) : null;

      let publicIp: string | null = null;
      if (params.includePublicIp) {
        try {
          const res = await fetch("https://api.ipify.org", {
            signal: AbortSignal.timeout(5000),
          });
          if (res.ok) publicIp = (await res.text()).trim();
        } catch {
          publicIp = null;
        }
      }

      const lines = [
        `Wi-Fi radio: ${wifiRadio}`,
        activeSsid
          ? `Connected Wi-Fi: ${activeSsid}${signalStrength !== null ? ` (${signalStrength}% signal)` : ""}`
          : "Connected Wi-Fi: none",
        `Local IP(s): ${localIps.length ? localIps.map((i) => `${i.address} (${i.interface})`).join(", ") : "none"}`,
        `Bluetooth: ${btPowered === null ? "unknown" : btPowered ? "on" : "off"}`,
      ];
      if (params.includePublicIp) {
        lines.push(`Public IP: ${publicIp ?? "unavailable"}`);
      }

      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: {
          wifiRadio,
          ssid: activeSsid,
          signalStrength,
          localIps,
          publicIp,
          bluetoothPowered: btPowered,
        },
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        content: [{ type: "text", text: `Network command failed: ${msg}` }],
        details: { ok: false, error: msg },
      };
    }
  },
});
