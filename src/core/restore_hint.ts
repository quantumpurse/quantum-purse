const FORMAT = "quantum-purse-restore-hint";
const VERSION = 1;
const HEIGHT_GRANULARITY = 10_000;
const MAX_ACCOUNTS = 256;
const MAX_RESTORE_HINT_BYTES = 16 * 1024;

export interface RestoreHintContext {
  network: "mainnet" | "testnet";
  variant: number;
  lock: string;
}

function encodePayload(context: RestoreHintContext, starts: readonly number[]) {
  return new TextEncoder().encode(
    JSON.stringify([FORMAT, VERSION, context.network, context.variant, context.lock, starts])
  );
}

async function authenticationKey(phrase: Uint8Array, usage: "sign" | "verify") {
  // The vault's English mnemonic uses ASCII words. Normalize separators without
  // creating a second immutable string containing the recovery phrase.
  const canonical = new Uint8Array(phrase.length);
  let length = 0;
  let separator = false;
  try {
    for (const byte of phrase) {
      if (byte === 32 || (byte >= 9 && byte <= 13)) {
        separator = length > 0;
        continue;
      }
      if (separator) canonical[length++] = 32;
      canonical[length++] = byte;
      separator = false;
    }
    return await crypto.subtle.importKey(
      "raw", canonical.subarray(0, length), { name: "HMAC", hash: "SHA-256" }, false, [usage]
    );
  } finally {
    canonical.fill(0);
  }
}

function validStarts(starts: unknown): starts is number[] {
  return Array.isArray(starts) && starts.length > 0 && starts.length <= MAX_ACCOUNTS
    && starts.every((height) => Number.isSafeInteger(height) && height >= 0
      && height % HEIGHT_GRANULARITY === 0);
}

export function coarsenRestoreStart(start: string | null): number {
  if (!start || !/^\d+$/.test(start)) return 0;
  const height = Number(start);
  return Number.isSafeInteger(height) ? height - height % HEIGHT_GRANULARITY : 0;
}

export async function sealRestoreHint(
  phrase: Uint8Array, context: RestoreHintContext, starts: readonly number[]
): Promise<string> {
  if (!validStarts(starts)) throw new Error(`A restore hint supports 1 to ${MAX_ACCOUNTS} accounts.`);
  const key = await authenticationKey(phrase, "sign");
  const signature = await crypto.subtle.sign("HMAC", key, encodePayload(context, starts));
  const tag = Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return JSON.stringify({ format: FORMAT, version: VERSION, ...context, starts, tag });
}

export async function openRestoreHint(
  file: Blob, phrase: Uint8Array, context: RestoreHintContext
): Promise<number[]> {
  if (file.size > MAX_RESTORE_HINT_BYTES) throw new Error("The restore hint file is too large.");
  let hint;
  try {
    hint = JSON.parse(await file.text());
  } catch {
    throw new Error("The restore hint file could not be read.");
  }
  if (hint?.format !== FORMAT || hint.version !== VERSION || !validStarts(hint.starts)
    || typeof hint.tag !== "string" || !/^[a-f0-9]{64}$/.test(hint.tag)) {
    throw new Error("This restore hint is invalid or uses an unsupported format.");
  }
  if (hint.network !== context.network || hint.lock !== context.lock || hint.variant !== context.variant) {
    throw new Error("The restore hint is for a different network, lock script, or SPHINCS+ variant.");
  }
  const tag = Uint8Array.from(hint.tag.match(/../g) as string[], (byte) => parseInt(byte, 16));
  const key = await authenticationKey(phrase, "verify");
  if (!await crypto.subtle.verify("HMAC", key, tag, encodePayload(context, hint.starts))) {
    throw new Error("The restore hint does not match this recovery phrase or was edited.");
  }
  return hint.starts;
}
