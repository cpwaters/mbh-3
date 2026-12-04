import { useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { genRequestId } from '@mbh/client';
import { DELETE_ACCOUNT_CONFIRMATION } from '@mbh/domain';
import { useApp } from './context';
import { dispatchAction } from '../lib/dispatch';

// Delete my account, at the foot of the profile. Final: the person types
// DELETE, their access ends at once, and the server erases them within a
// minute or two (packages/domain/src/account-deletion.ts). The server refuses,
// saying why, while a load is on the go or a company would be left with no
// owner.
export default function DeleteAccount() {
  const app = useApp();
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [closing, setClosing] = useState<string[] | null>(null);
  const soleCompany = app.selected?.role === 'owner' ? app.selected.name : null;

  async function confirm() {
    setBusy(true);
    setError(null);
    const res = await dispatchAction(app.auth.getIdToken, 'deleteAccount', { confirm: typed.trim() }, genRequestId());
    setBusy(false);
    if (!res.ok) {
      setError(res.error.message);
      return;
    }
    setClosing(((res.result as { closing?: string[] }).closing ?? []) as string[]);
  }

  if (closing !== null) {
    return (
      <section role="status" className="bg-white rounded-2xl shadow-md border border-gray-100 p-6 space-y-3">
        <h2 className="text-lg font-bold text-gray-900">Your account is being deleted</h2>
        <p className="text-sm text-gray-700">
          Your access has ended, and everything that identifies you is erased within a few minutes.
          {closing.length > 0 && ` ${closing.join(', ')} has closed, and any plan it paid for has stopped.`}
        </p>
        <button
          type="button"
          onClick={() => void app.auth.signOut()}
          className="px-4 py-2 bg-gray-900 text-white rounded-lg font-medium hover:bg-gray-800"
        >
          Sign out
        </button>
      </section>
    );
  }

  return (
    <section className="bg-white rounded-2xl shadow-md border border-red-100 p-6">
      <h2 className="text-lg font-bold text-gray-900">Delete my account</h2>
      {!open ? (
        <>
          <p className="text-sm text-gray-600 mt-1">Permanently delete your account and your personal details.</p>
          <button
            type="button"
            onClick={() => setOpen(true)}
            className="mt-3 px-4 py-2 border border-red-300 text-red-700 rounded-lg font-medium hover:bg-red-50"
          >
            Delete my account
          </button>
        </>
      ) : (
        <div className="mt-3 space-y-3 text-sm text-gray-700">
          <p className="flex items-start gap-2 text-red-800">
            <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
            This cannot be undone.
          </p>
          <ul className="list-disc pl-5 space-y-1">
            <li>Your login, profile, contact details, licence details and location history are deleted.</li>
            <li>
              Jobs and invoices you were part of are kept for the other company and for tax records, with your name
              replaced by “Deleted user”.
            </li>
            {soleCompany !== null && (
              <li>
                If you are the only person in {soleCompany}, it closes too: its plan stops straight away with no refund for
                the rest of the month, and its open loads are withdrawn.
              </li>
            )}
          </ul>
          <label className="block">
            <span className="font-medium text-gray-900">Type {DELETE_ACCOUNT_CONFIRMATION} to confirm</span>
            <input
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              autoComplete="off"
              className="mt-1 w-full sm:w-64 px-3 py-2 border border-gray-300 rounded-lg"
            />
          </label>
          {error !== null && (
            <p role="alert" className="text-red-700">
              {error}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={busy || typed.trim() !== DELETE_ACCOUNT_CONFIRMATION}
              onClick={() => void confirm()}
              className="px-4 py-2 bg-red-600 text-white rounded-lg font-medium hover:bg-red-700 disabled:opacity-50"
            >
              Delete my account for good
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setOpen(false);
                setTyped('');
                setError(null);
              }}
              className="px-4 py-2 border border-gray-300 text-gray-700 rounded-lg font-medium hover:bg-gray-50"
            >
              Keep my account
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
