// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { DeploymentManager, DeploymentOutput } from "./deployment-manager";
import { DeployHookManager } from "./deploy-hook-manager";
import { GitManager } from "./git-manager";
import { LazySiteSection } from "./lazy-site-section";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
describe("deployment browser workflow", () => {
  it("distinguishes a responding application from failed listener verification", () => {
    render(
      <DeploymentOutput
        result={{
          recovery: {
            strategy: "in-place-with-recovery-backup",
            backupId: "20261018-120000",
            includes: "application-files-and-existing-databases",
            consistency: "live-best-effort",
            healthPath: "/health",
            healthGate: "required",
            restoreMode: "manual",
            retained: true,
            limitations:
              "Restore is an in-place file overlay plus database import, not an automatic or exact point-in-time rollback.",
          },
          deployment: {
            exitCode: 1,
            steps: [
              {
                command: "runtime-port-verify",
                label: "Verify upstream",
                exitCode: 1,
                output: "Bind to loopback",
                applicationHealth: "healthy",
                portVerification: "failed",
              },
            ],
          },
        }}
      />,
    );
    expect(
      screen.getByText(/Application HTTP health: healthy/),
    ).toHaveTextContent("Listener verification: failed");
    expect(screen.getByText(/Recovery backup:/)).toHaveTextContent(
      "20261018-120000",
    );
    expect(screen.getByText(/retained for manual restore/)).toBeVisible();
  });
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });
  it("polls summaries and loads full output only for the shown deployment", async () => {
    const full = (id: string, output: string) => ({
      id,
      kind: "Deploy latest changes",
      status: "failed",
      createdAt: id === "new" ? "2026-09-09T00:00:00Z" : "2026-09-08T00:00:00Z",
      finishedAt: id === "new" ? "2026-09-09T00:01:00Z" : "2026-09-08T00:01:00Z",
      result: {
        deployment: {
          exitCode: 1,
          steps: [{ command: "node-run", label: "Build", exitCode: 1, output }],
        },
      },
    });
    const summary = (job: ReturnType<typeof full>) => {
      const rest: Partial<ReturnType<typeof full>> = { ...job };
      delete rest.result;
      return rest;
    };
    const jobs = { new: full("new", "Newest build output"), old: full("old", "Older build output") };
    vi.mocked(fetch).mockImplementation(async (url) => {
      const detail = String(url).includes("detail=old") ? jobs.old : jobs.new;
      return {
        json: async () => ({
          success: true,
          data: { jobs: [summary(jobs.new), summary(jobs.old)], detail },
        }),
      } as Response;
    });
    render(<DeploymentManager domain="site.test" canWrite />);
    expect(await screen.findByText("Newest build output")).toBeVisible();
    expect(vi.mocked(fetch).mock.calls[0][0]).toBe(
      "/api/sites/site.test/deployments?view=summary",
    );
    const olderDate = new Date("2026-09-08T00:00:00Z").toLocaleString();
    fireEvent.click(
      screen
        .getAllByRole("button", { hidden: true })
        .find((button) => button.textContent?.startsWith(olderDate))!,
    );
    expect(await screen.findByText("Older build output")).toBeVisible();
    expect(
      vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith("view=summary&detail=old")),
    ).toBe(true);
  });
  it("restores failed-step output after leaving and reopening the page", async () => {
    const job = {
      id: "job-1",
      kind: "Deploy latest changes",
      status: "failed",
      createdAt: "2026-09-09T00:00:00Z",
      finishedAt: "2026-09-09T00:01:00Z",
      result: {
        source: { status: "updated", commit: "a".repeat(40) },
        deployment: {
          exitCode: 1,
          steps: [
            {
              command: "node-run",
              label: "Build application",
              exitCode: 1,
              output: "Missing required build dependency",
            },
          ],
        },
      },
    };
    vi.mocked(fetch).mockResolvedValue({
      json: async () => ({ success: true, data: { jobs: [job] } }),
    } as Response);
    const first = render(<DeploymentManager domain="site.test" canWrite />);
    expect(
      await screen.findByText("Missing required build dependency"),
    ).toBeVisible();
    expect(screen.getByText(/Source updated/)).toBeVisible();
    first.unmount();
    render(<DeploymentManager domain="site.test" canWrite />);
    expect(
      await screen.findByText("Missing required build dependency"),
    ).toBeVisible();
  });
  it("shows a retryable settings error without save or empty-recipe controls", async () => {
    vi.mocked(fetch).mockResolvedValue({
      json: async () => ({
        success: false,
        error: { message: "Settings unavailable" },
      }),
    } as Response);
    render(<DeployHookManager domain="site.test" />);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Settings unavailable",
    );
    expect(
      screen.queryByRole("button", { name: /Save/ }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled();
  });
  it("waits for saved automation settings before showing CI tokens", async () => {
    vi.mocked(fetch).mockResolvedValue({
      json: async () => ({
        success: true,
        data: {
          hooks: [],
          branch: "main",
          healthPath: "/",
          automationEnabled: false,
        },
      }),
    } as Response);
    render(<DeployHookManager domain="site.test" />);
    const automation = (
      await screen.findByText("Automatic deployment")
    ).closest("details")!;
    automation.open = true;
    const toggle = await screen.findByRole("checkbox", {
      name: "Allow deployment from CI",
    });
    expect(
      screen.queryByRole("button", { name: "Create deployment token" }),
    ).not.toBeInTheDocument();
    fireEvent.click(toggle);
    expect(
      screen.getByText(/Save changes to enable automatic deployment/),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Create deployment token" }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save changes" })).toBeEnabled();
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("keeps the generated workflow on the saved branch until changes are saved", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce({
        json: async () => ({
          success: true,
          data: {
            hooks: [],
            branch: "main",
            healthPath: "/",
            automationEnabled: true,
          },
        }),
      } as Response)
      .mockResolvedValueOnce({
        json: async () => ({
          success: true,
          data: { tokens: [], endpoint: "https://panel.test/deployments" },
        }),
      } as Response);
    render(<DeployHookManager domain="site.test" />);
    const automation = (
      await screen.findByText("Automatic deployment")
    ).closest("details")!;
    automation.open = true;
    expect(
      await screen.findByRole("button", { name: "Create deployment token" }),
    ).toBeVisible();
    fireEvent.change(screen.getByDisplayValue("main"), {
      target: { value: "feature" },
    });
    expect(
      screen.getByText(/workflow below still uses the saved branch: main/),
    ).toBeVisible();
    expect(screen.getByText(/refs\/heads\/main/)).toBeInTheDocument();
    expect(screen.queryByText(/refs\/heads\/feature/)).not.toBeInTheDocument();
  });
  it("keeps primary deployment and files-only updates in the Deployment tab", async () => {
    vi.mocked(fetch).mockResolvedValue({
      json: async () => ({ success: true, data: { jobs: [] } }),
    } as Response);
    render(
      <GitManager
        domain="site.test"
        canWrite
        initialData={{
          isRepository: true,
          path: "/home/site/app",
          branch: "main",
          head: "abc123",
          remotes: [["origin", "git@example.test:repo.git", "(fetch)"]],
          branches: ["main"],
          changes: [],
          commits: [],
          upstream: "origin/main",
          ahead: 0,
          behind: 0,
        }}
      />,
    );
    expect(screen.getByRole("tab", { name: "Deployment" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(
      screen.getByRole("tab", { name: "Connection & Recovery" }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Update files only" }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Deploy current files" }),
    ).toBeVisible();
  });
  it("blocks deployment when history or server capability cannot be loaded", async () => {
    vi.mocked(fetch).mockResolvedValue({
      json: async () => ({
        success: false,
        error: {
          message: "Update this connected server to use deployment jobs.",
        },
      }),
    } as Response);
    render(<DeploymentManager domain="site.test" canWrite />);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Update this connected server",
    );
    expect(
      screen.getByRole("button", { name: "Deploy latest changes" }),
    ).toBeDisabled();
  });
  it("keeps an unresolved broker outcome visible and blocks another deployment", async () => {
    vi.mocked(fetch).mockResolvedValue({
      json: async () => ({
        success: true,
        data: {
          jobs: [
            {
              id: "job-unknown",
              kind: "Deploy latest changes",
              status: "unknown",
              createdAt: "2026-10-23T00:00:00Z",
            },
          ],
        },
      }),
    } as Response);
    render(<DeploymentManager domain="site.test" canWrite />);

    expect(
      await screen.findByText("Deployment outcome could not be confirmed"),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Deployment outcome unknown" }),
    ).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Inspect the website and server state",
    );
  });
  it("does not allow a blind retry when the deployment response is interrupted", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce({
        json: async () => ({ success: true, data: { jobs: [] } }),
      } as Response)
      .mockResolvedValueOnce({
        json: async () => Promise.reject(new SyntaxError("Interrupted")),
      } as unknown as Response);
    render(<DeploymentManager domain="site.test" canWrite />);
    const deploy = screen.getByRole("button", {
      name: "Deploy latest changes",
    });
    await waitFor(() => expect(deploy).toBeEnabled());
    fireEvent.click(deploy);
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: "Deploy",
      }),
    );

    expect(
      await screen.findByText("Deployment submission is unresolved"),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Deployment status unknown" }),
    ).toBeDisabled();
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it("keeps the recovery backup id visible when deployment fails later", async () => {
    vi.mocked(fetch).mockResolvedValue({
      json: async () => ({
        success: true,
        data: {
          jobs: [
            {
              id: "job-recovery",
              kind: "Deploy latest changes",
              status: "failed",
              createdAt: "2026-10-18T12:00:00Z",
              error: "Build failed",
              progress: [
                {
                  type: "step",
                  label: "Recovery backup ready",
                  status: "succeeded",
                  backupId: "20261018-120000",
                },
              ],
            },
          ],
        },
      }),
    } as Response);
    render(<DeploymentManager domain="site.test" canWrite />);
    expect(await screen.findByText("20261018-120000")).toBeVisible();
    expect(screen.getByText("Build failed")).toBeVisible();
  });
  it("provides status without write controls to read-only users", async () => {
    vi.mocked(fetch).mockResolvedValue({
      json: async () => ({ success: true, data: { jobs: [] } }),
    } as Response);
    render(<DeploymentManager domain="site.test" canWrite={false} />);
    await screen.findByText("No successful deployment in recent history.");
    expect(
      screen.queryByRole("button", { name: /Deploy latest/ }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(/Deployment settings/)).not.toBeInTheDocument();
  });
  it("loads detailed logs when the selected tab mounts its section", async () => {
    vi.mocked(fetch).mockResolvedValue({
      json: async () => ({ success: true, data: { items: [] } }),
    } as Response);
    render(
      <LazySiteSection
        domain="site.test"
        section="logs"
        title="Application logs"
        canWrite
      />,
    );
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect(fetch).toHaveBeenCalledWith("/api/sites/site.test/sections/logs");
  });
  it("keeps keyboard focus in the deployment review and restores it on Escape", async () => {
    vi.mocked(fetch).mockResolvedValue({
      json: async () => ({ success: true, data: { jobs: [] } }),
    } as Response);
    render(<DeploymentManager domain="site.test" canWrite />);
    const deploy = screen.getByRole("button", {
      name: "Deploy latest changes",
    });
    await waitFor(() => expect(deploy).toBeEnabled());
    deploy.focus();
    fireEvent.click(deploy);
    const dialog = screen.getByRole("dialog", {
      name: "Deploy latest changes?",
    });
    expect(
      within(dialog).getByText(/must create a recovery backup/),
    ).toBeVisible();
    expect(
      within(dialog).getByText(
        /not an automatic or exact point-in-time rollback/,
      ),
    ).toBeVisible();
    const cancel = within(dialog).getByRole("button", { name: "Cancel" });
    expect(cancel).toHaveFocus();
    fireEvent.keyDown(cancel, { key: "Tab", shiftKey: true });
    expect(
      within(dialog).getByRole("button", { name: "Deploy" }),
    ).toHaveFocus();
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(deploy).toHaveFocus();
  });
});
