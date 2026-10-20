import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { DatabaseService } from './database.service';

@Injectable()
export class AuditService {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
  ) {}

  async createSyntheticPerson(displayName: string) {
    return this.database.$transaction(async (transaction) => {
      const person = await transaction.person.create({ data: { displayName } });
      await transaction.auditEvent.create({
        data: {
          action: 'synthetic.person.created',
          targetId: person.id,
          correlationId: randomUUID(),
          outcome: 'success',
        },
      });
      await transaction.outboxEvent.create({
        data: {
          topic: 'foundation.probe',
          dedupeKey: `person:${person.id}`,
          payload: { personId: person.id },
        },
      });
      return person;
    });
  }
}
