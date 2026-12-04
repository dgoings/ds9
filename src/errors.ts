export class Ds9Error extends Error {
  readonly step: string;
  readonly command?: string;
  readonly leftBehind: string[];

  constructor(step: string, message: string, opts: { command?: string; leftBehind?: string[]; cause?: unknown } = {}) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = "Ds9Error";
    this.step = step;
    if (opts.command !== undefined) this.command = opts.command;
    this.leftBehind = opts.leftBehind ?? [];
  }
}

// An agent run with no Claude token, and no sbx sign-in to use in its place. `detail` says why none was found, as a
// clause that follows "no Claude token": ", and sbx has no stored Claude sign-in on this laptop". The CLI adds how to
// get a token.
export class NoClaudeToken extends Ds9Error {
  readonly detail: string;
  constructor(detail = "") {
    super("agent", `no Claude token${detail}`);
    this.name = "NoClaudeToken";
    this.detail = detail;
  }
}

// A section of docs/usage.md on GitHub. Messages link it there, since a brew install has no docs/.
export const usageDoc = (anchor: string): string => `https://github.com/dgoings/ds9/blob/main/docs/usage.md#${anchor}`;

// The cloud refused a create because the template it names isn't there (docs/spikes.md, "A create from a missing template").
export class TemplateGone extends Error {
  constructor(message: string, opts?: { cause?: unknown }) {
    super(message, opts);
    this.name = "TemplateGone";
  }
}

// A cloud call named a sandbox id that no longer names a sandbox: the SDK's get by id answered 404.
export class SandboxGone extends Error {
  constructor(id: string, opts?: { cause?: unknown }) {
    super(`cloud sandbox ${id} not found`, opts);
    this.name = "SandboxGone";
  }
}

// True when the error, or one it was caused by, is SandboxGone.
export function isSandboxGone(e: unknown): boolean {
  for (let x = e, n = 0; x instanceof Error && n < 10; x = x.cause, n++) if (x instanceof SandboxGone) return true;
  return false;
}

// True when the error, or one it was caused by, is TemplateGone.
export function isTemplateGone(e: unknown): boolean {
  for (let x = e, n = 0; x instanceof Error && n < 10; x = x.cause, n++) if (x instanceof TemplateGone) return true;
  return false;
}
