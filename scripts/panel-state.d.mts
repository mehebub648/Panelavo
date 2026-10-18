export function exportPanelState(
  root: string,
  passphrase: string,
  dataDirectory?: string,
): Promise<Buffer>;
export function inspectPanelState(
  bundle: Buffer,
  passphrase: string,
): {
  version: string;
  files: Array<{ name: string; sha256: string; data: string }>;
};
export function restorePanelState(
  root: string,
  bundle: Buffer,
  passphrase: string,
): Promise<{
  version: string;
  files: number;
  schedulesDisabled: boolean;
  connectionsRequireSignIn: boolean;
}>;
