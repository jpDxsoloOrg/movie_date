import { DecryptCommand, EncryptCommand, KMSClient } from "@aws-sdk/client-kms";

let client: KMSClient | undefined;

function kms(): KMSClient {
  client ??= new KMSClient({});
  return client;
}

function keyId(): string {
  const id = process.env.PLEX_TOKEN_KEY_ID;
  if (!id) throw new Error("PLEX_TOKEN_KEY_ID is not set");
  return id;
}

/** Binds a ciphertext to its owner, so a row copied to another user won't decrypt. */
function context(userId: string): Record<string, string> {
  return { purpose: "plex-server-token", userId };
}

/** Base64 ciphertext of a Plex token, for the PLEX_ACCOUNT row. */
export async function encryptPlexToken(userId: string, token: string): Promise<string> {
  const result = await kms().send(
    new EncryptCommand({
      KeyId: keyId(),
      Plaintext: new TextEncoder().encode(token),
      EncryptionContext: context(userId),
    }),
  );
  if (!result.CiphertextBlob) throw new Error("KMS returned no ciphertext");
  return Buffer.from(result.CiphertextBlob).toString("base64");
}

export async function decryptPlexToken(userId: string, ciphertext: string): Promise<string> {
  const result = await kms().send(
    new DecryptCommand({
      KeyId: keyId(),
      CiphertextBlob: Buffer.from(ciphertext, "base64"),
      EncryptionContext: context(userId),
    }),
  );
  if (!result.Plaintext) throw new Error("KMS returned no plaintext");
  return new TextDecoder().decode(result.Plaintext);
}
