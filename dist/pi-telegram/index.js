import extension from "../index.js";
import { parseFrontmatter, SettingsManager } from "../lib/pi-host.js";
import * as Pi from "../lib/pi.js";
import { TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION } from "../lib/journal.js";
export default function (pi) {
  return extension(pi, (cwd) => Pi.createSettingsManager(cwd, SettingsManager), parseFrontmatter, TELEGRAM_UPDATE_JOURNAL_UNIFIED_INPUT_VERSION);
}
