/**
 * Identity resolution for external providers (AUTH-6).
 *
 * A plugin only asserts who the caller is; this service maps that assertion onto Curio's
 * own account model: `external_identities(provider, external_id)` first, then a verified
 * email match (binding on first use), otherwise a fresh `users` row. Pending email grants
 * activate on that first plugin request, so zero-SMTP deployments still support sharing.
 */

import type { AppConfig } from '../config.js';
import type { Repo } from '../db/repo.js';
import type { User } from '../db/types.js';
import type { Logger } from '../logger.js';
import type { ResolvedIdentity } from '../auth/plugins/types.js';
import { recordAudit } from './audit.js';

export interface IdentityResolution {
  user: User;
  /** True when this call provisioned the user or bound the provider subject. */
  created: boolean;
  activatedGrants: number;
}

export interface IdentityServiceDeps {
  repo: Repo;
  config: AppConfig;
  logger: Logger;
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export class IdentityService {
  constructor(private readonly deps: IdentityServiceDeps) {}

  async resolve(identity: ResolvedIdentity): Promise<IdentityResolution> {
    const now = Date.now();
    const email = normalizeEmail(identity.email);
    const provider = identity.provider.trim().toLowerCase();
    const externalId = identity.externalId.trim();
    let created = false;

    let user: User | undefined;
    const bound = await this.deps.repo.findExternalIdentity(provider, externalId);
    if (bound) {
      user = await this.deps.repo.findUserById(bound.userId);
    }
    if (!user) {
      user = await this.deps.repo.findUserByAnyEmail(email);
    }
    if (!user) {
      user = await this.provision(identity, email, now);
      created = true;
    }

    const wantsOperator = identity.isOperator === true || this.deps.config.OPERATOR_EMAILS.includes(email);
    if (wantsOperator && !user.isOperator) {
      await this.deps.repo.setUserOperator(user.id, true);
      user = { ...user, isOperator: true };
      await recordAudit(this.deps.repo, {
        ts: now,
        actorType: 'system',
        actorId: user.id,
        action: 'auth.operator_granted',
        targetEmail: email,
        details: { provider, source: 'identity_plugin' },
      });
    }
    if (identity.displayName && identity.displayName !== user.displayName) {
      await this.deps.repo.updateUserDisplayName(user.id, identity.displayName);
      user = { ...user, displayName: identity.displayName };
    }

    if (!bound || bound.userId !== user.id || bound.email !== email) {
      await this.deps.repo.upsertExternalIdentity({
        provider,
        externalId,
        userId: user.id,
        email,
        updatedAt: now,
      });
      if (!bound) {
        await recordAudit(this.deps.repo, {
          ts: now,
          actorType: 'system',
          actorId: user.id,
          action: 'auth.external_identity_linked',
          targetEmail: email,
          details: { provider, created_user: created },
        });
      }
    }

    // Zero-SMTP sharing (AUTH-6): the invitee's first authenticated request activates
    // every pending email grant without a magic-link round trip.
    const emails = await this.deps.repo.allEmailsForUser(user.id);
    if (!emails.includes(email)) emails.push(email);
    const activated = await this.deps.repo.activateGrantsForEmails(emails, now);
    await this.deps.repo.activateFolderGrantsForEmails(emails, now);
    if (activated.length > 0) {
      await recordAudit(this.deps.repo, {
        ts: now,
        actorType: 'system',
        actorId: user.id,
        action: 'auth.grants_auto_activated',
        targetEmail: email,
        details: { provider, count: activated.length },
      });
    }
    await this.deps.repo.updateUserLastSeen(user.id, now);

    return { user, created, activatedGrants: activated.length };
  }

  private async provision(identity: ResolvedIdentity, email: string, now: number): Promise<User> {
    const user: User = {
      id: crypto.randomUUID(),
      email,
      displayName: identity.displayName ?? null,
      createdAt: now,
      lastSeenAt: now,
      isOperator: identity.isOperator === true || this.deps.config.OPERATOR_EMAILS.includes(email),
      commentNotifications: false,
      deactivatedAt: null,
    };
    await this.deps.repo.insertUser(user);
    await recordAudit(this.deps.repo, {
      ts: now,
      actorType: 'system',
      actorId: user.id,
      action: 'user.provisioned',
      targetEmail: email,
      details: { is_operator: user.isOperator, provider: identity.provider },
    });
    this.deps.logger.debug('user_provisioned_by_plugin', { provider: identity.provider });
    return user;
  }
}
