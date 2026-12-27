// Pristine Sol — borrower profile layer (OFF-CHAIN).
//
// A thin profile record that sits BESIDE the on-chain reputation counters:
// rep stays on-chain (see chain.js getBorrowerRep); this module only stores
// optional social links a borrower chooses to attach to their wallet.
//
// Design rules (owner-set):
//   - Linking a social account is OPTIONAL and OFF-CHAIN ONLY. The program
//     is untouched; nothing here can move funds.
//   - A link can be removed at any time (DELETE with a wallet signature, or
//     with an Instagram session for the same address).
//   - Writes are authorized by wallet signatures over the canonical messages
//     below (ed25519 over the UTF-8 message bytes — the standard Solana
//     signMessage). This module never sees a private key.
//
// Status levels, honestly distinguished:
//   - "claimed"  — the wallet signed the canonical link message binding this
//     address to the Instagram handle. Proves the WALLET claims the handle;
//     it does NOT prove the wallet controls the Instagram account.
//   - "verified" — Instagram account control was ALSO proven with a bio code:
//     this API issued a short-lived code, the borrower put it in their IG
//     bio, and a bio checker confirmed it. The checker is PLUGGABLE
//     (createProfileService({ bioChecker })) because reading an arbitrary
//     bio needs Instagram access this API does not have. The default checker
//     reports "unavailable", verification returns a clear note, and the link
//     stays "claimed". Nothing here ever fakes "verified".
//
// The Instagram user id (immutable) is stored alongside the handle
// (changeable) whenever it becomes known — at verify time (a checker may
// return it) or at Instagram sign-in (see auth.js).
//
// Storage: a single JSON file (default ../data/profiles.json relative to
// this module; override with PROFILES_FILE). The file is runtime state and
// is gitignored. Every operation re-reads the file so the REST API and the
// MCP server (separate processes) stay consistent at this scale.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { PublicKey } from "@solana/web3.js";

export const PROFILE_NETWORK = "devnet";

const DEFAULT_FILE =
  process.env.PROFILES_FILE ||
  path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data", "profiles.json");

const CHALLENGE_TTL_MS = 30 * 60 * 1000; // bio codes live 30 minutes
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no 0/O/1/I/L lookalikes

// ---- validation ---------------------------------------------------------------

export function normalizeAddress(value) {
  try {
    return new PublicKey(value).toBase58();
  } catch {
    throw new Error(`address must be a valid Solana public key, got: ${value}`);
  }
}

export function normalizeHandle(value) {
  if (typeof value !== "string") throw new Error(`handle must be a string, got: ${value}`);
  const h = value.trim().replace(/^@+/, "");
  if (!/^[A-Za-z0-9._]{1,30}$/.test(h) || h.startsWith(".") || h.endsWith(".") || h.includes("..")) {
    throw new Error(
      `invalid Instagram handle "${value}" — handles are 1-30 chars of letters, digits, "." and "_", with no leading/trailing dot`
    );
  }
  return h;
}

// ---- canonical signed messages --------------------------------------------------
// The exact text a wallet signs. Changing a word changes every signature, so
// treat these strings as protocol constants.

export function linkMessage(address, handle) {
  return [
    "Pristine Sol — link Instagram",
    `Wallet: ${normalizeAddress(address)}`,
    `Instagram: @${normalizeHandle(handle)}`,
    `Network: ${PROFILE_NETWORK}`,
  ].join("\n");
}

export function unlinkMessage(address) {
  return [
    "Pristine Sol — unlink Instagram",
    `Wallet: ${normalizeAddress(address)}`,
    `Network: ${PROFILE_NETWORK}`,
  ].join("\n");
}

export function challengeMessage(address) {
  return [
    "Pristine Sol — Instagram verification challenge",
    `Wallet: ${normalizeAddress(address)}`,
    `Network: ${PROFILE_NETWORK}`,
  ].join("\n");
}

const ACTION_MESSAGES = { unlink: unlinkMessage, challenge: challengeMessage };

// ---- ed25519 signature verification (node:crypto, no extra deps) -----------------

const B58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function base58Decode(str) {
  const bytes = [0];
  for (const ch of str) {
    const idx = B58_ALPHABET.indexOf(ch);
    if (idx < 0) throw new Error(`invalid base58 character: ${ch}`);
    let carry = idx;
    for (let i = 0; i < bytes.length; i++) {
      carry += bytes[i] * 58;
      bytes[i] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  for (const ch of str) {
    if (ch === "1") bytes.push(0);
    else break;
  }
  return Buffer.from(bytes.reverse());
}

// Accept a 64-byte ed25519 signature as base64, hex, base58, or a byte array.
function decodeSignature(signature) {
  if (Array.isArray(signature) || signature instanceof Uint8Array) {
    const b = Buffer.from(signature);
    if (b.length === 64) return b;
    throw new Error(`signature must be 64 bytes, got ${b.length}`);
  }
  if (typeof signature !== "string") {
    throw new Error("signature must be a base64, hex, or base58 string (or a 64-byte array)");
  }
  const s = signature.trim();
  if (/^[0-9a-fA-F]{128}$/.test(s)) return Buffer.from(s, "hex");
  const b64 = Buffer.from(s, "base64");
  if (b64.length === 64 && b64.toString("base64").replace(/=+$/, "") === s.replace(/=+$/, "")) return b64;
  try {
    const b58 = base58Decode(s);
    if (b58.length === 64) return b58;
  } catch { /* fall through to the error below */ }
  throw new Error("signature could not be decoded as a 64-byte ed25519 signature (base64, hex, or base58)");
}

// Verify an ed25519 signature over the UTF-8 message bytes by the wallet.
export function verifySignature(address, message, signature) {
  const addr = normalizeAddress(address);
  const pubkeyBytes = new PublicKey(addr).toBytes();
  const sigBytes = decodeSignature(signature);
  // Wrap the raw 32-byte ed25519 public key in an SPKI DER envelope so
  // node:crypto can build a key object from it.
  const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(pubkeyBytes)]);
  const key = crypto.createPublicKey({ key: spki, format: "der", type: "spki" });
  const ok = crypto.verify(null, Buffer.from(message, "utf8"), key, sigBytes);
  if (!ok) {
    throw new Error(`signature does not verify for wallet ${addr} — sign the exact canonical message with this wallet (signMessage)`);
  }
  return true;
}

// ---- bio checker ------------------------------------------------------------------
// A checker is: async (handle, code) -> { available: boolean, found?: boolean, igUserId?: string }
// Default: unavailable. Wire a real one (e.g. backed by an Instagram
// integration with bio read access) via createProfileService({ bioChecker }).

export const unavailableBioChecker = async () => ({ available: false });

// ---- the service --------------------------------------------------------------------

export function createProfileService({ file = DEFAULT_FILE, bioChecker = unavailableBioChecker, repFetcher = null } = {}) {
  const challenges = new Map(); // address -> { code, expiresAt }

  function load() {
    try {
      const raw = fs.readFileSync(file, "utf8");
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  function save(db) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(db, null, 2) + "\n");
    fs.renameSync(tmp, file);
  }

  function emptyRecord(address) {
    return { address, socials: { instagram: null }, updatedAt: null };
  }

  function getRecord(address) {
    const addr = normalizeAddress(address);
    return load()[addr] || emptyRecord(addr);
  }

  function putRecord(record) {
    const db = load();
    record.updatedAt = new Date().toISOString();
    db[record.address] = record;
    save(db);
    return record;
  }

  // Full profile: on-chain reputation (via the injected chain fetcher) +
  // the off-chain socials block.
  async function getProfile(address) {
    const addr = normalizeAddress(address);
    const record = getRecord(addr);
    let rep = { reputation: null, reputationAvailable: false, vaults: [] };
    if (repFetcher) {
      try {
        rep = await repFetcher(addr);
      } catch (err) {
        rep = { ...rep, reputationError: err.message || String(err) };
      }
    }
    return {
      address: addr,
      network: PROFILE_NETWORK,
      ...rep,
      socials: record.socials,
      updatedAt: record.updatedAt,
    };
  }

  // POST /profile/:address/instagram/link — signature proves the wallet
  // claims the handle. Status: "claimed" (or preserved "verified" when the
  // SAME handle is re-linked by its owner).
  function linkInstagram(address, { handle, signature } = {}) {
    const addr = normalizeAddress(address);
    const h = normalizeHandle(handle);
    verifySignature(addr, linkMessage(addr, h), signature);
    const record = getRecord(addr);
    const existing = record.socials.instagram;
    const now = new Date().toISOString();
    if (existing && existing.handle.toLowerCase() === h.toLowerCase() && existing.status === "verified") {
      existing.updatedAt = now; // owner re-asserted the same verified link
      record.socials.instagram = existing;
    } else {
      record.socials.instagram = {
        handle: h,
        igUserId: existing && existing.handle.toLowerCase() === h.toLowerCase() ? existing.igUserId : null,
        status: "claimed",
        linkedAt: now,
        updatedAt: now,
      };
    }
    putRecord(record);
    return record;
  }

  // Assert a wallet signature for an action ("unlink" | "challenge") —
  // used by the HTTP layer when no Instagram session authorizes the call.
  function assertSigned(address, action, signature) {
    const addr = normalizeAddress(address);
    const builder = ACTION_MESSAGES[action];
    if (!builder) throw new Error(`unknown signed action: ${action}`);
    verifySignature(addr, builder(addr), signature);
    return true;
  }

  // POST /profile/:address/instagram/challenge — issue a bio code for the
  // "verified" tier. Authorization happens in the HTTP layer (wallet
  // signature over challengeMessage, or an IG session for this address).
  function issueChallenge(address) {
    const addr = normalizeAddress(address);
    const record = getRecord(addr);
    const ig = record.socials.instagram;
    if (!ig) {
      throw new Error(`no Instagram link exists for ${addr} — link a handle first (POST /profile/${addr}/instagram/link)`);
    }
    if (ig.status === "verified") {
      return { address: addr, handle: ig.handle, status: "verified", note: "this link is already verified — no challenge needed" };
    }
    let code = "pristine-";
    for (let i = 0; i < 6; i++) code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
    const expiresAt = Date.now() + CHALLENGE_TTL_MS;
    challenges.set(addr, { code, expiresAt });
    return {
      address: addr,
      handle: ig.handle,
      code,
      expiresAt: new Date(expiresAt).toISOString(),
      instructions: `Put this exact code in the Instagram bio of @${ig.handle} (it can be removed after verification), then call POST /profile/${addr}/instagram/verify within 30 minutes.`,
    };
  }

  // POST /profile/:address/instagram/verify — run the pluggable bio checker
  // against the outstanding challenge. NEVER fakes success: with the default
  // (unavailable) checker the link stays "claimed" and the response says so.
  async function verifyInstagram(address) {
    const addr = normalizeAddress(address);
    const record = getRecord(addr);
    const ig = record.socials.instagram;
    if (!ig) {
      throw new Error(`no Instagram link exists for ${addr} — link a handle first (POST /profile/${addr}/instagram/link)`);
    }
    if (ig.status === "verified") return { ...record, verification: "already_verified" };
    const pending = challenges.get(addr);
    if (!pending || pending.expiresAt < Date.now()) {
      challenges.delete(addr);
      throw new Error(`no live bio challenge for ${addr} — request one first (POST /profile/${addr}/instagram/challenge)`);
    }
    const result = await bioChecker(ig.handle, pending.code);
    if (!result || result.available !== true) {
      return {
        ...record,
        verification: "unavailable",
        note:
          "Bio verification is not available on this API instance: no Instagram bio checker is configured, so the code in the bio cannot be read automatically and the link stays \"claimed\". \"claimed\" already proves the wallet claims this handle; \"verified\" additionally requires a configured checker (see api/README.md).",
      };
    }
    if (!result.found) {
      throw new Error(
        `bio code not found in the Instagram bio of @${ig.handle} — put the exact challenge code in the bio and retry before it expires`
      );
    }
    challenges.delete(addr);
    ig.status = "verified";
    if (result.igUserId) ig.igUserId = String(result.igUserId);
    ig.updatedAt = new Date().toISOString();
    record.socials.instagram = ig;
    putRecord(record);
    return { ...record, verification: "verified" };
  }

  // DELETE /profile/:address/instagram — authorization happens in the HTTP
  // layer (wallet signature over unlinkMessage, or an IG session).
  function unlinkInstagram(address) {
    const addr = normalizeAddress(address);
    const record = getRecord(addr);
    const had = record.socials.instagram;
    record.socials.instagram = null;
    challenges.delete(addr);
    putRecord(record);
    return { ...record, removed: had !== null };
  }

  // Instagram sign-in resolution (see auth.js): find the profile whose
  // instagram link matches an IG account — by immutable user id first,
  // then by handle (case-insensitive). Only claimed/verified links count.
  function findByInstagram({ igUserId = null, username = null } = {}) {
    const db = load();
    const records = Object.values(db).filter((r) => r.socials && r.socials.instagram);
    if (igUserId) {
      const byId = records.find((r) => r.socials.instagram.igUserId && String(r.socials.instagram.igUserId) === String(igUserId));
      if (byId) return byId;
    }
    if (username) {
      const wanted = String(username).toLowerCase();
      const byHandle = records.find((r) => r.socials.instagram.handle.toLowerCase() === wanted);
      if (byHandle) return byHandle;
    }
    return null;
  }

  // Persist the immutable IG user id on a link (sign-in binds it on first
  // resolution by handle; a bio checker may also return it at verify time).
  function bindIgUserId(address, igUserId) {
    const addr = normalizeAddress(address);
    const record = getRecord(addr);
    if (!record.socials.instagram) return record;
    record.socials.instagram.igUserId = String(igUserId);
    record.socials.instagram.updatedAt = new Date().toISOString();
    putRecord(record);
    return record;
  }

  return {
    file,
    getRecord,
    getProfile,
    linkInstagram,
    assertSigned,
    issueChallenge,
    verifyInstagram,
    unlinkInstagram,
    findByInstagram,
    bindIgUserId,
    linkMessage,
    unlinkMessage,
    challengeMessage,
  };
}
