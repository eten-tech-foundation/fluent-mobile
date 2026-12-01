import React from 'react';
import { StyleSheet } from 'react-native';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { getAnimatedStyle } from 'react-native-reanimated';
import { COMMENT_MAX_BARS, CommentPill } from './CommentPill';
import { mockPreferenceStore } from '../../test/mocks/preferenceStore';
import { resolveTheme } from '../../theme';
import { ColorModeScope, UiVersionOverride } from '../../theme/useTheme';

jest.mock('../../services/storage', () => ({
  kvStorage: { getItemSync: jest.fn(), setItemSync: jest.fn() },
}));

let mockReduceMotion = false;
jest.mock('react-native-reanimated', () => ({
  __esModule: true,
  ...jest.requireActual('react-native-reanimated'),
  useReducedMotion: () => mockReduceMotion,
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

type Node = { children: (Node | string)[]; props: { style?: unknown } };
/** The pill's bars, inside its select area's padding. */
function bars(testID: string) {
  const [pad] = screen.getByTestId(`${testID}-select`).children as Node[];
  const [row] = pad.children as Node[];
  return row.children as Node[];
}
const colors = (testID: string) =>
  bars(testID).map(
    bar => StyleSheet.flatten(bar.props.style as never)?.backgroundColor,
  );

describe('CommentPill', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPreferenceStore();
  });
  afterEach(() => {
    jest.useRealTimers();
    mockReduceMotion = false;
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
      StyleSheet.flatten(screen.getByTestId('pill-ring').props.style),
    ).toMatchObject({ borderColor: accent.fgPrimary });
    expect(screen.getByTestId('pill-ring')).toHaveAnimatedStyle({ opacity: 1 });
    expect(screen.getByTestId('pill')).toHaveAnimatedStyle({ height: 76 });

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

  it('rings the Pause with how far it has played, the bars lighting up to there', async () => {
    await inAccent(
      <CommentPill
        levels={LEVELS}
        selected
        playing
        progress={0.5}
        onPlay={jest.fn()}
        accessibilityLabel="Naomi's comment"
        testID="pill"
      />,
    );
    expect(
      screen.getByLabelText('Comment played').props.accessibilityValue,
    ).toMatchObject({ now: 50 });
    // Halfway through 40 levels is 20, but the pill shows the last 30: the
    // first 10 shown have played.
    expect(colors('pill')).toEqual([
      ...Array(10).fill(accent.fgPrimary),
      ...Array(20).fill(accent.fgSecondary),
    ]);
  });

  it('keeps every bar Marked when selected but not playing', async () => {
    await inAccent(
      <CommentPill
        levels={LEVELS}
        selected
        progress={0.5}
        onPlay={jest.fn()}
        accessibilityLabel="Naomi's comment"
        testID="pill"
      />,
    );
    expect(colors('pill')).toEqual(Array(30).fill(accent.fgSecondary));
    expect(screen.queryByLabelText('Comment played')).toBeNull();
  });

  it('shows at most 30 bars, the newest', async () => {
    await inAccent(
      <CommentPill levels={LEVELS} accessibilityLabel="c" testID="pill" />,
    );
    expect(bars('pill')).toHaveLength(COMMENT_MAX_BARS);
  });

  describe('opening and closing', () => {
    const pill = (selected: boolean) => (
      <UiVersionOverride value="next">
        <ColorModeScope value="accent">
          <CommentPill
            levels={LEVELS}
            selected={selected}
            onPlay={jest.fn()}
            accessibilityLabel="Naomi's comment"
            testID="pill"
          />
        </ColorModeScope>
      </UiVersionOverride>
    );
    // At rest the play slot is hidden from TalkBack, and so from queries.
    const animated = (id: string, key: 'height' | 'opacity' | 'width') =>
      getAnimatedStyle(screen.getByTestId(id, { includeHiddenElements: true }))[
        key
      ] as number;
    const barHeight = () => getAnimatedStyle(bars('pill')[4] as never).height;
    // Play is 48 and its room includes space/md (12) before the pill's end.
    const SLOT = 60;

    it('eases open over OPEN_MS when selected, its play button growing in', async () => {
      jest.useFakeTimers();
      const { rerender } = await render(pill(false));
      expect(animated('pill', 'height')).toBe(48);
      expect(animated('pill-ring', 'opacity')).toBe(0);
      expect(animated('pill-slot', 'width')).toBe(0);
      // A level of 0.8 stands 4 + 0.8 * 24 tall at rest, 4 + 0.8 * 40 open.
      expect(barHeight()).toBe(23);

      await rerender(pill(true));
      await act(() => jest.advanceTimersByTime(100));
      const between = (value: number, from: number, to: number) => {
        expect(value).toBeGreaterThan(from);
        expect(value).toBeLessThan(to);
      };
      between(animated('pill', 'height'), 48, 76);
      between(animated('pill-ring', 'opacity'), 0, 1);
      between(animated('pill-slot', 'width'), 0, SLOT);
      between(barHeight() as number, 23, 36);

      await act(() => jest.advanceTimersByTime(400));
      expect(animated('pill', 'height')).toBe(76);
      expect(animated('pill-ring', 'opacity')).toBe(1);
      expect(animated('pill-slot', 'width')).toBe(SLOT);
      expect(barHeight()).toBe(36);
      expect(screen.getByLabelText('Play the comment')).toBeTruthy();
    });

    it('keeps the play button, out of reach, until the pill has closed', async () => {
      jest.useFakeTimers();
      const { rerender } = await render(pill(true));
      await act(() => jest.advanceTimersByTime(500));

      await rerender(pill(false));
      await act(() => jest.advanceTimersByTime(100));
      expect(animated('pill-slot', 'width')).toBeGreaterThan(0);
      const hidden = { includeHiddenElements: true };
      expect(screen.getByTestId('pill-play', hidden)).toBeTruthy();
      expect(screen.getByTestId('pill-slot', hidden).props.pointerEvents).toBe(
        'none',
      );
      expect(screen.queryByLabelText('Play the comment')).toBeNull();

      await act(() => jest.advanceTimersByTime(400));
      expect(animated('pill', 'height')).toBe(48);
      expect(animated('pill-slot', 'width')).toBe(0);
      expect(
        screen.queryByTestId('pill-play', { includeHiddenElements: true }),
      ).toBeNull();
    });

    it('opens at once with reduce motion on', async () => {
      mockReduceMotion = true;
      jest.useFakeTimers();
      const { rerender } = await render(pill(false));
      await rerender(pill(true));
      await act(() => jest.advanceTimersByTime(16));
      expect(animated('pill', 'height')).toBe(76);
      expect(animated('pill-ring', 'opacity')).toBe(1);
    });
  });
});
