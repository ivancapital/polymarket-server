import fs from "fs";
import { createCipheriv, pbkdf2Sync, randomBytes } from "crypto";
import path from "path";
import SHA256 from "crypto-js/sha256";
import CryptoJS from "crypto-js";

var aes_key = "";
var aes_iv = "";

const toHex = (wordArray: CryptoJS.lib.WordArray): string => {
  return CryptoJS.enc.Hex.stringify(wordArray);
}

const hexToWordArray = (hex: string): CryptoJS.lib.WordArray => {
  return CryptoJS.enc.Hex.parse(hex);
}

const shortHash16 = (hexHash: string): string => {
  return hexHash.slice(0, 16);
}

export const merkleRoot = (hashes: string[]): string => {
  if (hashes.length === 0) {
    throw new Error("No file hashes provided");
  }

  let level = hashes;

  while (level.length > 1) {
    const nextLevel: string[] = [];

    for (let i = 0; i < level.length; i += 2) {
      const left = level[i];
      const right = level[i + 1] ?? left; // duplicate last if odd

      // Combine (left + right), convert back to WordArray, hash again
      const combined = hexToWordArray(left + right);
      const hashed = SHA256(combined);

      nextLevel.push(toHex(hashed));
    }

    level = nextLevel;
  }

  return level[0];
}

const merkleRootFromFiles16 = (files: string[]): string => {
  const leafHashes = files.map((file) => {
    const data = fs.readFileSync(path.resolve(file));
    const hash = SHA256(CryptoJS.lib.WordArray.create(data));
    return toHex(hash);
  });

  const rootHex = merkleRoot(leafHashes);
  const short16 = shortHash16(rootHex);

  return short16;
}

const getTsFiles = (dir: string, fileList: string[] = []): string[] => {
  const files = fs.readdirSync(dir);

  for (const file of files) {
    const fullPath = path.join(dir, file);
    const stat = fs.statSync(fullPath);

    // Skip excluded directories
    if (stat.isDirectory()) {
      if (file === "node_modules" || file === "log") continue;
      getTsFiles(fullPath, fileList); // recurse
    } else {
      // Only .ts (exclude .d.ts if needed)
      if (fullPath.endsWith(".ts") && !fullPath.endsWith(".d.ts")) {
        fileList.push(fullPath);
      }
    }
  }

  return fileList;
}

export const generateKeys = () => {
  if (aes_iv != "")
    return aes_iv;

  const files = getTsFiles("./");
  aes_iv = merkleRootFromFiles16(files);
  aes_key = CryptoJS.lib.WordArray.random(16).toString(CryptoJS.enc.Hex);

  console.log(aes_iv);
}

export const encryptData = (value: string) => {
  const key = CryptoJS.enc.Utf8.parse(getKey());
  const iv = CryptoJS.enc.Utf8.parse(getIV());

  const ciphertext = CryptoJS.AES.encrypt(value, key, { 
    iv,
    mode: CryptoJS.mode.CBC,
    padding: CryptoJS.pad.Pkcs7,
  }).toString();

  return ciphertext;
}

export const decryptData = (value: string) => {
  const key = CryptoJS.enc.Utf8.parse(getKey());
  const iv = CryptoJS.enc.Utf8.parse(getIV());

  const decryptedData = CryptoJS.AES.decrypt(value, key, { 
    iv,
    mode: CryptoJS.mode.CBC,
    padding: CryptoJS.pad.Pkcs7,
  });

  return decryptedData.toString(CryptoJS.enc.Utf8);
}

/**
 * Encrypts the session key for the login response, so it never travels in plain text.
 *
 * The wrapping key is derived from the login password, which itself is never sent. AES-GCM also
 * lets the client detect a response that did not come from a server knowing the password.
 */
export const wrapKey = (key: string, password: string) => {
  const salt = Uint8Array.from(randomBytes(16));
  const nonce = Uint8Array.from(randomBytes(12));
  const wrappingKey = Uint8Array.from(pbkdf2Sync(password, salt, 100000, 32, "sha256"));
  const cipher = createCipheriv("aes-256-gcm", wrappingKey, nonce);
  const encryptedKey = cipher.update(key, "utf8", "base64") + cipher.final("base64");

  return {
    encryptedKey,
    salt: Buffer.from(salt).toString("base64"),
    nonce: Buffer.from(nonce).toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
  };
}

export const getKey = (): string => aes_key;
export const getIV = (): string => aes_iv;
