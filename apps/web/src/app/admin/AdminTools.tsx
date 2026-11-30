import { useEffect, useRef, useState } from 'react';
import { Check, Loader2, Mail, MapPin, Truck, X } from 'lucide-react';
import { genRequestId } from '@mbh/client';
import { useApp } from '../context';
import { dispatchAction } from '../../lib/dispatch';
import { getReader } from '../../lib/reader';

type SendState =
  | { kind: 'idle' }
  | { kind: 'sending' } // dispatching the enqueue request
  | { kind: 'waiting' } // enqueued; polling the drain's outcome
  | { kind: 'sent' }
  | { kind: 'failed'; lastError?: string }
  | { kind: 'timeout' }
  | { kind: 'error'; message: string };

// The drain runs every ~1 minute and retries a recoverable SMTP failure up to
// 5 times before giving up — poll a bit past that worst case rather than
// leaving the founder staring at "Queued" forever with no real answer.
const POLL_INTERVAL_MS = 3_000;
const POLL_TIMEOUT_MS = 6 * 60 * 1000;

// Proving the invoice pipeline — SMTP config, HTML and PDF rendering, the
// letterhead — without waiting for a real delivery. Moved here verbatim from
// the founder bar; the polling is the point, since a send that merely
// enqueues tells you nothing about whether it arrived.
export function AdminTools() {
  const app = useApp();
  const [state, setState] = useState<SendState>({ kind: 'idle' });
  const cancelledRef = useRef(false);

  useEffect(() => {
    return () => {
      cancelledRef.current = true;
    };
  }, []);

  async function pollTask(taskId: string, deadline: number): Promise<void> {
    if (cancelledRef.current) return;
    const task = await getReader().testEmailTaskStatus(taskId);
    if (cancelledRef.current) return;
    if (task?.status === 'done') {
      setState({ kind: 'sent' });
      return;
    }
    if (task?.status === 'failed') {
      setState({ kind: 'failed', ...(task.lastError !== undefined ? { lastError: task.lastError } : {}) });
      return;
    }
    if (Date.now() >= deadline) {
      setState({ kind: 'timeout' });
      return;
    }
    setTimeout(() => void pollTask(taskId, deadline), POLL_INTERVAL_MS);
  }

  async function sendTestEmail(): Promise<void> {
    const tenantId = app.selected?.tenantId;
    if (tenantId === undefined) {
      setState({ kind: 'error', message: 'Select a company first.' });
      return;
    }
    setState({ kind: 'sending' });
    const res = await dispatchAction(app.auth.getIdToken, 'sendTestInvoiceEmail', { tenantId }, genRequestId());
    if (!res.ok) {
      setState({ kind: 'error', message: res.error.message });
      return;
    }
    setState({ kind: 'waiting' });
    void pollTask(res.result.taskId as string, Date.now() + POLL_TIMEOUT_MS);
  }

  const busy = state.kind === 'sending' || state.kind === 'waiting';

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-2xl font-bold text-gray-900">Tools</h2>
        <p className="text-gray-600 mt-1">Things for checking the plumbing, not for running a job.</p>
      </div>

      <div className="bg-white rounded-2xl shadow-md border border-gray-100 p-6 max-w-2xl">
        <h3 className="text-lg font-bold text-gray-900 mb-1">Test invoice email</h3>
        <p className="text-gray-600 text-sm mb-4">
          Sends a synthetic invoice to the address on your own profile — never a real customer's. It
          carries the selected company's name and logo, so it is also how you see what your letterhead
          looks like before a shipper does.
        </p>

        <button
          type="button"
          onClick={() => void sendTestEmail()}
          disabled={busy}
          className="inline-flex items-center gap-2 bg-indigo-600 text-white px-4 py-2 rounded-lg font-medium hover:bg-indigo-700 disabled:opacity-60 transition-colors"
        >
          {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Mail className="w-4 h-4" />}
          {busy ? 'Sending…' : 'Send test invoice'}
        </button>

        <div className="mt-3 text-sm" role="status">
          {state.kind === 'waiting' && (
            <span className="text-gray-600">Queued — waiting for the drain to send it…</span>
          )}
          {state.kind === 'sent' && (
            <span className="inline-flex items-center gap-1.5 text-emerald-700">
              <Check className="w-4 h-4" />
              Sent — check the inbox
            </span>
          )}
          {state.kind === 'failed' && (
            <span className="inline-flex items-center gap-1.5 text-red-700">
              <X className="w-4 h-4" />
              Failed{state.lastError !== undefined ? `: ${state.lastError}` : ''}
            </span>
          )}
          {state.kind === 'timeout' && (
            <span className="inline-flex items-center gap-1.5 text-amber-700">
              <X className="w-4 h-4" />
              Still not sent after 6 minutes — check the drain logs
            </span>
          )}
          {state.kind === 'error' && (
            <span className="inline-flex items-center gap-1.5 text-red-700">
              <X className="w-4 h-4" />
              {state.message}
            </span>
          )}
        </div>
      </div>

      <PlaceListings />
      <CheckAllVehicles />
    </div>
  );
}

// Loads posted before the map had collection points plot only if a driver's
// phone can look their postcode up. One press places them from what the server
// already worked out, and re-queues any that were never worked out at all.
function PlaceListings() {
  const app = useApp();
  const [state, setState] = useState<
    { kind: 'idle' } | { kind: 'busy' } | { kind: 'done'; placed: number; requeued: number; described: number } | { kind: 'error'; message: string }
  >({ kind: 'idle' });

  async function run(): Promise<void> {
    setState({ kind: 'busy' });
    const res = await dispatchAction(app.auth.getIdToken, 'placeListings', {}, genRequestId());
    if (!res.ok) setState({ kind: 'error', message: res.error.message });
    else
      setState({
        kind: 'done',
        placed: res.result.placed as number,
        requeued: res.result.requeued as number,
        described: (res.result.described as number | undefined) ?? 0,
      });
  }

  return (
    <div className="bg-white rounded-2xl shadow-md border border-gray-100 p-6 max-w-2xl">
      <h3 className="text-lg font-bold text-gray-900 mb-1">Put existing loads on the map</h3>
      <p className="text-gray-600 text-sm mb-4">
        Places every load on the board on drivers’ “Loads near you” map, and gives loads posted earlier the vehicle
        size and type carriers now see. Loads that were never located are sent back through the drain to try again.
        Safe to press more than once.
      </p>
      <button
        type="button"
        onClick={() => void run()}
        disabled={state.kind === 'busy'}
        className="inline-flex items-center gap-2 bg-indigo-600 text-white px-4 py-2 rounded-lg font-medium hover:bg-indigo-700 disabled:opacity-60 transition-colors"
      >
        {state.kind === 'busy' ? <Loader2 className="w-4 h-4 animate-spin" /> : <MapPin className="w-4 h-4" />}
        {state.kind === 'busy' ? 'Placing…' : 'Place loads'}
      </button>
      <div className="mt-3 text-sm" role="status">
        {state.kind === 'done' && (
          <span className="inline-flex items-center gap-1.5 text-emerald-700">
            <Check className="w-4 h-4" />
            {state.placed} placed now
            {state.requeued > 0 ? `, ${state.requeued} sent to be located (on the map within a minute or two)` : ''}
            {state.described > 0 ? `, ${state.described} given their vehicle details` : ''}.
          </span>
        )}
        {state.kind === 'error' && (
          <span className="inline-flex items-center gap-1.5 text-red-700">
            <X className="w-4 h-4" />
            {state.message}
          </span>
        )}
      </div>
    </div>
  );
}

// Switching DVLA vehicle checks on only checks vehicles added from then on.
// This queues the fleets already added, a hundred at a time.
function CheckAllVehicles() {
  const app = useApp();
  const [state, setState] = useState<
    { kind: 'idle' } | { kind: 'busy' } | { kind: 'done'; queued: number; remaining: number } | { kind: 'error'; message: string }
  >({ kind: 'idle' });

  async function run(): Promise<void> {
    setState({ kind: 'busy' });
    const res = await dispatchAction(app.auth.getIdToken, 'checkAllVehicles', {}, genRequestId());
    if (!res.ok) setState({ kind: 'error', message: res.error.message });
    else setState({ kind: 'done', queued: res.result.queued as number, remaining: res.result.remaining as number });
  }

  return (
    <div className="bg-white rounded-2xl shadow-md border border-gray-100 p-6 max-w-2xl">
      <h3 className="text-lg font-bold text-gray-900 mb-1">Check all vehicles with DVLA</h3>
      <p className="text-gray-600 text-sm mb-4">
        Checks every vehicle not checked in the last day: tax, MOT, SORN, scrapped or exported. Results show on each
        company&apos;s fleet within a few minutes. Needs DVLA vehicle checks switched on under Features. Safe to press more
        than once.
      </p>
      <button
        type="button"
        onClick={() => void run()}
        disabled={state.kind === 'busy'}
        className="inline-flex items-center gap-2 bg-indigo-600 text-white px-4 py-2 rounded-lg font-medium hover:bg-indigo-700 disabled:opacity-60 transition-colors"
      >
        {state.kind === 'busy' ? <Loader2 className="w-4 h-4 animate-spin" /> : <Truck className="w-4 h-4" />}
        {state.kind === 'busy' ? 'Queuing…' : 'Check all vehicles'}
      </button>
      <div className="mt-3 text-sm" role="status">
        {state.kind === 'done' && (
          <span className="inline-flex items-center gap-1.5 text-emerald-700">
            <Check className="w-4 h-4" />
            {state.queued === 0 ? 'Nothing to check: every vehicle was checked in the last day.' : `${state.queued} sent to DVLA.`}
            {state.remaining > 0 ? ` ${state.remaining} more to go: press again.` : ''}
          </span>
        )}
        {state.kind === 'error' && (
          <span className="inline-flex items-center gap-1.5 text-red-700">
            <X className="w-4 h-4" />
            {state.message}
          </span>
        )}
      </div>
    </div>
  );
}
