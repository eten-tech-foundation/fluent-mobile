import React from 'react';
import { StyleSheet, Text } from 'react-native';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { RoundButton, type RoundButtonIconProps } from './RoundButton';
import { legacyTheme, resolveTheme } from '../../theme';
import { mockPreferenceStore } from '../../test/mocks/preferenceStore';
import { UiVersionPreferenceProvider } from '../../theme/UiVersionPreferenceProvider';
import { ColorModeScope, UiVersionOverride } from '../../theme/useTheme';

jest.mock('../../services/storage', () => ({
  kvStorage: {
    getItemSync: jest.fn(),
    setItemSync: jest.fn(),
  },
}));

const mockPress = jest.fn();
jest.mock('../../hooks/useHaptics', () => ({
  useHaptics: () => ({ press: mockPress }),
}));

function ColorIcon({ color }: RoundButtonIconProps) {
  return <Text testID="round-icon">{color}</Text>;
}

const renderWithPreferences = (ui: React.ReactElement) =>
  render(ui, { wrapper: UiVersionPreferenceProvider });

describe('RoundButton', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPreferenceStore();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('calls onPress and fires the press haptic on press-in', async () => {
    const onPress = jest.fn();
    await renderWithPreferences(
      <RoundButton
        icon={ColorIcon}
        accessibilityLabel="Download"
        onPress={onPress}
      />,
    );

    const button = screen.getByRole('button', { name: 'Download' });
    await fireEvent(button, 'pressIn');
    await fireEvent.press(button);

    expect(mockPress).toHaveBeenCalledTimes(1);
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it('ignores presses, reports disabled and fades when disabled', async () => {
    const onPress = jest.fn();
    await renderWithPreferences(
      <RoundButton
        icon={ColorIcon}
        accessibilityLabel="Download"
        onPress={onPress}
        disabled
        testID="b"
      />,
    );

    const button = screen.getByRole('button', { name: 'Download' });
    await fireEvent.press(button);

    expect(onPress).not.toHaveBeenCalled();
    expect(button.props.accessibilityState).toMatchObject({ disabled: true });
    expect(
      StyleSheet.flatten(screen.getByTestId('b').props.style),
    ).toMatchObject({ opacity: legacyTheme.opacity.disabled });
  });

  it("isn't a button without onPress", async () => {
    await render(
      <RoundButton icon={ColorIcon} accessibilityLabel="All synced" />,
    );

    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByLabelText('All synced')).not.toBeDisabled();
  });

  it('stretches into a pill with its label beside the icon', async () => {
    const onPress = jest.fn();
    await render(
      <RoundButton
        variant="flat"
        icon={ColorIcon}
        label="Listen"
        accessibilityLabel="Listen"
        onPress={onPress}
        testID="b"
      />,
    );

    expect(screen.getByText('Listen')).toBeTruthy();
    expect(
      StyleSheet.flatten(screen.getByTestId('b').props.style),
    ).toMatchObject({ width: undefined, minWidth: 48 });
    await fireEvent.press(screen.getByLabelText('Listen'));
    expect(onPress).toHaveBeenCalled();
  });

  it('shows the rim on Soft only', async () => {
    const { rerender } = await renderWithPreferences(
      <RoundButton icon={ColorIcon} accessibilityLabel="Download" testID="b" />,
    );
    expect(screen.getByTestId('b-rim')).toBeTruthy();

    await rerender(
      <RoundButton
        icon={ColorIcon}
        accessibilityLabel="Download"
        variant="flat"
        testID="b"
      />,
    );
    expect(screen.queryByTestId('b-rim')).toBeNull();
  });

  it('pins Flat to Canvas colors in Next, except on Accent', async () => {
    await renderWithPreferences(
      <RoundButton
        icon={ColorIcon}
        accessibilityLabel="Download"
        variant="flat"
      />,
    );
    expect(screen.getByTestId('round-icon')).toHaveTextContent(
      resolveTheme('next', 'canvas').roles.fgPrimary,
    );

    await screen.rerender(
      <ColorModeScope value="accent">
        <RoundButton
          icon={ColorIcon}
          accessibilityLabel="Download"
          variant="flat"
        />
      </ColorModeScope>,
    );
    expect(screen.getByTestId('round-icon')).toHaveTextContent(
      resolveTheme('next', 'accent').roles.fgPrimary,
    );
  });

  it('fades the raised face out while pressed', async () => {
    jest.useFakeTimers();
    await renderWithPreferences(
      <RoundButton
        icon={ColorIcon}
        accessibilityLabel="Download"
        onPress={jest.fn()}
        testID="b"
      />,
    );

    await fireEvent(
      screen.getByRole('button', { name: 'Download' }),
      'pressIn',
    );
    await act(() => {
      jest.advanceTimersByTime(500);
    });

    expect(screen.getByTestId('b-raised')).toHaveAnimatedStyle({ opacity: 0 });
  });

  it('turns surface/inverse with a fg/on-inverse icon when selected', async () => {
    await render(
      <UiVersionOverride value="next">
        <ColorModeScope value="accent">
          <RoundButton
            variant="flat"
            icon={ColorIcon}
            accessibilityLabel="Show the text"
            onPress={jest.fn()}
            selected
            testID="b"
          />
        </ColorModeScope>
      </UiVersionOverride>,
    );
    const accent = resolveTheme('next', 'accent').roles;

    expect(
      StyleSheet.flatten(screen.getByTestId('b-raised').props.style)
        .backgroundColor,
    ).toBe(accent.surfaceInverse);
    // Pressed, it sinks to surface/inverse-muted, which the icon still reads on.
    expect(
      StyleSheet.flatten(screen.getByTestId('b-sunken').props.style)
        .backgroundColor,
    ).toBe(accent.surfaceInverseMuted);
    expect(screen.getByTestId('round-icon')).toHaveTextContent(
      accent.fgOnInverse,
    );
    expect(
      screen.getByRole('button', { name: 'Show the text' }).props
        .accessibilityState,
    ).toMatchObject({ selected: true });
  });

  it("doesn't announce Selected when it only marks the main action", async () => {
    await render(
      <RoundButton
        variant="flat"
        icon={ColorIcon}
        accessibilityLabel="Play the range"
        onPress={jest.fn()}
        selected
        announceSelected={false}
      />,
    );

    expect(
      screen.getByRole('button', { name: 'Play the range' }).props
        .accessibilityState,
    ).toEqual({ disabled: false });
  });
});
