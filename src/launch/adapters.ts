import { ClaudeLauncher, OPENROUTER_ROUTE } from "./claude.ts";
import type { LaunchAdapter } from "./contract.ts";

/**
 * The one table of launch adapters by provider. `winch step` starts agents from it and
 * `winch check` confirms profiles against it, so the two cannot disagree on what can start.
 */
export function defaultLaunchers(): Record<string, LaunchAdapter> {
  return {
    claude: new ClaudeLauncher(),
    openrouter: new ClaudeLauncher({ route: OPENROUTER_ROUTE }),
  };
}
