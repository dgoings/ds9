// The names of the Claude sign-ins in the Docker cloud account (see src/signin.ts), apart so the core can use them.
// DS9's own, stored by ds9 claude store.
export const CLAUDE_SECRET = "ds9-claude";
// sbx's own, stored by `sbx --cloud secret set anthropic --oauth`, by its name in the Docker API.
export const SBX_CLAUDE_SECRET = "docker-sbx:anthropic";
