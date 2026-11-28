export type KalshiEnv = {
  KALSHI_API_KEY_ID?: string;
  KALSHI_PRIVATE_KEY?: string;
};

const KALSHI_ORIGIN = "https://external-api.kalshi.com";
const KALSHI_MARKETS_PATH = "/trade-api/v2/markets";
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_ATTEMPTS = 3;
const RETRY_BASE_DELAY_MS = 250;
const MAX_RETRY_AFTER_MS = 5_000;

let cachedPrivateKeyPem: string | undefined;
let cachedPrivateKey: CryptoKey | undefined;

function allowedKalshiUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Invalid Kalshi request URL");
  }

  if (url.origin !== KALSHI_ORIGIN || url.pathname !== KALSHI_MARKETS_PATH || url.username || url.password) {
    throw new Error("Invalid Kalshi request URL");
  }
  return url;
}

function derLength(length: number): number[] {
  if (length < 0x80) return [length];
  const bytes: number[] = [];
  for (let rest = length; rest > 0; rest = Math.floor(rest / 256)) bytes.unshift(rest % 256);
  return [0x80 | bytes.length, ...bytes];
}

// Kalshi issues PKCS#1 keys ("BEGIN RSA PRIVATE KEY"); WebCrypto imports only PKCS#8. Wrap the
// PKCS#1 bytes in a PKCS#8 PrivateKeyInfo: version 0, the rsaEncryption algorithm, the key.
function pkcs8FromPkcs1(pkcs1: Uint8Array): Uint8Array {
  const version = [0x02, 0x01, 0x00];
  const algorithm = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
  const octets = [0x04, ...derLength(pkcs1.length)];
  const bodyLength = version.length + algorithm.length + octets.length + pkcs1.length;
  return Uint8Array.from([0x30, ...derLength(bodyLength), ...version, ...algorithm, ...octets, ...pkcs1]);
}

// Accepts an Ed25519 or RSA key: PKCS#8 ("BEGIN PRIVATE KEY"), PKCS#1 ("BEGIN RSA PRIVATE KEY"),
// or the bare base64 body, with real or literal "\n" line breaks. Errors name the step
// that failed and never include key material.
function keyBytes(pem: string): Uint8Array {
  const encoded = pem
    .replace(/\\n/g, "\n")
    .replace(/-----(BEGIN|END) [A-Z ]+-----/g, "")
    .replace(/\s/g, "");
  if (!encoded) throw new Error("Kalshi private key is invalid: empty");
  try {
    const binary = atob(encoded);
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
  } catch {
    throw new Error("Kalshi private key is invalid: not base64");
  }
}

async function importPkcs8(bytes: Uint8Array, algorithm: "Ed25519" | "RSA-PSS"): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "pkcs8",
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
    algorithm === "Ed25519" ? { name: "Ed25519" } : { name: "RSA-PSS", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

async function privateKeyFor(pem: string): Promise<CryptoKey> {
  if (cachedPrivateKeyPem === pem && cachedPrivateKey) return cachedPrivateKey;

  const bytes = keyBytes(pem);
  // Kalshi's default is Ed25519 (a 48-byte PKCS#8 key); older keys are RSA, PKCS#8 or PKCS#1.
  const attempts = [
    () => importPkcs8(bytes, "Ed25519"),
    () => importPkcs8(bytes, "RSA-PSS"),
    () => importPkcs8(pkcs8FromPkcs1(bytes), "RSA-PSS"),
  ];
  let key: CryptoKey | undefined;
  for (const attempt of attempts) {
    try {
      key = await attempt();
      break;
    } catch {
      // Try the next key format.
    }
  }
  if (!key) throw new Error(`Kalshi private key is invalid: not an Ed25519 or RSA key (${bytes.length} bytes)`);
  cachedPrivateKeyPem = pem;
  cachedPrivateKey = key;
  return key;
}

function base64(bytes: ArrayBuffer): string {
  const values = new Uint8Array(bytes);
  let binary = "";
  for (let index = 0; index < values.length; index += 0x8000) {
    binary += String.fromCharCode(...values.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

async function signedHeaders(url: URL, env: Required<KalshiEnv>): Promise<Headers> {
  const timestamp = String(Date.now());
  const payload = new TextEncoder().encode(`${timestamp}GET${url.pathname}`);
  const key = await privateKeyFor(env.KALSHI_PRIVATE_KEY);
  const algorithm = key.algorithm.name === "Ed25519" ? { name: "Ed25519" } : { name: "RSA-PSS", saltLength: 32 };
  const signature = await crypto.subtle.sign(algorithm, key, payload);
  return new Headers({
    accept: "application/json",
    "KALSHI-ACCESS-KEY": env.KALSHI_API_KEY_ID,
    "KALSHI-ACCESS-TIMESTAMP": timestamp,
    "KALSHI-ACCESS-SIGNATURE": base64(signature),
  });
}

function retryAfterMs(response: Response, attempt: number): number {
  const retryAfter = response.headers.get("retry-after");
  if (retryAfter) {
    const seconds = Number(retryAfter);
    const parsed = Number.isFinite(seconds)
      ? seconds * 1_000
      : Date.parse(retryAfter) - Date.now();
    if (Number.isFinite(parsed)) return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, parsed));
  }
  return RETRY_BASE_DELAY_MS * 2 ** attempt;
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function discardResponse(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // A failed cleanup must not hide the Kalshi response status.
  }
}

function hasCredentials(env: KalshiEnv): env is Required<KalshiEnv> {
  const hasKeyId = Boolean(env.KALSHI_API_KEY_ID);
  const hasPrivateKey = Boolean(env.KALSHI_PRIVATE_KEY);
  if (hasKeyId !== hasPrivateKey) throw new Error("Kalshi credentials are incomplete");
  return hasKeyId;
}

/** Fetches a Kalshi markets response, signing only when both server-side credentials exist. */
export async function fetchKalshiJson(
  value: string,
  env: KalshiEnv = {},
  fetchImpl: typeof fetch = fetch,
): Promise<unknown> {
  const url = allowedKalshiUrl(value);
  const credentials = hasCredentials(env) ? env : undefined;

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const headers = credentials ? await signedHeaders(url, credentials) : new Headers({ accept: "application/json" });
    let response: Response;
    try {
      response = await fetchImpl(url, {
        headers,
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      if (attempt + 1 === MAX_ATTEMPTS) {
        const name = error && typeof error === "object" && "name" in error ? error.name : "";
        if (name === "TimeoutError" || name === "AbortError") throw new Error("Kalshi request timeout");
        throw new Error("Kalshi request failed");
      }
      await sleep(RETRY_BASE_DELAY_MS * 2 ** attempt);
      continue;
    }

    if (response.ok) {
      try {
        return await response.json();
      } catch {
        throw new Error("Kalshi response was invalid");
      }
    }
    if ((response.status === 429 || response.status >= 500) && attempt + 1 < MAX_ATTEMPTS) {
      await discardResponse(response);
      await sleep(retryAfterMs(response, attempt));
      continue;
    }
    throw new Error(`Kalshi request failed: ${response.status}`);
  }

  throw new Error("Kalshi request failed");
}
