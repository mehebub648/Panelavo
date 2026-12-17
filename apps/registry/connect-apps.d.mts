export type ConnectStep = {
  text: string;
  copy?: string;
  link?: { label: string; href: string };
  download?: { label: string; client: "claude" | "openai" };
};
export type ConnectApp = {
  id: string;
  name: string;
  hint: string;
  steps: ConnectStep[];
  note?: string;
};
export function connectApps(
  url: string,
  options?: { plugin?: boolean },
): ConnectApp[];
export function textParts(
  text: string,
): { kind: "plain" | "bold" | "code"; text: string }[];
