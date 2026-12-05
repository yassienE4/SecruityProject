import { Controller, Get, Inject, Injectable, Req } from '@nestjs/common';
import type { Request } from 'express';
import { DatabaseService } from './database.service';
import type { AuthenticatedMfa } from './mfa.service';
import { navigablePages, type LiveGrant } from './navigation';

@Injectable()
export class NavigationService {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
  ) {}

  /** The caller's own live grants, reduced to page paths. */
  async pages(session: AuthenticatedMfa) {
    const grants = await this.database.$queryRaw<LiveGrant[]>`
      SELECT DISTINCT role.code AS role, permission.action,
        assignment.scope_type::text AS scope
      FROM role_assignment assignment
      JOIN role ON role.id = assignment.role_id
      JOIN permission_grant permission ON permission.assignment_id = assignment.id
      WHERE assignment.user_id = ${session.userId}::uuid
      AND assignment.revoked_at IS NULL
      AND assignment.valid_from <= statement_timestamp()
      AND (assignment.valid_until IS NULL OR assignment.valid_until > statement_timestamp())
      AND permission.revoked_at IS NULL
      AND permission.valid_from <= statement_timestamp()
      AND (permission.valid_until IS NULL OR permission.valid_until > statement_timestamp())`;
    return { pages: navigablePages(grants) };
  }
}

/**
 * The pages the side navigation shows to the caller. A display hint only:
 * each page's own route still decides access (see `navigation.ts`). The global
 * MFA guard admits only an authenticated, bound session, so an anonymous or
 * pending caller gets the usual refusal and the browser shows public links.
 */
@Controller('account/navigation')
export class NavigationController {
  constructor(
    @Inject(NavigationService) private readonly navigation: NavigationService,
  ) {}

  @Get()
  pages(@Req() request: Request) {
    return this.navigation.pages(request.session.authenticatedMfa!);
  }
}
