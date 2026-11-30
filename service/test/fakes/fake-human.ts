import type { Human, HumanFailure, HumanPurpose, HumanResult, HumanWho } from '../../src/seams/human';

export type HumanMode = 'pass' | HumanFailure;

/** The one human-check function with a fixed answer: pass, or one of the failure reasons. Records every call. */
export class FakeHuman implements Human {
  readonly calls: { purpose: HumanPurpose; who: HumanWho }[] = [];
  constructor(public mode: HumanMode = 'pass') {}
  async requireHuman(_request: Request, purpose: HumanPurpose, who: HumanWho): Promise<HumanResult> {
    this.calls.push({ purpose, who });
    return this.mode === 'pass' ? { ok: true } : { ok: false, reason: this.mode };
  }
}
