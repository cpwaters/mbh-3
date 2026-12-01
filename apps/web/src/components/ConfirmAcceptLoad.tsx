import { useEffect, useId, useRef } from 'react';
import { AlertTriangle, Truck } from 'lucide-react';
import { formatGbp, type Listing } from '@mbh/domain';

// Asks a carrier to confirm before taking a load: accepting is binding (the
// load leaves the board and the shipper is sent their details), so a stray
// tap on "Accept Load" should not do it. Cancel, Escape or a tap outside
// closes it without accepting.
export function ConfirmAcceptLoad({
  load,
  onCancel,
  onConfirm,
}: {
  load: Listing;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const titleId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);
  // The latest onCancel, so a parent re-render (a location update) does not
  // re-run the effect below and pull the focus back to Cancel.
  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;

  useEffect(() => {
    // Cancel has the focus, so an Enter press cannot accept by accident.
    cancelRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancelRef.current();
    };
    document.addEventListener('keydown', onKey);
    // Hold the page still behind the dialog.
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = overflow;
    };
  }, []);

  // Above the phone's bottom tab bar (z-[1100], itself above the map).
  return (
    <div
      className="fixed inset-0 z-[1200] flex items-center justify-center overflow-y-auto bg-gray-900/50 p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="w-full max-w-md rounded-xl bg-white shadow-xl p-5"
      >
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-blue-100">
            <Truck className="h-5 w-5 text-blue-600" />
          </div>
          <h2 id={titleId} className="text-lg font-semibold text-gray-900">
            Accept this load?
          </h2>
        </div>

        <p className="mt-3 text-sm text-gray-700">You are about to accept this load:</p>
        <dl className="mt-2 rounded-lg border border-gray-200 bg-gray-50 p-3 text-sm grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
          <dt className="text-gray-500">From</dt>
          <dd className="font-medium text-gray-900 break-words">
            {load.origin.town}, {load.origin.postcode}
          </dd>
          <dt className="text-gray-500">To</dt>
          <dd className="font-medium text-gray-900 break-words">
            {load.destination.town}, {load.destination.postcode}
          </dd>
          <dt className="text-gray-500">Collect by</dt>
          <dd className="font-medium text-gray-900">{load.pickupBy}</dd>
          <dt className="text-gray-500">Agreed price</dt>
          <dd className="font-medium text-gray-900">{formatGbp(load.priceGbpPence)}</dd>
        </dl>
        {load.adrRequired === true && (
          <p className="mt-2 flex items-center gap-1.5 text-sm font-medium text-orange-700">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            ADR: dangerous goods
          </p>
        )}
        <p className="mt-3 text-sm text-gray-600">
          It becomes your active job, and the shipper is sent your company's contact details.
        </p>

        <div className="mt-5 flex flex-col-reverse sm:flex-row gap-2 sm:justify-end">
          <button
            ref={cancelRef}
            type="button"
            onClick={onCancel}
            className="w-full sm:w-auto px-4 py-2 rounded-lg border border-gray-300 font-medium text-gray-700 hover:bg-gray-50 transition-colors"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onConfirm}
            className="w-full sm:w-auto px-4 py-2 rounded-lg bg-blue-600 font-medium text-white hover:bg-blue-700 transition-colors"
          >
            Accept load
          </button>
        </div>
      </div>
    </div>
  );
}
