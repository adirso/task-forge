import type { User, UserKind } from "@taskforge/contracts";

const labels: Record<UserKind, string> = { HUMAN: "Human", AGENT: "Agent", INTEGRATION: "Integration" };

export const userKindLabel = (kind: UserKind) => labels[kind];

/** Names are kept on past work, so say when that person can no longer sign in. */
export const userLabel = (user: Pick<User, "name" | "deactivatedAt">) => user.deactivatedAt ? `${user.name} (deactivated)` : user.name;

/** Integrations only read, so they can never own work. */
export const assignableUsers = <T extends Pick<User, "kind">>(users: T[]) => users.filter((user) => user.kind !== "INTEGRATION");
