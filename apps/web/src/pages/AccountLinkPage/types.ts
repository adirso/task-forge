import type { AuthResponse } from "@taskforge/contracts";

export type AccountLinkPageProps = {
  token: string;
  onDone: () => void;
  onSignedIn: (result: AuthResponse) => void;
};
