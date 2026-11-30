import React from 'react';
import { StyleSheet } from 'react-native';
import { fireEvent, render, screen } from '@testing-library/react-native';
import { CommentCard } from './CommentCard';
import { COMMENT_MAX_BARS, CommentPill } from './CommentPill';
import { RangeMarker } from './RangeMarker';
import { RangeWindow, type RangeWindowState } from './RangeWindow';
import { mockPreferenceStore } from '../../test/mocks/preferenceStore';
import { resolveTheme } from '../../theme';
import { ColorModeScope, UiVersionOverride } from '../../theme/useTheme';

jest.mock('../../services/storage', () => ({
  kvStorage: { getItemSync: jest.fn(), setItemSync: jest.fn() },
}));

const mockHaptics = { press: jest.fn() };
jest.mock('../../hooks/useHaptics', () => ({
  useHaptics: () => mockHaptics,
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

describe('CommentPill', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPreferenceStore();
  });

  it('selects on tap, with press feedback, and shows no play button at rest', async () => {
    const onPress = jest.fn();
    await inAccent(
      <CommentPill
        levels={LEVELS}
        onPress={onPress}
        onPlay={jest.fn()}
        accessibilityLabel="Naomi's comment, 0:36 to 0:46"
      />,
    );

    const pill = screen.getByRole('button', {
      name: "Naomi's comment, 0:36 to 0:46",
    });
    await fireEvent(pill, 'pressIn');
    await fireEvent.press(pill);

    expect(onPress).toHaveBeenCalledTimes(1);
    expect(mockHaptics.press).toHaveBeenCalledTimes(1);
    expect(screen.queryByLabelText('Play the comment')).toBeNull();
  });

  it('rings itself and plays when selected, showing Pause while playing', async () => {
    const onPlay = jest.fn();
    const { rerender } = await inAccent(
      <CommentPill
        levels={LEVELS}
        selected
        onPlay={onPlay}
        accessibilityLabel="Naomi's comment"
        testID="pill"
      />,
    );
    expect(
      StyleSheet.flatten(screen.getByTestId('pill').props.style),
    ).toMatchObject({
      borderColor: accent.fgPrimary,
    });

    await fireEvent.press(screen.getByLabelText('Play the comment'));
    expect(onPlay).toHaveBeenCalledTimes(1);

    await rerender(
      <UiVersionOverride value="next">
        <ColorModeScope value="accent">
          <CommentPill
            levels={LEVELS}
            selected
            playing
            onPlay={onPlay}
            accessibilityLabel="Naomi's comment"
          />
        </ColorModeScope>
      </UiVersionOverride>,
    );
    expect(screen.getByLabelText('Pause the comment')).toBeTruthy();
  });

  it('shows at most 30 bars, the newest', async () => {
    await inAccent(
      <CommentPill levels={LEVELS} accessibilityLabel="c" testID="pill" />,
    );
    const select = screen.getByTestId('pill-select');
    const row = select.children[0] as { children: unknown[] };
    expect(row.children).toHaveLength(COMMENT_MAX_BARS);
  });
});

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
});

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
