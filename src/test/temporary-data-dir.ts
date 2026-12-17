import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Stores write under PANEL_DATA_DIR, or the repository's own `.data` when it
// is unset. Every test file starts with a private temporary folder, so a test
// that forgets to mock a store never touches the real `.data`.
process.env.PANEL_DATA_DIR ||= mkdtempSync(join(tmpdir(), "panelavo-test-data-"));
