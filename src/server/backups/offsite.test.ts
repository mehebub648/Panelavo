import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  send: vi.fn(),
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
    S3Client: vi.fn(() => ({ send: mocks.send })),
  };
});
vi.mock("@/server/storage/encrypted-json-store", () => ({
  encryptedJsonStore: vi.fn(() => ({
    load: vi.fn(async () => mocks.store),
    save: vi.fn(),
  })),
}));

import { listOffsiteBackups, offsiteDestinationSchema } from "./offsite";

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
  });
});
