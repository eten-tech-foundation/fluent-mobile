import React from 'react';
import { render, screen } from '@testing-library/react-native';
import { RangeChip } from './RangeChip';
import { mockPreferenceStore } from '../../test/mocks/preferenceStore';
import { resolveTheme } from '../../theme';
import { ColorModeScope, UiVersionOverride } from '../../theme/useTheme';

jest.mock('../../services/storage', () => ({
  kvStorage: { getItemSync: jest.fn(), setItemSync: jest.fn() },
}));

const accent = resolveTheme('next', 'accent').roles;

function renderChip(kind: 'limit' | 'locked', text: string) {
  return render(
    <UiVersionOverride value="next">
      <ColorModeScope value="accent">
        <RangeChip kind={kind} text={text} testID="chip" />
      </ColorModeScope>
    </UiVersionOverride>,
  );
}

const flat = (style: unknown) =>
  Object.assign({}, ...(Array.isArray(style) ? style.flat(3) : [style]));

describe('RangeChip', () => {
  beforeEach(() => mockPreferenceStore());

  it('outlines Limit in fg/primary and announces it', async () => {
    await renderChip('limit', '30s');
    expect(screen.getByText('30s')).toBeTruthy();
    const chip = screen.getByTestId('chip');
    expect(flat(chip.props.style).borderColor).toBe(accent.fgPrimary);
    expect(chip.props.accessibilityLiveRegion).toBe('polite');
  });

  it('outlines Locked in accent/comment and announces it', async () => {
    await renderChip('locked', '0:36 – 0:46');
    const chip = screen.getByTestId('chip');
    expect(flat(chip.props.style).borderColor).toBe(accent.accentComment);
    expect(chip.props.accessibilityLiveRegion).toBe('polite');
  });
});
