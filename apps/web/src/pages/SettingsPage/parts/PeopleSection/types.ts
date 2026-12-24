import type { User } from "@taskforge/contracts";

export type PeopleSectionProps = {
  currentUserId: string;
  people: User[];
  onChanged: () => Promise<void>;
  onSuccess: (message: string) => void;
  onError: (message: string) => void;
};
