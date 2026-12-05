'use client';

import { useEffect, useState } from 'react';
import { accountRequest } from '../account-request';

type Count = { count: number };
type Dashboard = {
  generatedAt: string;
  windowHours: number;
  authentication: {
    failedSignIns: number;
    successfulSignIns: number;
    throttledSignIns: number;
    failedSignInsByHour: ({ hour: string } & Count)[];
  };
  sessions: {
    active: number;
    suspendedForStepUp: number;
    bindingEvents: ({ outcome: string } & Count)[];
  };
  authorization: {
    denials: number;
    topDeniedActions: ({ action: string } & Count)[];
  };
  accounts: ({ status: string } & Count)[];
  workflow: {
    gradesAwaitingApproval: number;
    amendmentsPending: number;
    uploadsQuarantined: number;
  };
  detections: {
    open: { high: number; medium: number; info: number };
    recent: {
      id: string;
      rule: string;
      severity: 'high' | 'medium' | 'info';
      description: string;
      subjectKind: string;
      subjectId: string | null;
      windowStart: string;
      eventCount: number;
      status: 'OPEN' | 'ACKNOWLEDGED';
      lastSeenAt: string;
    }[];
  };
  resilience: {
    lastVerifiedBackupAt: string | null;
    lastFailedBackupAt: string | null;
    lastAuditExportAt: string | null;
    auditExportBatches: number;
  };
};

function when(value: string | null) {
  return value ? new Date(value).toLocaleString() : 'Never recorded';
}

function Tile({ label, value }: { label: string; value: number | string }) {
  return (
    <div className="stat-tile">
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}

export function SecurityDashboard() {
  const [data, setData] = useState<Dashboard | null>(null);
  const [state, setState] = useState<'loading' | 'denied' | 'error' | 'ok'>(
    'loading',
  );

  async function load() {
    setState('loading');
    try {
      const response = await fetch('/api/security/dashboard', {
        cache: 'no-store',
        credentials: 'same-origin',
        signal: AbortSignal.timeout(15000),
      });
      if (response.status === 403) return setState('denied');
      if (!response.ok) throw new Error('Unavailable');
      setData(await response.json());
      setState('ok');
    } catch {
      setState('error');
    }
  }

  useEffect(() => {
    void load();
  }, []);

  const [acknowledging, setAcknowledging] = useState<string | null>(null);
  async function acknowledge(id: string) {
    setAcknowledging(id);
    try {
      await accountRequest(`/api/security/alerts/${id}/acknowledge`, {});
    } catch {
      // A refused or already-acknowledged alert is shown as it is after reload.
    } finally {
      setAcknowledging(null);
      await load();
    }
  }

  if (state === 'loading') return <p role="status">Loading figures…</p>;
  if (state === 'denied')
    return (
      <p>
        Not available to your account. The dashboard needs a university-wide
        security officer or platform administrator delegation.
      </p>
    );
  if (state === 'error' || !data)
    return <p role="alert">Figures unavailable. Refresh to retry.</p>;
  const peak = Math.max(
    1,
    ...data.authentication.failedSignInsByHour.map((row) => row.count),
  );
  return (
    <div className="security-dashboard">
      <p>
        Last {data.windowHours} hours · generated {when(data.generatedAt)} ·{' '}
        <button type="button" onClick={() => void load()}>
          Refresh
        </button>
      </p>
      <h2>Detections</h2>
      <dl className="stat-grid">
        <Tile label="Open · high" value={data.detections.open.high} />
        <Tile label="Open · medium" value={data.detections.open.medium} />
        <Tile label="Open · info" value={data.detections.open.info} />
      </dl>
      {data.detections.recent.length ? (
        <table>
          <caption>
            Raised by the detection rules over the audit trail (most recent
            first). Also forwarded to the SIEM console.
          </caption>
          <thead>
            <tr>
              <th scope="col">Severity</th>
              <th scope="col">Rule</th>
              <th scope="col">Subject</th>
              <th scope="col">Events</th>
              <th scope="col">Last seen</th>
              <th scope="col">Status</th>
            </tr>
          </thead>
          <tbody>
            {data.detections.recent.map((row) => (
              <tr key={row.id}>
                <td>{row.severity}</td>
                <td>
                  <code>{row.rule}</code>
                  <br />
                  <small>{row.description}</small>
                </td>
                <td>
                  {row.subjectId ? (
                    <code>
                      {row.subjectKind} {row.subjectId.slice(0, 8)}
                    </code>
                  ) : (
                    'service-wide'
                  )}
                </td>
                <td>{row.eventCount}</td>
                <td>{when(row.lastSeenAt)}</td>
                <td>
                  {row.status === 'OPEN' ? (
                    <button
                      type="button"
                      disabled={acknowledging !== null}
                      onClick={() => void acknowledge(row.id)}
                    >
                      Acknowledge
                    </button>
                  ) : (
                    'Acknowledged'
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p>No detections raised.</p>
      )}
      <h2>Authentication</h2>
      <dl className="stat-grid">
        <Tile
          label="Failed sign-ins"
          value={data.authentication.failedSignIns}
        />
        <Tile
          label="Successful sign-ins"
          value={data.authentication.successfulSignIns}
        />
        <Tile label="Throttled" value={data.authentication.throttledSignIns} />
      </dl>
      <h3>Failed sign-ins per hour</h3>
      {data.authentication.failedSignInsByHour.length ? (
        <ul className="bar-list" aria-label="Failed sign-ins per hour">
          {data.authentication.failedSignInsByHour.map((row) => (
            <li key={row.hour}>
              <span>{new Date(row.hour).toLocaleTimeString()}</span>
              <span
                className="bar"
                style={{ width: `${(row.count / peak) * 100}%` }}
                aria-hidden="true"
              />
              <span>{row.count}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p>No failed sign-ins in this window.</p>
      )}
      <h2>Sessions</h2>
      <dl className="stat-grid">
        <Tile label="Active sessions" value={data.sessions.active} />
        <Tile
          label="Suspended for step-up"
          value={data.sessions.suspendedForStepUp}
        />
        {data.sessions.bindingEvents.map((row) => (
          <Tile key={row.outcome} label={row.outcome} value={row.count} />
        ))}
      </dl>
      <h2>Authorization</h2>
      <dl className="stat-grid">
        <Tile label="Denied requests" value={data.authorization.denials} />
      </dl>
      {data.authorization.topDeniedActions.length > 0 && (
        <table>
          <caption>Most denied actions</caption>
          <thead>
            <tr>
              <th scope="col">Action</th>
              <th scope="col">Denials</th>
            </tr>
          </thead>
          <tbody>
            {data.authorization.topDeniedActions.map((row) => (
              <tr key={row.action}>
                <td>
                  <code>{row.action}</code>
                </td>
                <td>{row.count}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <h2>Accounts and workflow</h2>
      <dl className="stat-grid">
        {data.accounts.map((row) => (
          <Tile
            key={row.status}
            label={`Accounts ${row.status}`}
            value={row.count}
          />
        ))}
        <Tile
          label="Grades awaiting approval"
          value={data.workflow.gradesAwaitingApproval}
        />
        <Tile
          label="Corrections pending"
          value={data.workflow.amendmentsPending}
        />
        <Tile
          label="Uploads quarantined"
          value={data.workflow.uploadsQuarantined}
        />
      </dl>
      <h2>Resilience</h2>
      <dl className="stat-grid">
        <Tile
          label="Last verified backup"
          value={when(data.resilience.lastVerifiedBackupAt)}
        />
        <Tile
          label="Last failed backup"
          value={when(data.resilience.lastFailedBackupAt)}
        />
        <Tile
          label="Last audit export sealed"
          value={when(data.resilience.lastAuditExportAt)}
        />
        <Tile
          label="Audit export batches"
          value={data.resilience.auditExportBatches}
        />
      </dl>
    </div>
  );
}
