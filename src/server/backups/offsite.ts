import { createReadStream, createWriteStream } from "node:fs";
import { randomUUID } from "node:crypto";
import { statfs, unlink } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { Readable, Transform } from "node:stream";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { z } from "zod";
import { encryptedJsonStore } from "@/server/storage/encrypted-json-store";
import {
  importBackupBundle,
  prepareBackupStaging,
  stageBackupBundle,
} from "@/server/cloudpanel/live-client";
import { getSiteRootOverride } from "@/server/sites/site-root-overlay";
import { AppError } from "@/server/cloudpanel/errors";

const TRANSFER_TIMEOUT_MS = 4 * 60_000;
const REQUEST_TIMEOUT_MS = 30_000;
const STAGING_RESERVE_BYTES = 64 * 1024 * 1024;

function requestOptions(timeout = REQUEST_TIMEOUT_MS) {
  return { abortSignal: AbortSignal.timeout(timeout) };
}

export const offsiteDestinationSchema = z
  .object({
    enabled: z.boolean(),
    endpoint: z
      .string()
      .url()
      .max(500)
      .refine((value) => value.startsWith("https://"), {
        message: "The endpoint must use HTTPS.",
      }),
    region: z.string().regex(/^[A-Za-z0-9-]{1,64}$/),
    bucket: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{1,62}$/),
    prefix: z
      .string()
      .max(200)
      .regex(/^[A-Za-z0-9._/-]*$/)
      .refine(
        (value) =>
          !value.split("/").some((part) => part === "." || part === ".."),
        { message: "The object prefix cannot contain traversal segments." },
      ),
    accessKeyId: z.string().min(1).max(256),
    secretAccessKey: z.string().max(512),
    forcePathStyle: z.boolean(),
  })
  .strict();

export type OffsiteDestinationInput = z.infer<typeof offsiteDestinationSchema>;
/**
 * `folder` is the domain its copies are filed under. It is only stored when a
 * website came from another server and got a new address, so that its earlier
 * copies are still found.
 */
type StoredDestination = OffsiteDestinationInput & { folder?: string };
type Store = { sites: Record<string, StoredDestination> };
const store = encryptedJsonStore<Store>("backup-destinations.enc", () => ({
  sites: {},
}));

function publicDestination(value?: OffsiteDestinationInput) {
  if (!value) return null;
  return {
    enabled: value.enabled,
    endpoint: value.endpoint,
    region: value.region,
    bucket: value.bucket,
    prefix: value.prefix,
    accessKeyId: value.accessKeyId,
    hasSecret: Boolean(value.secretAccessKey),
    forcePathStyle: value.forcePathStyle,
  };
}

async function destination(domain: string) {
  return (await store.load()).sites[domain.toLowerCase()];
}

function client(value: OffsiteDestinationInput) {
  return new S3Client({
    endpoint: value.endpoint,
    region: value.region,
    forcePathStyle: value.forcePathStyle,
    requestHandler: {
      connectionTimeout: 10_000,
      requestTimeout: 60_000,
      socketTimeout: 60_000,
      throwOnRequestTimeout: true,
    },
    credentials: {
      accessKeyId: value.accessKeyId,
      secretAccessKey: value.secretAccessKey,
    },
  });
}

function objectPrefix(domain: string, value: StoredDestination) {
  const prefix = value.prefix.replace(/^\/+|\/+$/g, "");
  return `${prefix ? `${prefix}/` : ""}${value.folder ?? domain.toLowerCase()}/`;
}

/** Everything stored about a website's destination, with its secret key. */
export async function exportOffsiteDestination(domain: string) {
  return destination(domain);
}

/** Saves a destination as another server had stored it. */
export async function importOffsiteDestination(
  domain: string,
  input: OffsiteDestinationInput,
  folder: string,
) {
  const key = domain.toLowerCase();
  await store.mutate((value) => {
    value.sites[key] = { ...input, ...(folder === key ? {} : { folder }) };
  });
}

function objectKey(domain: string, id: string, value: StoredDestination) {
  if (!/^[A-Za-z0-9-]{1,64}$/.test(id))
    throw new AppError("INVALID_REQUEST", "The backup id is invalid.", 400);
  return `${objectPrefix(domain, value)}${id}.tar.gz`;
}

export async function getOffsiteDestination(domain: string) {
  return publicDestination(await destination(domain));
}

export async function saveOffsiteDestination(
  domain: string,
  input: OffsiteDestinationInput,
) {
  const value = await store.load();
  const key = domain.toLowerCase();
  const secretAccessKey =
    input.secretAccessKey || value.sites[key]?.secretAccessKey;
  if (!secretAccessKey)
    throw new AppError(
      "INVALID_REQUEST",
      "Enter the S3 secret access key.",
      400,
    );
  const previous = value.sites[key];
  const candidate: StoredDestination = {
    ...input,
    secretAccessKey,
    ...(previous?.folder &&
    previous.endpoint === input.endpoint &&
    previous.bucket === input.bucket
      ? { folder: previous.folder }
      : {}),
  };
  const storageClient = client(candidate);
  try {
    await storageClient.send(
      new ListObjectsV2Command({
        Bucket: candidate.bucket,
        Prefix: objectPrefix(domain, candidate),
        MaxKeys: 1,
      }),
      requestOptions(),
    );
  } finally {
    storageClient.destroy();
  }
  // The bucket check above runs outside the store queue so a slow network
  // call never blocks other writers; only the final assignment is serialized.
  await store.mutate((current) => {
    current.sites[key] = candidate;
  });
  return publicDestination(candidate);
}

export async function removeOffsiteDestination(domain: string) {
  await store.mutate((value) => {
    delete value.sites[domain.toLowerCase()];
  });
}

export async function listOffsiteBackups(domain: string) {
  const value = await destination(domain);
  if (!value) return [];
  const storageClient = client(value);
  const contents = [];
  const seenTokens = new Set<string>();
  let continuationToken: string | undefined;
  try {
    do {
      const result = await storageClient.send(
        new ListObjectsV2Command({
          Bucket: value.bucket,
          Prefix: objectPrefix(domain, value),
          MaxKeys: 100,
          ContinuationToken: continuationToken,
        }),
        requestOptions(),
      );
      contents.push(...(result.Contents ?? []));
      if (!result.IsTruncated) break;
      continuationToken = result.NextContinuationToken;
      if (!continuationToken || seenTokens.has(continuationToken))
        throw new AppError(
          "SITE_UPDATE_FAILED",
          "The off-site provider returned an incomplete backup inventory.",
          502,
        );
      seenTokens.add(continuationToken);
    } while (continuationToken);
  } finally {
    storageClient.destroy();
  }

  return contents
    .map((item) => {
      const name = item.Key?.slice(objectPrefix(domain, value).length) ?? "";
      const id = name.replace(/\.tar\.gz$/, "");
      return /^[A-Za-z0-9-]{1,64}$/.test(id)
        ? {
            id,
            bytes: item.Size ?? 0,
            modifiedAt: item.LastModified?.toISOString() ?? "",
          }
        : null;
    })
    .filter((item): item is NonNullable<typeof item> => Boolean(item))
    .sort(
      (left, right) =>
        Date.parse(right.modifiedAt) - Date.parse(left.modifiedAt) ||
        right.id.localeCompare(left.id),
    );
}

export async function uploadOffsiteBackup(domain: string, id: string) {
  const value = await destination(domain);
  if (!value?.enabled)
    throw new AppError(
      "INVALID_REQUEST",
      "Enable an off-site destination first.",
      400,
    );
  const staged = await stageBackupBundle({
    domain,
    id,
    applicationRootDirectory: await getSiteRootOverride(domain),
  });
  const storageClient = client(value);
  const source = createReadStream(staged.path);
  try {
    await storageClient.send(
      new PutObjectCommand({
        Bucket: value.bucket,
        Key: objectKey(domain, id, value),
        Body: source,
        ContentLength: staged.bytes,
        ContentType: "application/gzip",
      }),
      requestOptions(TRANSFER_TIMEOUT_MS),
    );
  } finally {
    source.destroy();
    storageClient.destroy();
    await unlink(staged.path).catch(() => undefined);
  }
}

export async function restoreOffsiteBackup(domain: string, id: string) {
  const value = await destination(domain);
  if (!value)
    throw new AppError(
      "INVALID_REQUEST",
      "No off-site destination is configured.",
      400,
    );
  const staging = await prepareBackupStaging();
  const path = `${staging.directory}/${randomUUID().replaceAll("-", "")}.tar.gz`;
  const storageClient = client(value);
  let body: Readable | undefined;
  try {
    const metadata = await storageClient.send(
      new HeadObjectCommand({
        Bucket: value.bucket,
        Key: objectKey(domain, id, value),
      }),
      requestOptions(),
    );
    const bytes = metadata.ContentLength;
    const entityTag = metadata.ETag;
    const space = await statfs(staging.directory);
    const available = Number(space.bavail) * Number(space.bsize);
    if (
      !Number.isSafeInteger(bytes) ||
      !bytes ||
      bytes < 0 ||
      !Number.isFinite(available) ||
      bytes > available - STAGING_RESERVE_BYTES
    )
      throw new AppError(
        "INVALID_REQUEST",
        "The remote backup size is invalid or there is not enough private staging space. No website data was changed.",
        409,
      );
    if (typeof entityTag !== "string" || entityTag.length === 0)
      throw new AppError(
        "SITE_UPDATE_FAILED",
        "The remote backup did not provide a stable object version. No website data was changed.",
        502,
      );
    const options = requestOptions(TRANSFER_TIMEOUT_MS);
    const result = await storageClient.send(
      new GetObjectCommand({
        Bucket: value.bucket,
        Key: objectKey(domain, id, value),
        IfMatch: entityTag,
      }),
      options,
    );
    body = result.Body as Readable | undefined;
    if (!result.Body)
      throw new AppError(
        "SITE_UPDATE_FAILED",
        "The remote backup was empty.",
        502,
      );
    if (result.ContentLength !== undefined && result.ContentLength !== bytes)
      throw new AppError(
        "SITE_UPDATE_FAILED",
        "The remote backup changed while downloading. Try again.",
        409,
      );
    let received = 0;
    let checkedAt = 0;
    const limit = new Transform({
      transform(chunk, _encoding, callback) {
        received += chunk.length;
        if (received > bytes)
          return callback(
            new Error("The remote backup exceeded its verified size."),
          );
        if (received - checkedAt < STAGING_RESERVE_BYTES)
          return callback(null, chunk);
        checkedAt = received;
        void statfs(staging.directory).then((current) => {
          if (
            Number(current.bavail) * Number(current.bsize) <
            STAGING_RESERVE_BYTES
          )
            callback(new Error("Private backup staging space is exhausted."));
          else callback(null, chunk);
        }, callback);
      },
    });
    await pipeline(
      body!,
      limit,
      createWriteStream(path, { mode: 0o600, flags: "wx" }),
      { signal: options.abortSignal },
    );
    if (received !== bytes)
      throw new AppError(
        "SITE_UPDATE_FAILED",
        "The remote backup download was incomplete. No website data was changed.",
        502,
      );
    await importBackupBundle({
      domain,
      id,
      path,
      applicationRootDirectory: await getSiteRootOverride(domain),
    });
  } finally {
    body?.destroy();
    storageClient.destroy();
    await unlink(path).catch(() => undefined);
  }
}

export async function deleteOffsiteBackup(domain: string, id: string) {
  const value = await destination(domain);
  if (!value) return;
  const storageClient = client(value);
  try {
    await storageClient.send(
      new DeleteObjectCommand({
        Bucket: value.bucket,
        Key: objectKey(domain, id, value),
      }),
      requestOptions(),
    );
  } finally {
    storageClient.destroy();
  }
}
