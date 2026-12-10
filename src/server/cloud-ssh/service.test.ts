import { describe, expect, it } from "vitest";
import { parseCloudSshPublicKey } from "./service";

function ed25519PublicKey() {
  const blob = Buffer.alloc(51);
  blob.writeUInt32BE(11, 0);
  blob.write("ssh-ed25519", 4, "ascii");
  blob.writeUInt32BE(32, 15);
  blob.fill(7, 19);
  return `ssh-ed25519 ${blob.toString("base64")} cloud@example`;
}

describe("Cloud SSH public keys", () => {
  it("normalizes a valid Ed25519 key and computes its fingerprint", () => {
    expect(parseCloudSshPublicKey(ed25519PublicKey())).toEqual({
      publicKey:
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcH",
      fingerprint: "SHA256:gNSIRW+2Iyiuvsdp/bgjy38bvWHw6wQm3tuoXrl3WjQ",
    });
  });

  it("rejects other key types and malformed Ed25519 blobs", () => {
    expect(() => parseCloudSshPublicKey("ssh-rsa AAAA")).toThrow(
      "Use an Ed25519 SSH public key.",
    );
    expect(() => parseCloudSshPublicKey("ssh-ed25519 AAAA")).toThrow(
      "The Ed25519 SSH public key is invalid.",
    );
  });
});
