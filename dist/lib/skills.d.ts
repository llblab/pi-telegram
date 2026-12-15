/**
 * Bundled Telegram skill discovery
 * Zones: pi agent, telegram guidance
 * Owns raw checkout discovery
 */
import type { ExtensionAPI } from "./pi.ts";
export declare function getTelegramExtensionPackageRoot(modulePath: string): string;
export interface TelegramRawExtensionCheckoutOptions {
    agentDir?: string;
    cwd?: string;
}
export declare const TELEGRAM_SKILLS_PATH: string;
export declare function registerTelegramSkillDiscovery(pi: Pick<ExtensionAPI, "on" | "getCommands" | "getSettings">, modulePath?: string, options?: TelegramRawExtensionCheckoutOptions): void;
