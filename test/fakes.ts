import type { ProcOptions, RunResult, Runner } from "../src/proc.ts";

export type FakeAnswer = Partial<RunResult> | ((argv: string[], opts?: ProcOptions) => Partial<RunResult>);

export class FakeRunner {
  calls: { argv: string[]; opts?: ProcOptions }[] = [];
  private answers: [string[], FakeAnswer][];

  constructor(answers: [prefix: string[], answer: FakeAnswer][] = []) {
    this.answers = [...answers];
  }

  run: Runner = async (argv, opts) => {
    this.calls.push(opts === undefined ? { argv } : { argv, opts });
    const i = this.answers.findIndex(([prefix]) => prefix.every((p, n) => argv[n] === p));
    let partial: Partial<RunResult> = {};
    if (i >= 0) {
      const [, answer] = this.answers.splice(i, 1)[0]!;
      partial = typeof answer === "function" ? answer(argv, opts) : answer;
    }
    return { code: 0, stdout: "", stderr: "", ...partial };
  };
}
