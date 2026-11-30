import React from 'react';
import { StyleSheet } from 'react-native';
import { render, screen } from '@testing-library/react-native';
import { CommentCard } from './CommentCard';
import { mockPreferenceStore } from '../../test/mocks/preferenceStore';
import { resolveTheme } from '../../theme';
import { ColorModeScope, UiVersionOverride } from '../../theme/useTheme';

jest.mock('../../services/storage', () => ({
  kvStorage: { getItemSync: jest.fn(), setItemSync: jest.fn() },
}));

const accent = resolveTheme('next', 'accent').roles;
const LEVELS = Array.from({ length: 40 }, (_, i) => (i % 5) / 5);

function inAccent(node: React.ReactElement) {
  return render(
    <UiVersionOverride value="next">
      <ColorModeScope value="accent">{node}</ColorModeScope>
    </UiVersionOverride>,
  );
}

describe('CommentCard', () => {
  beforeEach(() => mockPreferenceStore());

  it('names the locked range and outlines itself in accent/comment', async () => {
    await inAccent(
      <CommentCard rangeLabel="0:36 – 0:46" levels={LEVELS} testID="card" />,
    );
    expect(
      screen.getByLabelText('Recording a comment on 0:36 – 0:46'),
    ).toBeTruthy();
    expect(
      StyleSheet.flatten(screen.getByTestId('card').props.style),
    ).toMatchObject({
      borderColor: accent.accentComment,
      backgroundColor: accent.surfaceSunken,
    });
  });
});
