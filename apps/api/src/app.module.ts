import { Module } from '@nestjs/common';
import { AuditService } from './audit.service';
import { DatabaseService } from './database.service';
import { HealthController } from './health.controller';
import { LocalProbeController } from './local-probe.controller';
import { InvitationController } from './invitation.controller';
import { InvitationService } from './invitation.service';
import { APP_GUARD } from '@nestjs/core';
import { AuthController, LearningController } from './auth.controller';
import { MfaService } from './mfa.service';
import { MfaGuard } from './mfa.guard';
import { PermissionProbeController } from './permission-probe.controller';
import { PermissionsService } from './permissions.service';
import { CatalogController } from './catalog.controller';
import { CatalogService } from './catalog.service';
import { MembershipController } from './membership.controller';
import { MembershipService } from './membership.service';
import { PrivilegesController } from './privileges.controller';
import { PrivilegesService } from './privileges.service';
import {
  CredentialController,
  LifecycleController,
  RecoveryController,
} from './recovery.controller';
import { RecoveryService } from './recovery.service';
import { AnnouncementController } from './announcement.controller';
import { AnnouncementService } from './announcement.service';
import { AssignmentController } from './assignment.controller';
import { AssignmentService } from './assignment.service';
import { PrivateFileController } from './private-file.controller';
import { PrivateFileService } from './private-file.service';
import { NotificationStatusController } from './notification-status.controller';
import { NotificationStatusService } from './notification-status.service';
import { MaterialController } from './material.controller';
import { MaterialService } from './material.service';
import { SubmissionController } from './submission.controller';
import { SubmissionService } from './submission.service';
import { GradeController } from './grade.controller';
import { GradeService } from './grade.service';
import { AmendmentController } from './amendment.controller';
import { AmendmentService } from './amendment.service';
import { PrivacyController } from './privacy.controller';
import { PrivacyService } from './privacy.service';
import { ReportController } from './report.controller';
import { ReportService } from './report.service';
import { AccountDataController } from './account-data.controller';
import { AccountDataService } from './account-data.service';
import {
  SecurityAlertController,
  SecurityDashboardController,
} from './security-dashboard.controller';
import { TranscriptVerificationController } from './transcript-verification.controller';
import { PasskeyController } from './passkey.controller';
import { PasskeyService } from './passkey.service';
import {
  NavigationController,
  NavigationService,
} from './navigation.controller';
import { TranscriptVerificationService } from './transcript-verification.service';
import { SecurityDashboardService } from './security-dashboard.service';

@Module({
  controllers: [
    AccountDataController,
    SecurityDashboardController,
    SecurityAlertController,
    TranscriptVerificationController,
    PasskeyController,
    NavigationController,
    HealthController,
    LocalProbeController,
    InvitationController,
    AuthController,
    LearningController,
    PermissionProbeController,
    CatalogController,
    MembershipController,
    PrivilegesController,
    RecoveryController,
    CredentialController,
    LifecycleController,
    AnnouncementController,
    AssignmentController,
    PrivateFileController,
    NotificationStatusController,
    MaterialController,
    SubmissionController,
    GradeController,
    AmendmentController,
    PrivacyController,
    ReportController,
  ],
  providers: [
    TranscriptVerificationService,
    PasskeyService,
    NavigationService,
    AccountDataService,
    SecurityDashboardService,
    DatabaseService,
    AuditService,
    InvitationService,
    MfaService,
    PermissionsService,
    CatalogService,
    MembershipService,
    PrivilegesService,
    RecoveryService,
    AnnouncementService,
    AssignmentService,
    PrivateFileService,
    NotificationStatusService,
    MaterialService,
    SubmissionService,
    GradeService,
    AmendmentService,
    PrivacyService,
    ReportService,
    { provide: APP_GUARD, useClass: MfaGuard },
  ],
})
export class AppModule {}
