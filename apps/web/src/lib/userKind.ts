import type { User, UserKind } from "@taskforge/contracts";

const labels: Record<UserKind, string> = { HUMAN: "Human", AGENT: "Agent", INTEGRATION: "Integration" };

export const userKindLabel = (kind: UserKind) => labels[kind];

/** Integrations only read, so they can never own work. */
export const assignableUsers = <T extends Pick<User, "kind">>(users: T[]) => users.filter((user) => user.kind !== "INTEGRATION");
