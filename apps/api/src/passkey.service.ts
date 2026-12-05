import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  type AuthenticatorTransportFuture,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { DatabaseService } from './database.service';
import { MfaService, type AuthenticatedMfa } from './mfa.service';
import {
  ceremonyLifetime,
  passkeyLimit,
  relyingParty,
  type WebAuthnCeremony,
} from './webauthn';

/**
 * SRS M01-07: a signed-in user manages their own passkeys.
 *
 * Registering or revoking a passkey changes how the account can be entered, so
 * both need a sign-in under five minutes old (the same freshness rule as the
 * data export), and both are audited. A user sees and changes only their own
 * credentials; there is no administrative route that registers a passkey for
 * someone else. Attestation is not requested (`none`): the course demo trusts
 * any authenticator that performs user verification, and asking for vendor
 * attestation would add a privacy cost without a policy that uses it.
 */
@Injectable()
export class PasskeyService {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(MfaService) private readonly mfa: MfaService,
  ) {}

  private async audit(action: string, outcome: string, actorId: string) {
    await this.database.auditEvent.create({
      data: { action, outcome, actorId, correlationId: randomUUID() },
    });
  }

  private async requireFresh(session: AuthenticatedMfa, action: string) {
    const policy = await this.mfa.sessionPolicy(session, { sensitive: true });
    if (policy.status !== 'authenticated' || !policy.fresh) {
      await this.audit(action, 'reauthentication-required', session.userId);
      throw new ForbiddenException();
    }
  }

  async list(session: AuthenticatedMfa) {
    const rows = await this.database.$queryRaw<
      {
        id: string;
        name: string;
        deviceType: string;
        backedUp: boolean;
        createdAt: Date;
        lastUsedAt: Date | null;
      }[]
    >`SELECT id, name, device_type AS "deviceType", backed_up AS "backedUp",
        created_at AS "createdAt", last_used_at AS "lastUsedAt"
      FROM webauthn_credential
      WHERE user_id = ${session.userId}::uuid AND revoked_at IS NULL
      ORDER BY created_at`;
    return { syntheticOnly: true, limit: passkeyLimit, items: rows };
  }

  async options(
    session: AuthenticatedMfa,
  ): Promise<{ ceremony: WebAuthnCeremony; options: unknown }> {
    await this.requireFresh(session, 'auth.passkey.register');
    const account = (
      await this.database.$queryRaw<
        { email: string; displayName: string }[]
      >`SELECT account.email_canonical AS email, person.display_name AS "displayName"
        FROM user_account account JOIN person ON person.id = account.person_id
        WHERE account.id = ${session.userId}::uuid AND account.status = 'ACTIVE'`
    )[0];
    if (!account) throw new ForbiddenException();
    const existing = await this.database.$queryRaw<
      { credentialId: string; transports: string[] }[]
    >`SELECT credential_id AS "credentialId", transports FROM webauthn_credential
      WHERE user_id = ${session.userId}::uuid AND revoked_at IS NULL`;
    if (existing.length >= passkeyLimit) throw new ConflictException();
    const { rpID, rpName } = relyingParty();
    const options = await generateRegistrationOptions({
      rpName,
      rpID,
      userName: account.email,
      userDisplayName: account.displayName,
      userID: new TextEncoder().encode(session.userId),
      timeout: ceremonyLifetime,
      attestationType: 'none',
      excludeCredentials: existing.map((credential) => ({
        id: credential.credentialId,
        transports: credential.transports as AuthenticatorTransportFuture[],
      })),
      authenticatorSelection: {
        residentKey: 'preferred',
        userVerification: 'required',
      },
    });
    return {
      ceremony: {
        purpose: 'register',
        userId: session.userId,
        challenge: options.challenge,
        expiresAt: Date.now() + ceremonyLifetime,
      },
      options,
    };
  }

  async register(
    session: AuthenticatedMfa,
    ceremony: WebAuthnCeremony | undefined,
    name: string,
    response: RegistrationResponseJSON,
  ) {
    await this.requireFresh(session, 'auth.passkey.register');
    if (
      !ceremony ||
      ceremony.purpose !== 'register' ||
      ceremony.userId !== session.userId ||
      ceremony.expiresAt <= Date.now()
    ) {
      await this.audit('auth.passkey.register', 'denied', session.userId);
      throw new ForbiddenException();
    }
    const { origin, rpID } = relyingParty();
    let verification;
    try {
      verification = await verifyRegistrationResponse({
        response,
        expectedChallenge: ceremony.challenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
        requireUserVerification: true,
      });
    } catch {
      verification = undefined;
    }
    if (!verification?.verified || !verification.registrationInfo) {
      await this.audit('auth.passkey.register', 'denied', session.userId);
      throw new ForbiddenException();
    }
    const info = verification.registrationInfo;
    const id = randomUUID();
    const created = await this.database.$transaction(async (transaction) => {
      const count = (
        await transaction.$queryRaw<{ total: number }[]>`
          SELECT count(*)::int AS total FROM webauthn_credential
          WHERE user_id = ${session.userId}::uuid AND revoked_at IS NULL`
      )[0]!.total;
      if (count >= passkeyLimit) return 'limit';
      const inserted = await transaction.$executeRaw`
        INSERT INTO webauthn_credential(id, user_id, credential_id, public_key,
          sign_count, transports, device_type, backed_up, name)
        VALUES (${id}::uuid, ${session.userId}::uuid, ${info.credential.id},
          ${Buffer.from(info.credential.publicKey)}, ${info.credential.counter},
          ${info.credential.transports ?? []}::text[], ${info.credentialDeviceType},
          ${info.credentialBackedUp}, ${name})
        ON CONFLICT (credential_id) DO NOTHING`;
      if (!inserted) return 'duplicate';
      await transaction.auditEvent.create({
        data: {
          action: 'auth.passkey.registered',
          outcome: 'success',
          actorId: session.userId,
          targetId: id,
          correlationId: randomUUID(),
        },
      });
      return 'created';
    });
    if (created !== 'created') {
      await this.audit('auth.passkey.register', 'denied', session.userId);
      throw new ConflictException();
    }
    return { status: 'registered', id };
  }

  async revoke(session: AuthenticatedMfa, id: string) {
    await this.requireFresh(session, 'auth.passkey.revoke');
    const revoked = await this.database.$executeRaw`
      UPDATE webauthn_credential SET revoked_at = clock_timestamp()
      WHERE id = ${id}::uuid AND user_id = ${session.userId}::uuid
      AND revoked_at IS NULL`;
    if (!revoked) {
      await this.audit('auth.passkey.revoke', 'denied', session.userId);
      throw new ForbiddenException();
    }
    await this.database.auditEvent.create({
      data: {
        action: 'auth.passkey.revoked',
        outcome: 'success',
        actorId: session.userId,
        targetId: id,
        correlationId: randomUUID(),
      },
    });
    return { status: 'revoked', id };
  }
}
