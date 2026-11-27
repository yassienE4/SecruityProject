import { Writable } from 'node:stream';
import { createLogger } from '../../src/logger';

function capture() {
  const lines: Record<string, unknown>[] = [];
  const destination = new Writable({
    write(chunk: Buffer, _encoding, done) {
      lines.push(JSON.parse(chunk.toString('utf8')) as Record<string, unknown>);
      done();
    },
  });
  return { logger: createLogger(destination), lines };
}

describe('structured logging', () => {
  it('drops credentials, seeds, tokens and bodies but keeps the event', () => {
    const { logger, lines } = capture();
    logger.info({
      event: 'synthetic.probe',
      correlationId: 'c-1',
      password: 'river lantern cotton orbit 472!',
      token: 'tok-secret',
      secret: 'shh',
      seed: 'JBSWY3DPEHPK3PXP',
      recoveryCode: 'abcd-efgh',
      cookie: 'aegis.sid=s%3Aabc',
      authorization: 'Bearer abc',
      headers: { cookie: 'x' },
      body: { grade: 'A' },
      err: new Error('database password=hunter2'),
      nested: {
        password: 'p',
        token: 't',
        seed: 's',
        connectionString: 'postgres://u:p@h/db',
      },
    });
    const text = JSON.stringify(lines);
    for (const leaked of [
      'river lantern',
      'tok-secret',
      'shh',
      'JBSWY3DPEHPK3PXP',
      'abcd-efgh',
      'aegis.sid',
      'Bearer',
      'grade',
      'hunter2',
      'postgres://',
    ])
      expect(text).not.toContain(leaked);
    expect(lines[0]).toMatchObject({
      event: 'synthetic.probe',
      correlationId: 'c-1',
      level: 30,
    });
  });

  it('keeps only the class name of an error logged directly', () => {
    const { logger, lines } = capture();
    logger.error(new TypeError('connect postgres://u:hunter2@db failed'));
    expect(JSON.stringify(lines)).not.toContain('hunter2');
    expect(lines[0]).toMatchObject({ errorName: 'TypeError', level: 50 });
  });
});
