import type { Clock } from '../../src/seams/clock';

/** A clock that moves only when a test says so. Starts at 2026-01-01T00:00:00Z unless told otherwise. */
export class FakeClock implements Clock {
  constructor(private ms: number = Date.UTC(2026, 0, 1)) {}
  nowMs(): number {
    return this.ms;
  }
  nowSeconds(): number {
    return Math.floor(this.ms / 1000);
  }
  advanceSeconds(s: number): void {
    this.ms += s * 1000;
  }
  setSeconds(s: number): void {
    this.ms = s * 1000;
  }
}
