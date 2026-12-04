import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import DeleteAccount from './DeleteAccount';
import { AppProvider } from './context';
import { makeMockApp } from './stories/mock';

let answer: { ok: true; result: unknown } | { ok: false; error: { message: string } } = { ok: true, result: { closing: [] } };
const dispatched: { type: string; payload: unknown }[] = [];
vi.mock('../lib/dispatch', () => ({
  dispatchAction: async (_token: unknown, type: string, payload: unknown) => {
    dispatched.push({ type, payload });
    return answer;
  },
}));

function renderIt(role: 'owner' | 'driver' = 'owner') {
  const base = makeMockApp();
  const signOut = vi.fn(async () => {});
  const app = {
    ...base,
    selected: { tenantId: 'solo-1', name: 'Solo Freight', role, capabilities: ['shipper' as const] },
    auth: { ...base.auth, signOut },
  };
  render(
    <AppProvider value={app}>
      <DeleteAccount />
    </AppProvider>
  );
  return { signOut };
}

afterEach(() => {
  dispatched.length = 0;
  answer = { ok: true, result: { closing: [] } };
});

describe('DeleteAccount', () => {
  it('explains what goes and what stays, and only deletes once DELETE is typed', async () => {
    renderIt();
    fireEvent.click(screen.getByRole('button', { name: 'Delete my account' }));
    expect(screen.getByText(/This cannot be undone/)).toBeInTheDocument();
    expect(screen.getByText(/replaced by “Deleted user”/)).toBeInTheDocument();
    expect(screen.getByText(/only person in Solo Freight, it closes too/)).toBeInTheDocument();
    const go = screen.getByRole('button', { name: 'Delete my account for good' });
    expect(go).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/Type DELETE to confirm/), { target: { value: 'delete' } });
    expect(go).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/Type DELETE to confirm/), { target: { value: 'DELETE' } });
    answer = { ok: true, result: { closing: ['Solo Freight'] } };
    fireEvent.click(go);
    expect(await screen.findByText('Your account is being deleted')).toBeInTheDocument();
    expect(screen.getByText(/Solo Freight has closed/)).toBeInTheDocument();
    expect(dispatched).toEqual([{ type: 'deleteAccount', payload: { confirm: 'DELETE' } }]);
  });

  it('shows why the server refused', async () => {
    answer = { ok: false, error: { message: 'You have a load on the go. Deliver it first, then delete your account.' } };
    renderIt('driver');
    fireEvent.click(screen.getByRole('button', { name: 'Delete my account' }));
    expect(screen.queryByText(/it closes too/)).toBeNull();
    fireEvent.change(screen.getByLabelText(/Type DELETE to confirm/), { target: { value: 'DELETE' } });
    fireEvent.click(screen.getByRole('button', { name: 'Delete my account for good' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/load on the go/);
  });
});
