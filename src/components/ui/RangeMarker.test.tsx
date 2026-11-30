import React from 'react';

import { fireEvent, render, screen } from '@testing-library/react-native';
import { RangeMarker } from './RangeMarker';
import { mockPreferenceStore } from '../../test/mocks/preferenceStore';
import { ColorModeScope, UiVersionOverride } from '../../theme/useTheme';

jest.mock('../../services/storage', () => ({
  kvStorage: { getItemSync: jest.fn(), setItemSync: jest.fn() },
}));

const mockHaptics = { press: jest.fn() };
jest.mock('../../hooks/useHaptics', () => ({
  useHaptics: () => mockHaptics,
}));

function inAccent(node: React.ReactElement) {
  return render(
    <UiVersionOverride value="next">
      <ColorModeScope value="accent">{node}</ColorModeScope>
    </UiVersionOverride>,
  );
}

describe('RangeMarker', () => {
  beforeEach(() => mockPreferenceStore());

  it("isn't a button without onPress, and reports selected with one", async () => {
    const { rerender } = await inAccent(
      <RangeMarker
        author="Naomi"
        width={120}
        accessibilityLabel="Naomi's comment"
      />,
    );
    expect(screen.queryByRole('button')).toBeNull();

    await rerender(
      <UiVersionOverride value="next">
        <ColorModeScope value="accent">
          <RangeMarker
            author="Naomi"
            width={120}
            selected
            onPress={jest.fn()}
            accessibilityLabel="Naomi's comment"
          />
        </ColorModeScope>
      </UiVersionOverride>,
    );
    expect(
      screen.getByRole('button', { name: "Naomi's comment" }).props
        .accessibilityState,
    ).toMatchObject({ selected: true });
  });

  it('gives press feedback when tapped, like the comment pill', async () => {
    const onPress = jest.fn();
    await inAccent(
      <RangeMarker
        author="Naomi"
        width={36}
        onPress={onPress}
        accessibilityLabel="Naomi's comment"
      />,
    );
    const marker = screen.getByRole('button', { name: "Naomi's comment" });
    await fireEvent(marker, 'pressIn');
    await fireEvent.press(marker);
    expect(mockHaptics.press).toHaveBeenCalledTimes(1);
    expect(onPress).toHaveBeenCalledTimes(1);
    // A 3s range is 36pt wide; its target still reaches 48.
    expect(marker.props.hitSlop).toMatchObject({ left: 6, right: 6 });
  });
});
