import React from 'react';
import { AccessibilityInfo, StyleSheet } from 'react-native';
import { fireEvent, render, screen } from '@testing-library/react-native';
import { Banner } from './Banner';
import { resolveTheme } from '../../theme';

jest.mock('../../services/storage', () => ({
  kvStorage: {
    getItemSync: jest.fn(),
    setItemSync: jest.fn(),
  },
}));

const next = resolveTheme();

describe('Banner', () => {
  it('shows the message on surface/inverse and runs its action', async () => {
    const onAction = jest.fn();
    await render(
      <Banner
        message="Session expired. Enter your password to keep syncing."
        actionLabel="Sign in"
        onAction={onAction}
        testID="banner"
      />,
    );

    expect(
      StyleSheet.flatten(screen.getByTestId('banner').props.style)
        .backgroundColor,
    ).toBe(next.roles.surfaceInverse);
    expect(
      screen.getByText('Session expired. Enter your password to keep syncing.'),
    ).toBeTruthy();

    await fireEvent.press(screen.getByRole('button', { name: 'Sign in' }));
    expect(onAction).toHaveBeenCalledTimes(1);
  });

  it('shows a notice with no action button when none is given', async () => {
    await render(
      <Banner message="Recordings were not sent." testID="banner" />,
    );
    expect(screen.getByText('Recordings were not sent.')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByTestId('banner-action')).toBeNull();
  });

  it('announces the message when it appears', async () => {
    const announce = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
    await render(
      <Banner message="Offline" actionLabel="Retry" onAction={jest.fn()} />,
    );
    expect(announce).toHaveBeenCalledWith('Offline');
    announce.mockRestore();
  });
});
