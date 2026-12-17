export type StoredPasskey = {
  id: string;
  publicKey: string;
  algorithm: number;
  counter: number;
  transports: string[];
  synced: boolean;
};
export type PasskeySite = { origin: string; rpId: string };
export type RegistrationResponse = {
  id: string;
  clientDataJSON: string;
  authenticatorData: string;
  publicKey: string;
  algorithm: number;
  transports?: string[];
};
export type AssertionResponse = {
  id: string;
  clientDataJSON: string;
  authenticatorData: string;
  signature: string;
};
export type PasskeyChallenges = {
  create(purpose: string, owner?: string): string;
  take(challenge: string, purpose: string, owner?: string): void;
};
export class PasskeyError extends Error {}
export function readRegistration(
  response: RegistrationResponse,
  site: PasskeySite,
): { challenge: string; passkey: StoredPasskey };
export function verifyAssertion(
  response: AssertionResponse,
  passkey: Pick<StoredPasskey, "publicKey" | "algorithm" | "counter">,
  site: PasskeySite,
): { challenge: string; counter: number };
export function createChallenges(now?: () => number): PasskeyChallenges;
