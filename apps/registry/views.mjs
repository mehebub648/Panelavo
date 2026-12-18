import { connectApps, textParts } from "./connect-apps.mjs";
import { getPolicySetting, policyActionsForTool, policyControlId } from "./access-policy.mjs";

const escapeHtml = (value) =>
  String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

const pathPart = (value) => encodeURIComponent(String(value ?? ""));

const safeHttps = (value) => {
  try {
    const url = new URL(String(value || ""));
    return url.protocol === "https:" && !url.username && !url.password
      ? url.toString()
      : "";
  } catch {
    return "";
  }
};

// Opens the server's own panel, signed in as the linked local account. A path
// (a website page) is honoured by panels from v0.1.344 and ignored before.
const managerUrl = (connection, path = "") => {
  const origin = safeHttps(connectionOrigin(connection));
  if (!origin || !connection?.id) return "";
  const url = new URL("/api/auth/panelavo/start", origin);
  url.searchParams.set("connection", String(connection.id));
  if (path) url.searchParams.set("path", path);
  return url.toString();
};

const cloudOrigin = "https://panelavo.cloud";
const socialDescription =
  "Connect your Panelavo servers, see their status, and manage access from one private account.";

const formatDate = (value) => {
  if (!value) return "Never";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return escapeHtml(value);
  return escapeHtml(
    new Intl.DateTimeFormat("en-GB", {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone: "UTC",
    }).format(date) + " UTC",
  );
};

const icon = (name, className = "") => {
  const paths = {
    grid: '<path d="M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z"/>',
    boxes:
      '<path d="M12 2 3.5 6.5v9L12 20l8.5-4.5v-9L12 2Z"/><path d="m3.8 6.7 8.2 4.4 8.2-4.4M12 11.1V20"/>',
    shield:
      '<path d="M12 3 4.5 6v5.4c0 4.4 3.1 7.7 7.5 9.6 4.4-1.9 7.5-5.2 7.5-9.6V6L12 3Z"/><path d="m9.2 12 1.8 1.8 4-4"/>',
    history:
      '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5M12 7v5l3 2"/>',
    arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>',
    check: '<path d="m5 12 4 4L19 6"/>',
    server:
      '<rect x="3" y="4" width="18" height="6" rx="2"/><rect x="3" y="14" width="18" height="6" rx="2"/><path d="M7 7h.01M7 17h.01"/>',
    people:
      '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.9M16 3.1a4 4 0 0 1 0 7.8"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    lock: '<rect x="4" y="10" width="16" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>',
    globe:
      '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a15 15 0 0 1 0 18M12 3a15 15 0 0 0 0 18"/>',
    file: '<path d="M6 2h8l4 4v16H6z"/><path d="M14 2v5h5M9 13h6M9 17h6"/>',
    terminal:
      '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="m7 9 3 3-3 3M12 15h5"/>',
    logs: '<path d="M4 5h16M4 10h16M4 15h10M4 20h7"/>',
    pencil: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4Z"/>',
    chat: '<path d="M21 11.5a8.5 8.5 0 0 1-8.5 8.5H4l-2 2v-9.5A8.5 8.5 0 0 1 10.5 4h2A8.5 8.5 0 0 1 21 11.5Z"/><path d="M7 10h9M7 14h6"/>',
    external: '<path d="M14 3h7v7M21 3l-9 9M10 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-5"/>',
    search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/>',
    settings: '<path d="M4 7h16M4 17h16"/><circle cx="9" cy="7" r="3" fill="currentColor"/><circle cx="15" cy="17" r="3" fill="currentColor"/>',
    passkey: '<circle cx="9" cy="8" r="4"/><path d="M2 21v-1a6 6 0 0 1 9-5.2"/><circle cx="17.5" cy="13.5" r="3"/><path d="M17.5 16.5V22l2-1.6M17.5 19h1.6"/>',
    key: '<circle cx="8" cy="15" r="5"/><path d="m11.5 11.5 8-8M16 7l3 3M18 5l3 3"/>',
    chevron: '<path d="m8 5 7 7-7 7"/>',
    copy: '<rect x="8" y="8" width="12" height="13" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h3"/>',
    logout: '<path d="M9 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h4M14 8l4 4-4 4M8 12h13"/>',
    user: '<circle cx="12" cy="8" r="4"/><path d="M4 21v-2a8 8 0 0 1 16 0v2"/>',
    sparkle: '<path d="m12 3 2.4 6.6L21 12l-6.6 2.4L12 21l-2.4-6.6L3 12l6.6-2.4L12 3Z"/>',
    refresh: '<path d="M20 7v5h-5M4 17v-5h5"/><path d="M6.1 6a8 8 0 0 1 13 2M4.9 16a8 8 0 0 0 13 2"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7h.01"/>',
    close: '<path d="m6 6 12 12M18 6 6 18"/>',
    bell: '<path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4"/>',
    link: '<path d="m10 13 4-4M8 16l-1 1a4 4 0 0 1-6-6l5-5a4 4 0 0 1 6 0M16 8l1-1a4 4 0 0 1 6 6l-5 5a4 4 0 0 1-6 0"/>',
    eye: '<path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>',
  };
  return `<svg class="icon ${escapeHtml(className)}" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${paths[name] ?? paths.boxes}</svg>`;
};

const brand = () => `<a class="brand" href="/" aria-label="Panelavo Cloud home">
  <span class="brand-mark">${icon("boxes")}</span><span>panelavo<span class="brand-dot">.cloud</span></span>
</a>`;

const publicNav = (active, next) => {
  const query = next ? `?next=${encodeURIComponent(next)}` : "";
  return `${active === "home" ? '<a class="home-link" href="#how">How it works</a>' : ""}
    <a href="/chatgpt"${active === "chatgpt" ? ' aria-current="page"' : ""}>AI assistants</a>
    <a href="/privacy">Privacy</a>
    ${active === "login" ? "" : `<a class="nav-keep" href="/login${query}">Sign in</a>`}
    ${active === "signup" ? "" : `<a class="button button-small${active === "login" ? " nav-keep" : ""}" href="/signup${query}">Create account</a>`}`;
};

const destinations = [
  ["dashboard", "Dashboard", "grid"], ["servers", "Servers", "server"],
  ["chatgpt", "AI assistants", "chat"], ["permissions", "Permissions", "shield"],
  ["ssh", "SSH access", "terminal"], ["activity", "Activity", "history"],
  ["account", "Account", "user"], ["admin", "Administration", "settings"],
];

function workspaceHeader(account, csrf, active) {
  const name = account?.displayName || account?.username || "Account";
  const links = destinations.filter(([key]) => key !== "admin" || account?.role === "owner");
  return `<header class="app-header">
    <div class="workspace-brand">${brand()}<button type="button" class="menu-toggle" aria-controls="mobile-menu" aria-expanded="false" hidden>${icon("logs")} Menu</button></div>
    <nav class="workspace-nav" aria-label="Main navigation">
      ${links.map(([key, label, glyph]) => `<a class="nav-link" href="/${key}"${active === key ? ' aria-current="page"' : ""}>${icon(glyph)}${label}</a>`).join("")}
      <div class="nav-account"><span class="avatar">${escapeHtml(name.slice(0, 1))}</span><div><strong>${escapeHtml(name)}</strong><small>${account?.role === "owner" ? "Cloud owner" : "Member"}</small></div></div>
      <form method="post" action="/logout"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><button class="link-button" type="submit">${icon("logout")} Sign out</button></form>
    </nav>
  </header>
  <dialog id="mobile-menu" aria-label="Navigation"><form method="dialog"><button class="menu-toggle" autofocus>${icon("close")} Close menu</button></form></dialog>`;
}

const layout = ({
  title,
  description,
  body,
  nav = "public",
  bodyClass = "",
  csrf = "",
  account,
  navActive = "",
  next,
}) => `<!doctype html>
<html lang="en"><head>
  <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${escapeHtml(title)} · Panelavo Cloud</title>
  <meta name="description" content="${escapeHtml(description)}">
  <meta name="application-name" content="Panelavo Cloud">
  <meta name="theme-color" content="#17689f">
  ${nav === "dashboard" || ["Sign in", "Create account", "Review server access", "Approve app access"].includes(title) ? '<meta name="robots" content="noindex,nofollow">' : ""}
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="Panelavo Cloud">
  <meta property="og:title" content="Panelavo Cloud · Your servers. One clear view.">
  <meta property="og:description" content="${socialDescription}">
  <meta property="og:url" content="${cloudOrigin}/">
  <meta property="og:image" content="${cloudOrigin}/branding/social-preview.png?v=343">
  <meta property="og:image:width" content="1200"><meta property="og:image:height" content="630">
  <meta property="og:image:alt" content="Panelavo Cloud · Your servers. One clear view.">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="Panelavo Cloud · Your servers. One clear view.">
  <meta name="twitter:description" content="${socialDescription}">
  <meta name="twitter:image" content="${cloudOrigin}/branding/social-preview.png?v=343">
  <link rel="icon" href="/branding/favicon.svg?v=343" type="image/svg+xml">
  <link rel="icon" href="/favicon.ico?v=343" sizes="16x16 32x32 48x48">
  <link rel="apple-touch-icon" href="/branding/apple-touch-icon.png?v=343" sizes="180x180">
  <link rel="manifest" href="/site.webmanifest?v=343">
  <link rel="stylesheet" href="/styles.css?v=cloud-382">
  <script src="/app.js?v=cloud-382" defer></script>
</head><body class="${nav === "dashboard" ? "app-body " : ""}${escapeHtml(bodyClass)}">
  <a class="skip-link" href="#main">Skip to content</a>
  ${nav === "dashboard" ? workspaceHeader(account, csrf, navActive) : `<header class="site-header"><div class="header-inner">${brand()}
    <nav class="public-nav" aria-label="Main navigation">${publicNav(navActive, next)}</nav>
  </div></header>`}
  <main id="main" class="${escapeHtml(bodyClass)}">${body}</main>
  <footer><div class="footer-inner"><span>Panelavo Cloud</span><nav aria-label="Footer"><a href="/chatgpt">AI assistants</a><a href="/privacy">Privacy</a><a href="/terms">Terms</a><a href="/support">Support</a><a href="https://db-ip.com" rel="noreferrer">IP data: DB-IP</a></nav></div></footer>
</body></html>`;

// One request for each rule, so a visitor sees what Permitted, Ask and Blocked do.
const homeDemo = [
  { mode: "allow", rule: "Permitted", request: "Deploy the latest release of shop.example.com.", task: "Deploy a release", glyph: "boxes",
    reply: "Deployed on Production. The website is healthy.",
    steps: [["check", "Backup created"], ["check", "New release started"], ["check", "App, proxy and HTTPS respond"]] },
  { mode: "ask", rule: "Ask", request: "Restore last night’s backup of blog.example.com.", task: "Restore a backup", glyph: "history",
    reply: "This will overwrite matching files and import the saved database. Restore the 02:00 backup?",
    steps: [["info", "Waiting for your approval."]] },
  { mode: "block", rule: "Blocked", request: "Open an SSH session on Production.", task: "Start SSH", glyph: "terminal",
    reply: "Your rules block SSH access on Production.",
    steps: [["lock", "No session opened."]] },
];

const homeFaq = [
  ["Do I need Panelavo on my servers?", "Yes. Panelavo Cloud connects to servers that already run Panelavo on CloudPanel. You add each one by its HTTPS panel address and approve the connection on that server."],
  ["Does Panelavo Cloud see my server passwords?", "No. You sign in and approve access on each server. Cloud keeps only an encrypted grant that you can revoke, and AI apps never receive local passwords, MFA secrets or SSH private keys."],
  ["What can the assistant do?", "Whatever your linked local account may do, within the rules you set. New kinds of action start as Ask, so the assistant checks with you first."],
  ["Does it cost anything?", "Panelavo Cloud does not take payments or need an AI API key. Your existing hosting and AI plan limits still apply."],
  ["What happens if Panelavo Cloud is offline?", "Your servers, websites and each server’s own panel keep working. Only the shared view and the Cloud connection to your AI app pause."],
  ["How do I stop access?", "Disconnect an AI app or a server from your account at any time. App connections also expire after 30 days, and changing your Cloud password ends them."],
];

// A shared rack shape keeps the network illustration independent of screen size.
const serverNetwork = `<svg class="server-network" viewBox="0 0 600 430" fill="none" aria-hidden="true">
  <defs>
    <linearGradient id="lid" x2=".85" y2="1">
      <stop stop-color="#59caff"/><stop offset=".55" stop-color="#137de1"/><stop offset="1" stop-color="#1753ba"/>
    </linearGradient>
    <linearGradient id="steel" x2="0" y2="1">
      <stop stop-color="white"/><stop offset="1" stop-color="#d9ecff"/>
    </linearGradient>
    <radialGradient id="wash">
      <stop stop-color="#c1e3ff"/><stop offset="1" stop-color="#eff9ff" stop-opacity="0"/>
    </radialGradient>
    <pattern id="grid" width="80" height="40" patternUnits="userSpaceOnUse">
      <path d="M0 20 40 0 80 20 40 40Z" stroke="#9dc8ec" stroke-width=".7"/>
    </pattern>
    <g id="rack" stroke-linejoin="round">
      <path d="M-104 0H104V31Q104 36 98 39L8 84Q0 88-8 84L-98 39Q-104 36-104 31Z" fill="currentColor"/>
      <path d="M0 52 104 0V31Q104 36 98 39L8 84Q4 86 0 86Z" fill="#062956" opacity=".27"/>
      <path d="M-99-6-10-50Q0-55 10-50L99-6Q109 0 99 6L10 50Q0 55-10 50L-99 6Q-109 0-99-6Z" fill="url(#steel)" stroke="white" stroke-width="1.6"/>
      <g stroke-linecap="round" stroke-width="4" transform="matrix(1 .5 0 1 -87 22)">
        <path d="M0 0H32" stroke="#092e5d"/><path d="M0 0H17" stroke="#47e6ff"/>
        <path d="M56 0h1m8 0h1" stroke="#38f5c7"/>
      </g>
      <path d="M25 56v10m7-13v10m7-14v10m7-13v10m7-14v10m7-13v10m7-14v10m7-13v10m7-14v10" stroke="#042453" opacity=".52" stroke-width="3" stroke-linecap="round"/>
    </g>
    <g id="node">
      <use href="#rack" y="12" color="#b4cee9"/>
      <use href="#rack" y="-32" color="#d1e6fa"/>
      <path d="m-34-32 34-17 34 17-34 17Z" fill="#89b7df"/><path d="m-19-32 19-9 19 9-19 9Z" fill="white"/>
    </g>
    <g id="wires" stroke-linecap="round" stroke-linejoin="round">
      <path d="M300 230 100 330M300 230 500 330M300 230V360"/>
      <path d="m300 230-98-49v-48l-98-49M300 230l98-49v-48l98-49"/>
      <path d="m100 305 200 100 200-100"/>
    </g>
  </defs>
  <ellipse cx="300" cy="235" rx="300" ry="195" fill="url(#wash)"/>
  <path d="M0 180 300 30 600 180V300L350 425H250L0 300Z" fill="url(#grid)" opacity=".44"/>
  <use href="#wires" stroke="#fff" stroke-width="8"/>
  <use href="#wires" stroke="#2398eb" stroke-width="2.5"/>
  <g fill="white" stroke="#2398eb" stroke-width="3">
    <circle cx="104" cy="84" r="5"/><circle cx="496" cy="84" r="5"/>
    <circle cx="196" cy="353" r="5"/><circle cx="404" cy="353" r="5"/>
  </g>
  <use href="#node" transform="translate(100 262) scale(.72)"/>
  <use href="#node" transform="translate(500 262) scale(.72)"/>
  <g transform="translate(300 91)">
    <use href="#rack" y="94" color="#0c3d7d"/>
    <use href="#rack" y="47" color="#0d55a5"/>
    <use href="#rack" color="#126ac1"/>
    <path d="M-98-6-10-50Q0-55 10-50L98-6Q108 0 98 6L10 50Q0 55-10 50L-98 6Q-108 0-98-6Z" fill="url(#lid)"/>
    <path d="m0-30 28 15v30L0 30l-28-15v-30ZM-28-15 0 0l28-15M0 0v30" stroke="white" stroke-width="4" stroke-linejoin="round"/>
  </g>
  <g transform="translate(300 357)">
    <path d="m0-24 49 24v10L0 35l-49-25V0Z" fill="#145fae"/>
    <path d="M0-25 49 0 0 25-49 0Z" fill="url(#lid)" stroke="white" stroke-width="2"/>
    <path d="m-10-8 12 6-12 6M0 9l11-5" stroke="white" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"/>
  </g>
</svg>`;

// Consent and single sign-on run outside the workspace, sometimes before sign-in.
// `script` loads app.js, for pages with a passkey button.
export function renderHandoff(title, content, { script = false } = {}) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow">
    <title>${escapeHtml(title)} · Panelavo Cloud</title><link rel="stylesheet" href="/styles.css?v=cloud-382">${script ? '<script src="/app.js?v=cloud-382" defer></script>' : ""}
    </head><body><main class="handoff">${brand()}<section class="prose-card">${content}</section></main></body></html>`;
}

export function renderHome() {
  return layout({
    title: "Your Panelavo servers in one place",
    description:
      "Manage your Panelavo servers and websites from ChatGPT or Claude, with the permissions you choose.",
    navActive: "home",
    bodyClass: "home",
    body: `<section class="home-hero">
      <div class="home-hero-copy">
        <h1>Run your servers from <span>ChatGPT or Claude.</span></h1>
        <p class="lede">Deploy updates, run backups and diagnose outages. You choose what your AI assistant can do.</p>
        <div class="hero-actions">
          <a class="button" href="/signup">Create free account ${icon("arrow")}</a>
          <a class="button button-quiet" href="#demo">Try the demo</a>
        </div>
        <p class="home-requirement">${icon("server")} Requires Panelavo on your CloudPanel server.</p>
      </div>
      ${serverNetwork}
    </section>

    <section class="demo" aria-labelledby="demo">
      <div class="home-section">
        <div>
          <h2 id="demo">See your rules in action</h2>
          <fieldset class="demo-requests">
            <legend>Choose a request to preview the response.</legend>
            ${homeDemo.map((item, index) => `<label class="demo-request demo-${item.mode}">
              <input type="radio" name="demo" value="${item.mode}"${index ? "" : " checked"}>
              <span>${icon(item.glyph)}${item.task}<b>${item.rule}</b>${icon("chevron")}</span>
            </label>`).join("")}
          </fieldset>
        </div>
        <div class="demo-stage" aria-live="polite" aria-atomic="true">
          ${homeDemo.map((item) => `<div class="demo-answer demo-${item.mode}" data-demo="${item.mode}">
            <p class="demo-user">${escapeHtml(item.request)}</p>
            <div class="demo-reply">
              <strong>${icon("boxes")} Panelavo</strong>
              <p>${escapeHtml(item.reply)}</p>
              <ul>${item.steps.map(([glyph, text]) => `<li>${icon(glyph)}${escapeHtml(text)}</li>`).join("")}</ul>
            </div>
          </div>`).join("")}
        </div>
      </div>
    </section>

    <section class="home-section" aria-labelledby="how"><h2 id="how">How it works</h2>
      <ol class="step-grid">
        <li><h3>Add your servers</h3><p>Approve each connection in your server’s panel.</p></li>
        <li><h3>Connect your AI app</h3><p>Choose an app below and sign in with Panelavo.</p></li>
        <li><h3>Make a request</h3><p>Try “Back up shop.example.com tonight.”</p></li>
      </ol>
      <div class="assistant-grid">${connectApps(`${cloudOrigin}/mcp`).map((app) => `<a class="assistant-card" href="/chatgpt#${app.id}"><strong>${escapeHtml(app.name)}</strong>${icon("chevron")}</a>`).join("")}</div>
    </section>

    <section class="home-section home-split" aria-labelledby="faq"><div><h2 id="faq">Frequently asked questions</h2></div>
      <div class="faq-list">${homeFaq.map(([q, a]) => `<details class="faq-item"><summary>${escapeHtml(q)}${icon("plus")}</summary><p>${escapeHtml(a)}</p></details>`).join("")}</div>
    </section>

    <section class="home-section home-end"><h2>Add your first server</h2><a class="button" href="/signup">Create free account ${icon("arrow")}</a></section>`,
  });
}

export function renderPrivacy() {
  return layout({
    title: "Privacy",
    description:
      "The exact information Panelavo Cloud stores for optional installation registration.",
    body: `<section class="page-shell narrow"><h1 class="page-heading">What Panelavo Cloud stores</h1><p class="page-subtitle">Registration is optional. Your server works independently of Cloud.</p>
      <div class="section-card privacy-card"><div class="section-heading"><span class="section-icon">${icon("server")}</span><div><h2>Registration data</h2></div></div><ul class="check-list"><li>A random installation ID created locally</li><li>The server’s public IP address</li><li>The installed Panelavo version</li><li>Registration and report times</li></ul>
      <details><summary>Account notes and location</summary><h3>Information the dashboard owner may add</h3><p>A client name, internal reference, contact details and support notes. These are entered in the private dashboard; the client server does not send them.</p><h3>Estimated server region</h3><p>Panelavo Cloud estimates a broad geographic region from the reported public server IP using a bundled DB-IP City Lite database. The lookup runs locally: the server IP is not sent to DB-IP or another geolocation service. This is an IP estimate and does not verify a datacenter or precise physical location. <a href="https://db-ip.com" rel="noreferrer">IP Geolocation by DB-IP</a>.</p></details>
      <details><summary>What passive registration does not collect</summary><p>Passive registration does not receive CloudPanel accounts, users, passwords, sessions, SSH keys, API tokens, website lists, website files, domains, server specifications, logs or environment values.</p></details>
      <details><summary>Optional server management</summary><p>Open in panel signs you in on the selected server in a new tab. That server verifies the exact cloud connection and linked local identity, then applies its normal permissions and MFA. The manager is never embedded in Panelavo Cloud, and Panelavo Cloud cannot read its password or native session cookie. Cloud retains the encrypted, user-authorized OAuth connection for account linking and metadata. A linked native manager may separately receive a read-only credential to show the account’s connected servers in its Switch server menu. The native server encrypts it locally, while Cloud stores only its hash; it expires with the Cloud session within 12 hours and cannot open manager sessions or authorize SSH and terminal commands. Cloud receives no local CloudPanel or root password. Separately requested Cloud SSH stores an encrypted private key and requires native website approval before use.</p></details>
      <details><summary>AI connections</summary><p>Connecting the Panelavo plugin authorizes the app to use this account’s currently connected servers and servers added later. Each request uses that server’s live local permissions. ChatGPT receives the server metadata and results of requested website tools, which may include files, logs or other website information. It never receives the stored delegation tokens, local passwords, native browser sessions or Cloud SSH private keys. App bearer credentials are stored only as hashes, expire after 15 minutes, and use rotating refresh credentials for a connection lasting up to 30 days. Disconnect the app on the ChatGPT page to revoke access without disconnecting your servers. Changing the Cloud account password also invalidates app access.</p></details>
      <details><summary>Optional issue reports and suggestions</summary><p>AI assistants are instructed to submit concise bug reports, Panelavo limitations, and improvement suggestions on their own while they work, without asking each time. Tell your assistant not to report and it will not. A panel sends these only while it is registered with Panelavo Cloud; otherwise they stay on that panel. These reports store the submitted title, description, reproduction steps, expected and actual behavior, workaround, tool/client/version details, account or installation identity, optional connected server ID, and submission time. The Panelavo service owner can read them in the private Admin inbox. Reports are separate from passive metadata reporting and do not automatically collect files, logs, environment values or conversation history. Clients must omit secrets; common credential patterns are also redacted before storage. Disconnecting an app or installation stops new reports but does not erase reports already submitted.</p></details>
      <details><summary>Registration, owner visibility and removal</summary><h3>Passive registration remains separate</h3><p>Metadata-only registration reports an installation ID, public server IP, version and timestamps. It grants no server capability. The account owner can disconnect cloud management separately from passive reporting.</p><h3>Owner visibility</h3><p>The service owner may see account and server metadata for support and operations. That overview does not provide the owner with another user’s delegated server access.</p><h3>Control and removal</h3><p>Users can disconnect an authorized server and change their Panelavo Cloud password. Passive registration can also be disconnected independently.</p></details></div>
    </section>`,
  });
}

export function renderSupport() {
  return layout({
    title: "Support",
    description: "Help with Panelavo Cloud and the Panelavo plugin for AI assistants.",
    body: `<section class="page-shell narrow"><h1 class="page-heading">Support</h1><p class="page-subtitle">Help with Panelavo Cloud and the Panelavo plugin.</p>
      <div class="section-card prose-card"><h2>A server is missing or unavailable</h2><p>Sign in and check that the server is connected on the Servers page and that AI access is on for it. Open the server in its own panel to confirm it is online. Each server panel keeps working when Panelavo Cloud is unavailable.</p>
      <h2>An action is refused</h2><p>Every request uses the live permissions of your account on that server and the Permitted, Ask or Blocked policy set for the action. Ask that server’s administrator about permissions, or change the policy on the Permissions page if you own the account.</p>
      <h2>Stop an AI app</h2><p>Disconnect it on the <a href="/chatgpt">AI assistants</a> page. Your servers stay connected. Changing your Panelavo Cloud password also ends app access.</p>
      <h2>Report a problem</h2><p>AI assistants report Panelavo bugs, limitations and ideas on their own while they work; tell yours not to if you prefer. You can also open an issue in the <a href="https://github.com/mehebub648/Panelavo/issues" rel="noreferrer">Panelavo issue tracker</a>. Never include passwords, tokens, environment values or private website files.</p></div>
    </section>`,
  });
}

export function renderTerms() {
  return layout({
    title: "Terms",
    description: "Terms for using Panelavo Cloud and the Panelavo plugin.",
    body: `<section class="page-shell narrow"><h1 class="page-heading">Terms of use</h1><p class="page-subtitle">For Panelavo Cloud and the Panelavo plugin.</p>
      <div class="section-card prose-card"><p>Use Panelavo only with servers and websites you are authorized to manage. Each server’s own account permissions apply. Follow your hosting provider’s terms and the terms of the AI assistant you use.</p>
      <p>Website changes can affect live services. Review the selected server and the requested action, and keep backups. Actions set to Ask need your confirmation in the conversation, and Blocked actions never run.</p>
      <p>Panelavo does not collect payments or require an AI provider API key. Hosting charges, resource limits and AI usage charges remain with your providers. Availability depends on those services and on your connected servers.</p>
      <p>How data is handled is described in <a href="/privacy">Privacy</a>.</p></div>
    </section>`,
  });
}

const policyLabel = (mode) => mode === "allow" ? "Permitted" : mode === "block" ? "Blocked" : "Ask";

const policyToolGroups = [
  ["Websites", [
    ["panelavo_get_installation_identity", "Read installation identity"], ["panelavo_whoami", "Read linked local account"], ["panelavo_list_sites", "List websites"], ["panelavo_get_site", "Read website overview"], ["panelavo_get_site_section", "Read a website area"], ["panelavo_get_site_domains", "Read domains"], ["panelavo_get_site_dns", "Read DNS"], ["panelavo_list_linked_services", "List linked services"], ["panelavo_get_site_uptime", "Read uptime"], ["panelavo_list_activity", "Read activity"], ["panelavo_get_site_creation_options", "Read creation options"], ["panelavo_create_site", "Create website"], ["panelavo_update_site", "Update website"], ["panelavo_delete_site", "Delete website"], ["panelavo_manage_site_section", "Manage website area"], ["panelavo_manage_site_domains", "Manage domains"], ["panelavo_point_site_dns", "Change DNS"], ["panelavo_create_linked_service", "Create linked service"], ["panelavo_list_project_ports", "List project ports"], ["panelavo_create_project_endpoint", "Create project endpoint"], ["panelavo_update_project_endpoint", "Update project endpoint"], ["panelavo_verify_project_endpoint", "Verify project endpoint"], ["panelavo_delete_project_endpoint", "Delete project endpoint"],
  ]],
  ["Files, releases and operations", [
    ["panelavo_list_files", "List files"], ["panelavo_read_file", "Read file"], ["panelavo_write_file", "Write file"], ["panelavo_upload_file", "Upload file"], ["panelavo_read_site_log", "Read website log"], ["panelavo_execute_terminal_command", "Run terminal command"], ["panelavo_restart_site", "Restart website"], ["panelavo_begin_artifact_upload", "Begin artifact upload"], ["panelavo_upload_artifact_chunk", "Upload artifact chunk"], ["panelavo_get_artifact_upload", "Read artifact upload"], ["panelavo_delete_artifact_upload", "Delete artifact upload"], ["panelavo_deploy_site", "Deploy website"], ["panelavo_deploy_artifact_release", "Deploy artifact release"], ["panelavo_list_site_releases", "List releases"], ["panelavo_rollback_site_release", "Roll back release"], ["panelavo_diagnose_site_proxy", "Diagnose website proxy"], ["panelavo_run_site_recovery", "Run website recovery"], ["panelavo_run_site_operation", "Run website operation"], ["panelavo_start_site_job", "Start background job"], ["panelavo_get_site_job", "Read background job"], ["panelavo_list_site_jobs", "List site jobs"], ["panelavo_cancel_site_job", "Cancel background job"],
  ]],
  ["Automation, backups and datastores", [
    ["panelavo_get_site_automation", "Read website automation"], ["panelavo_configure_site_uptime", "Configure uptime"], ["panelavo_configure_deploy_hooks", "Configure deploy hooks"], ["panelavo_configure_backup_schedule", "Configure backup schedule"], ["panelavo_configure_offsite_backup", "Configure off-site backup"], ["panelavo_manage_offsite_backup", "Manage off-site backup"], ["panelavo_create_backup", "Create backup"], ["panelavo_inspect_lancedb", "Inspect LanceDB"], ["panelavo_create_lancedb_snapshot", "Create datastore snapshot"], ["panelavo_restore_lancedb_snapshot", "Restore datastore snapshot"],
  ]],
  ["Server administration", [
    ["panelavo_get_server_information", "Read server information"], ["panelavo_get_server_resources", "Read server resources"], ["panelavo_list_users", "List server users"], ["panelavo_manage_user", "Manage server user"], ["panelavo_get_panel_settings", "Read panel settings"], ["panelavo_update_panel_settings", "Change panel settings"], ["panelavo_test_notifications", "Test notifications"], ["panelavo_get_update_status", "Check updates"], ["panelavo_install_update", "Install update"], ["panelavo_get_vpn", "Read VPN"], ["panelavo_manage_vpn", "Manage VPN"], ["panelavo_read_audit_log", "Read audit log"],
  ]],
  ["Account SSH", [["panelavo_ssh_command", "Run authorized SSH command"]]],
];

const renderPolicyToolOptions = () => policyToolGroups.map(([group, tools]) => `<optgroup label="${escapeHtml(group)}">${tools.map(([tool, label]) => `<option value="${escapeHtml(tool)}">${escapeHtml(label)}</option>`).join("")}</optgroup>`).join("");

const sshRiskWarning = `<div class="ssh-risk" data-ssh-risk><label><input type="checkbox" name="acknowledgeSshRisk" value="1"> I understand that commands have this Unix account’s full access; root or passwordless sudo can make unrestricted system changes beyond finer website tool boundaries.</label></div>`;
const policyName = (tool) => ({ $read: "Ordinary reads", $write: "Changes", $sensitive: "Sensitive actions", $ssh: "Account SSH" })[tool] || policyToolGroups.flatMap(([, tools]) => tools).find(([name]) => name === tool)?.[1] || tool;
const modeControl = (mode, label) => `<fieldset class="policy-modes"><legend class="sr-only">${escapeHtml(label)} access</legend><div class="segmented-control">${["allow", "ask", "block"].map((item) => `<label><input type="radio" name="mode" value="${item}"${item === mode ? " checked" : ""} required><span>${icon(item === "allow" ? "check" : item === "block" ? "close" : "bell")}${policyLabel(item)}</span></label>`).join("")}</div></fieldset>`;
const renderPolicyForm = ({ csrf, serverId = "account", tool, action = "", mode = "ask", label, description = "", glyph = "shield", setting = null, focusTarget = false }) => {
  const focusId = focusTarget ? policyControlId({ serverId: serverId === "account" ? null : serverId, tool, action: action || null }) : "";
  return `<form method="post" action="/chatgpt/access-policy" class="access-card" data-policy-form${focusId ? ` id="${escapeHtml(focusId)}" data-policy-focus="${escapeHtml(focusId)}" tabindex="-1"` : ""}><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="serverId" value="${escapeHtml(serverId)}"><input type="hidden" name="tool" value="${escapeHtml(tool)}"><input type="hidden" name="action" value="${escapeHtml(action)}"><strong>${icon(glyph)} ${escapeHtml(label)}</strong>${description ? `<span>${escapeHtml(description)}</span>` : ""}${setting ? `<small class="policy-source">${escapeHtml(inheritedPolicyLabel(setting, serverId === "account" ? null : serverId))}</small>` : ""}${modeControl(mode, label)}${tool === "$ssh" || tool === "panelavo_ssh_command" ? sshRiskWarning : ""}<div class="policy-save"><small data-unsaved hidden>Unsaved changes</small>${setting?.exactOverride ? '<button class="text-button" type="submit" name="operation" value="reset" formnovalidate>Use inherited</button>' : ""}<button class="button button-small button-quiet" type="submit">Save</button></div></form>`;
};

const categoryName = (category) => ({ read: "Ordinary reads", write: "Changes", sensitive: "Sensitive actions", ssh: "Account SSH", unknown: "New or unclassified actions" })[category] || "App access";

export const inheritedPolicyLabel = (setting, serverId) => {
  if (!setting?.inherited) return `Custom · ${policyLabel(setting?.mode)}`;
  const inherited = setting?.policy;
  if (!inherited) return `Default · ${policyLabel(setting?.mode)}`;
  const scope = inherited.serverId ? (inherited.serverId === serverId ? "server" : "another server") : "account";
  const source = inherited.tool?.startsWith("$") ? policyName(inherited.tool) : policyName(inherited.tool || "");
  return `Inherited · ${policyLabel(setting.mode)} from ${scope} ${source}`;
};

const policyBinding = ({ csrf, serverId, tool, action = "" }) => `<input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="serverId" value="${escapeHtml(serverId ?? "account")}"><input type="hidden" name="tool" value="${escapeHtml(tool)}"><input type="hidden" name="action" value="${escapeHtml(action)}">`;

const actionLabel = (action) => {
  const title = (value) => String(value || "").split("-").filter(Boolean).map((part) => ({ ssl: "SSL", dns: "DNS", vpn: "VPN", ssh: "SSH", ftp: "FTP", ip: "IP", www: "www" })[part] || `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`).join(" ");
  const parts = String(action || "").split(/[:./]/).filter(Boolean);
  return parts.length > 1 ? `${title(parts.slice(0, -1).join("-"))} · ${title(parts.at(-1))}` : title(parts[0]);
};

const renderAdvancedPolicyControl = ({ csrf, serverId = null, tool, action = "", label, setting, search = "", actionRow = false }) => {
  const binding = policyBinding({ csrf, serverId, tool, action });
  const focusId = policyControlId({ serverId, tool, action: action || null });
  const reset = setting.exactOverride ? `<form method="post" action="/chatgpt/access-policy" class="policy-reset-form" data-policy-reset>${binding}<input type="hidden" name="operation" value="reset"><button class="text-button" type="submit">Use inherited setting</button></form>` : "";
  return `<div class="advanced-policy-row${actionRow ? " advanced-operation-row" : ""}" id="${escapeHtml(focusId)}" data-policy-focus="${escapeHtml(focusId)}" tabindex="-1" data-filter-item data-search="${escapeHtml(search || `${label} ${tool} ${action}`)}"><div class="advanced-policy-name"><strong>${escapeHtml(label)}</strong><small>${escapeHtml(inheritedPolicyLabel(setting, serverId))}</small></div><form method="post" action="/chatgpt/access-policy" class="advanced-policy-form" data-policy-form>${binding}${modeControl(setting.mode, label)}${tool === "panelavo_ssh_command" ? sshRiskWarning : ""}<div class="advanced-policy-actions"><small data-unsaved hidden>Unsaved changes</small><button class="button button-small button-quiet" type="submit">Save</button></div></form>${reset}</div>`;
};

const renderAdvancedPolicyTool = ({ account, csrf, policies, serverId = null, tool, label }) => {
  const actions = policyActionsForTool(tool);
  const toolSetting = getPolicySetting({ policies, accountId: account.id, serverId, tool });
  const toolRow = renderAdvancedPolicyControl({ csrf, serverId, tool, label, setting: toolSetting, search: `${label} ${tool} ${actions.join(" ")}` });
  if (!actions.length) return `<div class="advanced-tool-block">${toolRow}</div>`;
  const rows = actions.map((action) => renderAdvancedPolicyControl({ csrf, serverId, tool, action, label: actionLabel(action), setting: getPolicySetting({ policies, accountId: account.id, serverId, tool, action }), search: `${label} ${tool} ${action} ${actionLabel(action)}`, actionRow: true })).join("");
  return `<div class="advanced-tool-block">${toolRow}<details class="advanced-operation-group" data-filter-group><summary><strong>Operations</strong><span>${actions.length}</span></summary><div class="advanced-operation-list">${rows}</div></details></div>`;
};

const renderAdvancedPermissions = ({ account, csrf, policies, serverId = null }) => {
  const total = policyToolGroups.reduce((count, [, tools]) => count + tools.length, 0);
  const operationTotal = policyToolGroups.reduce((count, [, tools]) => count + tools.reduce((sum, [tool]) => sum + policyActionsForTool(tool).length, 0), 0);
  return `<details class="advanced-permissions"><summary><span>${icon("settings")} <strong>Advanced permissions</strong><small>Set every feature separately</small></span><span class="policy-count">${total} features</span></summary><div class="advanced-permissions-body" data-filter-scope><div class="advanced-permissions-intro"><p>Feature rules override defaults. Sensitive actions follow their own rule unless overridden. Server permissions and blocks still apply.</p><label class="advanced-policy-search"><span class="sr-only">Search advanced permissions</span>${icon("search")}<input type="search" placeholder="Search features or operations" data-filter-input autocomplete="off"></label><small class="advanced-policy-result"><span data-filter-count>${total + operationTotal}</span> settings</small></div><div class="advanced-policy-groups">${policyToolGroups.map(([group, tools]) => `<details class="advanced-policy-group" data-filter-group><summary><strong>${escapeHtml(group)}</strong><span>${tools.length} features</span></summary><div class="advanced-policy-list">${tools.map(([tool, label]) => renderAdvancedPolicyTool({ account, csrf, policies, serverId, tool, label })).join("")}</div></details>`).join("")}</div><div class="empty-state advanced-policy-empty" data-filter-empty hidden><p>No matching features or operations.</p></div></div></details>`;
};

const renderAccountSshCard = (model, csrf) => {
  const connection = model.connection || { id: model.connectionId };
  const authorizations = Array.isArray(model.authorizations) ? model.authorizations : [];
  const renderAuthorization = (authorization) => {
    const status = authorization.status || "unknown";
    const connected = model.active && ["approved", "active"].includes(status);
    const title = connected ? "Connected" : status === "pending" ? "Awaiting approval" : status === "revocation_pending" ? "Key cleanup pending" : status.replaceAll("_", " ");
    const approvalUrl = safeHttps(authorization.approvalUrl);
    return `<div class="ssh-row"><span class="section-icon">${icon("terminal")}</span><div class="ssh-account"><strong>${escapeHtml(authorization.unixUser || "Unix account")}</strong>${!model.active ? "<small>Server disconnected</small>" : ""}</div><span class="status-chip ${connected ? "status-active" : ["pending", "revocation_pending"].includes(status) ? "status-warning" : "status-neutral"}">${escapeHtml(title)}</span>${approvalUrl ? `<a class="button button-small" href="${escapeHtml(approvalUrl)}" target="_blank" rel="noopener noreferrer">Review on server ${icon("external")}</a>` : ""}${model.active && authorization.id && !["revoked", "denied"].includes(status) ? `<form method="post" action="/chatgpt/ssh" class="inline-form"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="connectionId" value="${escapeHtml(connection.id)}"><input type="hidden" name="authorizationId" value="${escapeHtml(authorization.id)}"><button class="icon-button" name="operation" value="refresh" aria-label="Refresh SSH status for ${escapeHtml(serverTitle(connection))}" title="Refresh status">${icon("refresh")}</button><button class="button button-small button-quiet" name="operation" value="revoke">Revoke</button></form>` : ""}</div>`;
  };
  const historic = authorizations.filter((item) => ["revoked", "denied"].includes(item.status));
  const current = authorizations.filter((item) => !historic.includes(item));
  const canRequest = model.active && !authorizations.some((item) => ["pending", "approved", "active", "revocation_pending"].includes(item.status));
  return `<article class="section-card"><div class="section-heading"><span class="section-icon">${icon("server")}</span><div><h3>${escapeHtml(serverTitle(connection))}</h3><p>${escapeHtml(connection.region || "Region unavailable")}</p></div></div>${current.map(renderAuthorization).join("")}${canRequest ? `<form method="post" action="/chatgpt/ssh" class="ssh-enroll"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="connectionId" value="${escapeHtml(connection.id)}"><input type="hidden" name="operation" value="request"><label>Unix account<input name="unixUser" maxlength="64" placeholder="e.g. root" required></label><button class="button button-small" type="submit">Connect SSH ${icon("arrow")}</button></form>` : ""}${historic.length ? `<details class="ssh-history"><summary>Previous connections (${historic.length})</summary>${historic.map(renderAuthorization).join("")}</details>` : ""}</article>`;
};

const eventTitles = {
  "installation.registered": "Server connected",
  "installation.disconnected": "Server disconnected",
  "installation.removed": "Server deleted",
  "server.label_changed": "Server label changed",
  "server.address_changed": "Server address changed",
  "app.server_enabled": "Server turned on for AI apps",
  "app.server_disabled": "Server turned off for AI apps",
  "app.policy_changed": "Permission updated",
  "app.policy_reset": "Permission reset",
  "app.connection_removed": "App connection removed",
  "app.approval_requested": "Approval requested",
  "app.approval_approved": "Request approved",
  "app.approval_denied": "Request blocked",
  "app.approval_expired": "Approval expired",
  "app.approval_consumed": "Approved action used",
};

// Activity types: Cloud events first, then each server's own log.
const categories = {
  websites: ["Websites", "globe"], files: ["Files", "file"], domains: ["Domains", "link"], ssl: ["SSL", "lock"],
  terminal: ["Terminal commands", "terminal"], ssh: ["SSH commands", "key"], git: ["Git", "history"], deploy: ["Deploys and restarts", "refresh"],
  backups: ["Backups", "boxes"], databases: ["Databases", "grid"], cron: ["Cron jobs", "history"], security: ["Security", "shield"],
  env: ["Environment", "settings"], server: ["Server and users", "people"], servers: ["Server connections", "server"],
  apps: ["AI assistants", "chat"], permissions: ["AI permissions", "shield"],
};
const channels = { browser: "Browser", ai: "AI assistant", api: "API", system: "Automatic", cloud: "Panelavo Cloud" };

function timeline(items) {
  return `<ol class="cloud-events">${items.map(({ event, entry, category, server, site, channel, result, at }) => {
    const title = entry ? escapeHtml(entry.summary) : Object.hasOwn(eventTitles, event.type) ? escapeHtml(eventTitles[event.type]) : eventLabel(event);
    const details = [server ? serverTitle(server) : "Account-wide", site, entry?.actor, channels[channel], !entry && event.tool && policyName(event.tool), !entry && event.action].filter(Boolean).join(" · ");
    const failed = result === "failure";
    return `<li${failed ? ' class="event-failed"' : ""}>
      <span class="activity-icon" title="${escapeHtml(categories[category]?.[0] ?? "")}">${icon(categories[category]?.[1] ?? "info")}</span>
      <div class="event-body"><strong>${title}</strong>${failed ? `<span class="badge badge-down">Failed</span>` : ""}<small>${escapeHtml(details)}</small>
        ${entry?.command ? `<code class="event-command">${escapeHtml(entry.command)}</code>` : ""}
        ${failed && entry?.error ? `<small class="event-error">${escapeHtml(entry.error)}</small>` : ""}</div>
      <time datetime="${escapeHtml(at)}">${formatDate(at)}</time>
    </li>`;
  }).join("")}</ol>`;
}

function workspacePage(account, csrf, navActive, title, description, content, actions = "") {
  return layout({ title, description, nav: "dashboard", navActive, account, csrf, bodyClass: "dashboard-main",
    body: `<section class="dashboard-shell"><div class="dashboard-heading">
      <div><h1 class="page-heading">${escapeHtml(title)}</h1>${description ? `<p class="page-subtitle">${escapeHtml(description)}</p>` : ""}</div>
      ${actions}</div>${content}</section>` });
}

export function renderOverview({ account, csrf, connections, items }) {
  const reconnect = connections.find((row) => row.status === "reauthorize");
  const notice = reconnect ? `<div class="attention">${icon("info")}<div>
    <strong>${escapeHtml(serverTitle(reconnect))} needs your approval</strong>
    </div>${renderReconnect(reconnect, csrf)}</div>` : "";
  const rows = connections.map((row) => `<li><a class="overview-row" href="/servers/${pathPart(row.id)}">
    ${icon("server")}<strong>${escapeHtml(serverTitle(row))}</strong>
    <span>${escapeHtml(row.region || "Region unavailable")}</span>${connectionBadge(row)}${icon("chevron")}
  </a></li>`).join("");
  const add = `<a class="button" href="/servers?add=1">${icon("plus")} Add server</a>`;
  return workspacePage(account, csrf, "dashboard", "Dashboard", "", `
    ${notice}
    ${rows ? `<section class="overview-block"><div class="block-heading"><h2>Servers</h2><a href="/servers">View all servers ${icon("arrow")}</a></div>
      <ul class="overview-list">${rows}</ul></section>` : `<section class="first-server"><h2>Connect your first server</h2>
      <div class="hero-actions">${add}<a class="button button-quiet" href="/setup">Resume setup</a></div></section>`}
    <section class="overview-block"><div class="block-heading"><h2>Recent activity</h2><a href="/activity">View all activity ${icon("arrow")}</a></div>
    ${items.length ? timeline(items) : '<p class="empty-inline">Website changes, commands, server connections and AI changes will appear here.</p>'}</section>`,
    rows ? add : "");
}

export function renderActivity({ account, csrf, connections, items, filters = {}, sites = [], more, page, total = 0 }) {
  const f = { category: "", server: "", site: "", result: "", via: "", q: "", ...filters };
  const option = (id, title, value) => `<option value="${escapeHtml(id)}"${id === value ? " selected" : ""}>${escapeHtml(title)}</option>`;
  const params = (extra) => new URLSearchParams(Object.entries({ ...f, ...extra }).filter(([, value]) => value !== "" && value !== undefined));
  const link = (number, label) => `<a class="button button-quiet" href="/activity?${escapeHtml(params({ page: number }))}">${label}</a>`;
  const filtered = Object.values(f).some(Boolean);
  // Quick filters for what people look for most often.
  const quick = [["", "All"], ["files", "Files"], ["domains", "Domains"], ["ssl", "SSL"], ["terminal", "Terminal"], ["ssh", "SSH"], ["deploy", "Deploys"]]
    .map(([id, name]) => `<a class="filter-chip" href="/activity?${escapeHtml(params({ category: id }))}"${f.category === id ? ' aria-current="true"' : ""}>${name}</a>`).join("");
  return workspacePage(account, csrf, "activity", "Activity", "What happened on your servers and websites in the last 90 days, synced every 10 minutes.", `
    <nav class="filter-chips" aria-label="Activity type">${quick}</nav>
    <form class="event-filters" method="get" action="/activity">
      <label class="event-search">Search<input type="search" name="q" value="${escapeHtml(f.q)}" maxlength="200" placeholder="File name, command, domain or person"></label>
      <label>Type<select name="category"><option value="">All types</option>
        ${Object.entries(categories).map(([id, [name]]) => option(id, name, f.category)).join("")}</select></label>
      <label>Server<select name="server"><option value="">All servers</option>
        ${option("account", "Account-wide", f.server)}
        ${connections.map((row) => option(row.id, serverTitle(row) + (row.status === "disconnected" ? " (disconnected)" : ""), f.server)).join("")}</select></label>
      <label>Website<select name="site"><option value="">All websites</option>
        ${[...new Set([...sites, f.site].filter(Boolean))].map((site) => option(site, site, f.site)).join("")}</select></label>
      <label>Result<select name="result"><option value="">Any result</option>${option("success", "Succeeded", f.result)}${option("failure", "Failed", f.result)}</select></label>
      <label>Done from<select name="via"><option value="">Anywhere</option>${Object.entries(channels).map(([id, name]) => option(id, name, f.via)).join("")}</select></label>
      <button class="button">Apply filters</button>${filtered ? '<a href="/activity">Clear</a>' : ""}
    </form>
    ${filtered ? `<p class="event-count">${total} matching ${total === 1 ? "event" : "events"}</p>` : ""}
    ${items.length ? timeline(items) : `<p class="empty-state">${filtered || page > 1 ? 'No matching events. <a href="/activity">Show all activity</a>' : "No activity yet."}</p>`}
    ${page > 1 || more ? `<nav class="hero-actions" aria-label="Activity pages">${page > 1 ? link(page - 1, "Newer") : ""}${more ? link(page + 1, "Older") : ""}</nav>` : ""}`);
}

export function renderSetup({ account, csrf, secured, connected, linked, step }) {
  const steps = [
    ["Protect your account", "Connecting a server requires a passkey or authenticator app.", "/account?next=%2Fsetup", "Set up security", secured],
    ["Connect a server", "Approve the connection in your server’s panel.", "/servers?add=1", "Add server", connected],
    ["Connect an AI assistant", "One connection covers the servers you allow.", "/chatgpt#connect", "Choose an app", linked],
    ["Review permissions", "Choose which servers your apps can reach and when your assistant should ask for approval.", "/permissions", "Review permissions"],
  ];
  const current = steps[step - 1] ? step : steps.findIndex((row) => !row[4]) + 1;
  const [title, description, url, action, done] = steps[current - 1];
  const last = current === steps.length;
  return workspacePage(account, csrf, "", "Set up Panelavo Cloud", "All steps are optional.", `
    <div class="setup-flow">
      <ol>${steps.map(([name, , , , complete], index) => `<li><a href="/setup?step=${index + 1}"${index + 1 === current ? ' aria-current="step"' : ""}>${complete ? icon("check") + '<span class="sr-only">Completed</span>' : `<span class="step-index">${index + 1}</span>`} ${name}</a></li>`).join("")}</ol>
      <section><h2>${title}</h2><p>${description}</p>
        ${done ? `<p>${icon("check")} Already set up</p>` : `<a class="button" href="${url}" target="_blank" rel="noopener">${action} ${icon("external")}</a><p>Opens in a new tab.</p>`}
        <div class="setup-actions">
          ${current > 1 ? `<a href="/setup?step=${current - 1}">Back</a>` : ""}
          ${!done ? `<a href="${last ? "/dashboard" : "/setup?step=" + (current + 1)}">Skip this step</a>` : ""}
          ${!last ? `<a class="button button-quiet" href="/setup?step=${current + 1}">Next ${icon("arrow")}</a>` : ""}
        </div>
      </section>
    </div>`, '<a class="button button-quiet" href="/dashboard">Go to dashboard</a>');
}

export function renderPermissions({ account, csrf, connections = [], aiServers = connections, policies = [], saved, policyError }) {
  const scopedPolicies = account ? policies.map((item) => item.accountId ? item : { ...item, accountId: account.id }) : [];
  const policySetting = (serverId, tool, action = null) => getPolicySetting({ policies: scopedPolicies, accountId: account?.id, serverId, tool, action });
  const defaultCards = [
    ["$read", "Ordinary reads", "Server and website information.", "eye"],
    ["$write", "Changes", "Files, releases and website operations.", "pencil"],
    ["$sensitive", "Sensitive actions", "Administration and sensitive information.", "shield"],
    ["$ssh", "Account SSH", "Blocked until an exact Unix account is connected.", "terminal"],
  ].map(([tool, label, description, glyph]) => {
    const setting = policySetting(null, tool);
    return renderPolicyForm({ csrf, tool, label, description, glyph, mode: setting.mode, setting, focusTarget: true });
  }).join("");
  const serverPolicies = connections.map((connection) => {
    const overrides = scopedPolicies.filter((item) => item.serverId === connection.id);
    const actionOverrides = overrides.filter((item) => item.action);
    const serverDefaults = [
      ["$read", "Ordinary reads", "Server and website information.", "eye"],
      ["$write", "Changes", "Files, releases and website operations.", "pencil"],
      ["$sensitive", "Sensitive actions", "Administration and sensitive information.", "shield"],
      ["$ssh", "Account SSH", "Requires an approved Unix account.", "terminal"],
    ].map(([tool, label, description, glyph]) => {
      const setting = policySetting(connection.id, tool);
      return renderPolicyForm({ csrf, serverId: connection.id, tool, label, description, glyph, mode: setting.mode, setting, focusTarget: true });
    }).join("");
    return `<details class="server-policy-row"><summary class="server-policy-summary"><span class="section-icon">${icon("server")}</span><span class="server-summary-main"><strong>${escapeHtml(serverTitle(connection))}</strong><span class="server-summary-meta">${escapeHtml(connection.region || "Region unavailable")} · ${escapeHtml(connection.remoteUser?.username || "Linked account")}</span></span><span class="policy-count">${overrides.length ? `${overrides.length} overrides` : "Uses defaults"}</span></summary>
      <div class="server-defaults"><div class="subsection-heading"><div><strong>Server defaults</strong><small>Override the account defaults for this server.</small></div></div><div class="access-grid">${serverDefaults}</div></div>
      ${renderAdvancedPermissions({ account, csrf, policies: scopedPolicies, serverId: connection.id })}
      ${actionOverrides.length ? `<details class="saved-action-overrides"><summary>Saved operation overrides <span class="policy-count">${actionOverrides.length}</span></summary><div class="access-grid override-list">${actionOverrides.map((item) => renderPolicyForm({ csrf, serverId: connection.id, tool: item.tool, action: item.action || "", mode: item.mode, label: policyName(item.tool), description: `Operation: ${item.action}`, setting: policySetting(connection.id, item.tool, item.action) })).join("")}</div></details>` : ""}
      <details class="help-details"><summary>${icon("plus")} Add an action override</summary><form method="post" action="/chatgpt/access-policy" class="stack-form" data-policy-form><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="serverId" value="${escapeHtml(connection.id)}"><label>Feature<select name="tool" required>${renderPolicyToolOptions()}</select></label><label>Operation <span class="field-hint">Optional</span><input name="action" maxlength="80" placeholder="e.g. update or delete"></label>${modeControl("ask", "Feature")}${sshRiskWarning}<div class="policy-save"><small data-unsaved hidden>Unsaved changes</small><button class="button button-small" type="submit">Save override</button></div></form></details>
      <details class="help-details"><summary>${icon("shield")} Administration consent</summary><p>Renew on the native server when this connection needs permission-controlled administration. The local account must still have the required role.</p><form method="post" action="/servers/connect"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="origin" value="${escapeHtml(connection.origin)}"><input type="hidden" name="administration" value="1"><button class="button button-small button-quiet" type="submit">Renew administration consent ${icon("external")}</button></form></details></details>`;
  }).join("");
  const serverAccess = aiServers.map((connection) => {
    const on = connection.aiAccess !== false;
    return `<article class="app-row"><span class="avatar app-avatar">${icon("server")}</span><div class="app-meta"><strong>${escapeHtml(serverTitle(connection))}</strong><small>${escapeHtml(connection.region || "Region unavailable")}${on ? "" : " · Hidden from AI apps"}</small></div><span class="status-chip ${on ? "status-active" : "status-neutral"}">${on ? "On" : "Off"}</span><form method="post" action="/chatgpt/server-access" class="inline-form"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="connectionId" value="${escapeHtml(connection.id)}"><input type="hidden" name="aiAccess" value="${on ? "off" : "on"}"><button class="button button-small button-quiet" type="submit" aria-label="${on ? "Turn off" : "Turn on"} AI access to ${escapeHtml(serverTitle(connection))}">${on ? "Turn off" : "Turn on"}</button></form></article>`;
  }).join("");
  return workspacePage(account, csrf, "permissions", "Permissions", "", `
    ${saved ? '<div class="alert alert-success" role="status" data-policy-saved>Permissions saved.</div>' : ""}
    ${policyError ? `<div class="alert alert-error" role="alert">${escapeHtml(policyError)}</div>` : ""}
    <section class="workspace-sections" data-panel="permissions" id="permissions"><div class="section-card"><div class="section-heading"><span class="section-icon">${icon("server")}</span><div><h2>Servers AI apps can use</h2><p>New servers are included by default. Turning one off hides it from all AI apps.</p></div></div><div class="app-list">${serverAccess || '<div class="empty-state"><p>No connected servers.</p><a href="/servers">Add a server</a></div>'}</div></div><div class="section-card"><div class="section-heading"><span class="section-icon">${icon("settings")}</span><div><h2>Default app access</h2><p>Server and action overrides take priority.</p></div></div><div class="access-grid">${defaultCards}</div>${renderAdvancedPermissions({ account, csrf, policies: scopedPolicies })}<details class="help-details"><summary>${icon("info")} How permissions work</summary><p>Permitted tells the assistant to carry out your request without asking again, while still working carefully and asking if something is unclear. Ask tells the assistant to ask you in the conversation before invoking the action. Blocked is enforced by Panelavo and prevents execution. These are app instructions, not per-action approval switches. Live local rights, OAuth and administration consent, MFA, and SSH enrollment still apply; these settings cannot grant rights your local account lacks. Unknown actions introduced by updates default to Ask. Local browser actions are unchanged.</p></details></div><div class="section-card"><div class="section-heading"><span class="section-icon">${icon("server")}</span><div><h2>Server overrides</h2></div></div><div class="server-policy-list">${serverPolicies || '<div class="empty-state"><p>Connect a server to add overrides.</p><a href="/servers">View servers</a></div>'}</div></div></section>`);
}

export function renderSshAccess({ account, csrf, accountSsh, sshMessage }) {
  return workspacePage(account, csrf, "ssh", "SSH access", "", `
    ${sshMessage ? `<div class="alert" role="status">${escapeHtml(sshMessage)}</div>` : ""}
    <section class="workspace-sections" id="ssh"><div class="section-card"><div class="section-heading"><span class="section-icon">${icon("key")}</span><div><h2>Account SSH</h2><p>Approve each Unix account on its server before AI apps can use SSH.</p></div><a class="button button-small button-quiet" href="/permissions">${icon("settings")} Permissions</a></div><details class="help-details"><summary>${icon("shield")} SSH access &amp; revocation</summary><p>SSH is blocked until enrolled and approved by a live local Super Admin. Commands have the Unix account’s full access; root commands can bypass finer tool restrictions. Cloud stores an encrypted dedicated key and never shows it to AI apps. Revocation blocks new commands immediately. Key cleanup can remain pending when a server is unavailable; a running command may continue.</p></details></div><div class="ssh-grid">${accountSsh.length ? accountSsh.map((model) => renderAccountSshCard(model, csrf)).join("") : '<div class="empty-state"><p>No connected servers.</p><a href="/servers">Add a server</a></div>'}</div></section>`);
}

export function renderChatgpt({ account, csrf = "", grants = [], disconnected = false } = {}) {
  const pluginUrl = "https://chatgpt.com/plugins/plugin_asdk_app_6ad9e642f51c81918c03b0400228f5dc";
  const setupHelp = `<details class="help-details"><summary>${icon("info")} Access and privacy</summary>
    <p>Apps can reach current and future servers unless you disable them in <a href="/permissions">Permissions</a>. Each server checks your access. Apps never receive local passwords, MFA codes or SSH private keys.</p>
    <a href="/privacy">Privacy details ${icon("arrow")}</a></details>`;
  const mcpUrl = `${cloudOrigin}/mcp`;
  const copyField = (value, label) => `<button type="button" class="copy-field" data-copy="${escapeHtml(value)}" aria-label="${escapeHtml(label)}"><code>${escapeHtml(value)}</code><span class="copy-field-action">${icon("copy")}<span data-copy-label>Copy</span></span></button>`;
  const stepText = (text) => textParts(text).map((part) => part.kind === "bold" ? `<strong>${escapeHtml(part.text)}</strong>` : part.kind === "code" ? `<code>${escapeHtml(part.text)}</code>` : escapeHtml(part.text)).join("");
  const stepLink = ({ label, href }) => `<p class="setup-link"><a class="button button-small" href="${escapeHtml(href)}"${href.startsWith("https:") ? ' target="_blank"' : ""} rel="noopener noreferrer">${escapeHtml(label)} ${icon("external")}</a></p>`;
  const appGlyph = (id) => ["claude-code", "codex", "gemini"].includes(id) ? "terminal" : id === "other" ? "link" : "chat";
  const connectSetup = `<div class="section-card connect-setup" id="connect" data-copy-root><div class="section-heading"><span class="section-icon">${icon("link")}</span><div><h2>Connect an AI app</h2><p>Apps can access current and future servers. ${account ? '<a href="/permissions">Manage permissions</a>' : ""}</p></div></div>
      ${connectApps(mcpUrl).map((app) => `<details class="connect-app" name="connect-app" id="${app.id}"><summary>${icon(appGlyph(app.id))}<strong>${escapeHtml(app.name)}</strong><small>${escapeHtml(app.hint)}</small></summary><ol class="setup-steps">${app.steps.map((step) => `<li>${stepText(step.text)}${step.link ? stepLink(step.link) : ""}${step.copy ? copyField(step.copy, `Copy for ${app.name}`) : ""}</li>`).join("")}</ol>${app.note ? `<p class="form-note">${stepText(app.note)}</p>` : ""}${app.id === "chatgpt" ? `<p class="form-note">Were you given access to the private Panelavo plugin? <a href="${pluginUrl}" target="_blank" rel="noopener noreferrer">Open it in ChatGPT</a> and choose Connect.</p>` : ""}</details>`).join("")}
      <details class="help-details"><summary>${icon("info")} Automatic issue reports</summary><p>Your assistant submits a short report about bugs or missing features. Reports exclude files, passwords and chat history. Tell your assistant to stop reporting to opt out.</p></details>
      <p class="copy-feedback" data-copy-status role="status" aria-live="polite"></p></div>`;
  return layout({
    title: "AI assistants", description: "Use Panelavo in ChatGPT, Codex, Claude, Claude Code, Cursor, VS Code and other AI apps, with app permissions and authorized SSH connections.",
    nav: account ? "dashboard" : "public", navActive: "chatgpt", account, csrf, bodyClass: account ? "dashboard-main" : "",
    body: `<section class="${account ? "dashboard-shell" : "page-shell"}"><div class="dashboard-heading"><div><h1 class="page-heading">AI assistants</h1></div>${account ? (grants.length ? `<a class="button" href="#connect">${icon("plus")} Connect another app</a>` : "") : ""}</div>
      ${disconnected ? '<div class="alert alert-success" role="status">App disconnected.</div>' : ""}
      ${account ? `<section class="workspace-sections" id="overview">${grants.length ? `<div class="section-card"><div class="section-heading"><span class="section-icon">${icon("link")}</span><div><h2>Connected apps</h2></div></div><div class="app-list">${grants.map((grant) => `<article class="app-row"><span class="avatar app-avatar">${icon("chat")}</span><div class="app-meta"><strong>${escapeHtml(grant.clientName || "Connected app")}</strong>${grant.createdAt ? `<small>Connected ${formatDate(grant.createdAt)}</small>` : ""}${Number(grant.capabilityRevision || 1) < 2 ? '<small class="consent-note">Reconnect this app to review administration and Account SSH access.</small>' : ''}<details class="app-connection-details"><summary>Connection details</summary><p>Expires ${formatDate(grant.expiresAt)}. Disconnecting leaves server connections and local logins available.</p><form method="post" action="/plugin/oauth/disconnect"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="grantId" value="${escapeHtml(grant.id)}"><button class="button button-small button-danger" type="submit">Disconnect app</button></form></details></div><span class="status-chip status-active">Connected</span></article>`).join("")}</div></div>` : ""}
      ${connectSetup}
      <details class="help-details" data-copy-root><summary>${icon("chat")} Example prompts</summary>
        <div class="quick-prompts">${["List my servers and websites.", "Check server status.", "Help me choose a server."].map((prompt) => `<button type="button" class="prompt-chip" data-copy="${escapeHtml(prompt)}">${icon("copy")}<span data-copy-label>${escapeHtml(prompt)}</span></button>`).join("")}</div>
        <p class="copy-feedback" data-copy-status role="status" aria-live="polite"></p>
      </details>${setupHelp}</section>` : `${connectSetup}<div class="section-card public-connect">${setupHelp}</div>`}
    </section>`,
  });
}

export function renderLogin({ error, success, next = "/dashboard" } = {}) {
  const returnTo = String(next || "/dashboard");
  return layout({
    title: "Sign in",
    description: "Sign in to your private Panelavo Cloud account.",
    bodyClass: "auth-main",
    navActive: "login",
    next: returnTo,
    body: `<section class="auth-wrap"><div class="auth-card"><h1>Sign in</h1>
      ${error ? `<div class="alert alert-error" role="alert">${escapeHtml(error)}</div>` : ""}${success ? `<div class="alert alert-success" role="status">${escapeHtml(success)}</div>` : ""}
      <div class="passkey-signin" data-passkey="signin" data-next="${escapeHtml(returnTo)}" hidden><button class="button button-wide" type="button">${icon("passkey")} Sign in with a passkey</button><p class="passkey-message" role="alert" hidden></p><p class="or-line"><span>or use your password</span></p></div>
      <form method="post" action="/login" class="stack-form">
        <input type="hidden" name="next" value="${escapeHtml(returnTo)}">
        <div class="field-row"><label for="username">Username</label><input id="username" name="username" autocomplete="username" required maxlength="120"></div>
        <div class="field-row"><label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" required></div>
        <button class="button button-wide button-quiet" type="submit">Sign in</button>
      </form><p class="form-note"><a href="/forgot-password">Forgot your password?</a></p><p class="form-note">New to Panelavo Cloud? <a href="/signup?next=${encodeURIComponent(returnTo)}">Create an account</a>.</p></div></section>`,
  });
}

// The second sign-in step, shown only when this browser has not passed it before.
export function renderLoginVerify({ error, next = "/dashboard", codes = false, passkeys = false } = {}) {
  const returnTo = String(next || "/dashboard");
  const passkeyBlock = passkeys ? `<div class="passkey-signin" data-passkey="signin" data-next="${escapeHtml(returnTo)}" hidden><button class="button button-wide" type="button">${icon("passkey")} Use your passkey</button><p class="passkey-message" role="alert" hidden></p><p class="or-line"><span>or enter a code</span></p></div>` : "";
  const label = codes ? "Code from your authenticator app" : "Recovery code";
  const hint = codes ? "Or one of your recovery codes" : "One of the codes you saved when you added a passkey";
  return layout({
    title: "Confirm sign-in",
    description: "Confirm your sign-in to Panelavo Cloud.",
    bodyClass: "auth-main",
    navActive: "login",
    next: returnTo,
    body: `<section class="auth-wrap"><div class="auth-card"><h1>Confirm it’s you</h1>
      <p>This browser has not been used with your account before.</p>
      ${error ? `<div class="alert alert-error" role="alert">${escapeHtml(error)}</div>` : ""}
      ${passkeyBlock}
      <form method="post" action="/login/verify" class="stack-form">
        <input type="hidden" name="next" value="${escapeHtml(returnTo)}">
        <div class="field-row"><label for="mfa-code">${label} <span class="field-hint">${hint}</span></label><input id="mfa-code" name="mfaCode" autocomplete="one-time-code" ${codes ? 'inputmode="numeric" ' : ""}maxlength="11" required autofocus></div>
        <label class="check-row"><input type="checkbox" name="remember" value="1" checked> Trust this browser for 90 days</label>
        <button class="button button-wide${passkeys ? " button-quiet" : ""}" type="submit">Continue</button>
      </form><p class="form-note"><a href="/login?next=${encodeURIComponent(returnTo)}">Start again</a></p></div></section>`,
  });
}

export function renderForgotPassword() {
  return layout({
    title: "Forgot password",
    description: "Reset your Panelavo Cloud password from one of your servers.",
    bodyClass: "auth-main",
    navActive: "login",
    body: `<section class="auth-wrap"><div class="auth-card"><h1>Reset your password</h1>
      <p>A reset link comes from one of the servers connected to your account, so only someone who controls that server can get it.</p>
      <ol class="mfa-steps"><li>Sign in to the server over SSH as <code>root</code> or as the panel user <code>panelavo</code>.</li><li>Run this, with your Panelavo Cloud username:<pre><code>panelavo-cloud-password-reset your-username</code></pre></li><li>Open the link it prints within 15 minutes and choose a new password.</li></ol>
      <p class="form-note">On a server installed before this command existed, run <code>bash /home/panelavo/htdocs/panel.*/scripts/panelavo-cloud-password-reset your-username</code>.</p>
      <p class="form-note">Your authenticator app or passkey still applies after the reset. <a href="/login">Back to sign in</a></p></div></section>`,
  });
}

export function renderResetPassword({ server = "", username = "", code = "", invalid = false, error } = {}) {
  const body = invalid
    ? `<p>This reset link is incomplete. Copy the whole link the server printed, or run the command again.</p><p class="form-note"><a href="/forgot-password">How to get a reset link</a></p>`
    : `${error ? `<div class="alert alert-error" role="alert">${escapeHtml(error)}</div>` : ""}<p>Account <strong>${escapeHtml(username)}</strong>, confirmed by <strong>${escapeHtml(server.replace(/^https:\/\//, ""))}</strong>. Every other sign-in ends.</p>
      <form method="post" action="/reset-password" class="stack-form">
        <input type="hidden" name="server" value="${escapeHtml(server)}"><input type="hidden" name="user" value="${escapeHtml(username)}"><input type="hidden" name="code" value="${escapeHtml(code)}">
        <input type="text" name="username" value="${escapeHtml(username)}" autocomplete="username" hidden>
        <div class="field-row"><label for="new-password">New password <span class="field-hint">At least 12 characters</span></label><input id="new-password" name="password" type="password" autocomplete="new-password" required minlength="12" maxlength="128"></div>
        <div class="field-row"><label for="new-password-again">New password again</label><input id="new-password-again" name="passwordAgain" type="password" autocomplete="new-password" required minlength="12" maxlength="128"></div>
        <button class="button button-wide" type="submit">Change password</button>
      </form>`;
  return layout({
    title: "Choose a new password",
    description: "Reset your Panelavo Cloud password.",
    bodyClass: "auth-main",
    navActive: "login",
    body: `<section class="auth-wrap"><div class="auth-card"><h1>Choose a new password</h1>${body}</div></section>`,
  });
}

export function renderSignup({ error, next = "/dashboard" } = {}) {
  const returnTo = String(next || "/dashboard");
  return layout({
    title: "Create account",
    description: "Create your private Panelavo Cloud account.",
    bodyClass: "auth-main",
    navActive: "signup",
    next: returnTo,
    body: `<section class="auth-wrap"><div class="auth-card"><h1>Create your account</h1>
      ${error ? `<div class="alert alert-error" role="alert">${escapeHtml(error)}</div>` : ""}
      <form method="post" action="/signup" class="stack-form">
        <input type="hidden" name="next" value="${escapeHtml(returnTo)}">
        <div class="field-row"><label for="displayName">Your name</label><input id="displayName" name="displayName" autocomplete="name" required maxlength="100"></div>
        <div class="field-row"><label for="username">Username <span class="field-hint">Use 3 or more characters or an email address.</span></label><input id="username" name="username" autocomplete="username" required minlength="3" maxlength="64"></div>
        <div class="field-row"><label for="password">Password <span class="field-hint">At least 12 characters. Do not reuse a server password.</span></label><input id="password" name="password" type="password" autocomplete="new-password" required minlength="12"></div>
        <button class="button button-wide" type="submit">Create account</button>
      </form><p class="form-note">Already have an account? <a href="/login?next=${encodeURIComponent(returnTo)}">Sign in</a>.</p></div></section>`,
  });
}

export function renderAppApproval({ account = {}, csrf = "", opaque = "", approval } = {}) {
  return layout({
    title: "Review app action",
    navActive: "chatgpt",
    description: "Approve one exact Panelavo app action.",
    nav: "dashboard",
    account,
    csrf,
    bodyClass: "auth-main",
    body: `<section class="auth-wrap"><div class="auth-card authorization-card"><span class="auth-icon">${icon("shield")}</span><h1>${approval ? "Review this exact action" : "Approval unavailable"}</h1>${approval ? `<p><strong>${escapeHtml(approval.clientName || "Connected app")}</strong> requests:</p><p><strong>${escapeHtml(approval.tool)}</strong>${approval.action ? ` · ${escapeHtml(approval.action)}` : ""}</p><p>${escapeHtml(serverTitle(approval.server || {}))} · ${escapeHtml(approval.server?.region || "Region unavailable")}</p>${approval.reviewFields?.length ? `<dl>${approval.reviewFields.map((item) => `<dt>${escapeHtml(item.label)}</dt><dd><code>${escapeHtml(item.value)}</code></dd>`).join("")}</dl>` : ""}<p>This approval expires in two minutes and can be used once. Panelavo rechecks your policy, app credential, server connection and exact arguments before the action runs.</p><form method="post" action="/chatgpt/approvals/${escapeHtml(opaque)}"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><button class="button" name="decision" value="approve">Allow once</button><button class="button button-secondary" name="decision" value="deny">Block this request</button></form>` : '<div class="alert alert-error">This request expired, was already used, or does not belong to your account.</div>'}<a class="back-link" href="/chatgpt">Back to AI assistants</a></div></section>`,
  });
}

export function renderNativeApproval({ account, csrf, opaque, approval, result }) {
  const fields = approval ? [
    ["Server", [approval.nickname, approval.serverIp].filter(Boolean).join(" · ")],
    ["Website", approval.domain], ["Tool", approval.tool], ["Area", approval.section],
    ["Action", approval.action || approval.operation],
    ["Password protection", approval.enabled === null ? null : approval.enabled ? "Enable" : "Disable"],
    ["Expires", formatDate(approval.expiresAt)],
  ].filter(([, value]) => value !== null && value !== undefined && value !== "") : [];
  const complete = result === "approve" ? "Approval recorded. Return to your chat to resume this exact action before it expires. Nothing has run yet." : result === "deny" ? "Request declined. Nothing was run." : result === "cancel" ? "Request cancelled. Nothing was run." : null;
  return layout({ title: "Confirm website action", description: "Review one exact website action.", nav: "dashboard", navActive: "chatgpt", account, csrf, bodyClass: "auth-main", body: `<section class="auth-wrap"><div class="auth-card authorization-card"><span class="auth-icon">${icon("shield")}</span><h1>${complete ? "Decision saved" : approval ? "Confirm this website action" : "Confirmation unavailable"}</h1>${complete ? `<p>${escapeHtml(complete)}</p>` : approval ? `<dl>${fields.map(([label, value]) => `<dt>${escapeHtml(label)}</dt><dd><code>${escapeHtml(value)}</code></dd>`).join("")}</dl><p>Credentials and other private argument values are hidden. This approval applies only to the original request and can be used once.</p><form method="post" action="/chatgpt/native-approvals/${escapeHtml(opaque)}"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><label><input type="checkbox" name="confirm" value="yes" required> I approve this exact action</label>${approval.phrase ? `<label>Type <strong>${escapeHtml(approval.phrase)}</strong> exactly<input type="text" name="confirmation" autocomplete="off" required></label>` : ""}<div class="actions"><button class="button" name="decision" value="approve">Approve once</button><button class="button button-secondary" name="decision" value="deny" formnovalidate>Decline</button><button class="button button-secondary" name="decision" value="cancel" formnovalidate>Cancel</button></div></form>` : '<p>This link is no longer valid for your account. Check your chat to see whether the action already ran.</p>'}<a class="back-link" href="/chatgpt">Back to app settings</a></div></section>` });
}

const badge = (status) => {
  const normalized = String(status || "active").toLowerCase();
  return `<span class="badge badge-${escapeHtml(normalized)}"><span></span>${escapeHtml(normalized === "reauthorize" ? "Reconnect required" : normalized.replaceAll("_", " "))}</span>`;
};

const serverStates = { online: ["active", "Online"], offline: ["down", "Offline"], panel_down: ["down", "Panel not responding"], certificate: ["down", "Certificate problem"] };
const stateBadge = (state, checkedAt = null) => serverStates[state] ? `<span class="badge badge-${serverStates[state][0]}"${checkedAt ? ` title="Checked ${formatDate(checkedAt)}"` : ""}><span></span>${serverStates[state][1]}</span>` : "";
// The state from the last background sync (every ten minutes); pages never ping servers.
const connectionBadge = (connection) => ["disconnected", "reauthorize"].includes(connection.status)
  ? badge(connection.status)
  : stateBadge(connection.state, connection.stateCheckedAt) || '<span class="badge badge-unknown" title="Not checked yet. Panelavo Cloud checks every server every ten minutes."><span></span>Pending</span>';
const serverDown = (connection) => connection.status === "active" && ["offline", "panel_down", "certificate"].includes(connection.state);
const uptimeText = (connection) => {
  const value = connection.uptime?.percent?.month;
  return Number.isFinite(value) ? `${value >= 99.995 ? "100" : value.toFixed(2)}%` : "Not recorded yet";
};
const versionText = (connection) => {
  const old = connection.version && connection.lastCheckedAt && Date.now() - Date.parse(connection.lastCheckedAt) > 86_400_000;
  return `<span data-server-version>${escapeHtml(connection.version || "Unknown")}${old ? ` on ${formatDate(connection.lastCheckedAt).split(",")[0]}` : ""}</span>`;
};

const eventLabel = (event) => {
  if (
    event.type === "version_changed" ||
    event.type === "installation.version_changed"
  ) {
    if (event.fromVersion && event.version)
      return `Version changed from ${escapeHtml(event.fromVersion)} to ${escapeHtml(event.version)}`;
    return `Version changed${event.version ? ` to ${escapeHtml(event.version)}` : ""}`;
  }
  if (event.type === "registered" || event.type === "installation.registered")
    return `Installation registered${event.version ? ` with version ${escapeHtml(event.version)}` : ""}`;
  if (
    event.type === "disconnected" ||
    event.type === "installation.disconnected"
  )
    return "Reporting disconnected";
  if (event.type === "retired" || event.type === "installation.retired")
    return "Installation retired";
  if (event.type === "activated" || event.type === "installation.active")
    return "Installation reactivated";
  if (
    event.type === "address_changed" ||
    event.type === "installation.address_changed"
  ) {
    if (event.fromIp && event.toIp)
      return `Server IP changed from ${escapeHtml(event.fromIp)} to ${escapeHtml(event.toIp)}`;
    return `Server IP recorded${event.toIp ? ` as ${escapeHtml(event.toIp)}` : ""}`;
  }
  if (event.type === "site.restarted") return `Restarted ${escapeHtml(event.domain || "a website")} from Panelavo Cloud`;
  return escapeHtml(String(event.type || "Activity").replaceAll("_", " "));
};

const renderEvents = (events = []) => {
  if (!events.length)
    return '<p class="empty-inline">No history recorded yet.</p>';
  return `<ol class="timeline">${events
    .slice()
    .sort(
      (a, b) =>
        new Date(b.at || b.createdAt || 0) - new Date(a.at || a.createdAt || 0),
    )
    .map(
      (event) =>
        `<li><span class="timeline-dot"></span><div><strong>${eventLabel(event)}</strong><time>${formatDate(event.at || event.createdAt)}</time></div></li>`,
    )
    .join("")}</ol>`;
};

const renderInstallation = (installation, csrf) => {
  const id = pathPart(installation.id);
  const status = String(installation.status || "active").toLowerCase();
  const nextStatus = status === "active" ? "retired" : "active";
  return `<article class="installation-card"><div class="installation-top"><div class="installation-title"><span class="mini-icon">${icon("server")}</span><div><h4>${escapeHtml(installation.serverIp || "Waiting for server IP")}</h4><div class="server-location"><span class="region-name">${escapeHtml(installation.region || "Region unavailable")}</span><span class="estimate-cue">Server region · IP estimate</span></div><code title="Random installation ID">Installation ID ${escapeHtml(installation.id || "")}</code></div></div>${badge(status)}</div>
    <dl class="facts"><div><dt>Current version</dt><dd>${escapeHtml(installation.version || "Unknown")}</dd></div><div><dt>Registered</dt><dd>${formatDate(installation.registeredAt || installation.createdAt)}</dd></div><div><dt>Last report received</dt><dd>${formatDate(installation.lastSeenAt || installation.lastReportedAt)}</dd></div></dl>
    <details class="history"><summary>Version and registration history</summary>${renderEvents(installation.events)}</details>
    ${
      status === "disconnected"
        ? '<p class="disconnected-note">Reporting was disconnected on this installation. To report again, enable registration there with a new one-use code.</p>'
        : `<form method="post" action="/admin/installations/${id}/status" class="compact-action"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="status" value="${nextStatus}"><button class="button button-quiet" type="submit">${nextStatus === "retired" ? "Retire and pause incoming reports" : "Accept incoming reports again"}</button></form>`
    }
  </article>`;
};

const renderClient = (client, csrf) => {
  const id = pathPart(client.id);
  const installs = Array.isArray(client.installations)
    ? client.installations
    : [];
  return `<article class="client-card" id="client-${id}"><div class="client-head"><div><div class="title-row"><h3>${escapeHtml(client.name || "Unnamed client")}</h3>${badge(client.status || "active")}</div><p>${escapeHtml(client.reference || "No internal reference")}${client.contact ? ` · ${escapeHtml(client.contact)}` : ""}</p></div><span class="count-pill">${installs.length} installation${installs.length === 1 ? "" : "s"}</span></div>
    ${client.notes ? `<p class="client-notes">${escapeHtml(client.notes)}</p>` : ""}
    <div class="client-actions"><form method="post" action="/admin/clients/${id}/invites"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><button class="button button-small" type="submit">${icon("plus")} Create one-use registration code</button></form>
      <details class="edit-details"><summary>Edit client</summary><form method="post" action="/admin/clients/${id}" class="grid-form"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><label>Name<input name="name" required maxlength="100" value="${escapeHtml(client.name)}"></label><label>Reference<input name="reference" maxlength="100" value="${escapeHtml(client.reference)}"></label><label>Contact<input name="contact" maxlength="160" value="${escapeHtml(client.contact)}"></label><label>Status<select name="status"><option value="active"${client.status !== "retired" ? " selected" : ""}>Active</option><option value="retired"${client.status === "retired" ? " selected" : ""}>Retired</option></select></label><label class="full">Notes<textarea name="notes" maxlength="4000" rows="3">${escapeHtml(client.notes)}</textarea></label><button class="button button-small" type="submit">Save changes</button></form></details>
    </div>
    <section class="installations" aria-label="Installations for ${escapeHtml(client.name)}">${installs.length ? installs.map((item) => renderInstallation(item, csrf)).join("") : '<div class="empty-small"><strong>No installations yet</strong><span>Create a one-use code, then enter it in the client server’s Panelavo settings.</span></div>'}</section>
    <details class="danger-zone"><summary>Delete client and history</summary><div><p>Permanently removes this client, its installation records and version history.</p><form method="post" action="/admin/clients/${id}/delete"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><button class="button button-danger" type="submit">Delete client and history</button></form></div></details>
  </article>`;
};

function renderLegacyDashboard(model = {}) {
  const clients = Array.isArray(model.clients) ? model.clients : [];
  const csrf = model.csrf || "";
  const installationCount = clients.reduce(
    (total, client) => total + (client.installations?.length || 0),
    0,
  );
  const activeCount = clients.reduce(
    (total, client) =>
      total +
      (client.installations || []).filter(
        (item) => (item.status || "active") === "active",
      ).length,
    0,
  );
  const summary = model.summary || {};
  const invite = model.invite;
  const inviteClient = invite
    ? clients.find((client) => String(client.id) === String(invite.clientId))
    : undefined;
  return layout({
    title: "Registry dashboard",
    description: "Private Panelavo client and installation history.",
    nav: "dashboard",
    csrf,
    bodyClass: "dashboard-main",
    body: `<section class="dashboard-shell"><div class="dashboard-heading"><div><h1>Clients and installations</h1><p>Optional version reports, support history and nothing that can access a server.</p></div><details class="new-client"${clients.length ? "" : " open"}><summary class="button">${icon("plus")} Add client</summary><form method="post" action="/admin/clients" class="grid-form pop-form"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><label>Name<input name="name" required maxlength="100"></label><label>Reference<input name="reference" maxlength="100"></label><label>Contact<input name="contact" maxlength="160"></label><label class="full">Notes<textarea name="notes" maxlength="4000" rows="3"></textarea></label><button class="button button-small" type="submit">Save client</button></form></details></div>
      ${model.flash ? `<div class="alert ${model.flash.type === "error" ? "alert-error" : "alert-success"}" role="status">${escapeHtml(model.flash.message || model.flash)}</div>` : ""}
      ${invite ? `<section class="invite-banner" aria-labelledby="invite-title"><div><span class="eyebrow">Shown once</span><h2 id="invite-title">Registration code for ${escapeHtml(invite.clientName || inviteClient?.name || "client")}</h2><p>Enter this code in that server’s Panelavo settings before ${formatDate(invite.expiresAt)}. It can register one installation and cannot access the server.</p></div><code>${escapeHtml(invite.code)}</code></section>` : ""}
      <section class="stats" aria-label="Registry summary"><article>${icon("people")}<div><strong>${escapeHtml(summary.clients ?? clients.length)}</strong><span>Clients</span></div></article><article>${icon("server")}<div><strong>${escapeHtml(summary.installations ?? installationCount)}</strong><span>Installations</span></div></article><article>${icon("check")}<div><strong>${escapeHtml(summary.active ?? activeCount)}</strong><span>Active reporters</span></div></article></section>
      <div class="privacy-strip">${icon("shield")}<p><strong>Passive registration boundary:</strong> reporting credentials can submit installation metadata only and cannot access or manage a server.</p><a href="/privacy">Full privacy details</a></div>
      <section class="client-list" aria-live="polite">${clients.length ? clients.map((client) => renderClient(client, csrf)).join("") : '<div class="empty-state"><span class="empty-icon">' + icon("people") + "</span><h2>No clients yet</h2><p>Add your first client to create a one-use registration code.</p></div>"}</section>
    </section>`,
  });
}

const connectionOrigin = (connection) =>
  connection?.origin || connection?.panelOrigin || "";

const serverTitle = (connection, fallback = "IP address unavailable") => {
  const ip = connection?.serverIp || fallback;
  return connection?.nickname || ip;
};

const renderReconnect = (connection, csrf, quiet = false) => {
  const id = pathPart(connection.id);
  return `<form method="post" action="/servers/${id}/reconnect" aria-labelledby="reconnect-${id}"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><button id="reconnect-${id}" class="button button-small${quiet ? " button-quiet" : ""}" type="submit">Reconnect server</button></form>`;
};

const renderConnectionCard = (connection, csrf) => {
  const id = pathPart(connection.id);
  const origin = safeHttps(connectionOrigin(connection));
  const manager = managerUrl(connection);
  const remoteUser = connection.remoteUser || {};
  const disconnected = connection.status === "disconnected";
  const reconnectRequired = connection.status === "reauthorize";
  const serverIp = connection.serverIp || "Waiting for server IP";
  const searchText = [serverIp, connection.nickname, connection.region, origin, connection.version, remoteUser.username, remoteUser.panelRole].filter(Boolean).join(" ");
  const primaryAction = disconnected || reconnectRequired
    ? renderReconnect(connection, csrf)
    : `${manager ? `<a class="button button-small" href="${escapeHtml(manager)}" target="_blank" rel="noopener noreferrer">Open in panel ${icon("external")}</a>` : ""}<a class="button button-small button-quiet" href="/servers/${id}">Overview</a>`;
  return `<article class="server-card" data-filter-item data-search="${escapeHtml(searchText)}"><div class="server-card-head"><div class="server-identity" aria-label="${escapeHtml(serverTitle(connection, "Waiting for server IP"))}"><div><div class="server-name-row"><h2><a href="/servers/${id}" aria-label="Overview of ${escapeHtml(serverTitle(connection))}">${escapeHtml(serverTitle(connection, serverIp))}</a></h2>${connection.nickname ? `<span class="server-label">${escapeHtml(serverIp)}</span>` : ""}${connectionBadge(connection)}</div>
    <dl class="server-summary"><div><dt>Region</dt><dd title="Estimated from the server IP">${escapeHtml(connection.region || "Region unavailable")}</dd></div><div><dt>Version</dt><dd>${versionText(connection)}</dd></div><div><dt>Uptime, 30 days</dt><dd>${uptimeText(connection)}</dd></div><div><dt>Local account</dt><dd>${escapeHtml(remoteUser.username || "Unknown")}${remoteUser.panelRole ? ` (${escapeHtml(remoteUser.panelRole)})` : ""}</dd></div></dl></div></div><div class="server-actions">${primaryAction}</div></div>
    ${serverDown(connection) ? `<p class="disconnected-note">Last contact: ${formatDate(connection.lastCheckedAt)}.</p>` : ""}
    <details class="disconnect-details"><summary>Details and access ${icon("chevron")}</summary><dl class="server-facts server-facts-secondary"><div><dt>Panel address</dt><dd>${escapeHtml(origin || "Unavailable")}</dd></div><div><dt>Last checked</dt><dd>${formatDate(connection.stateCheckedAt || connection.lastCheckedAt)}</dd></div><div><dt>Installation ID</dt><dd><code>${escapeHtml(connection.installationId || "Unavailable")}</code></dd></div></dl><div class="server-actions">${connection.serverIp ? `<button class="button button-small button-quiet" type="button" data-copy="${escapeHtml(serverIp)}" aria-label="Copy server IP"><span data-copy-label>Copy IP</span> ${icon("copy")}</button>` : ""}${!disconnected ? `<a class="button button-small button-quiet" href="/servers/${id}">Cloud SSH &amp; history</a>` : ""}${origin ? `<a class="button button-small button-quiet" href="${escapeHtml(origin)}" target="_blank" rel="noopener noreferrer">Open local sign-in ${icon("external")}</a>` : ""}</div>${!disconnected ? `<form method="post" action="/servers/${id}/disconnect"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><p>Disconnects this server from your account, asks it to revoke access and removes it from your lists. Its history stays, and connecting it again brings it back. Other people’s connections are unaffected.</p><button class="button button-danger button-small" type="submit">Remove server</button></form>` : `<form method="post" action="/servers/${id}/delete"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><p>Removes this server from your lists. Its history stays, and connecting it again brings it back.</p><button class="button button-danger button-small" type="submit">Remove server</button></form>`}</details>
  </article>`;
};

export function renderDashboard(model = {}) {
  if (!model.account) return renderLegacyDashboard(model);
  const account = model.account;
  const csrf = model.csrf || "";
  const connections = Array.isArray(model.connections) ? model.connections : [];
  const flash = model.flash;
  const connectForm = (quiet = false) => `<form method="post" action="/servers/connect" class="connect-form"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><label for="panel-origin">Panelavo address</label><div><input id="panel-origin" name="origin" type="url" inputmode="url" placeholder="https://panel.example.com" value="${escapeHtml(model.pendingOrigin || "")}" required pattern="https://.*"><button class="button${quiet ? " button-small" : ""}" type="submit">Continue</button></div><p>Approve access on the server.${account.mfaEnabled || account.passkeys?.length ? "" : " Your account needs a passkey or authenticator app first."}</p></form>`;
  const firstRun = !connections.length && !model.query;
  return layout({
    title: "Servers",
    description: "The Panelavo servers connected to your account.",
    nav: "dashboard",
    navActive: "servers",
    csrf,
    account,
    bodyClass: "dashboard-main",
    body: `<section class="dashboard-shell"><div class="dashboard-heading"><div><h1 class="page-heading">Your servers</h1></div>${firstRun ? "" : `<details class="connect-server"${model.pendingOrigin || model.add ? " open" : ""}><summary class="button">${icon("plus")} Add server</summary>${connectForm(true)}</details>`}</div>
      ${flash ? `<div class="alert ${flash.type === "error" ? "alert-error" : "alert-success"}" role="status">${escapeHtml(flash.message || flash)}</div>` : ""}
      ${firstRun ? `<section class="first-server"><h2>Add your first server</h2>${connectForm()}</section>` : `<section data-filter-scope>${connections.length > 3 || model.query ? `<form class="server-search" method="get" action="/servers"><label class="sr-only" for="server-search">Find a server</label><div><input id="server-search" name="q" type="search" value="${escapeHtml(model.query || "")}" placeholder="Find by nickname, IP, region or address" data-filter-input><button class="button button-small button-quiet" type="submit">${icon("search")} Search</button></div><span class="server-result-count"><span data-filter-count>${connections.length}</span> shown</span></form>` : ""}
      <section class="server-grid" aria-live="polite">${connections.map((item) => renderConnectionCard(item, csrf)).join("")}<div class="empty-state" data-filter-empty${connections.length ? " hidden" : ""}><h2>No matching servers</h2><p>Try another nickname, IP, region or panel address.</p>${model.query ? '<a class="button button-small button-quiet" href="/servers">Show all servers</a>' : ""}</div></section></section>`}
    </section>`,
  });
}

const renderSwitchServerCard = (connection, currentOrigin, csrf) => {
  const origin = safeHttps(connectionOrigin(connection));
  const manager = connection.status === "active" ? managerUrl(connection) : "";
  const current = Boolean(origin && currentOrigin && new URL(origin).origin === currentOrigin);
  return `<article class="server-card switch-server-card"><div class="server-card-head"><div class="server-identity"><span class="mini-icon">${icon("server")}</span><div><div class="server-name-row"><h2>${escapeHtml(serverTitle(connection))}</h2>${connection.nickname && connection.serverIp ? `<span class="server-label">${escapeHtml(connection.serverIp)}</span>` : ""}</div><div class="server-location"><span class="region-name">${escapeHtml(connection.region || "Region unavailable")}</span><span class="estimate-cue">Server region · IP estimate</span></div></div></div>${current ? badge("current") : connectionBadge(connection)}</div>
    <dl class="server-facts"><div><dt>Local account</dt><dd>${escapeHtml(connection.remoteUser?.username || "Linked account unavailable")}</dd></div><div><dt>Panel address</dt><dd>${escapeHtml(origin || "Unavailable")}</dd></div></dl>
    <div class="server-actions">${manager ? `<a class="button button-small" href="${escapeHtml(manager)}" target="_blank" rel="noopener noreferrer">Open in panel ${icon("arrow")}</a>` : `<a class="button button-small button-quiet" href="/dashboard${origin ? `?server=${encodeURIComponent(new URL(origin).origin)}` : ""}">Reconnect in My servers</a>`}</div>
  </article>`;
};

export function renderSwitchServer(model = {}) {
  const account = model.account || {};
  const csrf = model.csrf || "";
  const connections = Array.isArray(model.connections) ? model.connections : [];
  const currentOrigin = safeHttps(model.currentOrigin) ? new URL(model.currentOrigin).origin : "";
  return layout({
    title: "Switch server",
    description: "Open a Panelavo server connected to your account.",
    nav: "dashboard",
    csrf,
    account,
    bodyClass: "dashboard-main",
    body: `<section class="dashboard-shell"><div class="dashboard-heading"><div><h1>Switch server</h1><p>Choose a connected server. Its manager opens already signed in in a new tab, using your linked local account and live permissions.</p></div></div>
      <form class="server-search" method="get" action="/switch-server"><label for="switch-server-search">Find a server</label>${currentOrigin ? `<input type="hidden" name="server" value="${escapeHtml(currentOrigin)}">` : ""}<div><input id="switch-server-search" name="q" type="search" value="${escapeHtml(model.query || "")}" placeholder="IP, label, region, panel address or local account"><button class="button button-small button-quiet" type="submit">Search</button></div></form>
      <section class="server-grid" aria-live="polite">${connections.length ? connections.map((connection) => renderSwitchServerCard(connection, currentOrigin, csrf)).join("") : `<div class="empty-state"><span class="empty-icon">${icon("server")}</span>${model.query ? "<h2>No matching servers</h2><p>Try another IP, label, region, panel address or local account.</p>" : "<h2>No connected servers</h2><p>Add or reconnect a server from My servers first.</p>"}</div>`}</section>
    </section>`,
  });
}

export function renderServerAuthorization({
  account = {},
  csrf = "",
  origin,
  authorizationUrl,
} = {}) {
  const panelOrigin = safeHttps(origin);
  const approveUrl = safeHttps(authorizationUrl);
  return layout({
    title: "Review server access",
    navActive: "servers",
    description: "Continue to your Panelavo server to review this connection.",
    nav: "dashboard",
    csrf,
    account,
    bodyClass: "auth-main",
    body: `<section class="auth-wrap"><div class="auth-card authorization-card"><span class="auth-icon">${icon("server")}</span><h1>Review access on your server</h1><p>Server</p><p class="authorization-origin">${escapeHtml(panelOrigin || origin || "Unavailable")}</p><p>Approve access on your server. Your CloudPanel password stays there.</p>${approveUrl ? `<a class="button authorization-button" href="${escapeHtml(approveUrl)}" rel="noreferrer">Review access on server ${icon("arrow")}</a>` : '<div class="alert alert-error" role="alert">The server authorization address is unavailable. Return to Servers and try again.</div>'}<a class="back-link authorization-back" href="/servers">Back to Servers</a></div></section>`,
  });
}

export function renderAccount({
  account = {},
  csrf = "",
  error,
  success,
  mfaSetup,
  recoveryCodes = [],
  recent = false,
  next = null,
} = {}) {
  // `next` is where the visitor goes once their account is protected; the server checked it.
  const passkeys = Array.isArray(account.passkeys) ? account.passkeys : [];
  const strong = Boolean(account.mfaEnabled || passkeys.length);
  const locked = strong && !recent;
  const setupFirst = !strong && Boolean(next || mfaSetup);
  const nextInput = next ? `<input type="hidden" name="next" value="${escapeHtml(next)}">` : "";
  const hidden = (operation) => `<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">${operation ? `<input type="hidden" name="operation" value="${operation}">` : ""}${nextInput}`;
  const password = (prefix) => `<div class="field-row"><label for="${prefix}-password">Your Panelavo Cloud password</label><input id="${prefix}-password" name="currentPassword" type="password" autocomplete="current-password" required></div>`;
  const anyCode = (prefix) => `<div class="field-row"><label for="${prefix}-code">Authenticator or recovery code</label><input id="${prefix}-code" name="mfaCode" autocomplete="one-time-code" required></div>`;
  const card = (name, title, text, content) => `<section class="section-card account-card"><div class="section-heading"><span class="section-icon">${icon(name)}</span><div><h2>${escapeHtml(title)}</h2>${text ? `<p>${escapeHtml(text)}</p>` : ""}</div></div>${content}</section>`;
  const passkeyNotes = '<p class="passkey-message" role="alert" hidden></p><p class="form-note" data-passkey-unsupported>This browser cannot use passkeys. Open this page in a current browser over HTTPS.</p>';
  const passkeyList = passkeys.length ? `<ul class="passkey-list">${passkeys.map((item) => `<li><div><strong>${escapeHtml(item.name)}</strong><span>Added ${formatDate(item.createdAt).split(",")[0]}. ${item.lastUsedAt ? `Last used ${formatDate(item.lastUsedAt).split(",")[0]}.` : "Not used yet."}</span></div>${locked ? "" : `<form method="post" action="/account/passkeys/remove" data-confirm="Remove the passkey ${escapeHtml(item.name)}? It can no longer sign in.${passkeys.length === 1 && !account.mfaEnabled ? " It is your only strong sign-in, so you will need a new one to add servers." : ""}"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="passkeyId" value="${escapeHtml(item.id)}"><button class="button button-small button-quiet" type="submit" aria-label="Remove ${escapeHtml(item.name)}">Remove</button></form>`}</li>`).join("")}</ul>` : "";
  const passkeyCard = card("passkey", "Passkeys", "Sign in with your fingerprint, face or device PIN.", `${passkeyList}${locked ? "" : `<form class="stack-form" data-passkey="add" data-csrf="${escapeHtml(csrf)}" data-next="${escapeHtml(next || "")}"><div class="field-row"><label for="passkey-name">Name <span class="field-hint">So you recognise it later</span></label><input id="passkey-name" name="name" maxlength="60" placeholder="For example: my phone" autocomplete="off"></div>${strong ? "" : password("passkey")}<button class="button" type="submit" disabled>${icon("plus")} ${passkeys.length ? "Add another passkey" : "Add a passkey"}</button>${passkeyNotes}</form>`}`);
  const mfaForm = mfaSetup
    ? `<ol class="mfa-steps"><li>Open Google Authenticator, Microsoft Authenticator or a similar app.</li><li>Scan this code:${mfaSetup.qr ? `<div class="mfa-qr" role="img" aria-label="QR code for your authenticator app">${mfaSetup.qr}</div>` : ""}<details><summary>Cannot scan it?</summary><p>Enter this key in the app:</p><code>${escapeHtml(mfaSetup.secret)}</code><p>On this phone? <a href="${escapeHtml(mfaSetup.uri)}">Open your authenticator app</a></p></details></li><li>Enter the six-digit code the app shows.</li></ol><form method="post" action="/account/mfa" class="stack-form">${hidden("confirm")}<div class="field-row"><label for="mfa-code">Six-digit code</label><input id="mfa-code" name="mfaCode" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" required></div>${password("mfa")}<button class="button" type="submit">Turn on authenticator app</button></form>`
    : account.mfaEnabled
      ? `<details class="help-details"><summary>Turn off the authenticator app</summary><form method="post" action="/account/mfa" class="stack-form">${hidden("disable")}${password("disable")}${anyCode("disable")}<button class="button button-danger" type="submit">Turn off</button></form></details>`
      : locked
        ? ""
        : `<form method="post" action="/account/mfa" class="stack-form">${hidden("start")}${password("mfa")}<button class="button${setupFirst ? " button-quiet" : ""}" type="submit">Set up authenticator app</button></form><p class="form-note">This signs out other browsers and disconnects AI apps.</p>`;
  const mfaCard = card("shield", "Authenticator app", account.mfaEnabled ? "On. A new browser asks for a code once, after your password." : "Off. Turn it on so a new browser asks for a six-digit code after your password.", mfaForm);
  const recoveryCard = strong ? card("key", "Recovery codes", "Use one with your password if you lose your phone or passkey.", `<form method="post" action="/account/mfa" class="stack-form" data-confirm="Create new recovery codes? Your old ones stop working.">${hidden("regenerate")}${password("regenerate")}${recent ? "" : anyCode("regenerate")}<button class="button button-quiet" type="submit">Create new recovery codes</button></form>`) : "";
  const profileCard = card("user", "Profile", "", `<form method="post" action="/account/profile" class="stack-form"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><div class="field-row"><label for="account-display-name">Name</label><input id="account-display-name" name="displayName" autocomplete="name" maxlength="100" value="${escapeHtml(account.displayName || "")}" required></div><div class="field-row"><label for="account-username">Username</label><input id="account-username" name="username" autocomplete="username" minlength="3" maxlength="64" value="${escapeHtml(account.username || "")}" required></div><button class="button" type="submit">Save profile</button></form>`);
  const passwordCard = card("lock", "Password", "", `<form method="post" action="/account" class="stack-form"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><div class="field-row"><label for="current-password">Current password</label><input id="current-password" name="currentPassword" type="password" autocomplete="current-password" required></div><div class="field-row"><label for="new-password">New password <span class="field-hint">12+ characters</span></label><input id="new-password" name="newPassword" type="password" autocomplete="new-password" minlength="12" required></div><button class="button" type="submit">Change password</button></form><p class="form-note">Connected server passwords are unchanged.</p>`);
  // One notice for every locked sign-in change, instead of a link in each card.
  const lockNotice = locked ? `<div class="account-lock"><p>${icon("lock")} To change passkeys or the authenticator app, confirm it’s you first.</p><a class="button button-quiet" href="/confirm?next=%2Faccount">Confirm it’s you</a></div>` : "";
  const securitySection = `<section class="account-section"><div class="account-section-head">${setupFirst ? "<h2>Protect your account to continue</h2><p>Add a passkey or an authenticator app. You return to where you were right after.</p>" : `<h2>Sign-in and security</h2><p>${strong ? "Passkeys and the authenticator app protect sign-in and sensitive changes." : "Add a passkey or an authenticator app before you connect servers or AI apps."}</p>`}</div>${lockNotice}<div class="field-grid account-grid">${(mfaSetup ? [mfaCard, passkeyCard] : [passkeyCard, mfaCard]).join("\n")}${recoveryCard}</div></section>`;
  const profileSection = `<section class="account-section"><div class="account-section-head"><h2>Profile and password</h2></div><div class="field-grid account-grid">${profileCard}${passwordCard}</div></section>`;
  return layout({
    title: "Account",
    description: "Manage your Panelavo Cloud account.",
    nav: "dashboard",
    navActive: "account",
    csrf,
    account,
    bodyClass: "dashboard-main",
    body: `<section class="page-shell account-page"><div class="dashboard-heading"><div><h1 class="page-heading">Account</h1></div><form method="post" action="/logout"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><button class="button button-quiet" type="submit">${icon("logout")} Sign out</button></form></div>
      ${error ? `<div class="alert alert-error" role="alert">${escapeHtml(error)}</div>` : ""}${success ? `<div class="alert alert-success" role="status">${escapeHtml(success)}</div>` : ""}
      ${recoveryCodes.length ? `<section class="section-card"><h2>Save your recovery codes</h2><p>Each code works once. Store them offline; they cannot be shown again.</p><pre>${recoveryCodes.map(escapeHtml).join("\n")}</pre>${next ? `<p><a class="button" href="${escapeHtml(next)}">I saved them, continue</a></p>` : ""}</section>` : ""}
      <section class="section-card" data-recovery hidden><h2>Save your recovery codes</h2><p>Each code works once with your password, if you lose your passkey. They cannot be shown again.</p><pre></pre><p><a class="button" href="${escapeHtml(next || "/account?passkey=added")}">I saved them, continue</a></p></section>
      ${setupFirst ? securitySection + profileSection : profileSection + securitySection}
    </section>`,
  });
}

// One page for every sensitive action: confirm, then return to `next`.
export function renderConfirm({ account = {}, csrf = "", next = "/account", error } = {}) {
  const passkeys = Array.isArray(account.passkeys) && account.passkeys.length > 0;
  const codeForm = `<form method="post" action="/confirm" class="stack-form"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="next" value="${escapeHtml(next)}"><div class="field-row"><label for="confirm-password">Your Panelavo Cloud password</label><input id="confirm-password" name="currentPassword" type="password" autocomplete="current-password" required></div><div class="field-row"><label for="confirm-code">${account.mfaEnabled ? "Authenticator or recovery code" : "Recovery code"}</label><input id="confirm-code" name="mfaCode" autocomplete="one-time-code" required></div><button class="button${passkeys ? " button-quiet" : ""}" type="submit">Confirm and continue</button></form>`;
  const passkeyBlock = `<div class="confirm-passkey" data-passkey="confirm" data-autostart data-csrf="${escapeHtml(csrf)}" data-next="${escapeHtml(next)}"><button class="button" type="button" disabled>${icon("passkey")} Use a passkey</button><p class="passkey-message" role="alert" hidden></p><p class="form-note" data-passkey-unsupported>This browser cannot use passkeys. Use your password and a code below.</p></div>`;
  return renderHandoff("Confirm it’s you", `<h1>Confirm it’s you</h1><p>Signed in as <strong>${escapeHtml(account.username || "")}</strong>. Panelavo checks again before changes to how you sign in; the check lasts 10 minutes.</p>${error ? `<div class="alert alert-error" role="alert">${escapeHtml(error)}</div>` : ""}${passkeys ? `${passkeyBlock}<details class="help-details"${error ? " open" : ""}><summary>${account.mfaEnabled ? "Use your password and a code instead" : "Use your password and a recovery code instead"}</summary>${codeForm}</details>` : codeForm}<p class="confirm-back"><a href="${escapeHtml(next)}">Go back</a></p>`, { script: true });
}

const renderMetadataRows = (installations = [], connections = [], csrf = "") => {
  const linksByInstallation = new Map();
  for (const connection of connections) {
    const key = String(connection.installationId || "");
    if (!linksByInstallation.has(key)) linksByInstallation.set(key, []);
    linksByInstallation.get(key).push(connection);
  }
  if (!installations.length)
    return '<tr><td colspan="7" class="table-empty">No registered installations.</td></tr>';
  return installations
    .map((item) => {
      const links = linksByInstallation.get(String(item.id)) || [];
      const serverIp = item.serverIp || "Waiting for IP";
      return `<tr data-filter-item data-search="${escapeHtml([serverIp, item.nickname, item.region, item.version, item.status, connectionOrigin(item) || item.origin, item.id].filter(Boolean).join(" "))}"><td aria-label="${escapeHtml(serverTitle(item, "Waiting for IP"))}"><strong>${escapeHtml(serverIp)}</strong>${item.nickname ? `<span>${escapeHtml(item.nickname)}</span>` : ""}</td><td><span class="region-name">${escapeHtml(item.region || "Region unavailable")}</span><span>IP estimate</span></td><td>${escapeHtml(item.version || "Unknown")}</td><td>${["active", "connected", undefined, null].includes(item.status) ? '<span class="badge badge-unknown"><span></span>Registered</span>' : badge(item.status)}</td><td>${escapeHtml(connectionOrigin(item) || item.origin || "—")}</td><td>${links.length}</td><td>${formatDate(item.lastSeenAt || item.lastReportAt)}<details class="row-metadata"><summary>Installation ID</summary><code>${escapeHtml(item.id || "")}</code></details>${!links.length && item.id ? `<form method="post" action="/admin/installations/${pathPart(item.id)}/remove" class="row-remove" data-confirm="Remove this server from the list? Its passive reporting stops. It comes back if it registers again with a new code."><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><button class="button button-small button-quiet" type="submit" aria-label="Remove ${escapeHtml(serverTitle(item, "this server"))} from this list">Remove</button></form>` : ""}</td></tr>`;
    })
    .join("");
};

function renderFeedbackReports(value, csrf) {
  const reports = Array.isArray(value) ? value : [];
  return [["bug", "Bug reports"], ["limitation", "Panelavo limitations"], ["improvement", "Improvement suggestions"]].map(([category, title]) => {
    // Open reports first; each group stays newest first.
    const all = reports.filter((report) => report.category === category);
    const open = all.filter((report) => report.status !== "resolved");
    const rows = [...open, ...all.filter((report) => report.status === "resolved")];
    return `<details class="owner-accounts"><summary>${escapeHtml(title)} (${open.length} open, ${rows.length - open.length} resolved)</summary>${rows.length ? rows.map((report) => `<article class="section-card"><h3>${escapeHtml(report.title)}</h3><p>${formatDate(report.createdAt)} · ${escapeHtml(report.source)} · ${escapeHtml(report.status)}</p><p>${escapeHtml(report.description)}</p><dl>${[["Report ID", report.id], ["Account ID", report.accountId], ["Installation ID", report.installationId], ["Server ID", report.serverId], ["Tool", report.toolName], ["Client", report.client], ["Version", report.version], ["Steps to reproduce", report.steps], ["Expected behavior", report.expected], ["Actual behavior", report.actual], ["Workaround", report.workaround]].filter(([, field]) => field).map(([label, field]) => `<dt>${escapeHtml(label)}</dt><dd>${escapeHtml(field)}</dd>`).join("")}</dl><form method="post" action="/admin/reports/${escapeHtml(report.id)}"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><button class="button button-small button-quiet" type="submit" name="status" value="${report.status === "resolved" ? "received" : "resolved"}">${report.status === "resolved" ? "Reopen" : "Mark resolved"}</button></form></article>`).join("") : '<p>No reports yet.</p>'}</details>`;
  }).join("");
}

export function renderOwner(model = {}) {
  const account = model.account || {};
  const installations = Array.isArray(model.installations)
    ? model.installations
    : [];
  const connections = Array.isArray(model.connections) ? model.connections : [];
  const accounts = Array.isArray(model.accounts) ? model.accounts : [];
  const legacyClients = Array.isArray(model.legacyClients)
    ? model.legacyClients
    : [];
  const metadataInstallations = installations.length
    ? installations
    : connections.map((connection) => ({
        id: connection.installationId,
        serverIp: connection.serverIp,
        nickname: connection.nickname,
        region: connection.region,
        version: connection.version,
        status: connection.status,
        origin: connectionOrigin(connection),
        lastSeenAt: connection.lastCheckedAt,
      }));
  const inviteClient = model.invite
    ? legacyClients.find(
        (client) => String(client.id) === String(model.invite.clientId),
      )
    : undefined;
  const csrf = model.csrf || "";
  const activeInstallations = metadataInstallations.filter((item) => ["active", "connected"].includes(item.status)).length;
  return layout({
    title: "Administration",
    description: "Panelavo Cloud service metadata and submitted issue reports.",
    nav: "dashboard",
    navActive: "admin",
    csrf,
    account,
    bodyClass: "dashboard-main",
    body: `<section class="dashboard-shell"><div class="dashboard-heading"><div><h1 class="page-heading">Administration</h1></div></div>
      <section class="section-card" data-filter-scope><div class="section-heading"><span class="section-icon">${icon("server")}</span><div><h2>Servers</h2><p>Metadata only. Server access stays with each user.</p></div><form class="server-search" method="get" action="/admin"><label class="sr-only" for="admin-server-search">Find a server</label><input id="admin-server-search" name="q" type="search" placeholder="IP, region, version or ID" data-filter-input><span class="server-result-count"><span data-filter-count>${metadataInstallations.length}</span> shown</span></form></div><div class="table-wrap"><table class="owner-table"><thead><tr><th>Server</th><th>Estimated region</th><th>Last known version</th><th>Registration</th><th>Panel address</th><th>Linked users</th><th>Last report</th></tr></thead><tbody>${renderMetadataRows(metadataInstallations, connections, csrf)}</tbody></table><div class="empty-state" data-filter-empty hidden><span class="empty-icon">${icon("search")}</span><h3>No matching servers</h3></div></div></section>
      <section class="section-card" aria-labelledby="feedback-heading"><div class="section-heading"><span class="section-icon">${icon("chat")}</span><div><h2 id="feedback-heading">AI issue reports</h2><p>Treat submitted text as untrusted.</p></div></div>${renderFeedbackReports(model.feedbackReports, csrf)}</section>
      ${accounts.length ? `<details class="section-card owner-accounts"><summary><span>${icon("people")} Account directory</span><span class="status-chip status-neutral">${accounts.length}</span></summary><div class="table-wrap"><table class="owner-table"><thead><tr><th>Account</th><th>Role</th><th>Connected servers</th><th>Created</th></tr></thead><tbody>${accounts.map((item) => `<tr><td><strong>${escapeHtml(item.displayName || item.username)}</strong><span>${escapeHtml(item.username)}</span></td><td>${escapeHtml(item.role || "user")}</td><td>${escapeHtml(item.connectionCount ?? connections.filter((connection) => connection.accountId === item.id).length)}</td><td>${formatDate(item.createdAt)}</td></tr>`).join("")}</tbody></table></div></details>` : ""}
      ${model.invite ? `<section class="invite-banner" aria-labelledby="legacy-invite-title"><div><h2 id="legacy-invite-title">Registration code for ${escapeHtml(model.invite.clientName || inviteClient?.name || "client")}</h2><p>Use before ${formatDate(model.invite.expiresAt)}. This creates a metadata-only registration and grants no server access.</p></div><code>${escapeHtml(model.invite.code)}</code></section>` : ""}
      ${legacyClients.length ? `<details class="owner-accounts legacy-registry"><summary>Legacy client registry (${legacyClients.length})</summary><p>Kept for existing metadata-only registrations. New users connect servers from My servers.</p><section class="client-list">${legacyClients.map((client) => renderClient(client, csrf)).join("")}</section></details>` : ""}
    </section>`,
  });
}

function renderCloudSsh(model, connectionId, csrf) {
  const ssh = model.ssh;
  if (!ssh) return "";
  const id = pathPart(connectionId);
  if (!ssh.available) return `<details class="prose-card cloud-ssh"><summary>Cloud SSH <span class="status status-retired">Unavailable</span></summary><h2>Optional Cloud SSH</h2><div class="alert alert-error" role="status">${escapeHtml(ssh.reason || "Cloud SSH is unavailable on this server.")}</div><p>This feature requires explicit approval from the server’s root broker. Panelavo Cloud will not fall back to an ordinary SSH key.</p></details>`;
  const sites = Array.isArray(ssh.sites) ? ssh.sites : [];
  const authorizations = Array.isArray(ssh.authorizations) ? ssh.authorizations : [];
  const authorizationRows = authorizations.length ? authorizations.map((authorization) => {
    const authorizationId = escapeHtml(authorization.id || "");
    const status = authorization.status || "pending";
    const approvalUrl = safeHttps(authorization.approvalUrl);
    const canRun = status === "approved";
    const canRevoke = !["revoked", "denied"].includes(status);
    return `<article class="server-card cloud-ssh-authorization"><div class="server-card-head"><div><h3>${escapeHtml(authorization.domain || "Website")}</h3><p>Unix user ${escapeHtml(authorization.unixUser || "Pending")} · Key ${escapeHtml(authorization.publicKeyFingerprint || "Pending")}</p></div>${badge(status)}</div>
      ${authorization.error ? `<div class="alert alert-error" role="status">${escapeHtml(authorization.error)}</div>` : ""}
      ${status === "pending" && approvalUrl ? `<p><a class="button button-small" href="${escapeHtml(approvalUrl)}" target="_blank" rel="noreferrer">Review approval on server ${icon("arrow")}</a></p>` : ""}
      ${status === "pending" ? `<form method="post" action="/servers/${id}/ssh/request" class="compact-action"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="domain" value="${escapeHtml(authorization.domain)}"><button class="button button-small" type="submit">Renew approval link</button></form>` : ""}
      ${status === "reapproval_required" ? '<p class="disconnected-note">The pinned server host key changed. Revoke this record and approve a new Cloud SSH authorization.</p>' : ""}
      ${canRun ? `<form method="post" action="/servers/${id}/ssh/run" class="stack-form"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="authorizationId" value="${authorizationId}"><input type="hidden" name="domain" value="${escapeHtml(authorization.domain)}"><label>Working directory (optional)<input name="cwd" maxlength="512" placeholder="Application root"></label><label>One command<textarea name="command" rows="3" maxlength="4000" required></textarea></label><button class="button button-small" type="submit">Run one approved command</button><p>The server rechecks your live website access and prepares a one-use command. No interactive shell is kept open.</p></form>` : ""}
      ${canRevoke ? `<form method="post" action="/servers/${id}/ssh/revoke" class="compact-action"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="authorizationId" value="${authorizationId}"><button class="button button-small button-danger" type="submit">Revoke Cloud SSH</button></form>` : ""}
    </article>`;
  }).join("") : '<p class="empty-inline">No Cloud SSH authorization has been requested for this server.</p>';
  return `<details class="prose-card cloud-ssh"${model.sshError || model.sshSuccess || model.sshResult ? " open" : ""}><summary>Cloud SSH <span class="status status-active">Optional</span></summary><h2>Run one server-approved command</h2><p>Each website needs explicit approval on your server. The private key is encrypted at rest, the server host key is pinned, and every run opens one noninteractive connection for one prepared command.</p>
    ${model.sshError ? `<div class="alert alert-error" role="alert">${escapeHtml(model.sshError)}</div>` : ""}${model.sshSuccess ? `<div class="alert alert-success" role="status">${escapeHtml(model.sshSuccess)}</div>` : ""}
    ${sites.length ? `<form method="post" action="/servers/${id}/ssh/request" class="stack-form"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><label>Website<select name="domain" required>${sites.map((site) => `<option value="${escapeHtml(site.domain)}">${escapeHtml(site.label || site.domain)}</option>`).join("")}</select></label><button class="button button-small" type="submit">Request Cloud SSH approval</button></form>` : '<p class="empty-inline">No websites are available to this linked server account.</p>'}
    <div class="server-grid">${authorizationRows}</div>
    ${model.sshResult ? `<section class="workspace-result"><h3>Command result</h3>${model.sshResult.stdout ? `<pre>${escapeHtml(model.sshResult.stdout)}</pre>` : ""}${model.sshResult.stderr ? `<pre>${escapeHtml(model.sshResult.stderr)}</pre>` : ""}</section>` : ""}
  </details>`;
}

const formatBytes = (value) => {
  if (!Number.isFinite(value) || value < 0) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let size = value;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit += 1; }
  return `${size >= 10 || unit === 0 ? Math.round(size) : size.toFixed(1)} ${units[unit]}`;
};
const formatPercent = (value) => Number.isFinite(value) ? `${Math.round(value)}%` : "—";
const formatUptime = (seconds) => {
  if (!Number.isFinite(seconds) || seconds < 0) return "—";
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  return days ? `${days}d ${hours}h` : `${hours}h ${Math.floor((seconds % 3600) / 60)}m`;
};
const meterTone = (percent) => !Number.isFinite(percent) ? "" : percent >= 90 ? " meter-danger" : percent >= 75 ? " meter-warning" : "";
const sslLabel = (value) => {
  if (!value) return "";
  const days = Math.floor((new Date(value).getTime() - Date.now()) / 86400000);
  if (!Number.isFinite(days)) return "";
  return days < 0 ? '<span class="site-flag site-flag-danger">SSL expired</span>' : days <= 14 ? `<span class="site-flag site-flag-warning">SSL ${days}d</span>` : "";
};

// Asked again when a removal came from a page whose sign-in token has changed.
function renderConfirmRemove(target, csrf) {
  const id = pathPart(target.id);
  const action = target.action === "delete" ? "delete" : "disconnect";
  return `<div class="section-card"><h2>Remove ${escapeHtml(target.title || "this server")}?</h2><p>That page was opened before your last sign-in or identity check, so confirm once more. The server is removed from your lists; its history stays, and connecting it again brings it back.</p><form method="post" action="/servers/${id}/${action}"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><div class="server-actions"><button class="button button-danger" type="submit">Remove server</button><a class="button button-secondary" href="/servers">Keep it</a></div></form></div>`;
}

// Offered only when a disconnect needed the server and the server cannot be reached.
function renderForceDisconnect(target, csrf) {
  const id = pathPart(target.id);
  return `<div class="section-card"><h2>Remove ${escapeHtml(target.title || "this server")} without its cleanup?</h2><p>This server cannot be reached, so it cannot confirm that it removed the SSH keys Panelavo Cloud added to it. If you remove it anyway, Panelavo Cloud deletes its own private keys and access to the server, so nobody can use those keys. The public keys may stay in the server's <code>authorized_keys</code> files until you delete the server or remove them there.</p><form method="post" action="/servers/${id}/disconnect"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="force" value="1"><div class="server-actions"><button class="button button-danger" type="submit">Remove anyway</button><a class="button button-secondary" href="/servers">Keep it</a></div></form></div>`;
}

function renderServerOverview(model, connection) {
  const overview = model.overview;
  if (!overview) return "";
  const id = pathPart(connection.id);
  const csrf = escapeHtml(model.csrf || "");
  const r = overview.resources;
  const meters = r ? [
    ["CPU", r.cpu.usedPercent, `${r.cpu.cores ?? "?"} cores · load ${Number.isFinite(r.cpu.load1) ? r.cpu.load1.toFixed(2) : "—"}`],
    ["Memory", r.memory.usedPercent, `${formatBytes(r.memory.usedBytes)} of ${formatBytes(r.memory.totalBytes)}`],
    ["Disk", r.disk.usedPercent, `${formatBytes(r.disk.usedBytes)} of ${formatBytes(r.disk.totalBytes)}`],
  ].map(([name, percent, detail]) => `<div class="metric-item resource-meter${meterTone(percent)}"><span>${name}</span><strong>${formatPercent(percent)}</strong><div class="meter" role="meter" aria-label="${name} used" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Number.isFinite(percent) ? Math.round(percent) : 0}"><span style="width:${Number.isFinite(percent) ? Math.min(100, Math.max(0, Math.round(percent))) : 0}%"></span></div><small>${escapeHtml(detail)}</small></div>`).join("") : "";
  const facts = [
    overview.information?.hostname && ["Hostname", overview.information.hostname],
    overview.information?.os && ["System", overview.information.os],
    (r?.uptimeSeconds ?? overview.information?.uptimeSeconds) != null && ["Uptime", formatUptime(r?.uptimeSeconds ?? overview.information?.uptimeSeconds)],
    ["Panelavo", overview.update?.currentVersion || connection.version || "Unknown"],
  ].filter(Boolean);
  const update = overview.update?.remoteVersion && overview.update.currentVersion && overview.update.remoteVersion !== overview.update.currentVersion
    ? `<div class="alert alert-info" role="status">Panelavo ${escapeHtml(overview.update.remoteVersion)} is available. <a href="${escapeHtml(managerUrl(connection, ""))}" target="_blank" rel="noopener noreferrer">Install it from the server panel</a>.</div>` : "";
  const sites = Array.isArray(overview.sites) ? overview.sites : null;
  const down = sites ? sites.filter((site) => site.uptime === "down").length : 0;
  const siteRows = sites?.length ? sites.map((site) => {
    const open = managerUrl(connection, `/sites/${site.domain}`);
    const uptime = site.uptime ? `<span class="badge badge-${site.uptime === "up" ? "active" : site.uptime === "down" ? "down" : "unknown"}"><span></span>${site.uptime === "up" ? "Up" : site.uptime === "down" ? "Down" : "Checking"}</span>` : '<span class="site-muted">Not monitored</span>';
    const usage = Number.isFinite(site.cpuPercent) || Number.isFinite(site.memoryBytes) ? `${formatPercent(site.cpuPercent)} CPU · ${formatBytes(site.memoryBytes)}` : "—";
    return `<tr><td><strong>${escapeHtml(site.name)}</strong>${site.label ? `<span>${escapeHtml(site.label)}</span>` : ""}${sslLabel(site.sslExpiresAt)}</td><td data-label="Type">${escapeHtml(site.service ? "Linked service" : site.type || "—")}</td><td data-label="Uptime">${uptime}</td><td data-label="Usage">${escapeHtml(usage)}</td><td class="site-row-actions">${site.restart ? `<form method="post" action="/servers/${id}/sites/restart" class="inline-form" data-confirm="Restart the ${escapeHtml(site.name)} application?"><input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="domain" value="${escapeHtml(site.domain)}"><input type="hidden" name="runtime" value="${escapeHtml(site.restart)}"><button class="button button-small button-quiet" type="submit">${icon("refresh")} Restart</button></form>` : ""}${open ? `<a class="button button-small button-quiet" href="${escapeHtml(open)}" target="_blank" rel="noopener noreferrer">Open in panel ${icon("external")}</a>` : ""}</td></tr>`;
  }).join("") : "";
  const errors = Object.values(overview.errors || {});
  return `<section class="section-card server-overview" aria-labelledby="overview-heading"><div class="section-heading"><span class="section-icon">${icon("server")}</span><div><h2 id="overview-heading">Overview</h2><p>Live from the server, as <strong>${escapeHtml(connection.remoteUser?.username || "your linked local account")}</strong>.</p></div></div>
    ${model.actionError ? `<div class="alert alert-error" role="alert">${escapeHtml(model.actionError)}</div>` : ""}${model.actionSuccess ? `<div class="alert alert-success" role="status">${escapeHtml(model.actionSuccess)}</div>` : ""}
    ${update}
    ${meters ? `<div class="metric-strip resource-strip" aria-label="Server resources">${meters}</div>` : ""}
    <dl class="server-facts">${facts.map(([name, value]) => `<div><dt>${escapeHtml(name)}</dt><dd>${escapeHtml(value)}</dd></div>`).join("")}</dl>
    ${!r && !overview.errors?.resources ? '<p class="empty-inline">Server resources are shown to Managers and Super Admins on the server.</p>' : ""}
    ${errors.length ? `<p class="empty-inline">Some details are unavailable: ${escapeHtml(errors[0])}</p>` : ""}
    ${sites ? `<div class="subsection-heading"><div><strong>Websites</strong><small>${sites.length} available to your local account${down ? ` · ${down} down` : ""}</small></div></div>${sites.length ? `<div class="table-wrap"><table class="owner-table site-table"><thead><tr><th>Website</th><th>Type</th><th>Uptime</th><th>Usage</th><th><span class="sr-only">Actions</span></th></tr></thead><tbody>${siteRows}</tbody></table></div>` : '<p class="empty-inline">No websites are available to your local account on this server.</p>'}` : ""}
  </section>`;
}

export function renderFullServerWorkspace(model = {}) {
  const connection = model.connection || {};
  const origin = safeHttps(connectionOrigin(connection));
  const manager = connection.status === "active" ? managerUrl(connection) : "";
  const id = pathPart(connection.id);
  return layout({
    title: serverTitle(connection, "Full Panelavo interface"),
    description: "Live overview, quick actions and history for a linked Panelavo server.",
    nav: "dashboard",
    csrf: model.csrf || "",
    account: model.account,
    navActive: "servers",
    bodyClass: "full-panel-main",
    body: `<section class="full-panel-shell"><div class="full-panel-toolbar"><div><a class="back-link" href="/servers">All servers</a><div class="server-name-row"><h1>${connection.id ? escapeHtml(serverTitle(connection, "Server overview")) : model.confirmRemove || model.forceDisconnect ? "Remove server" : "Server unavailable"}</h1>${stateBadge(model.state)}</div>${connection.id ? `<p>${escapeHtml([connection.nickname ? connection.serverIp : null, connection.region, connection.remoteUser?.username, connection.uptime?.percent?.month != null ? `${uptimeText(connection)} uptime in 30 days` : null].filter(Boolean).join(" · "))}</p>` : ""}</div><div class="server-actions">${manager ? `<a class="button button-small" title="The server rechecks the selected connection, current permissions, and MFA." href="${escapeHtml(manager)}" target="_blank" rel="noopener noreferrer">Open in panel ${icon("external")}</a>` : ""}${id ? renderReconnect(connection, model.csrf || "", Boolean(manager)) : ""}${origin ? `<a class="button button-small button-quiet" href="${escapeHtml(origin)}" target="_blank" rel="noopener noreferrer">Open local sign-in</a>` : ""}</div></div>
    ${model.error ? `<div class="alert alert-error" role="alert">${escapeHtml(model.error)}</div>` : ""}
    ${model.forceDisconnect ? renderForceDisconnect(model.forceDisconnect, model.csrf || "") : model.confirmRemove ? renderConfirmRemove(model.confirmRemove, model.csrf || "") : !connection.id && model.error ? '<a class="button" href="/servers">Back to servers</a>' : renderServerOverview(model, connection)}
    ${renderCloudSsh(model, connection.id, model.csrf || "")}
    ${Array.isArray(model.history) ? `<details class="workspace-history"><summary>Version and registration history</summary>${renderEvents(model.history)}</details>` : ""}</section>`,
  });
}

export { escapeHtml };
