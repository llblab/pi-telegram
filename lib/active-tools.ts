/**
 * Telegram turn-scoped active tool policy
 * Zones: telegram, pi agent
 * Owns which Pi tools remain active during a group or Guest Mode turn, and the
 * restoration guarantee that follows it. Access lists stay in `config`; this
 * module only turns them into a concrete active set.
 */

import {
  TELEGRAM_GROUP_HISTORY_TOOL_NAME,
  type TelegramProfileAccessConfig,
} from "./config.ts";
import type { ExtensionAPI } from "./pi.ts";

/**
 * Default allowlist for `trust:allowed` non-owner turns.
 * Deliberately excludes local filesystem and shell access: the narrowed set is
 * model guidance, not a sandbox, so a guest must not be able to read the profile
 * config (bot token, access lists) or the owner's project files. Operators who
 * want that grant it explicitly through `access.allowedUserTools`.
 */
export const TELEGRAM_DEFAULT_ALLOWED_USER_TOOLS: readonly string[] = [
  "google_search",
  "read_url_content",
];

/**
 * Computes the narrowed active tool list for a `trust:allowed` turn.
 * Keeps only currently-active tools from the effective allowlist, and adds
 * `telegram_group_history` for group turns when that tool is registered.
 */
export function resolveTelegramAllowedUserActiveTools(input: {
  currentActiveTools: readonly string[];
  allToolNames?: readonly string[];
  access?: TelegramProfileAccessConfig;
  surface: "group" | "guest";
}): string[] {
  const configured = input.access?.allowedUserTools;
  const explicit = configured !== undefined && configured.length > 0;
  const baseAllowed = new Set<string>(
    explicit ? configured : TELEGRAM_DEFAULT_ALLOWED_USER_TOOLS,
  );
  const available = new Set<string>(
    input.allToolNames && input.allToolNames.length > 0
      ? input.allToolNames
      : input.currentActiveTools,
  );
  const selected = new Set<string>();
  for (const name of input.currentActiveTools) {
    if (baseAllowed.has(name)) selected.add(name);
  }
  if (explicit) {
    for (const name of configured) {
      if (available.has(name)) selected.add(name);
    }
  }
  if (
    input.surface === "group" &&
    available.has(TELEGRAM_GROUP_HISTORY_TOOL_NAME)
  ) {
    selected.add(TELEGRAM_GROUP_HISTORY_TOOL_NAME);
  } else {
    selected.delete(TELEGRAM_GROUP_HISTORY_TOOL_NAME);
  }
  return [...selected];
}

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
export function createTelegramActiveToolFence(deps: {
  pi?: Pick<ExtensionAPI, "getActiveTools" | "getAllTools" | "setActiveTools">;
  getActiveTools?: () => string[];
  getAllTools?: () => Array<{ name: string }>;
  setActiveTools?: (toolNames: string[]) => void;
  getProfileAccess?: () => TelegramProfileAccessConfig | undefined;
}): TelegramActiveToolFence {
  const getActiveTools =
    deps.getActiveTools ?? (() => deps.pi?.getActiveTools() ?? []);
  const getAllTools = deps.getAllTools ?? (() => deps.pi?.getAllTools() ?? []);
  const setActiveTools =
    deps.setActiveTools ??
    ((names: string[]) => {
      deps.pi?.setActiveTools(names);
    });
  let savedOwnerTools: string[] | undefined;
  const restore = (): void => {
    if (savedOwnerTools === undefined) return;
    const toRestore = savedOwnerTools;
    setActiveTools(toRestore);
    savedOwnerTools = undefined;
  };
  return {
    narrowForTurn(turn) {
      const isGroupTurn = turn?.surface === "group";
      const isAllowedNonOwner = turn?.trustRole === "allowed";
      if (!isAllowedNonOwner && !isGroupTurn) {
        restore();
        return;
      }
      if (savedOwnerTools === undefined) {
        savedOwnerTools = [...getActiveTools()];
      }
      const allToolNames = getAllTools().map((tool) => tool.name);
      if (isAllowedNonOwner) {
        setActiveTools(
          resolveTelegramAllowedUserActiveTools({
            currentActiveTools: savedOwnerTools,
            allToolNames,
            access: deps.getProfileAccess?.(),
            surface: isGroupTurn ? "group" : "guest",
          }),
        );
        return;
      }
      // Owner group turn: keep full owner tools and add history only when registered.
      const ownerGroupTools = new Set<string>(savedOwnerTools);
      if (allToolNames.includes(TELEGRAM_GROUP_HISTORY_TOOL_NAME)) {
        ownerGroupTools.add(TELEGRAM_GROUP_HISTORY_TOOL_NAME);
      }
      setActiveTools([...ownerGroupTools]);
    },
    restore,
    isNarrowed: () => savedOwnerTools !== undefined,
  };
}
