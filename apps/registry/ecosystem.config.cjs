const path = require("node:path");

module.exports = {
  apps: [{
    name: "panelavo-registry",
    cwd: __dirname,
    script: path.join(__dirname, "start.mjs"),
    node_args: ["--env-file=" + path.join(__dirname, ".env")],
    instances: 1,
    exec_mode: "fork",
    watch: false,
    autorestart: true,
    max_memory_restart: "512M",
    kill_timeout: 5000,
  }],
};
