// Time is an interface (architecture section 19), so "six hours later" is one line in a test.
// Times in the registry are Unix seconds (UTC), section 5.

export interface Clock {
  /** Unix seconds, UTC. */
  nowSeconds(): number;
  /** Unix milliseconds, UTC (for durations and log lines). */
  nowMs(): number;
}
