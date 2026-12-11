// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { DomainsManager } from "./domains-manager";

const routerMocks = vi.hoisted(() => ({ refresh: vi.fn() }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: routerMocks.refresh }),
}));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const unverifiedData = {
  meta: {
    id: 21001,
    category: "personal",
    aliases: ["example.com"],
    block: "none",
  },
  serverIp: "203.0.113.10",
  dns: [
    { name: "site.example.test", ip: "203.0.113.10", pointed: true },
    { name: "example.com", ip: null, pointed: false },
  ],
};
const domainResponse = (data = unverifiedData) => ({
  json: async () => ({ success: true, data }),
});

describe("DNS checks and changes", () => {
  it.each([true, false])(
    "checks DNS without writing, with canWrite=%s",
    async (canWrite) => {
      const fetchMock = vi.fn().mockResolvedValue(domainResponse());
      vi.stubGlobal("fetch", fetchMock);
      render(<DomainsManager domain="site.example.test" canWrite={canWrite} />);

      fireEvent.click(
        await screen.findByRole("button", { name: "Check DNS status" }),
      );
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      expect(
        fetchMock.mock.calls.every(
          ([url, options]) =>
            url === "/api/sites/site.example.test/domains" && !options.method,
        ),
      ).toBe(true);
      expect(routerMocks.refresh).not.toHaveBeenCalled();
      expect(
        Boolean(
          screen.queryByRole("button", { name: "Configure DNS & HTTPS" }),
        ),
      ).toBe(canWrite);
    },
  );

  it("keeps a saved record pending until a real lookup verifies it", async () => {
    let finishVerification!: (value: unknown) => void;
    const verification = new Promise((resolve) => {
      finishVerification = resolve;
    });
    const verifiedData = {
      ...unverifiedData,
      dns: unverifiedData.dns.map((entry) => ({ ...entry, pointed: true })),
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(domainResponse())
      .mockResolvedValueOnce({
        json: async () => ({
          success: true,
          data: {
            zoneId: "zone-1",
            credentialId: "credential-1",
            serverIp: "203.0.113.10",
          },
        }),
      })
      .mockResolvedValueOnce({
        json: async () => ({ success: true, data: { changed: true } }),
      })
      .mockReturnValueOnce(verification)
      .mockResolvedValueOnce(domainResponse(verifiedData));
    vi.stubGlobal("fetch", fetchMock);
    render(<DomainsManager domain="site.example.test" canWrite={true} />);

    fireEvent.click(
      await screen.findByRole("button", { name: "Point to this server" }),
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
    const row = screen.getByText("example.com").closest("li")!;
    expect(
      within(row).getByText("DNS record saved — waiting for verification"),
    ).toBeVisible();
    expect(
      within(row).queryByText("Points directly here"),
    ).not.toBeInTheDocument();

    await act(async () => {
      finishVerification(domainResponse());
    });
    expect(
      within(row).queryByText("Points directly here"),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(
      "waiting for verification",
    );

    fireEvent.click(screen.getByRole("button", { name: "Check DNS status" }));
    expect(await within(row).findByText("Points directly here")).toBeVisible();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(
      fetchMock.mock.calls.filter(([, options]) => options?.method === "POST"),
    ).toHaveLength(1);
  });

  it("uses the explicit configuration action for DNS and HTTPS changes", async () => {
    const fetchMock = vi.fn().mockResolvedValue(domainResponse());
    vi.stubGlobal("fetch", fetchMock);
    render(<DomainsManager domain="site.example.test" canWrite={true} />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Configure DNS & HTTPS" }),
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(fetchMock.mock.calls[1][1].method).toBe("POST");
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({
      action: "ensure-ssl",
    });
  });

  it("reports a failed confirmed DNS replacement without claiming it was saved", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        domainResponse({
          ...unverifiedData,
          dns: [{ name: "example.com", ip: "198.51.100.2", pointed: false }],
        }),
      )
      .mockResolvedValueOnce({
        json: async () => ({
          success: true,
          data: {
            zoneId: "zone-1",
            credentialId: "credential-1",
            serverIp: "203.0.113.10",
          },
        }),
      })
      .mockResolvedValueOnce({
        json: async () => ({
          success: false,
          error: { message: "DNS provider unavailable" },
        }),
      });
    vi.stubGlobal("fetch", fetchMock);
    render(<DomainsManager domain="site.example.test" canWrite={true} />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Point to this server" }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "Confirm" }));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("DNS provider unavailable"),
    );
    expect(toast.success).not.toHaveBeenCalled();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Check DNS status" }),
    ).toBeEnabled();
  });
});

describe("website domains", () => {
  it("shows a retryable loading error and recovers without inventing a port", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        json: async () => ({
          success: false,
          error: { message: "CloudPanel is temporarily unavailable." },
        }),
      })
      .mockResolvedValueOnce({
        json: async () => ({
          success: true,
          data: {
            meta: {
              id: 21001,
              category: "personal",
              aliases: [],
              block: "none",
            },
            serverIp: "203.0.113.10",
            dns: [
              {
                name: "site-21001.example.test",
                ip: "203.0.113.10",
                pointed: true,
              },
            ],
          },
        }),
      });
    vi.stubGlobal("fetch", fetchMock);

    render(<DomainsManager domain="site-21001.example.test" canWrite={true} />);

    expect(
      await screen.findByText("CloudPanel is temporarily unavailable."),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(await screen.findByText(/Site id 21001/)).toHaveTextContent(
      "Site id 21001 · category personal",
    );
    expect(screen.queryByText(/port 21001/)).not.toBeInTheDocument();
  });

  it("preserves the legacy www preference and lets the user choose apex", async () => {
    const data = {
      meta: {
        id: 21001,
        category: "personal",
        aliases: ["example.com", "www.example.com"],
        block: "none",
        wwwRedirects: ["example.com"],
      },
      serverIp: "203.0.113.10",
      dns: [
        { name: "site.example.test", ip: "203.0.113.10", pointed: true },
        { name: "example.com", ip: "203.0.113.10", pointed: true },
        { name: "www.example.com", ip: "203.0.113.10", pointed: true },
      ],
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        json: async () => ({ success: true, data }),
      })
      .mockResolvedValueOnce({
        json: async () => ({
          success: true,
          data: {
            ...data,
            meta: {
              ...data.meta,
              wwwCanonical: { "example.com": "apex" },
              wwwRedirects: [],
            },
          },
        }),
      });
    vi.stubGlobal("fetch", fetchMock);

    render(<DomainsManager domain="site.example.test" canWrite={true} />);

    const preferred = await screen.findByLabelText(
      "Preferred address for example.com",
    );
    expect(preferred).toHaveValue("www");
    fireEvent.change(preferred, { target: { value: "apex" } });

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({
      action: "set-www-canonical",
      domain: "example.com",
      mode: "apex",
    });
    expect(routerMocks.refresh).toHaveBeenCalledOnce();
  });

  it("does not refresh certificate data when a domain action fails", async () => {
    const data = {
      meta: {
        id: 21001,
        category: "personal",
        aliases: ["example.com", "www.example.com"],
        block: "none",
      },
      serverIp: "203.0.113.10",
      dns: [
        { name: "site.example.test", ip: "203.0.113.10", pointed: true },
        { name: "example.com", ip: "203.0.113.10", pointed: true },
        { name: "www.example.com", ip: "203.0.113.10", pointed: true },
      ],
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        json: async () => ({ success: true, data }),
      })
      .mockResolvedValueOnce({
        json: async () => ({
          success: false,
          error: { message: "Certificate activation failed." },
        }),
      });
    vi.stubGlobal("fetch", fetchMock);

    render(<DomainsManager domain="site.example.test" canWrite={true} />);

    fireEvent.change(
      await screen.findByLabelText("Preferred address for example.com"),
      { target: { value: "www" } },
    );

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(routerMocks.refresh).not.toHaveBeenCalled();
  });

  it("distinguishes a verified Cloudflare proxy from a provider lookup failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        json: async () => ({
          success: true,
          data: {
            meta: {
              id: 21001,
              category: "personal",
              aliases: ["example.com", "unavailable.example.com"],
              block: "none",
            },
            serverIp: "203.0.113.10",
            dns: [
              {
                name: "site.example.test",
                ip: "203.0.113.10",
                pointed: true,
                proxied: false,
              },
              {
                name: "example.com",
                ip: "198.51.100.20",
                pointed: true,
                managed: true,
                originVerified: true,
                proxied: true,
              },
              {
                name: "unavailable.example.com",
                ip: null,
                pointed: false,
                managed: true,
                originVerified: false,
                proxied: false,
                providerError: "Cloudflare records could not be verified.",
              },
            ],
          },
        }),
      }),
    );

    render(<DomainsManager domain="site.example.test" canWrite={true} />);

    expect(
      await screen.findByText("Cloudflare proxy · origin verified"),
    ).toBeVisible();
    expect(
      screen.getByText(
        "Cloudflare records could not be verified. Retry in a moment.",
      ),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Point to this server" }),
    ).not.toBeInTheDocument();
  });
});
