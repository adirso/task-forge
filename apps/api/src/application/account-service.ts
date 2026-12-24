import { randomUUID } from "node:crypto";
import type { AccountLink, AccountLinkDetails, AccountLinkKind, CreatedAccountLink, UserRole } from "@taskforge/contracts";
import type { PasswordVerifier, TokenIssuer } from "./auth-service.js";
import type { RequestContext } from "./context.js";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "./errors.js";
import type { AccountLinkEntity, UserEntity } from "./models.js";
import type { RepositorySet, UnitOfWork } from "./repositories.js";

const HOUR = 60 * 60_000;
const LIFETIME: Record<AccountLinkKind, number> = { INVITE: 7 * 24 * HOUR, RESET: 24 * HOUR };
const LINK_PROBLEM = "This link was already used, was revoked, or has expired. Ask an administrator for a new one.";

export interface PasswordHasher extends PasswordVerifier { hash(password: string): Promise<string>; }
export interface LinkTokens { create(): string; hash(token: string): string; }

/** People's accounts: invites, passwords, and deactivation. Agents and integrations use API tokens instead. */
export class AccountApplicationService {
  constructor(
    private readonly unitOfWork: UnitOfWork,
    private readonly passwords: PasswordHasher,
    private readonly sessions: TokenIssuer,
    private readonly linkTokens: LinkTokens,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async listLinks(context: RequestContext): Promise<AccountLink[]> {
    this.admin(context);
    return this.unitOfWork.run(({ accountLinks }) => accountLinks.listPending(this.now().toISOString()));
  }

  async invite(context: RequestContext, input: { email: string; role: UserRole }): Promise<CreatedAccountLink> {
    this.admin(context);
    return this.unitOfWork.run(async (repositories) => {
      if (await repositories.users.emailInUse(input.email)) throw new ConflictError("Someone already uses this email address");
      await repositories.accountLinks.revokeInvites(input.email, this.now().toISOString());
      return this.createLink(repositories, context, { kind: "INVITE", email: input.email, userId: null, role: input.role });
    });
  }

  async createResetLink(context: RequestContext, userId: string): Promise<CreatedAccountLink> {
    this.admin(context);
    return this.unitOfWork.run(async (repositories) => {
      const person = await this.person(repositories, userId);
      if (person.deactivatedAt) throw new ValidationError("Reactivate this person before resetting their password");
      await repositories.accountLinks.revokeForUser(userId, this.now().toISOString());
      return this.createLink(repositories, context, { kind: "RESET", email: person.email ?? "", userId, role: null });
    });
  }

  async revokeLink(context: RequestContext, linkId: string): Promise<AccountLinkEntity> {
    this.admin(context);
    return this.unitOfWork.run(async ({ accountLinks }) => {
      const link = await accountLinks.revoke(linkId, this.now().toISOString());
      if (!link) throw new NotFoundError("Link");
      return link;
    });
  }

  async describeLink(token: string): Promise<AccountLinkDetails> {
    return this.unitOfWork.run(async (repositories) => {
      const link = await this.usableLink(repositories, token);
      const person = link.userId ? await repositories.users.findById(link.userId) : null;
      return { kind: link.kind, email: person?.email ?? link.email, name: person?.name ?? null };
    });
  }

  async acceptLink(input: { token: string; password: string; name?: string }) {
    // Checked before the slow password hash, so a wrong link costs little.
    const { kind } = await this.unitOfWork.run((repositories) => this.usableLink(repositories, input.token));
    if (kind === "INVITE" && !input.name) throw new ValidationError("Enter your name");
    const passwordHash = await this.passwords.hash(input.password);
    return this.unitOfWork.run(async (repositories) => {
      const now = this.now().toISOString();
      const link = await this.usableLink(repositories, input.token);
      if (!(await repositories.accountLinks.claim(link.id, now))) throw new ValidationError(LINK_PROBLEM);
      if (link.kind === "INVITE") {
        if (await repositories.users.emailInUse(link.email)) throw new ConflictError("Someone already uses this email address");
        const user = await repositories.users.createPerson({ id: randomUUID(), name: input.name!, email: link.email, role: link.role ?? "MEMBER", passwordHash, createdAt: now });
        return this.signIn(repositories, user);
      }
      const person = await this.person(repositories, link.userId!);
      if (person.deactivatedAt) throw new ValidationError(LINK_PROBLEM);
      await repositories.users.setPassword(person.id, passwordHash);
      // A reset may follow a stolen account, and whoever stole it could have issued tokens.
      await repositories.tokens.revokeAllForUser(person.id, now);
      return this.signIn(repositories, person);
    });
  }

  async changePassword(context: RequestContext, input: { currentPassword: string; newPassword: string }) {
    if (context.actor.kind !== "HUMAN") throw new ForbiddenError("Only people have passwords");
    const userId = context.actor.userId;
    const before = await this.unitOfWork.run(({ users }) => users.findCredentials(userId));
    if (!before?.passwordHash || !(await this.passwords.compare(input.currentPassword, before.passwordHash))) throw new ValidationError("Your current password is not correct");
    const passwordHash = await this.passwords.hash(input.newPassword);
    return this.unitOfWork.run(async (repositories) => {
      // Hashing takes a moment; a reset or deactivation that finished meanwhile wins.
      if ((await repositories.users.findCredentials(userId))?.sessionVersion !== before.sessionVersion) throw new ConflictError("Your account changed at the same time. Sign in again.");
      await repositories.users.setPassword(userId, passwordHash);
      await repositories.accountLinks.revokeForUser(userId, this.now().toISOString());
      return this.signIn(repositories, await this.person(repositories, userId));
    });
  }

  async deactivate(context: RequestContext, userId: string): Promise<UserEntity> {
    this.admin(context);
    return this.unitOfWork.run(async (repositories) => {
      // Locked first, so two administrators cannot deactivate each other at the same moment.
      const administrators = await repositories.users.lockActiveAdministrators();
      const person = await this.person(repositories, userId);
      if (person.deactivatedAt) return person;
      if (person.role === "ADMIN" && !administrators.some((id) => id !== userId)) throw new ConflictError("The last active administrator cannot be deactivated");
      const now = this.now().toISOString();
      await repositories.tokens.revokeAllForUser(userId, now);
      await repositories.accountLinks.revokeForUser(userId, now);
      await repositories.accountLinks.revokeCreatedBy(userId, now);
      return repositories.users.setDeactivated(userId, now);
    });
  }

  async reactivate(context: RequestContext, userId: string): Promise<UserEntity> {
    this.admin(context);
    return this.unitOfWork.run(async (repositories) => {
      await this.person(repositories, userId);
      return repositories.users.setDeactivated(userId, null);
    });
  }

  private async createLink(repositories: RepositorySet, context: RequestContext, input: Pick<AccountLinkEntity, "kind" | "email" | "userId" | "role">): Promise<CreatedAccountLink> {
    const now = this.now();
    const token = this.linkTokens.create();
    const link = { ...input, id: randomUUID(), expiresAt: new Date(now.getTime() + LIFETIME[input.kind]).toISOString(), createdAt: now.toISOString() };
    await repositories.accountLinks.create({ ...link, createdById: context.actor.userId, tokenHash: this.linkTokens.hash(token) });
    // Browsers never send the part after #, so the secret stays out of server and proxy logs.
    return { link: { ...link, createdByName: context.actor.name ?? "" }, token, path: `/#${input.kind.toLowerCase()}=${token}` };
  }

  private async usableLink(repositories: RepositorySet, token: string) {
    const link = await repositories.accountLinks.findUsable(this.linkTokens.hash(token), this.now().toISOString());
    if (!link) throw new ValidationError(LINK_PROBLEM);
    return link;
  }

  private async signIn(repositories: RepositorySet, user: UserEntity) {
    const credentials = await repositories.users.findCredentials(user.id);
    return { user, token: this.sessions.issue(user, credentials!.sessionVersion) };
  }

  private async person(repositories: RepositorySet, userId: string) {
    const user = await repositories.users.findById(userId);
    if (!user) throw new NotFoundError("Person");
    if (user.kind !== "HUMAN") throw new ValidationError("Only people have passwords and can be deactivated");
    return user;
  }

  private admin(context: RequestContext) {
    // A limited API token must not be able to give itself more access by inviting an administrator.
    if (context.actor.kind !== "HUMAN" || context.actor.role !== "ADMIN" || context.actor.tokenScopes) throw new ForbiddenError("Administrator access required");
  }
}
