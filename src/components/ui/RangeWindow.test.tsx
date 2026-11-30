import React from 'react';
import { StyleSheet } from 'react-native';
import { render, screen } from '@testing-library/react-native';
import { RangeWindow, type RangeWindowState } from './RangeWindow';
import { mockPreferenceStore } from '../../test/mocks/preferenceStore';
import { resolveTheme } from '../../theme';
import { ColorModeScope, UiVersionOverride } from '../../theme/useTheme';

jest.mock('../../services/storage', () => ({
  kvStorage: { getItemSync: jest.fn(), setItemSync: jest.fn() },
}));

const accent = resolveTheme('next', 'accent').roles;

function inAccent(node: React.ReactElement) {
  return render(
    <UiVersionOverride value="next">
      <ColorModeScope value="accent">{node}</ColorModeScope>
    </UiVersionOverride>,
  );
}

describe('RangeWindow', () => {
  beforeEach(() => mockPreferenceStore());

  it.each([
    ['idle', 'fgPrimary', 2],
    ['adjusting', 'fgPrimary', 3],
    ['recording', 'accentComment', 3],
  ] as const)('draws %s', async (state: RangeWindowState, role, width) => {
    await inAccent(<RangeWindow width={120} state={state} testID="window" />);
    expect(
      StyleSheet.flatten(screen.getByTestId('window').props.style),
    ).toMatchObject({
      borderColor: accent[role],
      borderWidth: width,
      width: 120,
    });
  });
});
