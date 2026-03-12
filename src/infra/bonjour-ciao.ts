import { logDebug } from "../logger.js";
import { formatBonjourError } from "./bonjour-errors.js";

export function ignoreCiaoUnhandledRejection(reason: unknown): boolean {
  const message = formatBonjourError(reason).toUpperCase();
  if (message.includes("CIAO ANNOUNCEMENT CANCELLED")) {
    logDebug(`bonjour: ignoring unhandled ciao rejection: ${formatBonjourError(reason)}`);
    return true;
  }
  if (message.includes("UV_INTERFACE_ADDRESSES")) {
    logDebug(
      `bonjour: ignoring ciao network interfaces system error: ${formatBonjourError(reason)}`,
    );
    return true;
  }
  return false;
}
