import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom';
import type { ShipperLoad } from '@mbh/provider-interfaces';
import LoadsList from './LoadsList';
import { AppProvider } from '../context';
import { makeMockApp } from '../stories/mock';

const loadsForShipper = vi.fn();
vi.mock('../../lib/reader', () => ({
  getReader: () => ({ loadsForShipper: (...args: unknown[]) => loadsForShipper(...args) }),
}));

const fulfilledLoad: ShipperLoad = {
  adrRequired: false,
  vehicleSizes: ['artic'],
  vehicleTypes: ['refrigerated', 'flat_bed'],
  loadId: 'load-1',
  origin: 'Trafford, M17 1WS',
  destination: 'Leith, EH6 6JJ',
  originAddress: { line1: '10 Distribution Way', town: 'Trafford', postcode: 'M17 1WS' },
  destinationAddress: { line1: '5 Harbour Road', town: 'Leith', postcode: 'EH6 6JJ' },
  sourceCompanyName: 'Tesco Distribution',
  destinationCompanyName: 'Asda Leith',
  sourceContact: { name: 'John Smith', email: 'john@tesco.test', phone: '020 1234 5678' },
  destinationContact: { name: 'Sarah Johnson', email: 'sarah@asda.test', phone: '0161 234 5678' },
  distanceMiles: 208,
  weightKg: 14200,
  palletCount: 16,
  priceGbpPence: 68000,
  pickupBy: '2026-08-02',
  pickupTime: '09:00',
  deliverBy: '2026-08-03',
  deliveryTime: '17:00',
  status: 'fulfilled',
  needsClosureBackfill: false,
  fuelHold: null,
  carrier: null,
  carrierEmailedTo: null,
};

// Stands in for CreateLoad at /create — just surfaces the router state it
// was navigated with, so the test can assert on it without rendering the
// entire (unrelated) Create Load form.
function LocationProbe() {
  const location = useLocation();
  return <div data-testid="probe">{JSON.stringify(location.state)}</div>;
}

function renderLoadsList(state?: { flash?: string; warning?: string | null }) {
  return render(
    <AppProvider value={makeMockApp({ isShipper: true, isCarrier: false })}>
      <MemoryRouter initialEntries={[{ pathname: '/', state }]}>
        <Routes>
          <Route path="/" element={<LoadsList />} />
          <Route path="/create" element={<LocationProbe />} />
        </Routes>
      </MemoryRouter>
    </AppProvider>
  );
}

describe('LoadsList — confirming a load Create Load just posted', () => {
  it('shows the confirmation it was navigated with', async () => {
    loadsForShipper.mockResolvedValue([fulfilledLoad]);
    renderLoadsList({ flash: 'Load posted.', warning: null });

    await waitFor(() => expect(screen.getByText('Load posted.')).toBeInTheDocument());
  });

  it('shows the address-book warning alongside it, since the load still posted', async () => {
    loadsForShipper.mockResolvedValue([fulfilledLoad]);
    renderLoadsList({ flash: 'Load posted.', warning: 'The load posted, but the collection address could not be saved.' });

    await waitFor(() =>
      expect(screen.getByText('The load posted, but the collection address could not be saved.')).toBeInTheDocument()
    );
    expect(screen.getByText('Load posted.')).toBeInTheDocument();
  });

  it('says nothing when the shipper simply opened the loads screen', async () => {
    loadsForShipper.mockResolvedValue([fulfilledLoad]);
    renderLoadsList();

    await waitFor(() => expect(screen.getByText('All Loads')).toBeInTheDocument());
    expect(screen.queryByText('Load posted.')).not.toBeInTheDocument();
  });
});

describe('LoadsList — reuse a fulfilled load', () => {
  it('shows a Reuse button only for a fulfilled load, and navigates to Create Load with its addresses', async () => {
    loadsForShipper.mockResolvedValue([fulfilledLoad]);
    const user = userEvent.setup();
    renderLoadsList();

    await waitFor(() => expect(screen.getByRole('button', { name: /reuse this load/i })).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: /reuse this load/i }));

    await waitFor(() => expect(screen.getByTestId('probe')).toBeInTheDocument());
    const state = JSON.parse(screen.getByTestId('probe').textContent ?? '{}') as {
      reuseFrom: Record<string, string>;
    };
    expect(state.reuseFrom).toMatchObject({
      source_company_name: 'Tesco Distribution',
      source_street: '10 Distribution Way',
      source_town: 'Trafford',
      source_city: 'Trafford',
      source_postcode: 'M17 1WS',
      source_contact_name: 'John Smith',
      source_contact_email: 'john@tesco.test',
      source_contact_phone: '020 1234 5678',
      destination_company_name: 'Asda Leith',
      destination_street: '5 Harbour Road',
      destination_town: 'Leith',
      destination_city: 'Leith',
      destination_postcode: 'EH6 6JJ',
      destination_contact_name: 'Sarah Johnson',
      destination_contact_email: 'sarah@asda.test',
      destination_contact_phone: '0161 234 5678',
    });
  });

  it('does not show Reuse for a matched (in-progress) load', async () => {
    loadsForShipper.mockResolvedValue([{ ...fulfilledLoad, status: 'matched' as const }]);
    renderLoadsList();

    await waitFor(() => expect(screen.getByText('Trafford, M17 1WS')).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: /reuse this load/i })).not.toBeInTheDocument();
  });

  it('does not show Reuse for a cancelled load', async () => {
    loadsForShipper.mockResolvedValue([{ ...fulfilledLoad, status: 'cancelled' as const }]);
    renderLoadsList();

    await waitFor(() => expect(screen.getByText('Trafford, M17 1WS')).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: /reuse this load/i })).not.toBeInTheDocument();
  });
});

describe('LoadsList — mark a stuck matched load as fulfilled', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows "Mark as fulfilled" only when needsClosureBackfill is true, and dispatches backfillCloseJobs scoped to just this load', async () => {
    loadsForShipper.mockResolvedValue([{ ...fulfilledLoad, status: 'matched' as const, needsClosureBackfill: true }]);
    const fetchMock = vi.fn().mockResolvedValue({ json: async () => ({ ok: true, result: { jobIds: ['job-1'] } }) });
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    renderLoadsList();

    await waitFor(() => expect(screen.getByRole('button', { name: /mark as fulfilled/i })).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: /mark as fulfilled/i }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/dispatch',
        expect.objectContaining({ body: expect.stringContaining('"type":"backfillCloseJobs"') })
      )
    );
    const body = JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string) as {
      payload: { tenantId: string; loadId: string };
    };
    expect(body.payload).toEqual({ tenantId: 'carrier-sb', loadId: 'load-1' });
  });

  it('does not show the button for a matched load that does not need it', async () => {
    loadsForShipper.mockResolvedValue([{ ...fulfilledLoad, status: 'matched' as const, needsClosureBackfill: false }]);
    renderLoadsList();

    await waitFor(() => expect(screen.getByText('Trafford, M17 1WS')).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: /mark as fulfilled/i })).not.toBeInTheDocument();
  });

  it('does not show the button for an already-fulfilled load, even if the flag were somehow still true', async () => {
    loadsForShipper.mockResolvedValue([{ ...fulfilledLoad, status: 'fulfilled' as const, needsClosureBackfill: true }]);
    renderLoadsList();

    await waitFor(() => expect(screen.getByText('Trafford, M17 1WS')).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: /mark as fulfilled/i })).not.toBeInTheDocument();
  });
});

describe('LoadsList — vehicle requirements', () => {
  it('shows the vehicle size and type the load asks for', async () => {
    loadsForShipper.mockResolvedValue([fulfilledLoad, { ...fulfilledLoad, loadId: 'load-any', vehicleSizes: [], vehicleTypes: [] }]);
    renderLoadsList();
    expect(await screen.findByText('Artic')).toBeInTheDocument();
    expect(screen.getByText('Refrigerated, Flat Bed')).toBeInTheDocument();
    // Nothing ticked means any.
    expect(screen.getAllByText('Any')).toHaveLength(2);
    expect(screen.getAllByText('Vehicle size')).toHaveLength(2);
    expect(screen.getAllByText('Vehicle type')).toHaveLength(2);
  });
});

describe('LoadsList — sharing', () => {
  it('offers Share on a load still on offer, and not on one already done', async () => {
    loadsForShipper.mockResolvedValue([fulfilledLoad, { ...fulfilledLoad, loadId: 'load-open', status: 'available' }]);
    renderLoadsList();
    await screen.findAllByText('Vehicle size');
    expect(screen.getAllByRole('button', { name: 'Share' })).toHaveLength(1);
  });
});


describe('LoadsList — the carrier on an accepted load', () => {
  it('shows who has the load, how to reach them, and where the details were emailed', async () => {
    loadsForShipper.mockResolvedValue([
      {
        ...fulfilledLoad,
        status: 'matched' as const,
        carrier: {
          companyName: 'Waters Haulage',
          contactName: 'Dee Waters',
          phone: '07700 900123',
          email: 'office@waters.test',
          driverName: 'Chris Waters',
        },
        carrierEmailedTo: 'billing@acme.test',
      },
    ]);
    renderLoadsList();

    const section = await screen.findByRole('region', { name: 'Carrier' });
    expect(section).toHaveTextContent('Carrier: Waters Haulage');
    expect(section).toHaveTextContent('Dee Waters');
    expect(section).toHaveTextContent('Driver: Chris Waters');
    expect(screen.getByRole('link', { name: '07700 900123' })).toHaveAttribute('href', 'tel:07700900123');
    expect(screen.getByRole('link', { name: 'office@waters.test' })).toHaveAttribute('href', 'mailto:office@waters.test');
    expect(section).toHaveTextContent('These details were emailed to billing@acme.test');
  });

  it('shows no carrier section while the load is still on offer', async () => {
    loadsForShipper.mockResolvedValue([{ ...fulfilledLoad, status: 'available' as const }]);
    renderLoadsList();

    await screen.findByText('Trafford, M17 1WS');
    expect(screen.queryByRole('region', { name: 'Carrier' })).not.toBeInTheDocument();
  });
});

describe('LoadsList — the status boxes filter the list', () => {
  const load = (loadId: string, status: ShipperLoad['status'], town: string): ShipperLoad => ({
    ...fulfilledLoad,
    loadId,
    status,
    origin: `${town}, M1 1AA`,
    originAddress: { ...fulfilledLoad.originAddress, town },
  });
  const loads = [
    load('l1', 'available', 'Bolton'),
    load('l2', 'matched', 'Wigan'),
    load('l3', 'matched', 'Leigh'),
    load('l4', 'fulfilled', 'Bury'),
  ];

  it('shows only the chosen status, and all again from Total Loads or a second press', async () => {
    const user = userEvent.setup();
    loadsForShipper.mockResolvedValue(loads);
    renderLoadsList();
    await screen.findByText('Bolton, M1 1AA');
    const totals = screen.getByRole('button', { name: /Total Loads/ });
    expect(totals).toHaveAttribute('aria-pressed', 'true');

    const matched = screen.getByRole('button', { name: /^Matched/ });
    await user.click(matched);
    expect(matched).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('Wigan, M1 1AA')).toBeInTheDocument();
    expect(screen.getByText('Leigh, M1 1AA')).toBeInTheDocument();
    expect(screen.queryByText('Bolton, M1 1AA')).not.toBeInTheDocument();
    expect(screen.queryByText('Bury, M1 1AA')).not.toBeInTheDocument();
    expect(screen.getByText('Showing matched loads (2 of 4)')).toBeInTheDocument();

    // Pressing it again goes back to every load.
    await user.click(matched);
    expect(screen.getByText('Bolton, M1 1AA')).toBeInTheDocument();
    expect(totals).toHaveAttribute('aria-pressed', 'true');

    await user.click(screen.getByRole('button', { name: /^Fulfilled/ }));
    expect(screen.getByText('Bury, M1 1AA')).toBeInTheDocument();
    expect(screen.queryByText('Wigan, M1 1AA')).not.toBeInTheDocument();
    await user.click(totals);
    expect(screen.getByText('Wigan, M1 1AA')).toBeInTheDocument();
  });

  it('says when a status has no loads, and offers them all', async () => {
    const user = userEvent.setup();
    loadsForShipper.mockResolvedValue(loads);
    renderLoadsList();
    await screen.findByText('Bolton, M1 1AA');
    await user.click(screen.getByRole('button', { name: /^Cancelled/ }));
    expect(screen.getByText('No cancelled loads')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Show all loads' }));
    expect(screen.getByText('Bolton, M1 1AA')).toBeInTheDocument();
  });
});
