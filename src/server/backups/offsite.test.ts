import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

const mocks = vi.hoisted(() => ({
  send: vi.fn(),
  destroy: vi.fn(),
  staging: vi.fn(),
  importBundle: vi.fn(),
  space: vi.fn(),
  store: {
    sites: {
      "example.com": {
        enabled: true,
        endpoint: "https://s3.example.com",
        region: "auto",
        bucket: "panelavo-backups",
        prefix: "production/sites",
        accessKeyId: "key",
        secretAccessKey: "secret",
        forcePathStyle: true,
      },
    },
  },
}));

vi.mock("@aws-sdk/client-s3", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@aws-sdk/client-s3")>();
  return {
    ...actual,
    S3Client: vi.fn(() => ({ send: mocks.send, destroy: mocks.destroy })),
  };
});
vi.mock("@/server/storage/encrypted-json-store", () => ({
  encryptedJsonStore: vi.fn(() => ({
    load: vi.fn(async () => mocks.store),
    save: vi.fn(),
  })),
}));

vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof import("node:fs/promises")>()),
  statfs: mocks.space,
}));
vi.mock("@/server/cloudpanel/live-client", () => ({
  prepareBackupStaging: mocks.staging,
  importBackupBundle: mocks.importBundle,
}));
vi.mock("@/server/sites/site-root-overlay", () => ({
  getSiteRootOverride: vi.fn(),
}));

import {
  listOffsiteBackups,
  offsiteDestinationSchema,
  restoreOffsiteBackup,
} from "./offsite";

describe("off-site backup destination", () => {
  const valid = mocks.store.sites["example.com"];

  beforeEach(() => vi.clearAllMocks());

  it("accepts bounded S3-compatible settings", () => {
    expect(offsiteDestinationSchema.parse(valid)).toEqual(valid);
  });

  it("rejects plaintext endpoints and traversal-like prefixes", () => {
    expect(() =>
      offsiteDestinationSchema.parse({
        ...valid,
        endpoint: "http://s3.example.com",
      }),
    ).toThrow();
    expect(() =>
      offsiteDestinationSchema.parse({ ...valid, prefix: "../outside" }),
    ).toThrow();
  });

  it("reads every inventory page and returns newest backups first", async () => {
    mocks.send
      .mockResolvedValueOnce({
        IsTruncated: true,
        NextContinuationToken: "page-2",
        Contents: Array.from({ length: 100 }, (_, index) => ({
          Key: `production/sites/example.com/backup-${String(index).padStart(3, "0")}.tar.gz`,
          Size: index,
          LastModified: new Date(Date.UTC(2026, 0, 1, 0, index)),
        })),
      })
      .mockResolvedValueOnce({
        IsTruncated: false,
        Contents: Array.from({ length: 50 }, (_, index) => ({
          Key: `production/sites/example.com/backup-${String(index + 100).padStart(3, "0")}.tar.gz`,
          Size: index + 100,
          LastModified: new Date(Date.UTC(2026, 0, 2, 0, index)),
        })),
      });

    const items = await listOffsiteBackups("example.com");

    expect(items).toHaveLength(150);
    expect(items[0].id).toBe("backup-149");
    expect(items.at(-1)?.id).toBe("backup-000");
    expect(mocks.send).toHaveBeenCalledTimes(2);
    expect(mocks.send.mock.calls[0][0].input.ContinuationToken).toBeUndefined();
    expect(mocks.send.mock.calls[1][0].input.ContinuationToken).toBe("page-2");
    expect(mocks.destroy).toHaveBeenCalledTimes(1);
  });
});

describe("bounded off-site restore staging", () => {
  let directory: string;
  beforeEach(async () => {
    vi.clearAllMocks();
    directory = await mkdtemp(join(tmpdir(), "panelavo-offsite-"));
    mocks.staging.mockResolvedValue({ directory });
    mocks.space.mockResolvedValue({ bavail: 1024 * 1024, bsize: 4096 });
    mocks.importBundle.mockResolvedValue(undefined);
  });
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it("refuses an oversized object before requesting its body", async () => {
    mocks.send.mockResolvedValueOnce({ ContentLength: 8 * 1024 ** 3 });
    await expect(
      restoreOffsiteBackup("example.com", "backup-1"),
    ).rejects.toThrow("staging space");
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.importBundle).not.toHaveBeenCalled();
  });

  it("counts streamed bytes and removes a body larger than its metadata", async () => {
    mocks.send
      .mockResolvedValueOnce({ ContentLength: 3, ETag: "verified" })
      .mockResolvedValueOnce({
        ContentLength: 3,
        Body: Readable.from([Buffer.from("too large")]),
      });
    await expect(
      restoreOffsiteBackup("example.com", "backup-1"),
    ).rejects.toThrow("verified size");
    expect(mocks.importBundle).not.toHaveBeenCalled();
    expect(await readdir(directory)).toEqual([]);
  });

  it("refuses a download without a stable object version", async () => {
    mocks.send.mockResolvedValueOnce({ ContentLength: 3 });
    await expect(
      restoreOffsiteBackup("example.com", "backup-1"),
    ).rejects.toThrow("stable object version");
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.importBundle).not.toHaveBeenCalled();
    expect(await readdir(directory)).toEqual([]);
  });

  it("imports only the complete conditional download and removes staging", async () => {
    mocks.send
      .mockResolvedValueOnce({ ContentLength: 3, ETag: "verified" })
      .mockResolvedValueOnce({
        ContentLength: 3,
        Body: Readable.from([Buffer.from("abc")]),
      });
    await restoreOffsiteBackup("example.com", "backup-1");
    expect(mocks.send.mock.calls[1][0].input.IfMatch).toBe("verified");
    expect(mocks.send.mock.calls[1][1].abortSignal).toBeInstanceOf(AbortSignal);
    expect(mocks.importBundle).toHaveBeenCalledTimes(1);
    expect(await readdir(directory)).toEqual([]);
    expect(mocks.destroy).toHaveBeenCalled();
  });

  it("rejects a truncated download without importing", async () => {
    mocks.send
      .mockResolvedValueOnce({ ContentLength: 4, ETag: "verified" })
      .mockResolvedValueOnce({ Body: Readable.from([Buffer.from("abc")]) });
    await expect(
      restoreOffsiteBackup("example.com", "backup-1"),
    ).rejects.toThrow("incomplete");
    expect(mocks.importBundle).not.toHaveBeenCalled();
    expect(await readdir(directory)).toEqual([]);
  });
});
