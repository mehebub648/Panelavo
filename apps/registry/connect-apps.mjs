// How to connect each AI app to one Panelavo address. The Cloud page and the
// panel's AI access page both render this list, so the steps are written once.
// It lives here because the Cloud is deployed from this folder alone.
// Text between ** is bold and text between ` is code. With `plugin: true` (the
// panel, which can package the plugin) Claude Code installs the Panelavo plugin
// first; a `download` step names the package the page downloads.
const json = (value) => JSON.stringify(value, null, 2);
const base64 = (text) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));

export function connectApps(url, { plugin = false } = {}) {
  const encoded = encodeURIComponent(url);
  const signIn = "Choose **Connect**, sign in to Panelavo and allow access.";
  const apps = [
    {
      id: "chatgpt", name: "ChatGPT", hint: "Web and desktop",
      steps: [
        { text: "Open plugins in ChatGPT, choose **+**, then **Add custom MCP server**.", link: { label: "Open ChatGPT plugins", href: "https://chatgpt.com/plugins" } },
        { text: "Name it **Panelavo**, paste this address, choose **OAuth**, then **Create as a plugin**.", copy: url },
        { text: "Choose **Install**, then **Connect**. Sign in to Panelavo and allow access." },
        { text: "In a chat, type **@Panelavo** and ask for what you need." },
      ],
    },
    {
      id: "claude", name: "Claude", hint: "Web, desktop and mobile",
      steps: [
        { text: "Open this link and choose **Add**. The name and address are filled in for you.", link: { label: "Add to Claude", href: `https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=Panelavo&connectorUrl=${encoded}` } },
        { text: "If the form is empty, name it **Panelavo** and paste this address.", copy: url },
        { text: signIn },
      ],
      note: "On Team and Enterprise plans an owner adds it first, under Organization settings → Connectors.",
    },
    plugin ? {
      id: "claude-code", name: "Claude Code", hint: "Plugin",
      steps: [
        { text: "Download the Panelavo plugin and unzip it.", download: { label: "Download Claude Code plugin", client: "claude" } },
        { text: "In Claude Code, in the folder that holds `panelavo-claude`, add it.", copy: "/plugin marketplace add ./panelavo-claude" },
        { text: "Install it, then restart Claude Code.", copy: "/plugin install panelavo@panelavo-local" },
        { text: "Run `/mcp`, choose **panelavo**, then **Authenticate** and sign in to your Panelavo account." },
      ],
      note: `Without the plugin: \`claude mcp add --transport http panelavo ${url}\`, then \`claude mcp login panelavo\`.`,
    } : {
      id: "claude-code", name: "Claude Code", hint: "Terminal",
      steps: [
        { text: "Run this in your terminal.", copy: `claude mcp add --transport http panelavo ${url}` },
        { text: "Sign in. Your browser opens.", copy: "claude mcp login panelavo" },
      ],
      note: "With an older version, run `/mcp` in Claude Code, choose **panelavo**, then **Authenticate**.",
    },
    {
      id: "codex", name: "Codex", hint: "Terminal, IDE and app",
      steps: [
        { text: "Run this in your terminal.", copy: `codex mcp add panelavo --url ${url}` },
        { text: "Sign in. Your browser opens.", copy: "codex mcp login panelavo" },
      ],
      note: "In the Codex app: **Settings → MCP servers → Add server → Streamable HTTP**, paste the address, then **Authenticate**.",
    },
    {
      id: "cursor", name: "Cursor", hint: "Editor",
      steps: [
        { text: "Open this link and choose **Install**.", link: { label: "Add to Cursor", href: `cursor://anysphere.cursor-deeplink/mcp/install?name=panelavo&config=${encodeURIComponent(base64(JSON.stringify({ url })))}` } },
        { text: "Or put this in `~/.cursor/mcp.json`.", copy: json({ mcpServers: { panelavo: { url } } }) },
        { text: "In Cursor's MCP settings choose **Connect** next to panelavo, then sign in to Panelavo." },
      ],
    },
    {
      id: "vscode", name: "VS Code", hint: "GitHub Copilot",
      steps: [
        { text: "Open this link and choose **Install**.", link: { label: "Add to VS Code", href: `vscode:mcp/install?${encodeURIComponent(JSON.stringify({ name: "panelavo", type: "http", url }))}` } },
        { text: "Or put this in `.vscode/mcp.json`.", copy: json({ servers: { panelavo: { type: "http", url } } }) },
        { text: "Start the server when VS Code asks, sign in to Panelavo, then use Copilot's agent mode." },
      ],
    },
    {
      id: "gemini", name: "Gemini CLI", hint: "Terminal",
      steps: [
        { text: "Run this in your terminal.", copy: `gemini mcp add --transport http panelavo ${url}` },
        { text: "In Gemini CLI, sign in.", copy: "/mcp auth panelavo" },
      ],
    },
    {
      id: "other", name: "Another app", hint: "Any MCP client",
      steps: [
        { text: "Add a remote MCP server (**Streamable HTTP**) with this address.", copy: url },
        { text: "Choose **OAuth** when asked. No client ID, secret or token is needed. Sign in to Panelavo in the browser." },
        { text: "Apps that use a settings file often accept this.", copy: json({ mcpServers: { panelavo: { type: "http", url } } }) },
      ],
    },
  ];
  // The plugin is the main way in, so its app comes first.
  return plugin ? [...apps.filter((app) => app.steps.some((step) => step.download)), ...apps.filter((app) => !app.steps.some((step) => step.download))] : apps;
}

/** Splits a step into plain, bold and code parts. */
export function textParts(text) {
  return text.split(/(\*\*[^*]+\*\*|`[^`]+`)/).filter(Boolean).map((part) =>
    part.startsWith("**") ? { kind: "bold", text: part.slice(2, -2) }
      : part.startsWith("`") ? { kind: "code", text: part.slice(1, -1) }
        : { kind: "plain", text: part });
}
