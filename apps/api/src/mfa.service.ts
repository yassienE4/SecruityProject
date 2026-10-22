import { ForbiddenException, Inject, Injectable } from '@nestjs/common';
import { randomBytes, randomUUID } from 'node:crypto';
import { DatabaseService } from './database.service';
import { InvitationService } from './invitation.service';
import { tokenDigest } from './invitation-crypto';
import { verifyAndUpgradePassword } from './passwords';
import {
  acceptedStep,
  decryptSeed,
  encryptSeed,
  generateSecret,
} from './mfa-crypto';
import type { Prisma } from './generated/prisma/client';

export type PendingMfa = {
  userId: string;
  authVersion: number;
  purpose: 'MFA_ENROLLMENT' | 'MFA_CHALLENGE';
  challengeId: string;
  until: number;
};
export type AuthenticatedMfa = Omit<PendingMfa, 'purpose'>;
type Transaction = Prisma.TransactionClient;
type Account = {
  id: string;
  status: string;
  auth_version: number;
  password_hash: string | null;
  disabled_at: Date | null;
};
type Challenge = { id: string; purpose: PendingMfa['purpose'] };
type Factor = {
  encrypted_seed: string;
  key_version: number;
  verified_at: Date | null;
  last_step: bigint;
  enrollment_challenge_id: string;
};

export async function createMfaChallenge(
  transaction: Transaction,
  userId: string,
  authVersion: number,
  purpose: PendingMfa['purpose'],
): Promise<PendingMfa> {
  const challengeId = randomUUID();
  const rows = await transaction.$queryRaw<{ expires_at: Date }[]>`
    INSERT INTO mfa_challenge (id, user_id, auth_version, purpose, expires_at)
    VALUES (${challengeId}::uuid, ${userId}::uuid, ${authVersion}, ${purpose}, clock_timestamp() + interval '10 minutes') RETURNING expires_at`;
  return {
    userId,
    authVersion,
    purpose,
    challengeId,
    until: rows[0]!.expires_at.getTime(),
  };
}

@Injectable()
export class MfaService {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(InvitationService) private readonly invitations: InvitationService,
  ) {}

  private async audit(
    transaction: Transaction,
    action: string,
    outcome: string,
    actorId?: string,
  ) {
    await transaction.auditEvent.create({
      data: { action, outcome, actorId, correlationId: randomUUID() },
    });
  }

  private async deny(action: string): Promise<never> {
    await this.invitations.denied(action);
    throw new ForbiddenException();
  }

  async password(email: string, password: string, address: string) {
    const addressAllowed = await this.invitations.attempt(
      'password-address',
      address,
      30,
    );
    if (!addressAllowed) return this.deny('auth.password');
    const accountAllowed = await this.invitations.attempt(
      'password-account',
      email,
      10,
    );
    if (!accountAllowed) return this.deny('auth.password');
    const account = await this.database.userAccount.findUnique({
      where: { emailCanonical: email },
    });
    const candidateHash = account?.passwordHash ?? dummyPasswordHash;
    const verification = await verifyAndUpgradePassword(
      candidateHash,
      password,
    );
    const pending = await this.database.$transaction(async (transaction) => {
      const rows = account
        ? await transaction.$queryRaw<
            Account[]
          >`SELECT * FROM user_account WHERE id = ${account.id}::uuid FOR UPDATE`
        : [];
      const current = rows[0];
      const factors = current
        ? await transaction.$queryRaw<
            Factor[]
          >`SELECT * FROM totp_factor WHERE user_id = ${current.id}::uuid`
        : [];
      const enrolled = Boolean(factors[0]?.verified_at);
      if (
        !verification.valid ||
        !current ||
        current.password_hash !== account?.passwordHash ||
        current.disabled_at ||
        !['INVITED', 'ACTIVE'].includes(current.status) ||
        (current.status === 'ACTIVE' && !enrolled) ||
        (current.status === 'INVITED' && enrolled)
      ) {
        await this.audit(transaction, 'auth.password', 'denied');
        return undefined;
      }
      if (verification.upgradedHash)
        await transaction.userAccount.update({
          where: { id: current.id },
          data: { passwordHash: verification.upgradedHash },
        });
      const result = await createMfaChallenge(
        transaction,
        current.id,
        current.auth_version,
        enrolled ? 'MFA_CHALLENGE' : 'MFA_ENROLLMENT',
      );
      await this.audit(
        transaction,
        'auth.password',
        'mfa-required',
        current.id,
      );
      return result;
    });
    if (!pending) throw new ForbiddenException();
    return pending;
  }

  private async pending(
    transaction: Transaction,
    pending: PendingMfa | undefined,
  ) {
    if (!pending || pending.until <= Date.now()) return undefined;
    const rows = await transaction.$queryRaw<
      Account[]
    >`SELECT * FROM user_account WHERE id = ${pending.userId}::uuid FOR UPDATE`;
    const account = rows[0];
    if (
      !account ||
      account.auth_version !== pending.authVersion ||
      account.disabled_at ||
      !account.password_hash ||
      account.status !==
        (pending.purpose === 'MFA_ENROLLMENT' ? 'INVITED' : 'ACTIVE')
    )
      return undefined;
    const challenges = await transaction.$queryRaw<Challenge[]>`
      SELECT id, purpose FROM mfa_challenge WHERE id = ${pending.challengeId}::uuid AND user_id = ${account.id}::uuid
      AND auth_version = ${account.auth_version} AND purpose = ${pending.purpose} AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > clock_timestamp() FOR UPDATE`;
    return challenges.length ? account : undefined;
  }

  async enrollment(pending: PendingMfa | undefined, address: string) {
    if (!(await this.invitations.attempt('enrollment-address', address, 30)))
      return this.deny('auth.enrollment');
    const result = await this.database.$transaction(async (transaction) => {
      const account = await this.pending(transaction, pending);
      if (!account || pending?.purpose !== 'MFA_ENROLLMENT') {
        await this.audit(transaction, 'auth.enrollment', 'denied');
        return undefined;
      }
      const factors = await transaction.$queryRaw<
        Factor[]
      >`SELECT * FROM totp_factor WHERE user_id = ${account.id}::uuid`;
      const factor = factors[0];
      if (factor?.verified_at) {
        await this.audit(transaction, 'auth.enrollment', 'denied', account.id);
        return undefined;
      }
      let secret: string;
      if (factor?.enrollment_challenge_id === pending.challengeId)
        secret = decryptSeed(
          account.id,
          factor.encrypted_seed,
          factor.key_version,
        );
      else {
        secret = generateSecret();
        const encrypted = encryptSeed(account.id, secret);
        await transaction.$executeRaw`INSERT INTO totp_factor (user_id, encrypted_seed, key_version, enrollment_challenge_id)
          VALUES (${account.id}::uuid, ${encrypted}, 1, ${pending.challengeId}::uuid)
          ON CONFLICT (user_id) DO UPDATE SET encrypted_seed = EXCLUDED.encrypted_seed, key_version = 1, enrollment_challenge_id = EXCLUDED.enrollment_challenge_id`;
      }
      await this.audit(transaction, 'auth.enrollment', 'issued', account.id);
      return {
        secret,
        uri: `otpauth://totp/Aegis:${account.id}?secret=${secret}&issuer=Aegis&algorithm=SHA1&digits=6&period=30`,
      };
    });
    if (!result) throw new ForbiddenException();
    return result;
  }

  async factor(
    pending: PendingMfa | undefined,
    code: string,
    method: 'totp' | 'recovery',
    address: string,
  ) {
    const addressAllowed = await this.invitations.attempt(
      'factor-address',
      address,
      30,
    );
    if (!addressAllowed) return this.deny('auth.factor');
    const accountAllowed = await this.invitations.attempt(
      'factor-account',
      pending?.userId ?? 'anonymous',
      10,
    );
    if (!accountAllowed) return this.deny('auth.factor');
    const result = await this.database.$transaction(async (transaction) => {
      const account = await this.pending(transaction, pending);
      const factors = account
        ? await transaction.$queryRaw<
            Factor[]
          >`SELECT * FROM totp_factor WHERE user_id = ${account.id}::uuid FOR UPDATE`
        : [];
      const factor = factors[0];
      const enrollment = pending?.purpose === 'MFA_ENROLLMENT';
      const now = (
        await transaction.$queryRaw<
          { now: Date }[]
        >`SELECT clock_timestamp() AS now`
      )[0]!.now;
      let valid = Boolean(
        account &&
        factor &&
        (enrollment
          ? !factor.verified_at &&
            factor.enrollment_challenge_id === pending?.challengeId
          : factor.verified_at),
      );
      if (valid && account && factor) {
        if (method === 'totp') {
          const step = acceptedStep(
            decryptSeed(account.id, factor.encrypted_seed, factor.key_version),
            code,
            now.getTime(),
          );
          valid = step !== undefined && BigInt(step) > factor.last_step;
          if (valid)
            await transaction.$executeRaw`UPDATE totp_factor SET last_step = ${BigInt(step!)} WHERE user_id = ${account.id}::uuid`;
        } else {
          valid = !enrollment && /^[a-f0-9]{32}$/.test(code);
          if (valid)
            valid =
              (await transaction.$executeRaw`UPDATE recovery_code SET consumed_at = clock_timestamp() WHERE user_id = ${account.id}::uuid AND code_hash = ${tokenDigest(`recovery:${account.id}:${code}`)} AND consumed_at IS NULL`) ===
              1;
        }
      }
      if (!valid || !account || !pending) {
        await this.audit(transaction, 'auth.factor', 'denied', account?.id);
        return undefined;
      }
      let recoveryCodes: string[] | undefined;
      if (enrollment) {
        recoveryCodes = Array.from({ length: 10 }, () =>
          randomBytes(16).toString('hex'),
        );
        for (const recoveryCode of recoveryCodes)
          await transaction.$executeRaw`INSERT INTO recovery_code (user_id, code_hash) VALUES (${account.id}::uuid, ${tokenDigest(`recovery:${account.id}:${recoveryCode}`)})`;
        await transaction.$executeRaw`UPDATE totp_factor SET verified_at = clock_timestamp() WHERE user_id = ${account.id}::uuid`;
        await transaction.userAccount.update({
          where: { id: account.id },
          data: { status: 'ACTIVE' },
        });
      }
      const grants = await transaction.$queryRaw<
        { authenticated_until: Date }[]
      >`UPDATE mfa_challenge SET consumed_at = clock_timestamp(), authenticated_until = clock_timestamp() + interval '30 minutes' WHERE id = ${pending.challengeId}::uuid RETURNING authenticated_until`;
      await this.audit(
        transaction,
        method === 'recovery' ? 'auth.recovery-code' : 'auth.totp',
        'authenticated',
        account.id,
      );
      return {
        authenticated: {
          userId: account.id,
          authVersion: account.auth_version,
          challengeId: pending.challengeId,
          until: grants[0]!.authenticated_until.getTime(),
        },
        recoveryCodes,
      };
    });
    if (!result) throw new ForbiddenException();
    return result;
  }

  async session(authenticated?: AuthenticatedMfa, pending?: PendingMfa) {
    if (authenticated && authenticated.until > Date.now()) {
      const rows = await this.database.$queryRaw<
        { id: string }[]
      >`SELECT account.id FROM user_account account JOIN mfa_challenge challenge ON challenge.user_id = account.id JOIN totp_factor factor ON factor.user_id = account.id
        WHERE account.id = ${authenticated.userId}::uuid AND account.status = 'ACTIVE' AND account.disabled_at IS NULL AND account.auth_version = ${authenticated.authVersion}
        AND challenge.id = ${authenticated.challengeId}::uuid AND challenge.auth_version = account.auth_version AND challenge.consumed_at IS NOT NULL AND challenge.revoked_at IS NULL AND challenge.authenticated_until > clock_timestamp() AND factor.verified_at IS NOT NULL`;
      if (rows.length) return 'authenticated' as const;
    }
    if (
      pending &&
      (await this.database.$transaction(async (transaction) =>
        this.pending(transaction, pending),
      ))
    )
      return pending.purpose === 'MFA_ENROLLMENT'
        ? ('mfa-enrollment' as const)
        : ('mfa-challenge' as const);
    return 'anonymous' as const;
  }

  async logout(authenticated?: AuthenticatedMfa, pending?: PendingMfa) {
    await this.database.$transaction(async (transaction) => {
      const grant = authenticated ?? pending;
      if (grant)
        await transaction.$executeRaw`UPDATE mfa_challenge SET revoked_at = clock_timestamp() WHERE id = ${grant.challengeId}::uuid`;
      await this.audit(transaction, 'auth.logout', 'signed-out', grant?.userId);
    });
  }
}

const dummyPasswordHash =
  '$argon2id$v=19$m=65536,t=3,p=1$ZmFrZXN5bnRoZXRpY3NhbHQ$70HjLP9u6Am8B8hNtnN0gXkEcnQ6mhhplKCNhNd0Tj0';
