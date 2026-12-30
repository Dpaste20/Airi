import { audioControlTool } from "./audioControl.ts";
import { brightnessTool } from "./brightness.ts";
import { clipboardTool } from "./clipboard.ts";
import { cronTool } from "./cron.ts";
import { dateTimeTool } from "./dateTime.ts";
import { diagnoseSystemTool } from "./diagnoseSystem.ts";
import { getBatteryTool } from "./getBattery.ts";
import { getProcessesTool } from "./getProcesses.ts";
import { getStorageTool } from "./getStorage.ts";
import { killProcessTool } from "./killProcess.ts";
import { launchAppTool } from "./launchApp.ts";
import { mediaControlTool } from "./mediaControl.ts";
import { networkInfoTool } from "./networkInfo.ts";
import { notifyAndTimerTool } from "./notifyAndTimer.ts";
import { restartTool } from "./restart.ts";
import { shutDownTool } from "./shutDown.ts";
import { sleepTool } from "./sleep.ts";
import { systemUpdatesTool } from "./systemUpdates.ts";

export const builtinAiriTools = [
  dateTimeTool,
  diagnoseSystemTool,
  getBatteryTool,
  getProcessesTool,
  getStorageTool,
  shutDownTool,
  restartTool,
  sleepTool,
  audioControlTool,
  mediaControlTool,
  brightnessTool,
  notifyAndTimerTool,
  cronTool,
  launchAppTool,
  clipboardTool,
  killProcessTool,
  networkInfoTool,
  systemUpdatesTool,
];
