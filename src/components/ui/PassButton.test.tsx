import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { HOLD_TO_PASS_MS, PassButton } from './PassButton';
import { mockPreferenceStore } from '../../test/mocks/preferenceStore';
import { UiVersionOverride } from '../../theme/useTheme';

jest.mock('../../services/storage', () => ({
  kvStorage: { getItemSync: jest.fn(), setItemSync: jest.fn() },
}));

const mockHaptics = { press: jest.fn(), confirm: jest.fn() };
jest.mock('../../hooks/useHaptics', () => ({
  useHaptics: () => mockHaptics,
}));

function renderPass(onPass: () => void) {
  return render(
    <UiVersionOverride value="next">
      <PassButton nextReviewer="Grace" onPass={onPass} testID="pass" />
    </UiVersionOverride>,
  );
}

describe('PassButton', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPreferenceStore();
    jest.useFakeTimers();
  });
  afterEach(() => jest.useRealTimers());

  it('names who it passes to', async () => {
    await renderPass(jest.fn());
    // No hint: TalkBack's double tap passes, so "hold" wouldn't apply.
    const button = screen.getByRole('button', { name: 'Pass to Grace' });
    expect(button.props.accessibilityHint).toBeUndefined();
  });

  it('passes once the hold completes, with press then confirm haptics', async () => {
    const onPass = jest.fn();
    await renderPass(onPass);

    await fireEvent(screen.getByTestId('pass'), 'pressIn');
    expect(mockHaptics.press).toHaveBeenCalledTimes(1);
    await act(() => jest.advanceTimersByTime(HOLD_TO_PASS_MS + 50));

    expect(onPass).toHaveBeenCalledTimes(1);
    expect(mockHaptics.confirm).toHaveBeenCalledTimes(1);
  });

  it('cancels when let go early', async () => {
    const onPass = jest.fn();
    await renderPass(onPass);

    await fireEvent(screen.getByTestId('pass'), 'pressIn');
    await act(() => jest.advanceTimersByTime(HOLD_TO_PASS_MS / 2));
    await fireEvent(screen.getByTestId('pass'), 'pressOut');
    await act(() => jest.advanceTimersByTime(HOLD_TO_PASS_MS));

    expect(onPass).not.toHaveBeenCalled();
    expect(mockHaptics.confirm).not.toHaveBeenCalled();
  });

  it("passes straight away on TalkBack's double tap", async () => {
    const onPass = jest.fn();
    await renderPass(onPass);

    await fireEvent(screen.getByTestId('pass'), 'accessibilityAction', {
      nativeEvent: { actionName: 'activate' },
    });

    expect(onPass).toHaveBeenCalledTimes(1);
  });
});
