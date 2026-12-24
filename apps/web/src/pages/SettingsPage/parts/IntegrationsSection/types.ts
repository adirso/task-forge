import type { User } from "@taskforge/contracts";

export type IntegrationsSectionProps = {
  integrations: User[];
  onCreated: (user: User) => void;
  onDeleted: (id: string) => void;
  onSuccess: (message: string) => void;
  onError: (message: string) => void;
};
