export type ConnectStep = {
  text: string;
  copy?: string;
  link?: { label: string; href: string };
};
export type ConnectApp = {
  id: string;
  name: string;
  hint: string;
  steps: ConnectStep[];
  note?: string;
};
export function connectApps(url: string): ConnectApp[];
export function textParts(
  text: string,
): { kind: "plain" | "bold" | "code"; text: string }[];
