import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
} from '@nestjs/common';
import { randomBytes, randomUUID } from 'node:crypto';
import { DatabaseService } from './database.service';
import { encryptInvitation, tokenDigest } from './invitation-crypto';
import { scheduleNotification } from './notification';
import { hashPassword, passwordAllowed } from './passwords';

export type OperatorAuthority = {
  userId: string;
  credentialHash: string;
  until: number;
};

/** Added to every request from a source or on an account being guessed at. */
const throttleDelay = 1000;

@Injectable()
export class InvitationService {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
  ) {}

  async denied(action: string, actorId?: string) {
    await this.database.auditEvent.create({
      data: { action, actorId, correlationId: randomUUID(), outcome: 'denied' },
    });
  }

  async attempt(action: string, subject: string, limit: number) {
    const bucket = tokenDigest(`${action}:${subject}`);
    const rows = await this.database.$queryRaw<{ attempts: number }[]>`
      INSERT INTO identity_attempt (bucket, attempts, expires_at)
      VALUES (${bucket}, 1, now() + interval '15 minutes')
      ON CONFLICT (bucket) DO UPDATE SET
        attempts = CASE WHEN identity_attempt.expires_at <= now() THEN 1 ELSE LEAST(identity_attempt.attempts + 1, 1000000) END,
        expires_at = CASE WHEN identity_attempt.expires_at <= now() THEN now() + interval '15 minutes' ELSE identity_attempt.expires_at END
      RETURNING attempts`;
    return rows[0] !== undefined && rows[0].attempts <= limit;
  }

  /**
   * Records a throttled request and makes it wait. Used for per-source buckets,
   * which slow a guessing source but never refuse it outright: a hard refusal
   * keyed only on an address let anybody behind a shared egress address lock
   * every other user of it out (AUTH-01, Shannon 2026-11-28).
   */
  async slow(action: string) {
    await this.database.auditEvent.create({
      data: { action, correlationId: randomUUID(), outcome: 'delayed' },
    });
    await new Promise((resolve) => setTimeout(resolve, throttleDelay));
  }

  /** A per-source bucket: over its limit the request is slowed, not refused. */
  async throttle(action: string, subject: string, limit: number) {
    if (!(await this.attempt(action, subject, limit)))
      await this.slow(`${action}.throttled`);
  }

  async operator(
    credential: string,
    address: string,
  ): Promise<OperatorAuthority> {
    if (!(await this.attempt('operator', address, 10))) {
      await this.denied('invitation.operator');
      throw new ForbiddenException();
    }
    const credentialHash = tokenDigest(credential);
    return this.database
      .$transaction(async (transaction) => {
        const rows = await transaction.$queryRaw<{ user_id: string }[]>`
        SELECT operator.user_id FROM invitation_operator operator
        JOIN user_account account ON account.id = operator.user_id
        WHERE operator.credential_hash = ${credentialHash} AND operator.enabled
          AND account.status = 'ACTIVE' AND account.disabled_at IS NULL
        FOR SHARE OF account`;
        await transaction.auditEvent.create({
          data: {
            action: 'invitation.operator',
            actorId: rows[0]?.user_id,
            correlationId: randomUUID(),
            outcome: rows.length ? 'allowed' : 'denied',
          },
        });
        return rows[0]
          ? {
              userId: rows[0].user_id,
              credentialHash,
              until: Date.now() + 10 * 60 * 1000,
            }
          : undefined;
      })
      .then((authority) => {
        if (!authority) throw new ForbiddenException();
        return authority;
      });
  }

  async invite(
    authority: OperatorAuthority | undefined,
    email: string,
    displayName: string,
  ) {
    if (!authority || authority.until <= Date.now()) {
      await this.denied('invitation.create');
      throw new ForbiddenException();
    }
    if (!(await this.attempt('invite', authority.userId, 20))) {
      await this.denied('invitation.create', authority.userId);
      throw new ForbiddenException();
    }
    const allowed = await this.database.$transaction(async (transaction) => {
      const operator = await transaction.$queryRaw<{ user_id: string }[]>`
        SELECT operator.user_id FROM invitation_operator operator JOIN user_account account ON account.id = operator.user_id
        WHERE operator.user_id = ${authority.userId}::uuid AND operator.credential_hash = ${authority.credentialHash}
          AND operator.enabled AND account.status = 'ACTIVE' AND account.disabled_at IS NULL FOR SHARE OF account`;
      if (!operator.length) {
        await transaction.auditEvent.create({
          data: {
            action: 'invitation.create',
            actorId: authority.userId,
            correlationId: randomUUID(),
            outcome: 'denied',
          },
        });
        return false;
      }
      await transaction.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${email}, 0))`;
      const existing = await transaction.userAccount.findUnique({
        where: { emailCanonical: email },
      });
      let targetId = existing?.id;
      if (!existing) {
        const person = await transaction.person.create({
          data: { displayName, account: { create: { emailCanonical: email } } },
          include: { account: true },
        });
        targetId = person.account[0]!.id;
        const token = randomBytes(32).toString('base64url');
        const action = await transaction.actionToken.create({
          data: {
            userId: targetId,
            purpose: 'INVITATION',
            tokenHash: tokenDigest(token),
            expiresAt: new Date(Date.now() + 30 * 60 * 1000),
          },
        });
        // The transient ciphertext and its outbox event commit with the
        // account and the token, so an invitation can never exist without a
        // delivery attempt or the reverse.
        await scheduleNotification(transaction, {
          userId: targetId,
          kind: 'invitation-activation',
          tokenId: action.id,
          secretPurpose: 'invitation',
          encryptedSecret: encryptInvitation(action.id, token),
        });
      }
      await transaction.auditEvent.create({
        data: {
          action: 'invitation.create',
          actorId: authority.userId,
          targetId,
          correlationId: randomUUID(),
          outcome: 'processed',
        },
      });
      return true;
    });
    if (!allowed) throw new ForbiddenException();
  }

  async activate(token: string, password: string, address: string) {
    const reject = async () => {
      await this.denied('account.activate');
      throw new BadRequestException();
    };
    await this.throttle('activation', address, 30);
    const digest = tokenDigest(token);
    const tokenAllowed = await this.attempt('activation-token', digest, 10);
    if (!tokenAllowed || !passwordAllowed(password)) return reject();
    const passwordHash = await hashPassword(password);
    if (!passwordHash) return reject();
    const challengeId = randomUUID();
    const activated = await this.database
      .$transaction(async (transaction) => {
        const consumed = await transaction.$queryRaw<{ user_id: string }[]>`
        UPDATE action_token SET consumed_at = clock_timestamp()
        WHERE token_hash = ${digest} AND purpose = 'INVITATION' AND consumed_at IS NULL AND expires_at > clock_timestamp()
        RETURNING user_id`;
        let changed = 0;
        if (consumed[0]) {
          changed = (
            await transaction.userAccount.updateMany({
              where: {
                id: consumed[0].user_id,
                status: 'INVITED',
                passwordHash: null,
                disabledAt: null,
              },
              data: { passwordHash, authVersion: { increment: 1 } },
            })
          ).count;
          if (!changed) throw new BadRequestException();
        }
        await transaction.auditEvent.create({
          data: {
            action: 'account.activate',
            targetId: consumed[0]?.user_id,
            correlationId: randomUUID(),
            outcome: changed ? 'mfa-required' : 'denied',
          },
        });
        if (!changed || !consumed[0]) return undefined;
        const account = await transaction.userAccount.findUniqueOrThrow({
          where: { id: consumed[0].user_id },
          select: { id: true, authVersion: true },
        });
        const challenges = await transaction.$queryRaw<{ expires_at: Date }[]>`
          INSERT INTO mfa_challenge (id, user_id, auth_version, purpose, expires_at)
          VALUES (${challengeId}::uuid, ${account.id}::uuid, ${account.authVersion}, 'MFA_ENROLLMENT', clock_timestamp() + interval '10 minutes') RETURNING expires_at`;
        return { ...account, until: challenges[0]!.expires_at.getTime() };
      })
      .catch((error) => {
        if (error instanceof BadRequestException) return reject();
        throw error;
      });
    if (!activated) throw new BadRequestException();
    return {
      userId: activated.id,
      authVersion: activated.authVersion,
      purpose: 'MFA_ENROLLMENT' as const,
      challengeId,
      until: activated.until,
    };
  }
}
