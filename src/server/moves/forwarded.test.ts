import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  http: vi.fn(),
  https: vi.fn(),
  load: vi.fn(),
}));

vi.mock("node:http", () => ({ default: { get: mocks.http } }));
vi.mock("node:https", () => ({ default: { get: mocks.https } }));
vi.mock("./store", () => ({ moveStore: { load: mocks.load } }));

import type { DnsOriginStatus } from "@/server/network/dns-origin";
import { withForwardedNames } from "./forwarded";

const status = (name: string, ip = "8.8.8.8", pointed = false) =>
  ({ name, publicIps: [ip], pointed }) as DnsOriginStatus;
type Answer = { headers: Record<string, string> } | Error;
const answers =
  (answer: (host: string) => Answer) =>
  (
    options: { headers: { host: string } },
    done: (response: unknown) => void,
  ) => {
    const request = new EventEmitter();
    const value = answer(options.headers.host);
    queueMicrotask(() =>
      value instanceof Error
        ? request.emit("error", value)
        : done({ ...value, resume: () => undefined }),
    );
    return request;
  };
const pointed = async (statuses: DnsOriginStatus[], domain = "shop.org") =>
  (await withForwardedNames(domain, statuses))
    .filter((item) => item.pointed)
    .map((item) => item.name);

describe("names that still lead to the old server", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.load.mockResolvedValue({
      incoming: [
        { websites: [{ domain: "shop.org", oldDomain: "shop.org" }] },
        {
          websites: [
            {
              domain: "site-2.8.8.4.4.sslip.io",
              oldDomain: "site-1.8.8.8.8.sslip.io",
            },
          ],
        },
        {
          released: true,
          websites: [{ domain: "gone.org", oldDomain: "gone.org" }],
        },
      ],
      outgoing: [],
    });
    mocks.http.mockImplementation(
      answers((host) =>
        host.startsWith("down.")
          ? new Error("refused")
          : {
              headers: {
                "x-panelavo-moved": host.startsWith("other.") ? "" : "1",
              },
            },
      ),
    );
  });

  it("counts only names that the old server passes on", async () => {
    expect(
      await pointed([
        status("shop.org"),
        status("other.shop.org"),
        status("down.shop.org"),
        status("here.shop.org", "8.8.4.4", true),
      ]),
    ).toEqual(["shop.org", "here.shop.org"]);
    expect(mocks.http).toHaveBeenCalledTimes(3);
  });

  it("follows one redirect to HTTPS", async () => {
    mocks.http.mockImplementation(
      answers((host) => ({ headers: { location: `https://${host}/x` } })),
    );
    mocks.https.mockImplementation(
      answers(() => ({ headers: { "x-panelavo-moved": "1" } })),
    );
    expect(await pointed([status("www.shop.org")])).toEqual(["www.shop.org"]);
  });

  it("leaves out the address that has the old server's IP in it", async () => {
    expect(
      await pointed(
        [
          status("site-1.8.8.8.8.sslip.io"),
          // From the move before that one.
          status("site-9.1.1.1.1.sslip.io"),
          status("shop.net"),
        ],
        "site-2.8.8.4.4.sslip.io",
      ),
    ).toEqual(["shop.net"]);
  });

  it("asks nobody for a website that did not move here or a private address", async () => {
    expect(await pointed([status("a.org")], "a.org")).toEqual([]);
    expect(await pointed([status("gone.org")], "gone.org")).toEqual([]);
    expect(await pointed([status("shop.org", "10.0.0.5")])).toEqual([]);
    expect(mocks.http).not.toHaveBeenCalled();
  });
});
