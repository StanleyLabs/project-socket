// Measures the brain's clock from ping and pong. Uses the body's monotonic
// clock only, never its wall clock. Time is passed in; this file reads no clock
// of its own except through the injected monotonic source.

export const MEASUREMENT_MAX_AGE_MS = 15_000;
export const MAX_PING_ROUND_TRIP_MS = 1_000;

export type BodyClock = {
  pingSent(id: number): void;
  acceptPong(id: number, brainTime: number): 'accepted' | 'ignored';
  hasFreshMeasurement(): boolean;
  estimatedNow(): number | null;
  latestNow(): number | null;
  isExpired(expiresAt: number): boolean;
};

type WaitingPing = { id: number; sentAt: number };

type Measurement = {
  brainTime: number;
  roundTrip: number;
  receivedAt: number;
};

export function createBodyClock(options: { monoMs: () => number }): BodyClock {
  let waiting: WaitingPing | null = null;
  let measurement: Measurement | null = null;

  const elapsedSince = (at: number) => options.monoMs() - at;

  return {
    pingSent(id) {
      waiting = { id, sentAt: options.monoMs() };
    },
    acceptPong(id, brainTime) {
      if (!waiting || waiting.id !== id) return 'ignored';
      const receivedAt = options.monoMs();
      const roundTrip = receivedAt - waiting.sentAt;
      waiting = null;
      if (roundTrip > MAX_PING_ROUND_TRIP_MS || roundTrip < 0) return 'ignored';
      measurement = { brainTime, roundTrip, receivedAt };
      return 'accepted';
    },
    hasFreshMeasurement() {
      if (!measurement) return false;
      return elapsedSince(measurement.receivedAt) <= MEASUREMENT_MAX_AGE_MS;
    },
    estimatedNow() {
      if (!measurement) return null;
      return Math.floor(measurement.brainTime + measurement.roundTrip / 2 + elapsedSince(measurement.receivedAt));
    },
    latestNow() {
      if (!measurement) return null;
      return Math.floor(measurement.brainTime + measurement.roundTrip + elapsedSince(measurement.receivedAt));
    },
    isExpired(expiresAt) {
      if (!measurement) return true;
      const latest = Math.floor(measurement.brainTime + measurement.roundTrip + elapsedSince(measurement.receivedAt));
      return latest >= expiresAt;
    },
  };
}
