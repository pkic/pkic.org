/** Short-lived device requests are locators, never authentication proofs. */
export const DEVICE_SIGN_IN_POLICY = {
  lifetimeSeconds: 300,
  codeAlphabet: "ABCDEFGHJKLMNPQRSTUVWXYZ23456789",
  codeLength: 8,
  pollMilliseconds: 5000,
} as const;
