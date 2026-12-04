// The names of the Claude sign-ins in the Docker cloud account (see src/signin.ts), apart so the core can use them.
// sbx's own, stored by `sbx --cloud secret set anthropic --oauth` (ds9 claude login --cloud), by its name in the Docker
// API. The only one DS9 attaches.
export const SBX_CLAUDE_SECRET = "docker-sbx:anthropic";
// The one an older DS9 stored in the cloud account. DS9 no longer stores, attaches or reads it: like any Claude
// sign-in that isn't sbx's, an agent run is refused in a sandbox that has it attached. ds9 claude status and ds9 setup
// name it, with the command to remove it; DS9 never removes it.
export const OLD_CLAUDE_SECRET = "ds9-claude";
// The commands that make sbx's sign-ins (src/cli/login.ts).
export const LOGIN = "ds9 claude login";
export const LOGIN_CLOUD = "ds9 claude login --cloud";
