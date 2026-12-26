// MVPUI06-LAB (RED): limited invoke guard for a future, physically separate
// native lab entrypoint. Not imported by App.tsx or main.tsx.
//
// Intended rule (to be implemented in GREEN):
//   - Only `probe_url` with `{ req: { url } }` or `create_download` with
//     `{ input: { url } }` may pass.
//   - The URL must exactly match the supplied ASCII fixture URL.
//   - Accepted envelopes are forwarded to the backend by identity.
//   - Everything else is rejected without invoking the backend.
//
// GREEN: test-only defense in depth. The Rust backend remains the authority.
// Validation reads own property descriptors once (snapshot), never invokes
// accessors, never normalizes, and forwards the original envelope by identity.

export type LabInvoke = (command: string, args: unknown) => Promise<unknown>;

const REJECTED = "lab invoke rejected";

const ENVELOPE_KEY: Readonly<Record<string, string>> = Object.freeze(
  Object.assign(Object.create(null) as Record<string, string>, {
    probe_url: "req",
    create_download: "input",
  }),
);

function isPlainObjectLike(value: unknown): value is object {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Returns the own data-property value for `key`, or throws. Never runs getters. */
function ownDataValue(target: object, key: string): unknown {
  const desc = Reflect.getOwnPropertyDescriptor(target, key);
  if (desc === undefined || !("value" in desc)) {
    throw new Error(REJECTED);
  }
  return desc.value;
}

export function createLabLimitedInvoke(expectedUrl: string, invoke: LabInvoke): LabInvoke {
  return async (command: string, args: unknown): Promise<unknown> => {
    try {
      if (typeof expectedUrl !== "string" || expectedUrl.length === 0) throw new Error(REJECTED);
      if (typeof command !== "string") throw new Error(REJECTED);
      if (!Object.prototype.hasOwnProperty.call(ENVELOPE_KEY, command)) throw new Error(REJECTED);
      const envelopeKey = ENVELOPE_KEY[command];

      // Outer envelope: plain object with exactly one own key, the expected one.
      if (!isPlainObjectLike(args)) throw new Error(REJECTED);
      const outerKeys = Reflect.ownKeys(args);
      if (outerKeys.length !== 1 || outerKeys[0] !== envelopeKey) throw new Error(REJECTED);
      const inner = ownDataValue(args, envelopeKey);

      // Inner payload: object with own data `url` exactly equal to expectedUrl.
      if (!isPlainObjectLike(inner)) throw new Error(REJECTED);
      const url = ownDataValue(inner, "url");
      if (typeof url !== "string" || url !== expectedUrl) throw new Error(REJECTED);
    } catch {
      throw new Error(REJECTED);
    }
    // Synchronous forward right after validation; original identity preserved.
    return invoke(command, args);
  };
}
