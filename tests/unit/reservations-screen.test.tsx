import React from 'react';
import { fireEvent, render } from '@testing-library/react-native';
import {
  CreateReservationScreen,
  ReservationsScreen,
} from '@/features/reservations/ReservationsScreen';

const mockRouter = { push: jest.fn(), back: jest.fn() };
const mockCreate = jest.fn();
const mockFinance = {
  privacyHidden: false,
  createReservation: mockCreate,
  releaseReservation: jest.fn(),
  snapshot: {
    reservations: [],
    accountsById: new Map(),
    ledger: { reportingCurrency: 'PKR' },
    assetAccounts: [
      {
        account: { id: 'wallet', name: 'Cash Wallet', kind: 'cash', currency: 'PKR' },
        balance: { totalBalance: { amountMinor: 100000n } },
      },
      {
        account: { id: 'bank', name: 'Bank', kind: 'bank', currency: 'PKR' },
        balance: { totalBalance: { amountMinor: 200000n } },
      },
    ],
  },
};
jest.mock('expo-router', () => ({ useRouter: () => mockRouter }));
jest.mock('@/features/finance/FinanceProvider', () => ({ useFinance: () => mockFinance }));
jest.mock('@/ui/primitives/FeaturePage', () => ({
  FeaturePage: ({ children }: React.PropsWithChildren) => children,
}));

it('opens the creation screen from the reservation list without showing the form', async () => {
  const screen = await render(<ReservationsScreen />);
  expect(screen.queryByLabelText('Purpose')).toBeNull();
  await fireEvent.press(screen.getByText('Create'));
  expect(mockRouter.push).toHaveBeenCalledWith('/reservation/new');
});

it('creates a reservation using the selected wallet and returns to the list', async () => {
  const screen = await render(<CreateReservationScreen />);
  await fireEvent.press(screen.getByLabelText('Choose account'));
  await fireEvent.press(screen.getByText('Bank'));
  await fireEvent.changeText(screen.getByLabelText('Purpose'), 'IELTS');
  await fireEvent.changeText(screen.getByLabelText('Amount'), '500');
  await fireEvent.press(screen.getByText('Reserve funds'));
  expect(mockCreate).toHaveBeenCalledWith({
    accountId: 'bank',
    name: 'IELTS',
    amountMinor: 50000n,
    remindOn: null,
  });
  expect(mockRouter.back).toHaveBeenCalled();
});
