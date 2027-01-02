import type { TokenScope, UserKind, UserRole } from "@taskforge/contracts";
import { ForbiddenError } from "./errors.js";

/**
 * Token scopes that restrict what an API token can do.
 * null = unrestricted (human JWT or token with no scope list).
 * string[] = the token may only perform operations covered by these scopes.
 *
 * Which scope each write endpoint needs is defined in lib/token-access.ts and documented in docs/API.md.
 */
export type { TokenScope };

/** The only actor information an application service should need from HTTP auth. */
export interface ActorContext {
  session?: boolean;
  userId: string;
  name?: string;
  kind: UserKind;
  role: UserRole;
  /** null = unrestricted; string[] = explicit allow-list of scopes */
  tokenScopes: TokenScope[] | null;
  /** The run a run credential was issued for. Unset for every other kind of token. */
  credentialRunId?: string | null;
}

export interface RequestContext {
  actor: ActorContext;
  correlationId?: string;
}

export interface ProjectContext extends RequestContext {
  projectId: string;
}

export function assertTokenScope({ actor }: RequestContext, scope: TokenScope) {
  if (actor.tokenScopes && !actor.tokenScopes.includes(scope)) throw new ForbiddenError(`This token does not have the '${scope}' permission. Required to perform this action.`);
}
