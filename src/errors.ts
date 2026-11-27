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
