// TLA-ts model of worker/src/skald_worker/circuit_breaker.py (CircuitBreaker)
// and the release collector's circuit backoff loop (release_collector.py).
//
// Bounds: failure_threshold=2, success_threshold=2, recovery_timeout=0 (OPEN reads as
// HALF_OPEN immediately), one call admitted while CLOSED and one HALF_OPEN probe.
// Not modeled: tenacity retries inside a call, the 0..N wall-clock cooldown delay
// (recovery_timeout is fixed to 0), and the registry helpers.

export type BreakerState = "closed" | "open" | "half_open";

let breaker: BreakerState = "closed";
let failures: 0 | 1 | 2 = 0;
let successes: 0 | 1 = 0;
let lockOwner: "none" | "probe" = "none";
let oldCall: 0 | 1 = 0;
let probeCall: 0 | 1 | 2 = 0;
let pending: boolean = false;

const FAILURE_THRESHOLD = 2;

// `state` property (circuit_breaker.py:103-112): an OPEN circuit whose cooldown has
// elapsed (recovery_timeout=0) transitions to HALF_OPEN on read. After a probe
// failure, the first read still reports OPEN (recovery_pending).
const observeState = (): BreakerState => {
  if (breaker === "open") {
    if (pending) {
      pending = false;
      return "open";
    }
    breaker = "half_open";
    successes = 0;
    pending = false;
  }
  return breaker;
};

// record_success / record_failure with the probe-ownership filter (__aexit__).
// Only the HALF_OPEN probe decides recovery; a call admitted before the transition
// must not count toward success_count or reopen the circuit.
const record = (ok: boolean, isProbe: boolean) => {
  if (!isProbe && breaker === "half_open") return;
  if (ok) {
    if (breaker === "half_open") {
      if (successes === 1) {
        breaker = "closed";
        failures = 0;
        successes = 0;
        pending = false;
      } else {
        successes = (successes + 1) as 0 | 1;
      }
    } else if (breaker === "closed") {
      failures = 0;
    }
    return;
  }
  failures = (failures === 2 ? 2 : failures + 1) as 0 | 1 | 2;
  if (breaker === "half_open") {
    breaker = "open";
    pending = true;
  } else if (breaker === "closed" && failures >= FAILURE_THRESHOLD) {
    breaker = "open";
    pending = false;
  }
};

// __aenter__ admitted while CLOSED.
export const enterClosedCall = () => {
  if (oldCall === 1) return;
  if (observeState() !== "closed") return;
  oldCall = 1;
};

// __aenter__ as the HALF_OPEN probe: only one holder may acquire the lock.
export const enterProbe = () => {
  if (probeCall === 2 || lockOwner !== "none") return;
  if (observeState() !== "half_open") return;
  lockOwner = "probe";
  probeCall = (probeCall + 1) as 0 | 1 | 2;
};

// A direct failure recorded while CLOSED (e.g. an excluded retry path outside the lock).
export const failWhileClosed = () => {
  if (observeState() !== "closed") return;
  record(false, true);
};

// __aexit__ of the call admitted while CLOSED: it never owns the probe lock.
export const exitClosedCall = (ok: boolean) => {
  if (oldCall !== 1) return;
  oldCall = 0;
  record(ok, false);
};

// __aexit__ of the probe: records its outcome, then releases the lock it owns.
export const exitProbe = (ok: boolean) => {
  if (probeCall === 0 || lockOwner !== "probe") return;
  record(ok, true);
  probeCall = 0;
  lockOwner = "none";
};

// At most one HALF_OPEN probe is ever in flight (the old call cannot release its lock).
export const atMostOneProbe = () => probeCall <= 1;

// The lock is held only while its probe is in flight.
export const lockHeldOnlyByLiveProbe = () => lockOwner === "none" || probeCall === 1;

// A probe exists only while the circuit is HALF_OPEN.
export const probeImpliesHalfOpen = () => probeCall === 0 || breaker === "half_open";
