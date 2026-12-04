import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { DEFAULT_BILLING_CONFIG, type BillingConfig, type TenantBilling } from '@mbh/domain';
import Billing from './Billing';
import { AppProvider } from './context';
import { makeMockApp } from './stories/mock';

let config: BillingConfig = DEFAULT_BILLING_CONFIG;
let billing: TenantBilling | null = null;
let posted = 0;
let pickedUp = 0;
let trial: { trialEndsAt?: string } = {};
let dualOperator = false;

const dispatched: { type: string; payload: unknown }[] = [];
vi.mock('../lib/dispatch', () => ({
  dispatchAction: async (_token: unknown, type: string, payload: unknown) => {
    dispatched.push({ type, payload });
    return { ok: true, result: { queued: true } };
  },
}));

vi.mock('../lib/reader', () => ({
  getReader: () => ({
    billingConfig: async () => config,
    // Signed up long ago, so the trial is over unless a test says otherwise.
    tenantPlan: async () => ({ createdAt: '2026-01-01T00:00:00.000Z', billing: billing ?? undefined, ...trial }),
    loadsPostedSince: async () => posted,
    jobsAcceptedSince: async () => pickedUp,
    featureFlags: async () => ({ ratings: false, dualOperator }),
  }),
}));

const LIVE: BillingConfig = {
  enforced: true,
  paymentLinks: {
    starter: 'https://buy.stripe.com/test_s',
    growth: 'https://buy.stripe.com/test_g',
    driver_new: 'https://buy.stripe.com/test_dn',
    driver_fleet: 'https://buy.stripe.com/test_df',
    driver_pro: 'https://buy.stripe.com/test_dp',
  },
  portalUrl: 'https://billing.stripe.com/p/login/test_p',
  monthlyPricePence: { starter: 4900, growth: 12900, driver_new: 799, driver_fleet: 1499, driver_pro: 2499 },
};

function renderBilling(
  role: 'owner' | 'dispatcher' = 'owner',
  path = '/billing',
  capabilities: ('shipper' | 'carrier')[] = ['shipper']
) {
  const base = makeMockApp();
  const app = {
    ...base,
    selected: { tenantId: 'acme', name: 'Acme', role, capabilities },
    auth: { ...base.auth, session: { actorId: 'ann', email: 'ann@acme.test', displayName: 'Ann' } },
  };
  return render(
    <AppProvider value={app}>
      <MemoryRouter initialEntries={[path]}>
        <Billing />
      </MemoryRouter>
    </AppProvider>
  );
}

afterEach(() => {
  dispatched.length = 0;
  dualOperator = false;
  config = DEFAULT_BILLING_CONFIG;
  billing = null;
  posted = 0;
  pickedUp = 0;
  trial = {};
});

describe('Billing', () => {
  it('shows the free allowance of one load a month and what is used of it, and says when nothing is enforced yet', async () => {
    posted = 1;
    renderBilling();
    expect(await screen.findByText('Free')).toBeInTheDocument();
    expect(screen.getByText(/Loads posted this month/)).toBeInTheDocument();
    expect(screen.getByText('/ 1', { exact: false })).toBeInTheDocument();
    expect(screen.getByText('Resets on the 1st of the month.')).toBeInTheDocument();
    expect(screen.getByText(/not being enforced yet/)).toBeInTheDocument();
    // No links configured: plans say so rather than offering a dead button.
    expect(screen.getAllByText('Opening soon')).toHaveLength(3);
  });

  it('sends an owner to Stripe with the company and their email attached', async () => {
    config = LIVE;
    renderBilling();
    const link = await screen.findByRole('link', { name: 'Choose Growth' });
    expect(link).toHaveAttribute(
      'href',
      'https://buy.stripe.com/test_g?client_reference_id=acme&prefilled_email=ann%40acme.test'
    );
    expect(screen.getByText('£129.00')).toBeInTheDocument();
    expect(screen.queryByText(/not being enforced/)).not.toBeInTheDocument();
  });

  it('leaves changing plan to the owner', async () => {
    config = LIVE;
    renderBilling('dispatcher');
    expect(await screen.findAllByText(/ask your company’s owner/i)).toHaveLength(2);
    expect(screen.queryByRole('link', { name: /choose/i })).not.toBeInTheDocument();
  });

  it('sends an existing subscriber to the portal to switch, rather than starting a second subscription', async () => {
    config = LIVE;
    billing = {
      stripeCustomerId: 'cus_1',
      stripeSubscriptionId: 'sub_1',
      tier: 'starter',
      status: 'active',
      currentPeriodEnd: '2026-11-27T11:00:00.000Z',
      override: null,
    };
    renderBilling();
    expect(await screen.findByText(/Renews on 27 November 2026/)).toBeInTheDocument();
    // The heading of the plan card, and the marker on the Starter card.
    expect(screen.getAllByText('Your plan')).toHaveLength(2);
    expect(screen.getByRole('link', { name: /switch to growth/i })).toHaveAttribute(
      'href',
      'https://billing.stripe.com/p/login/test_p?prefilled_email=ann%40acme.test'
    );
    expect(screen.getByRole('link', { name: /manage subscription/i })).toBeInTheDocument();
  });

  it('warns plainly when a renewal has failed', async () => {
    config = LIVE;
    billing = { stripeCustomerId: 'cus_1', stripeSubscriptionId: 'sub_1', tier: 'growth', status: 'past_due', override: null };
    renderBilling();
    expect(await screen.findByText(/last payment did not go through/)).toBeInTheDocument();
  });

  it('thanks the shipper back from checkout without claiming the plan has changed yet', async () => {
    renderBilling('owner', '/billing?checkout=done');
    expect(await screen.findByText(/appears here as soon as Stripe confirms it/)).toBeInTheDocument();
  });
});

describe('Billing — the trial', () => {
  it('shows the trial with the day it ends and how long is left', async () => {
    trial = { trialEndsAt: new Date(Date.now() + 5 * 86_400_000 - 60_000).toISOString() };
    renderBilling();
    expect(await screen.findByText('Free trial')).toBeInTheDocument();
    expect(screen.getByText(/5 days left/)).toBeInTheDocument();
    // In the trial nothing is metered.
    expect(screen.queryByText(/Loads posted/)).not.toBeInTheDocument();
  });
});

describe('Billing — drivers', () => {
  it('offers a driver the three Driver plans only — New, Fleet, then unlimited Pro', async () => {
    config = LIVE;
    renderBilling('owner', '/billing', ['carrier']);
    const first = await screen.findByRole('link', { name: 'Choose Driver New' });
    expect(first).toHaveAttribute('href', expect.stringContaining('https://buy.stripe.com/test_dn?client_reference_id=acme'));
    expect(screen.getByRole('link', { name: 'Choose Driver Fleet' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Choose Driver Pro' })).toBeInTheDocument();
    expect(screen.getByText('20 pick-ups a month')).toBeInTheDocument();
    expect(screen.getByText('60 pick-ups a month')).toBeInTheDocument();
    expect(screen.getByText('Unlimited pick-ups')).toBeInTheDocument();
    expect(screen.getByText('£7.99')).toBeInTheDocument();
    expect(screen.getByText('£14.99')).toBeInTheDocument();
    expect(screen.getByText('£24.99')).toBeInTheDocument();
    // In that order, and no shipper plans.
    const headings = screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent);
    expect(headings).toEqual(['Driver New', 'Driver Fleet', 'Driver Pro']);
    // A driver does not post, so there is no posting meter.
    expect(screen.queryByText(/Loads posted/)).not.toBeInTheDocument();
  });

  it('shows a driver past their trial the one-a-month pick-up allowance', async () => {
    config = LIVE;
    pickedUp = 1;
    renderBilling('owner', '/billing', ['carrier']);
    expect(await screen.findByText(/Loads picked up this month/)).toBeInTheDocument();
    expect(screen.getByText('/ 1', { exact: false })).toBeInTheDocument();
    expect(screen.getByText(/Without a Driver plan you can pick up 1 load a month/)).toBeInTheDocument();
  });

  it('shows a Driver New subscriber this month’s pick-ups, and sends them to the portal to move up', async () => {
    config = LIVE;
    pickedUp = 12;
    billing = {
      stripeCustomerId: 'cus_d',
      stripeSubscriptionId: 'sub_d',
      tier: 'driver_new',
      status: 'active',
      override: null,
    };
    renderBilling('owner', '/billing', ['carrier']);
    expect(await screen.findAllByText('Your plan')).toHaveLength(2);
    expect(screen.getByText(/Loads picked up this month/)).toBeInTheDocument();
    expect(screen.getByText('/ 20', { exact: false })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /switch to driver pro/i })).toHaveAttribute(
      'href',
      'https://billing.stripe.com/p/login/test_p?prefilled_email=ann%40acme.test'
    );
  });
});

describe('Billing — a company that both ships and carries', () => {
  it('with Dual Operator accounts on, offers only the Dual Operator Unlimited plan', async () => {
    dualOperator = true;
    config = {
      ...LIVE,
      paymentLinks: { ...LIVE.paymentLinks, fleet: 'https://buy.stripe.com/test_f', dual_operator: 'https://buy.stripe.com/test_sc' },
      monthlyPricePence: { ...LIVE.monthlyPricePence, dual_operator: 31900 },
    };
    renderBilling('owner', '/billing', ['shipper', 'carrier']);
    const choose = await screen.findByRole('link', { name: 'Choose Dual Operator Unlimited' });
    expect(choose).toHaveAttribute('href', expect.stringContaining('https://buy.stripe.com/test_sc?client_reference_id=acme'));
    expect(screen.getByText('Unlimited loads posted and picked up')).toBeInTheDocument();
    expect(screen.getByText('£319.00')).toBeInTheDocument();
    // Nothing one-sided on offer.
    const headings = screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent);
    expect(headings).toEqual(['Dual Operator Unlimited']);
    expect(screen.getByText(/the Dual Operator Unlimited plan lifts both/)).toBeInTheDocument();
  });

  it('with it off (the default), offers every shipper and Driver plan as before, and not the combined one', async () => {
    config = { ...LIVE, paymentLinks: { ...LIVE.paymentLinks, dual_operator: 'https://buy.stripe.com/test_sc' } };
    renderBilling('owner', '/billing', ['shipper', 'carrier']);
    await screen.findByRole('link', { name: 'Choose Driver New' });
    const headings = screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent);
    expect(headings).toEqual(['Starter', 'Growth', 'Fleet', 'Driver New', 'Driver Fleet', 'Driver Pro']);
    expect(screen.queryByText('Dual Operator Unlimited')).not.toBeInTheDocument();
  });

  describe('cancelling', () => {
    const subscriber: TenantBilling = {
      stripeCustomerId: 'cus_1',
      stripeSubscriptionId: 'sub_1',
      tier: 'growth',
      status: 'active',
      currentPeriodEnd: '2099-12-31T00:00:00.000Z',
      cancelAtPeriodEnd: false,
    };

    it('says beside every price that it renews until cancelled', async () => {
      config = LIVE;
      renderBilling();
      await screen.findByRole('link', { name: 'Choose Growth' });
      expect(screen.getAllByText(/Renews monthly until you cancel/)).toHaveLength(2);
    });

    it('asks the owner to confirm, says when the plan ends, then sends the cancellation', async () => {
      config = LIVE;
      billing = subscriber;
      renderBilling();
      fireEvent.click(await screen.findByRole('button', { name: 'Cancel subscription' }));
      expect(screen.getByText(/Growth plan stays active until 31 December 2099/)).toBeInTheDocument();
      expect(dispatched).toEqual([]);
      fireEvent.click(screen.getByRole('button', { name: 'Yes, cancel my subscription' }));
      await screen.findByRole('button', { name: 'Cancel subscription' });
      expect(dispatched).toEqual([{ type: 'changeSubscription', payload: { tenantId: 'acme', cancel: true } }]);
    });

    it('shows a request on its way, a cancelled plan’s end with a way back, and Stripe’s refusal', async () => {
      config = LIVE;
      billing = { ...subscriber, change: { cancel: true, requestedAt: '2026-12-04T12:00:00.000Z' } };
      const first = renderBilling();
      expect(await screen.findByText(/Cancelling your subscription with Stripe/)).toBeInTheDocument();
      first.unmount();

      billing = { ...subscriber, cancelAtPeriodEnd: true };
      const second = renderBilling();
      expect(await screen.findByText('Ends on 31 December 2099.')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Keep my subscription' }));
      await screen.findByRole('button', { name: 'Keep my subscription' });
      expect(dispatched).toEqual([{ type: 'changeSubscription', payload: { tenantId: 'acme', cancel: false } }]);
      second.unmount();

      billing = { ...subscriber, change: { cancel: true, requestedAt: '2026-12-04T12:00:00.000Z', error: 'No such subscription.' } };
      renderBilling();
      expect(await screen.findByText(/Stripe did not make the change: No such subscription\./)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Cancel subscription' })).toBeInTheDocument();
    });

    it('is not offered to anyone but the owner', async () => {
      config = LIVE;
      billing = subscriber;
      renderBilling('dispatcher');
      await screen.findAllByText('Growth');
      expect(screen.queryByRole('button', { name: 'Cancel subscription' })).toBeNull();
    });
  });
});
