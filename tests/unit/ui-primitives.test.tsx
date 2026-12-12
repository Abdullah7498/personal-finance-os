import { fireEvent, render } from '@testing-library/react-native';
import React from 'react';
import { TextInput } from 'react-native';

import {
  Button,
  KeyboardAwareScrollView,
  ListRow,
  MoneyText,
  Surface,
  Text,
} from '@/ui/primitives';
import { colors } from '@/ui/tokens';

describe('UI primitives', () => {
  it('renders MoneyText with Unicode minus for expenses and plus for income', async () => {
    const { getByLabelText, rerender } = await render(
      <MoneyText kind="expense" currencyLabel="Rs" majorFormatted="6,420" />,
    );
    expect(getByLabelText('\u2212Rs 6,420')).toBeTruthy();

    await rerender(<MoneyText kind="income" currencyLabel="Rs" majorFormatted="185,000" />);
    expect(getByLabelText('+Rs 185,000')).toBeTruthy();
  });

  it('masks MoneyText when privacyHidden is enabled', async () => {
    const { getByText, queryByText } = await render(
      <MoneyText variant="balanceHero" currencyLabel="Rs" majorFormatted="482,950" privacyHidden />,
    );
    expect(getByText('\u2022\u2022\u2022\u2022\u2022\u2022')).toBeTruthy();
    expect(queryByText(/482,950/)).toBeNull();
  });

  it('invokes Button onPress and respects disabled state', async () => {
    const onPress = jest.fn();
    const { getByRole, rerender } = await render(<Button label="Save" onPress={onPress} />);
    await fireEvent.press(getByRole('button'));
    expect(onPress).toHaveBeenCalledTimes(1);

    await rerender(<Button label="Save" disabled onPress={onPress} />);
    await fireEvent.press(getByRole('button'));
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it('renders Surface, ListRow, and Text with AMOLED dark tokens', async () => {
    const { getByText } = await render(
      <Surface level="surface1" radius="md">
        <ListRow
          title="Meezan Bank"
          subtitle="PKR account"
          trailing={<Text variant="amountRow">Rs 390,450</Text>}
        />
      </Surface>,
    );
    expect(getByText('Meezan Bank')).toBeTruthy();
    expect(getByText('PKR account')).toBeTruthy();
    expect(getByText('Rs 390,450')).toBeTruthy();
    expect(colors.bg.canvas).toBe('#000000');
  });

  it('renders KeyboardAwareScrollView with keyboardShouldPersistTaps="handled" for form inputs', async () => {
    const { getByPlaceholderText, toJSON } = await render(
      <KeyboardAwareScrollView>
        <TextInput placeholder="Notes" />
      </KeyboardAwareScrollView>,
    );
    const treeJson = JSON.stringify(toJSON());
    expect(treeJson).toContain('"keyboardShouldPersistTaps":"handled"');
    expect(getByPlaceholderText('Notes')).toBeTruthy();
  });
});
