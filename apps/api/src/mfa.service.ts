import {
  ForbiddenException,
  Inject,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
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
import { readKeyring } from './keyring';
import type { Prisma } from './generated/prisma/client';
import { absoluteTimeout, sessionTiming } from './session-policy';
import { bindingVerdict, sessionContext } from './device-binding';
import {
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransportFuture,
} from '@simplewebauthn/server';
import {
  ceremonyLifetime,
  relyingParty,
  type WebAuthnCeremony,
} from './webauthn';

export type PendingMfa = {
  userId: string;
  authVersion: number;
  purpose: 'MFA_ENROLLMENT' | 'MFA_CHALLENGE';
  challengeId: string;
  until: number;
};
export type AuthenticatedMfa = Omit<PendingMfa, 'purpose'>;
type Transaction = Prisma.TransactionClient;

/**
 * An enrollment challenge is only issued after a fresh password with the
 * account's factors already revoked: first activation (INVITED), assisted
 * recovery (RECOVERY_HOLD), or a self-service reset that leaves the account
 * ACTIVE but factor-less. `enrollment()` and `factor()` separately refuse an
 * already-verified factor, so an ACTIVE account with a working factor can never
 * re-enroll through this path.
 */
const enrollmentStatuses = ['INVITED', 'ACTIVE', 'RECOVERY_HOLD'];
const otherStatuses = ['ACTIVE'];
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

/**
 * Verify and consume one second-factor code for an account whose factor row is
 * already locked: a TOTP step must be newer than the last accepted one (replay
 * refusal), and a recovery code is single-use. Shared by sign-in and step-up so
 * the two can never disagree about what a valid code is.
 */
async function consumeFactorCode(
  transaction: Transaction,
  accountId: string,
  factor: Factor,
  code: string,
  method: 'totp' | 'recovery',
  now: number,
): Promise<boolean> {
  if (method === 'totp') {
    const step = acceptedStep(
      decryptSeed(accountId, factor.encrypted_seed, factor.key_version),
      code,
      now,
    );
    if (step === undefined || BigInt(step) <= factor.last_step) return false;
    await transaction.$executeRaw`UPDATE totp_factor SET last_step = ${BigInt(step)} WHERE user_id = ${accountId}::uuid`;
    return true;
  }
  if (!/^[a-f0-9]{32}$/.test(code)) return false;
  return (
    (await transaction.$executeRaw`UPDATE recovery_code SET consumed_at = clock_timestamp() WHERE user_id = ${accountId}::uuid AND code_hash = ${tokenDigest(`recovery:${accountId}:${code}`)} AND consumed_at IS NULL`) ===
    1
  );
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
    // A hard limit per source *and* account caps online guessing from one place
    // without letting that place refuse anybody else's sign-in.
    const pairAllowed = await this.invitations.attempt(
      'password-pair',
      `${address}\n${email}`,
      30,
    );
    if (!pairAllowed) return this.deny('auth.password');
    const addressAllowed = await this.invitations.attempt(
      'password-address',
      address,
      30,
    );
    const accountAllowed = await this.invitations.attempt(
      'password-account',
      email,
      10,
    );
    // The account and source buckets slow guessing; neither refuses a correct
    // password. A refusal keyed on the account let anybody who knows an address
    // lock its owner out (F14); one keyed on the source let anybody behind a
    // shared egress address lock every other user of it out (AUTH-01). The pair
    // limit above and mandatory MFA stay hard limits.
    if (!addressAllowed || !accountAllowed)
      await this.invitations.slow('auth.password.throttled');
    const account = await this.database.userAccount.findUnique({
      where: { emailCanonical: email },
    });
    const candidateHash = account?.passwordHash ?? dummyPasswordHash;
    const verification = await verifyAndUpgradePassword(
      candidateHash,
      password,
    );
    if (verification.busy) throw new ServiceUnavailableException();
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
        !['INVITED', 'ACTIVE', 'RECOVERY_HOLD'].includes(current.status) ||
        // An ACTIVE account must have a verified factor; a restricted
        // (INVITED/RECOVERY_HOLD) account must not, because its factors were
        // revoked by the transition that placed it there. A verified factor on a
        // restricted account therefore never yields a challenge.
        (current.status === 'ACTIVE' && !enrolled) ||
        (current.status !== 'ACTIVE' && enrolled)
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
    const expected =
      pending.purpose === 'MFA_ENROLLMENT' ? enrollmentStatuses : otherStatuses;
    if (
      !account ||
      account.auth_version !== pending.authVersion ||
      account.disabled_at ||
      !account.password_hash ||
      !expected.includes(account.status)
    )
      return undefined;
    const challenges = await transaction.$queryRaw<Challenge[]>`
      SELECT id, purpose FROM mfa_challenge WHERE id = ${pending.challengeId}::uuid AND user_id = ${account.id}::uuid
      AND auth_version = ${account.auth_version} AND purpose = ${pending.purpose} AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > clock_timestamp() FOR UPDATE`;
    return challenges.length ? account : undefined;
  }

  async enrollment(pending: PendingMfa | undefined, address: string) {
    await this.invitations.throttle('enrollment-address', address, 30);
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
        const sealed = encryptSeed(account.id, secret);
        await transaction.$executeRaw`INSERT INTO totp_factor (user_id, encrypted_seed, key_version, key_id, enrollment_challenge_id)
          VALUES (${account.id}::uuid, ${sealed.encrypted}, ${sealed.keyVersion}, ${sealed.keyId}, ${pending.challengeId}::uuid)
          ON CONFLICT (user_id) DO UPDATE SET encrypted_seed = EXCLUDED.encrypted_seed, key_version = EXCLUDED.key_version, key_id = EXCLUDED.key_id, enrollment_challenge_id = EXCLUDED.enrollment_challenge_id`;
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
    userAgent?: string,
  ) {
    // The per-account limit below is the hard cap on factor guessing; the
    // source is only slowed, for the same reason as the password step.
    await this.invitations.throttle('factor-address', address, 30);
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
      if (valid && account && factor)
        valid =
          (method === 'totp' || !enrollment) &&
          (await consumeFactorCode(
            transaction,
            account.id,
            factor,
            code,
            method,
            now.getTime(),
          ));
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
      return {
        authenticated: await this.complete(
          transaction,
          account,
          pending,
          method === 'recovery' ? 'auth.recovery-code' : 'auth.totp',
          address,
          userAgent,
        ),
        recoveryCodes,
      };
    });
    if (!result) throw new ForbiddenException();
    return result;
  }

  /**
   * Turn a proven pending challenge into an authenticated session bound to
   * this client (SRS M06-05). Shared by every second factor.
   */
  private async complete(
    transaction: Transaction,
    account: Account,
    pending: PendingMfa,
    action: string,
    address: string,
    userAgent?: string,
  ): Promise<AuthenticatedMfa> {
    const context = sessionContext(account.id, userAgent, address);
    const grants = await transaction.$queryRaw<
      { authenticated_until: Date }[]
    >`UPDATE mfa_challenge SET consumed_at = clock_timestamp(), last_activity_at = clock_timestamp(), authenticated_until = clock_timestamp() + ${absoluteTimeout} * interval '1 millisecond', device_digest = ${context.device}, network_digest = ${context.network} WHERE id = ${pending.challengeId}::uuid RETURNING authenticated_until`;
    await this.audit(transaction, action, 'authenticated', account.id);
    return {
      userId: account.id,
      authVersion: account.auth_version,
      challengeId: pending.challengeId,
      until: grants[0]!.authenticated_until.getTime(),
    };
  }

  /**
   * SRS M01-07: the passkeys that may prove this account's second factor. Only
   * live credentials registered after the current TOTP enrollment count, so a
   * passkey from before a recovery or reset can never return (the database
   * also revokes them when the factor is deleted).
   */
  private async passkeys(transaction: Transaction, userId: string) {
    return transaction.$queryRaw<
      {
        id: string;
        credentialId: string;
        publicKey: Buffer;
        signCount: bigint;
        transports: string[];
      }[]
    >`SELECT credential.id, credential.credential_id AS "credentialId",
        credential.public_key AS "publicKey", credential.sign_count AS "signCount",
        credential.transports
      FROM webauthn_credential credential
      JOIN totp_factor factor ON factor.user_id = credential.user_id
      WHERE credential.user_id = ${userId}::uuid AND credential.revoked_at IS NULL
      AND factor.verified_at IS NOT NULL
      AND credential.created_at >= factor.verified_at
      ORDER BY credential.created_at
      FOR UPDATE OF credential`;
  }

  /** The step-up state of a live session, or undefined if none is pending. */
  private async stepUpState(
    transaction: Transaction,
    authenticated: AuthenticatedMfa,
    userAgent: string | undefined,
    address: string,
  ) {
    const rows = await transaction.$queryRaw<
      { device_digest: string | null; step_up_required_at: Date | null }[]
    >`SELECT device_digest, step_up_required_at FROM mfa_challenge
      WHERE id = ${authenticated.challengeId}::uuid AND user_id = ${authenticated.userId}::uuid
      AND consumed_at IS NOT NULL AND revoked_at IS NULL FOR UPDATE`;
    const row = rows[0];
    const current = sessionContext(authenticated.userId, userAgent, address);
    if (
      !row?.step_up_required_at ||
      !row.device_digest ||
      row.device_digest !== current.device
    )
      return undefined;
    return current;
  }

  /**
   * Begin a passkey ceremony: at sign-in for a password-verified pending
   * challenge, or at step-up for a session suspended by a network change.
   */
  async passkeyOptions(
    pending: PendingMfa | undefined,
    authenticated: AuthenticatedMfa | undefined,
    userAgent: string | undefined,
    address: string,
  ): Promise<{ ceremony: WebAuthnCeremony; options: unknown }> {
    await this.invitations.throttle('factor-address', address, 30);
    const stepUp =
      authenticated &&
      (await this.sessionPolicy(authenticated)).status === 'authenticated';
    const found = await this.database.$transaction(async (transaction) => {
      let userId: string | undefined;
      let purpose: WebAuthnCeremony['purpose'] = 'sign-in';
      if (stepUp && authenticated) {
        if (
          await this.stepUpState(transaction, authenticated, userAgent, address)
        ) {
          userId = authenticated.userId;
          purpose = 'step-up';
        }
      } else {
        const account = await this.pending(transaction, pending);
        if (account && pending?.purpose === 'MFA_CHALLENGE')
          userId = account.id;
      }
      const credentials = userId
        ? await this.passkeys(transaction, userId)
        : [];
      if (!userId || !credentials.length) {
        await this.audit(transaction, 'auth.passkey', 'denied', userId);
        return undefined;
      }
      return { userId, purpose, credentials };
    });
    if (!found) throw new ForbiddenException();
    const { rpID } = relyingParty();
    const options = await generateAuthenticationOptions({
      rpID,
      userVerification: 'required',
      timeout: ceremonyLifetime,
      allowCredentials: found.credentials.map((credential) => ({
        id: credential.credentialId,
        transports: credential.transports as AuthenticatorTransportFuture[],
      })),
    });
    return {
      ceremony: {
        purpose: found.purpose,
        userId: found.userId,
        challenge: options.challenge,
        expiresAt: Date.now() + ceremonyLifetime,
      },
      options,
    };
  }

  /**
   * Finish a passkey ceremony. The ceremony was removed from the session by
   * the caller before this runs, so a challenge is never usable twice.
   */
  async passkeyVerify(
    ceremony: WebAuthnCeremony | undefined,
    pending: PendingMfa | undefined,
    authenticated: AuthenticatedMfa | undefined,
    response: AuthenticationResponseJSON | undefined,
    userAgent: string | undefined,
    address: string,
  ): Promise<AuthenticatedMfa> {
    await this.invitations.throttle('factor-address', address, 30);
    const accountAllowed = await this.invitations.attempt(
      'factor-account',
      ceremony?.userId ?? 'anonymous',
      10,
    );
    const action =
      ceremony?.purpose === 'step-up' ? 'auth.step-up' : 'auth.passkey';
    if (
      !accountAllowed ||
      !ceremony ||
      !response ||
      ceremony.purpose === 'register' ||
      ceremony.expiresAt <= Date.now()
    )
      return this.deny(action);
    const stepUp = ceremony.purpose === 'step-up';
    if (
      stepUp &&
      (!authenticated ||
        authenticated.userId !== ceremony.userId ||
        (await this.sessionPolicy(authenticated)).status !== 'authenticated')
    )
      return this.deny(action);
    const result = await this.database.$transaction(async (transaction) => {
      const refuse = async () => {
        await this.audit(transaction, action, 'denied', ceremony.userId);
        return undefined;
      };
      let account: Account | undefined;
      let current: ReturnType<typeof sessionContext> | undefined;
      if (stepUp) {
        current = await this.stepUpState(
          transaction,
          authenticated!,
          userAgent,
          address,
        );
        if (!current) return refuse();
      } else {
        account = await this.pending(transaction, pending);
        if (
          !account ||
          pending?.purpose !== 'MFA_CHALLENGE' ||
          account.id !== ceremony.userId
        )
          return refuse();
      }
      const credential = (
        await this.passkeys(transaction, ceremony.userId)
      ).find((entry) => entry.credentialId === response.id);
      if (!credential) return refuse();
      const { origin, rpID } = relyingParty();
      let verification;
      try {
        verification = await verifyAuthenticationResponse({
          response,
          expectedChallenge: ceremony.challenge,
          expectedOrigin: origin,
          expectedRPID: rpID,
          requireUserVerification: true,
          credential: {
            id: credential.credentialId,
            publicKey: new Uint8Array(credential.publicKey),
            counter: Number(credential.signCount),
          },
        });
      } catch {
        // A signature, origin, RP, challenge or counter failure. A counter that
        // did not move forward suggests a cloned authenticator.
        return refuse();
      }
      if (!verification.verified) return refuse();
      await transaction.$executeRaw`UPDATE webauthn_credential
        SET sign_count = ${verification.authenticationInfo.newCounter},
          last_used_at = clock_timestamp()
        WHERE id = ${credential.id}::uuid`;
      if (stepUp) {
        await transaction.$executeRaw`UPDATE mfa_challenge SET network_digest = ${current!.network}, step_up_required_at = NULL, last_activity_at = clock_timestamp() WHERE id = ${authenticated!.challengeId}::uuid`;
        await this.audit(
          transaction,
          'auth.step-up',
          'verified',
          ceremony.userId,
        );
        return authenticated!;
      }
      return this.complete(
        transaction,
        account!,
        pending!,
        'auth.passkey',
        address,
        userAgent,
      );
    });
    if (!result) throw new ForbiddenException();
    return result;
  }

  async sessionPolicy(
    authenticated?: AuthenticatedMfa,
    {
      activity = false,
      sensitive = false,
    }: { activity?: boolean; sensitive?: boolean } = {},
  ) {
    if (!authenticated) {
      if (sensitive) await this.invitations.denied('auth.freshness');
      return { status: 'anonymous' } as const;
    }
    return this.database.$transaction(async (transaction) => {
      const rows = await transaction.$queryRaw<
        {
          consumed_at: Date;
          last_activity_at: Date;
          authenticated_until: Date;
          revoked_at: Date | null;
        }[]
      >`SELECT challenge.consumed_at, challenge.last_activity_at, challenge.authenticated_until, challenge.revoked_at
        FROM mfa_challenge challenge JOIN user_account account ON account.id = challenge.user_id JOIN totp_factor factor ON factor.user_id = account.id
        WHERE account.id = ${authenticated.userId}::uuid AND account.status = 'ACTIVE' AND account.disabled_at IS NULL AND account.auth_version = ${authenticated.authVersion}
        AND challenge.id = ${authenticated.challengeId}::uuid AND challenge.auth_version = account.auth_version AND challenge.consumed_at IS NOT NULL AND factor.verified_at IS NOT NULL FOR UPDATE OF challenge`;
      const grant = rows[0];
      if (!grant || grant.revoked_at) {
        if (sensitive)
          await this.audit(
            transaction,
            'auth.freshness',
            'denied',
            authenticated.userId,
          );
        return { status: 'expired' } as const;
      }
      const now = (
        await transaction.$queryRaw<
          { now: Date }[]
        >`SELECT clock_timestamp() AS now`
      )[0]!.now.getTime();
      let timing = sessionTiming(
        grant.consumed_at.getTime(),
        grant.last_activity_at.getTime(),
        now,
      );
      if (timing.expired || grant.authenticated_until.getTime() <= now) {
        await transaction.$executeRaw`UPDATE mfa_challenge SET revoked_at = clock_timestamp() WHERE id = ${authenticated.challengeId}::uuid`;
        await this.audit(
          transaction,
          'auth.session',
          'expired',
          authenticated.userId,
        );
        return { status: 'expired' } as const;
      }
      if (sensitive)
        await this.audit(
          transaction,
          'auth.freshness',
          timing.fresh ? 'fresh' : 'reauthentication-required',
          authenticated.userId,
        );
      if (activity && (!sensitive || timing.fresh)) {
        await transaction.$executeRaw`UPDATE mfa_challenge SET last_activity_at = ${new Date(now)} WHERE id = ${authenticated.challengeId}::uuid`;
        timing = sessionTiming(grant.consumed_at.getTime(), now, now);
      }
      return {
        status: 'authenticated',
        idleExpiresAt: timing.idleExpiresAt,
        absoluteExpiresAt: timing.absoluteExpiresAt,
        freshUntil: timing.freshUntil,
        fresh: timing.fresh,
      } as const;
    });
  }

  async session(
    authenticated?: AuthenticatedMfa,
    pending?: PendingMfa,
    activity = false,
  ) {
    if (
      (await this.sessionPolicy(authenticated, { activity })).status ===
      'authenticated'
    )
      return 'authenticated' as const;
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

  /**
   * Compare the request's client context with the one recorded when this
   * session completed MFA (SRS M06-05). A session from before the binding
   * existed is bound on first use. A different device family revokes the
   * session; a different network suspends it until `stepUp` succeeds.
   */
  async binding(
    authenticated: AuthenticatedMfa | undefined,
    userAgent: string | undefined,
    address: string | undefined,
  ): Promise<'bound' | 'revoked' | 'step-up-required'> {
    if (!authenticated) return 'bound';
    return this.database.$transaction(async (transaction) => {
      const rows = await transaction.$queryRaw<
        {
          device_digest: string | null;
          network_digest: string | null;
          step_up_required_at: Date | null;
        }[]
      >`SELECT device_digest, network_digest, step_up_required_at FROM mfa_challenge
        WHERE id = ${authenticated.challengeId}::uuid AND user_id = ${authenticated.userId}::uuid
        AND consumed_at IS NOT NULL AND revoked_at IS NULL FOR UPDATE`;
      const row = rows[0];
      // No live row: expiry and revocation are the session check's to report.
      if (!row) return 'bound';
      const current = sessionContext(authenticated.userId, userAgent, address);
      if (!row.device_digest || !row.network_digest) {
        await transaction.$executeRaw`UPDATE mfa_challenge SET device_digest = ${current.device}, network_digest = ${current.network} WHERE id = ${authenticated.challengeId}::uuid`;
        return 'bound';
      }
      const verdict = bindingVerdict(
        { device: row.device_digest, network: row.network_digest },
        current,
      );
      if (verdict === 'device-drift') {
        await transaction.$executeRaw`UPDATE mfa_challenge SET revoked_at = clock_timestamp() WHERE id = ${authenticated.challengeId}::uuid`;
        await this.audit(
          transaction,
          'auth.session.binding',
          'device-drift-revoked',
          authenticated.userId,
        );
        return 'revoked';
      }
      if (verdict === 'network-drift' || row.step_up_required_at) {
        if (!row.step_up_required_at) {
          await transaction.$executeRaw`UPDATE mfa_challenge SET step_up_required_at = clock_timestamp() WHERE id = ${authenticated.challengeId}::uuid`;
          await this.audit(
            transaction,
            'auth.session.binding',
            'network-drift-step-up',
            authenticated.userId,
          );
        }
        return 'step-up-required';
      }
      return 'bound';
    });
  }

  /**
   * Re-prove possession of the second factor on a suspended session, then
   * rebind it to the current network. The device family must still match.
   */
  async stepUp(
    authenticated: AuthenticatedMfa | undefined,
    code: string,
    method: 'totp' | 'recovery',
    userAgent: string | undefined,
    address: string,
  ) {
    await this.invitations.throttle('factor-address', address, 30);
    const accountAllowed = await this.invitations.attempt(
      'factor-account',
      authenticated?.userId ?? 'anonymous',
      10,
    );
    if (!accountAllowed || !authenticated) return this.deny('auth.step-up');
    if ((await this.sessionPolicy(authenticated)).status !== 'authenticated')
      return this.deny('auth.step-up');
    const verified = await this.database.$transaction(async (transaction) => {
      const rows = await transaction.$queryRaw<
        { device_digest: string | null; step_up_required_at: Date | null }[]
      >`SELECT device_digest, step_up_required_at FROM mfa_challenge
        WHERE id = ${authenticated.challengeId}::uuid AND user_id = ${authenticated.userId}::uuid
        AND consumed_at IS NOT NULL AND revoked_at IS NULL FOR UPDATE`;
      const row = rows[0];
      const current = sessionContext(authenticated.userId, userAgent, address);
      if (
        !row?.step_up_required_at ||
        !row.device_digest ||
        row.device_digest !== current.device
      ) {
        await this.audit(
          transaction,
          'auth.step-up',
          'denied',
          authenticated.userId,
        );
        return false;
      }
      const factor = (
        await transaction.$queryRaw<
          Factor[]
        >`SELECT * FROM totp_factor WHERE user_id = ${authenticated.userId}::uuid AND verified_at IS NOT NULL FOR UPDATE`
      )[0];
      const now = (
        await transaction.$queryRaw<
          { now: Date }[]
        >`SELECT clock_timestamp() AS now`
      )[0]!.now;
      const valid =
        factor !== undefined &&
        (await consumeFactorCode(
          transaction,
          authenticated.userId,
          factor,
          code,
          method,
          now.getTime(),
        ));
      if (!valid) {
        await this.audit(
          transaction,
          'auth.step-up',
          'denied',
          authenticated.userId,
        );
        return false;
      }
      await transaction.$executeRaw`UPDATE mfa_challenge SET network_digest = ${current.network}, step_up_required_at = NULL, last_activity_at = clock_timestamp() WHERE id = ${authenticated.challengeId}::uuid`;
      await this.audit(
        transaction,
        'auth.step-up',
        'verified',
        authenticated.userId,
      );
      return true;
    });
    if (!verified) throw new ForbiddenException();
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
