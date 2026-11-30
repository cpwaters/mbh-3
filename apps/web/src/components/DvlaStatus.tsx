import { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Clock, RefreshCw } from 'lucide-react';
import {
  SERIOUS_VEHICLE_CHECK_ISSUES,
  VEHICLE_CHECK_ISSUE_LABELS,
  vehicleCheckIssues,
  vehicleNeedsDvlaCheck,
  type Vehicle,
} from '@mbh/domain';
import { genRequestId } from '@mbh/client';
import { useApp } from '../app/context';
import { dispatchAction } from '../lib/dispatch';

// What DVLA says about one vehicle, on its card in the fleet. Warnings only:
// nothing here stops the vehicle being used. Shown only while the founder has
// DVLA vehicle checks switched on, and never for a trailer (no plate of its
// own). The check itself runs on the server a minute or so after it is asked
// for, so a just-queued vehicle says it is being checked.

const ukDate = (iso: string): string =>
  new Date(`${iso.slice(0, 10)}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

export function DvlaStatus({
  vehicle,
  tenantId,
  onChanged,
}: {
  vehicle: Vehicle;
  tenantId: string;
  onChanged: () => void;
}) {
  const app = useApp();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [asked, setAsked] = useState(false);

  // Once asked, look again shortly: the answer lands within a minute or so.
  useEffect(() => {
    if (!asked) return;
    const timer = setTimeout(onChanged, 15_000);
    return () => clearTimeout(timer);
  }, [asked, onChanged]);

  if (!vehicleNeedsDvlaCheck(vehicle)) return null;

  async function recheck(): Promise<void> {
    setBusy(true);
    setError(null);
    const res = await dispatchAction(
      app.auth.getIdToken,
      'recheckVehicle',
      { carrierTenantId: tenantId, vehicleId: vehicle.vehicleId },
      genRequestId()
    );
    setBusy(false);
    if (!res.ok) {
      setError(res.error.message);
      return;
    }
    setAsked(true);
    onChanged();
  }

  const now = new Date().toISOString();
  const check = vehicle.dvla;
  const waiting =
    asked || (vehicle.dvlaQueuedAt !== undefined && (check === undefined || vehicle.dvlaQueuedAt > check.checkedAt));

  const recheckButton = (label: string) => (
    <button
      type="button"
      onClick={() => void recheck()}
      disabled={busy}
      className="inline-flex items-center gap-1 text-xs font-medium text-blue-700 hover:underline disabled:opacity-50"
    >
      <RefreshCw className="w-3 h-3" />
      {busy ? 'Asking…' : label}
    </button>
  );

  let body: JSX.Element;
  if (waiting) {
    body = (
      <p className="flex items-center gap-1.5 text-gray-600">
        <Clock className="w-4 h-4 shrink-0" /> Checking with DVLA…
      </p>
    );
  } else if (check === undefined) {
    body = (
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-gray-600">Not checked with DVLA yet</p>
        {recheckButton('Check now')}
      </div>
    );
  } else {
    const issues = vehicleCheckIssues(check, vehicle, now);
    const serious = issues.filter((i) => SERIOUS_VEHICLE_CHECK_ISSUES.includes(i) || i === 'plate_changed');
    const reminders = issues.filter((i) => !serious.includes(i));
    const v = check.vehicle;
    const facts = [
      v?.taxStatus,
      v?.motExpiry !== undefined ? `MOT to ${ukDate(v.motExpiry)}` : v?.motStatus,
    ].filter((f): f is string => f !== undefined && f !== '');

    body = (
      <div className="space-y-1.5">
        {serious.length === 0 ? (
          <p className="flex items-start gap-1.5 text-emerald-800">
            <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
            <span>
              <span className="font-medium">Checked with DVLA</span>
              {facts.length > 0 && <> · {facts.join(' · ')}</>}
            </span>
          </p>
        ) : (
          <ul className="space-y-1" aria-label="DVLA warnings">
            {serious.map((i) => (
              <li key={i} className="flex items-start gap-1.5 text-red-700 font-medium">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" /> {VEHICLE_CHECK_ISSUE_LABELS[i]}
              </li>
            ))}
          </ul>
        )}
        {reminders.map((i) => (
          <p key={i} className="flex items-start gap-1.5 text-amber-800">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            {VEHICLE_CHECK_ISSUE_LABELS[i]}
            {i === 'make_mismatch' && v?.make !== undefined && ` (DVLA: ${v.make})`}
          </p>
        ))}
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-gray-500">
          <span>Checked {ukDate(check.checkedAt)}</span>
          {recheckButton('Check again')}
        </div>
      </div>
    );
  }

  return (
    <div className="mt-3 pt-3 border-t border-gray-100 text-sm">
      {body}
      {error !== null && (
        <p role="alert" className="mt-1 text-xs text-red-700">
          {error}
        </p>
      )}
    </div>
  );
}
