/**
 * RFC 6238 TOTP (HMAC-SHA1, 6 digits, 30s period) with Base32 decoding
 * and pure-JS SHA-1 fallback for environments without crypto.subtle.
 */
(function (root) {
  const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

  function normalizeBase32Secret(secret) {
    return String(secret || "")
      .toUpperCase()
      .replace(/[\s\-_]/g, "")
      .replace(/=+$/, "")
      .replace(/[^A-Z2-7]/g, "");
  }

  function decodeBase32(secret) {
    const clean = normalizeBase32Secret(secret);
    if (!clean || clean.length < 8) {
      throw new Error("Invalid Base32 2FA secret key");
    }

    let bits = "";
    for (let i = 0; i < clean.length; i++) {
      const idx = BASE32_ALPHABET.indexOf(clean[i]);
      if (idx === -1) {
        throw new Error(`Invalid Base32 character: ${clean[i]}`);
      }
      bits += idx.toString(2).padStart(5, "0");
    }

    const bytes = new Uint8Array(Math.floor(bits.length / 8));
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = parseInt(bits.slice(i * 8, i * 8 + 8), 2);
    }
    return bytes;
  }

  function rotl(n, s) {
    return ((n << s) | (n >>> (32 - s))) >>> 0;
  }

  function sha1Bytes(msgBytes) {
    const ml = msgBytes.length * 8;
    const withOne = new Uint8Array(msgBytes.length + 1);
    withOne.set(msgBytes);
    withOne[msgBytes.length] = 0x80;

    let paddedLen = withOne.length;
    while (paddedLen % 64 !== 56) paddedLen++;
    const padded = new Uint8Array(paddedLen + 8);
    padded.set(withOne);

    const view = new DataView(padded.buffer);
    view.setUint32(paddedLen, Math.floor(ml / 0x100000000), false);
    view.setUint32(paddedLen + 4, ml >>> 0, false);

    let h0 = 0x67452301;
    let h1 = 0xefcdab89;
    let h2 = 0x98badcfe;
    let h3 = 0x10325476;
    let h4 = 0xc3d2e1f0;

    const w = new Uint32Array(80);
    for (let offset = 0; offset < padded.length; offset += 64) {
      for (let i = 0; i < 16; i++) {
        w[i] = view.getUint32(offset + i * 4, false);
      }
      for (let i = 16; i < 80; i++) {
        w[i] = rotl(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
      }

      let a = h0;
      let b = h1;
      let c = h2;
      let d = h3;
      let e = h4;

      for (let i = 0; i < 80; i++) {
        let f;
        let k;
        if (i < 20) {
          f = (b & c) | (~b & d);
          k = 0x5a827999;
        } else if (i < 40) {
          f = b ^ c ^ d;
          k = 0x6ed9eba1;
        } else if (i < 60) {
          f = (b & c) | (b & d) | (c & d);
          k = 0x8f1bbcdc;
        } else {
          f = b ^ c ^ d;
          k = 0xca62c1d6;
        }
        const temp = (rotl(a, 5) + f + e + k + w[i]) >>> 0;
        e = d;
        d = c;
        c = rotl(b, 30);
        b = a;
        a = temp;
      }

      h0 = (h0 + a) >>> 0;
      h1 = (h1 + b) >>> 0;
      h2 = (h2 + c) >>> 0;
      h3 = (h3 + d) >>> 0;
      h4 = (h4 + e) >>> 0;
    }

    const out = new Uint8Array(20);
    const outView = new DataView(out.buffer);
    outView.setUint32(0, h0, false);
    outView.setUint32(4, h1, false);
    outView.setUint32(8, h2, false);
    outView.setUint32(12, h3, false);
    outView.setUint32(16, h4, false);
    return out;
  }

  function hmacSha1Sync(keyBytes, messageBytes) {
    const blockSize = 64;
    let key = keyBytes;
    if (key.length > blockSize) {
      key = sha1Bytes(key);
    }
    const paddedKey = new Uint8Array(blockSize);
    paddedKey.set(key);

    const oKeyPad = new Uint8Array(blockSize + 20);
    const iKeyPad = new Uint8Array(blockSize + messageBytes.length);
    for (let i = 0; i < blockSize; i++) {
      oKeyPad[i] = paddedKey[i] ^ 0x5c;
      iKeyPad[i] = paddedKey[i] ^ 0x36;
    }
    iKeyPad.set(messageBytes, blockSize);
    const innerHash = sha1Bytes(iKeyPad);
    oKeyPad.set(innerHash, blockSize);
    return sha1Bytes(oKeyPad);
  }

  async function hmacSha1(keyBytes, messageBytes) {
    if (
      typeof crypto !== "undefined" &&
      crypto.subtle &&
      typeof crypto.subtle.importKey === "function"
    ) {
      try {
        const cryptoKey = await crypto.subtle.importKey(
          "raw",
          keyBytes,
          { name: "HMAC", hash: { name: "SHA-1" } },
          false,
          ["sign"]
        );
        const sig = await crypto.subtle.sign("HMAC", cryptoKey, messageBytes);
        return new Uint8Array(sig);
      } catch {}
    }
    return hmacSha1Sync(keyBytes, messageBytes);
  }

  async function generateTotpCode(secret, options = {}) {
    const stepSeconds = Number(options.stepSeconds) || 30;
    const digits = Number(options.digits) || 6;
    const timestampMs = Number.isFinite(options.timestampMs)
      ? options.timestampMs
      : Date.now();

    const keyBytes = decodeBase32(secret);
    const counter = Math.floor(timestampMs / 1000 / stepSeconds);

    const counterBytes = new Uint8Array(8);
    let tmp = counter;
    for (let i = 7; i >= 0; i--) {
      counterBytes[i] = tmp & 0xff;
      tmp = Math.floor(tmp / 256);
    }

    const hmac = await hmacSha1(keyBytes, counterBytes);
    const offset = hmac[hmac.length - 1] & 0x0f;
    const binary =
      ((hmac[offset] & 0x7f) << 24) |
      ((hmac[offset + 1] & 0xff) << 16) |
      ((hmac[offset + 2] & 0xff) << 8) |
      (hmac[offset + 3] & 0xff);

    const otp = binary % Math.pow(10, digits);
    return String(otp).padStart(digits, "0");
  }

  function generateTotpSync(secret, options = {}) {
    const stepSeconds = Number(options.stepSeconds) || 30;
    const digits = Number(options.digits) || 6;
    const timestampMs = Number.isFinite(options.timestampMs)
      ? options.timestampMs
      : Date.now();

    const keyBytes = decodeBase32(secret);
    const counter = Math.floor(timestampMs / 1000 / stepSeconds);
    const counterBytes = new Uint8Array(8);
    let tmp = counter;
    for (let i = 7; i >= 0; i--) {
      counterBytes[i] = tmp & 0xff;
      tmp = Math.floor(tmp / 256);
    }
    const hmac = hmacSha1Sync(keyBytes, counterBytes);
    const offset = hmac[hmac.length - 1] & 0x0f;
    const binary =
      ((hmac[offset] & 0x7f) << 24) |
      ((hmac[offset + 1] & 0xff) << 16) |
      ((hmac[offset + 2] & 0xff) << 8) |
      (hmac[offset + 3] & 0xff);
    const otp = binary % Math.pow(10, digits);
    return String(otp).padStart(digits, "0");
  }

  function extractSecretFromText(text) {
    const raw = String(text || "");
    if (!raw) return "";

    const otpAuthMatch = raw.match(/otpauth:\/\/[^?\s]+\?[^\s"'<>]*secret=([A-Z2-7]{12,64})/i);
    if (otpAuthMatch && otpAuthMatch[1]) {
      return normalizeBase32Secret(otpAuthMatch[1]);
    }

    const spacedGroups = raw.match(/\b(?:[A-Z2-7]{4}[\s\-]?){4,10}[A-Z2-7]{2,4}\b/g);
    if (spacedGroups) {
      for (const cand of spacedGroups) {
        const cleaned = normalizeBase32Secret(cand);
        if (cleaned.length >= 16 && cleaned.length <= 64) {
          return cleaned;
        }
      }
    }

    const contiguous = raw.match(/\b[A-Z2-7]{16,64}\b/g);
    if (contiguous) {
      for (const cand of contiguous) {
        const cleaned = normalizeBase32Secret(cand);
        if (cleaned.length >= 16 && cleaned.length <= 64) {
          return cleaned;
        }
      }
    }

    return "";
  }

  const api = {
    normalizeBase32Secret,
    decodeBase32,
    generateTotpCode,
    generateTotpSync,
    extractSecretFromText,
  };

  root.TotpHelper = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : self);
