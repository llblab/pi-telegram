/**
 * Telegram turn-scoped active tool policy
 * Zones: telegram, pi agent
 * Owns which Pi tools remain active during a group or Guest Mode turn, and the
 * restoration guarantee that follows it. Access lists stay in `config`; this
 * module only turns them into a concrete active set.
 */
import { type TelegramProfileAccessConfig } from "./config.ts";
import type { ExtensionAPI } from "./pi.ts";
/**
 * Default allowlist for `trust:allowed` non-owner turns.
 * Deliberately excludes local filesystem and shell access: the narrowed set is
 * model guidance, not a sandbox, so a guest must not be able to read the profile
 * config (bot token, access lists) or the owner's project files. Operators who
 * want that grant it explicitly through `access.allowedUserTools`.
 */
export declare const TELEGRAM_DEFAULT_ALLOWED_USER_TOOLS: readonly string[];
/**
 * Computes the narrowed active tool list for a `trust:allowed` turn.
 * Keeps only currently-active tools from the effective allowlist, and adds
 * `telegram_group_history` for group turns when that tool is registered.
 */
export declare function resolveTelegramAllowedUserActiveTools(input: {
    currentActiveTools: readonly string[];
    allToolNames?: readonly string[];
    access?: TelegramProfileAccessConfig;
    surface: "group" | "guest";
}): string[];
export interface TelegramActiveToolFence {
    narrowForTurn: (turn?: {
        trustRole?: "owner" | "allowed";
        surface?: "private" | "guest" | "group";
    }) => void;
    restore: () => void;
    isNarrowed: () => boolean;
}
/**
 * Narrows `pi.setActiveTools` during `trust:allowed` turns and adds
 * `telegram_group_history` for group turns, capturing the owner's set once and
 * restoring it on turn completion, abort, dispatch failure, session start or shutdown.
 */
export declare function createTelegramActiveToolFence(deps: {
    pi?: Pick<ExtensionAPI, "getActiveTools" | "getAllTools" | "setActiveTools">;
    getActiveTools?: () => string[];
    getAllTools?: () => Array<{
        name: string;
    }>;
    setActiveTools?: (toolNames: string[]) => void;
    getProfileAccess?: () => TelegramProfileAccessConfig | undefined;
}): TelegramActiveToolFence;
