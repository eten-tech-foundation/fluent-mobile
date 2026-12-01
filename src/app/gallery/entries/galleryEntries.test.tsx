import React from 'react';
import 'react-native-gesture-handler/jestSetup';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { Dimensions, StyleSheet, type TextStyle } from 'react-native';
import { State } from 'react-native-gesture-handler';
import {
  fireGestureHandler,
  getByGestureTestId,
} from 'react-native-gesture-handler/jest-utils';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { galleryEntries, gallerySections } from '.';
import { IconsEntry } from './IconsEntry';
import { NoteEntry } from './NoteEntry';
import { RangeReviewEntry } from './RangeReviewEntry';
import { TakeFanEntry } from './TakeFanEntry';
import { WaveformEntry } from './WaveformEntry';
import * as icons from '../../../components/ui/icons';
import { HOLD_TO_PASS_MS } from '../../../components/ui/PassButton';
import { UNDO_MS } from '../../../hooks/usePendingDelete';
import { mockPreferenceStore } from '../../../test/mocks/preferenceStore';
import { resolveTheme } from '../../../theme';
import { UiVersionOverride } from '../../../theme/useTheme';

jest.mock('../../../assets/icons/trash-open.svg', () => {
  const MockReact = require('react');
  const { View } = require('react-native');
  return () => MockReact.createElement(View);
});

jest.mock('../../../services/storage', () => ({
  kvStorage: { getItemSync: jest.fn(), setItemSync: jest.fn() },
  MAX_DEVICE_ACCOUNTS: 3,
}));

function renderNext(node: React.ReactElement) {
  return render(
    <SafeAreaProvider
      initialMetrics={{
        frame: { x: 0, y: 0, width: 390, height: 844 },
        insets: { top: 0, left: 0, right: 0, bottom: 0 },
      }}
    >
      <UiVersionOverride value="next">{node}</UiVersionOverride>
    </SafeAreaProvider>,
  );
}

describe('galleryEntries', () => {
  beforeEach(() => mockPreferenceStore());

  it('gives every entry its own id and every section an entry', () => {
    const ids = galleryEntries.map(e => e.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const section of gallerySections) {
      expect(galleryEntries.some(e => e.section === section)).toBe(true);
    }
  });

  it('lets only the all-mode entries follow the Mode switcher', () => {
    // Waveform, Word, Note, Take fan, Range Review and Passage notices scope
    // their own Canvas or Accent parts; every other entry is pinned to
    // Hardware.
    expect(galleryEntries.filter(e => !e.pin).map(e => e.id)).toEqual([
      'type',
      'icons',
      'waveform',
      'word',
      'note',
      'take-fan',
      'range-review',
      'passage-notices',
    ]);
    for (const e of galleryEntries.filter(e => e.pin)) {
      expect(e.pin).toBe('hardware');
    }
  });

  it('shows every Next icon in the Icons entry', async () => {
    await renderNext(<IconsEntry />);
    for (const name of Object.keys(icons)) {
      expect(screen.getByTestId(`gallery-icon-${name}`)).toBeTruthy();
    }
  });

  it.each(galleryEntries.map(e => [e.name, e] as const))(
    'renders %s under Next',
    async (_, entry) => {
      const { unmount } = await renderNext(<entry.Component />);
      await unmount();
    },
  );
});

describe('TakeFanEntry', () => {
  beforeEach(() => {
    mockPreferenceStore();
    jest.useFakeTimers();
  });
  afterEach(() => jest.useRealTimers());

  it('records a take into the fan and brings it to the front', async () => {
    await renderNext(<TakeFanEntry />);

    await fireEvent.press(screen.getByTestId('gallery-take-record'));
    await act(() => jest.advanceTimersByTime(1000));
    await fireEvent.press(screen.getByTestId('gallery-take-eject'));

    expect(screen.getByText('v. 23 · Take 3')).toBeTruthy();
    expect(screen.getByText('3 of 5 takes on v. 23')).toBeTruthy();
  });

  it('offers Undo on the card after a take is deleted, then lets it go', async () => {
    await renderNext(<TakeFanEntry />);

    await fireEvent(screen.getByLabelText('Take 1'), 'accessibilityAction', {
      nativeEvent: { actionName: 'delete' },
    });
    await fireEvent.press(
      screen.getByLabelText('Undo deleting v. 23 · Take 1'),
    );
    expect(screen.getByText('2 of 5 takes on v. 23')).toBeTruthy();

    await fireEvent(screen.getByLabelText('Take 1'), 'accessibilityAction', {
      nativeEvent: { actionName: 'delete' },
    });
    await act(() => jest.advanceTimersByTime(UNDO_MS));
    expect(screen.getByText('1 of 5 takes on v. 23')).toBeTruthy();
  });
});

describe('WaveformEntry', () => {
  beforeEach(() => mockPreferenceStore());

  it('steps verses with Previous and Next, off at the ends', async () => {
    await renderNext(<WaveformEntry />);

    expect(screen.getByLabelText('Previous')).toBeDisabled();
    await fireEvent.press(screen.getByLabelText('Next: verse 23'));
    expect(screen.getByLabelText('Previous: verse 22')).toBeTruthy();
    expect(screen.getByLabelText('Next: verse 24')).toBeTruthy();
  });
});

describe('NoteEntry', () => {
  beforeEach(() => mockPreferenceStore());

  it('steps notes with the keys and closes from the header', async () => {
    await renderNext(<NoteEntry />);

    await fireEvent.press(
      screen.getByLabelText('Next note: My blood of the covenant,'),
    );
    expect(screen.getByLabelText('Note 2 of 3')).toBeTruthy();
    await fireEvent.press(screen.getByLabelText('Close the note'));
    expect(screen.getByText('Open the note again')).toBeTruthy();
  });
});

describe('RangeReviewEntry', () => {
  beforeEach(() => {
    mockPreferenceStore();
    jest.useFakeTimers();
  });
  afterEach(() => jest.useRealTimers());

  const measure = () =>
    fireEvent(screen.getByTestId('gallery-review-range'), 'layout', {
      nativeEvent: { layout: { width: 390, height: 166, x: 0, y: 0 } },
    });

  it('records a comment on the range, then passes to the next reviewer', async () => {
    await renderNext(<RangeReviewEntry />);
    await measure();

    await fireEvent.press(screen.getByTestId('gallery-review-record'));
    expect(
      screen.getByLabelText('Recording a comment on 0:01 – 0:08'),
    ).toBeTruthy();
    await act(() => jest.advanceTimersByTime(1500));
    await fireEvent.press(screen.getByTestId('gallery-review-record'));
    expect(screen.getByLabelText("Naomi's comment, 0:01 to 0:08")).toBeTruthy();

    await fireEvent(screen.getByTestId('gallery-review-pass'), 'pressIn');
    await act(() => jest.advanceTimersByTime(HOLD_TO_PASS_MS + 50));
    expect(screen.getByLabelText("Joseph's turn")).toBeTruthy();
    await act(() => jest.advanceTimersByTime(2000));

    // A clean start for Joseph; Naomi's comment waits behind her face.
    expect(screen.queryByLabelText("Naomi's comment, 0:01 to 0:08")).toBeNull();
    await fireEvent.press(screen.getByLabelText('Naomi, 1 comment'));
    expect(screen.getByLabelText("Naomi's comment, 0:01 to 0:08")).toBeTruthy();
  });

  it('gives the text pane the spare lane until the first comment lands', async () => {
    await renderNext(<RangeReviewEntry />);
    await measure();
    const pane = () =>
      StyleSheet.flatten(screen.getByTestId('gallery-review-pane').props.style)
        .height;
    // Figma's 292 plus the 32pt lane the empty zone doesn't need.
    expect(pane()).toBe(324);
    await fireEvent.press(screen.getByTestId('gallery-review-record'));
    await act(() => jest.advanceTimersByTime(1000));
    await fireEvent.press(screen.getByTestId('gallery-review-record'));
    expect(pane()).toBe(292);
  });

  it('trades the text pane for a zoomed-in waveform with the handle', async () => {
    await renderNext(<RangeReviewEntry />);
    await measure();
    const handle = () => screen.getByLabelText('Waveform zoom');
    expect(handle().props.accessibilityValue).toEqual({ text: '100%' });

    // 64pt up is half the zone's growing height: 1.5×.
    fireGestureHandler(getByGestureTestId('gallery-review-handle-drag'), [
      { state: State.BEGAN, translationY: 0 },
      { state: State.ACTIVE, translationY: 0 },
      { state: State.ACTIVE, translationY: -64 },
      { state: State.END, translationY: -64 },
    ]);
    // The gesture reports through queueMicrotask, which fake timers hold.
    await act(() => jest.runAllTicks());
    expect(handle().props.accessibilityValue).toEqual({ text: '150%' });
    // The pane gives up the 64pt (and gets the empty zone's lane, 32 at
    // 1.5×), and the 7s window grows from 68 to 102 tall.
    const flat = (id: string) =>
      StyleSheet.flatten(screen.getByTestId(id).props.style);
    expect(flat('gallery-review-pane').height).toBe(292 - 64 + 48);
    expect(flat('gallery-review-range-window').height).toBe(102);

    // It stops at 1.75× going up, and at Figma's size going down.
    await fireEvent(handle(), 'accessibilityAction', {
      nativeEvent: { actionName: 'increment' },
    });
    await fireEvent(handle(), 'accessibilityAction', {
      nativeEvent: { actionName: 'increment' },
    });
    expect(handle().props.accessibilityValue).toEqual({ text: '175%' });
    fireGestureHandler(getByGestureTestId('gallery-review-handle-drag'), [
      { state: State.BEGAN, translationY: 0 },
      { state: State.ACTIVE, translationY: 0 },
      { state: State.ACTIVE, translationY: 400 },
      { state: State.END, translationY: 400 },
    ]);
    await act(() => jest.runAllTicks());
    expect(handle().props.accessibilityValue).toEqual({ text: '100%' });
  });

  describe('at a set system text size', () => {
    const initial = Dimensions.get('window');
    const setFontScale = async (fontScale: number) => {
      await act(() => {
        const window = { ...initial, fontScale };
        Dimensions.set({ window, screen: window });
      });
    };
    afterEach(() => setFontScale(initial.fontScale));

    // Lead is 32/40 and readingMax 1.3: at 2× the line is 40 × 1.3 = 52pt,
    // which Android reaches from a lineHeight of 26 scaled by 2.
    const expectCapped = () => {
      const word = screen.getByText('evening');
      expect(word.props.maxFontSizeMultiplier).toBe(1.3);
      expect(
        StyleSheet.flatten(word.props.style as TextStyle)?.lineHeight,
      ).toBeCloseTo(26);
    };

    it("caps the script at the player's 1.3×, timed or not", async () => {
      await setFontScale(2);
      await renderNext(<RangeReviewEntry />);
      expectCapped();
      await fireEvent.press(screen.getByTestId('gallery-review-timed'));
      expectCapped();
    });

    it("sits a comment's gutter face on its capped line", async () => {
      await setFontScale(2);
      await renderNext(<RangeReviewEntry />);
      await measure();
      await fireEvent.press(screen.getByTestId('gallery-review-record'));
      await act(() => jest.advanceTimersByTime(1000));
      await fireEvent.press(screen.getByTestId('gallery-review-record'));
      // Lines aren't laid out here, so the face's top is its centring on
      // the first line: (40 × 1.3 − 28) / 2.
      const [face] = screen.getAllByTestId(/^gallery-review-gutter-/, {
        includeHiddenElements: true,
      });
      expect(StyleSheet.flatten(face.props.style).top).toBeCloseTo(12);
    });

    it('swaps in the Telugu verses at Telugu Lead line height, credited', async () => {
      await setFontScale(1);
      await renderNext(<RangeReviewEntry />);
      expect(screen.queryByText('సాయంకాలం')).toBeNull();
      await fireEvent.press(screen.getByTestId('gallery-review-telugu'));
      const word = screen.getByText('సాయంకాలం');
      expect(
        StyleSheet.flatten(word.props.style as TextStyle)?.lineHeight,
      ).toBe(48);
      expect(screen.getByText(/Indian Revised Version \(IRV\)/)).toBeTruthy();
      expect(screen.queryByText('evening')).toBeNull();
    });
  });

  it('marks words read, playing and ahead as the range plays', async () => {
    await renderNext(<RangeReviewEntry />);
    await measure();
    await fireEvent.press(screen.getByTestId('gallery-review-range-play'));
    for (let t = 0; t < 2000; t += 100) {
      await act(() => jest.advanceTimersByTime(100));
    }
    const { roles } = resolveTheme('next', 'accent');
    const box = (i: number) =>
      StyleSheet.flatten(
        screen.getByTestId(`gallery-review-word-${i}`).props.style,
      )?.backgroundColor;
    // At 0:03: "When" (1–2.75s) is read, "it" playing, "was" still ahead.
    expect(box(1)).toBeUndefined();
    expect(box(2)).toBe(roles.accentPrimary);
    expect(box(3)).toBe(roles.surfaceHighlight);
  });

  // About 150 playback ticks, each a render: longer than Jest's 5s default.
  it('plays just the range from the knob, and on past it from the key', async () => {
    await renderNext(<RangeReviewEntry />);
    await measure();
    const play = async (ms: number) => {
      for (let t = 0; t < ms; t += 100) {
        await act(() => jest.advanceTimersByTime(100));
      }
    };

    // The range is 0:01–0:08: the knob stops at its end.
    await fireEvent.press(screen.getByTestId('gallery-review-range-play'));
    expect(screen.getByTestId('gallery-review-range-window')).toBeTruthy();
    expect(screen.getByTestId('gallery-review-range-playhead')).toBeTruthy();
    await play(7500);
    expect(screen.queryByTestId('gallery-review-range-playhead')).toBeNull();
    expect(screen.getByLabelText('Play the range')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('gallery-review-play'));
    expect(screen.queryByTestId('gallery-review-range-window')).toBeNull();
    // Past the range's end, still playing.
    await play(7500);
    expect(screen.getByTestId('gallery-review-range-playhead')).toBeTruthy();
    expect(screen.getByLabelText('Pause')).toBeTruthy();
  }, 15_000);

  it('marks each Telugu word as playing for its whole, longer time', async () => {
    await renderNext(<RangeReviewEntry />);
    await measure();
    await fireEvent.press(screen.getByTestId('gallery-review-telugu'));
    await fireEvent.press(screen.getByTestId('gallery-review-play'));
    const { roles } = resolveTheme('next', 'accent');
    const color = () =>
      StyleSheet.flatten(screen.getByText('సాయంకాలం').props.style as TextStyle)
        ?.color;
    // The first word starts at 0:01 and lasts about 2.7s, longer than an
    // English word's 1.75s. Playing, it's dark on the white fill; read, white.
    // Playback ticks every 100ms, one timer per render.
    const play = async (ms: number) => {
      for (let t = 0; t < ms; t += 100) {
        await act(() => jest.advanceTimersByTime(100));
      }
    };
    await play(2200);
    expect(color()).toBe(roles.fgOnAccent);
    await play(800);
    expect(color()).toBe(roles.fgPrimary);
  });

  it('shows the script plain and unfollowed with word timing off', async () => {
    await renderNext(<RangeReviewEntry />);
    await measure();
    await fireEvent.press(screen.getByTestId('gallery-review-timed'));
    expect(screen.getByTestId('gallery-review-script')).toBeTruthy();

    // A comment records on the waveform and in the stack, not in the text.
    await fireEvent.press(screen.getByTestId('gallery-review-record'));
    expect(screen.queryByTestId('gallery-review-card')).toBeNull();
    await act(() => jest.advanceTimersByTime(1000));
    await fireEvent.press(screen.getByTestId('gallery-review-record'));
    expect(screen.getByLabelText("Naomi's comment, 0:01 to 0:08")).toBeTruthy();
  });

  it('swaps the text for the comment stack, where a comment plays', async () => {
    await renderNext(<RangeReviewEntry />);
    await measure();
    await fireEvent.press(screen.getByTestId('gallery-review-record'));
    await act(() => jest.advanceTimersByTime(1000));
    await fireEvent.press(screen.getByTestId('gallery-review-record'));

    await fireEvent.press(screen.getByTestId('gallery-review-text'));
    await fireEvent.press(
      screen.getByTestId('gallery-review-pill-comment-1-select'),
    );
    await fireEvent.press(screen.getByLabelText('Play the comment'));
    expect(screen.getByLabelText('Pause the comment')).toBeTruthy();
  });

  it('keeps saved comments out of reach while a comment records', async () => {
    await renderNext(<RangeReviewEntry />);
    await measure();
    await fireEvent.press(screen.getByTestId('gallery-review-record'));
    await act(() => jest.advanceTimersByTime(1000));
    await fireEvent.press(screen.getByTestId('gallery-review-record'));

    // Move the range on, then record a second comment from the stack.
    await fireEvent(
      screen.getByLabelText(/^Range 0:01 to 0:08 of/),
      'accessibilityAction',
      { nativeEvent: { actionName: 'increment' } },
    );
    await fireEvent.press(screen.getByTestId('gallery-review-text'));
    await fireEvent.press(screen.getByTestId('gallery-review-record'));
    await fireEvent.press(
      screen.getByTestId('gallery-review-pill-comment-1-select'),
    );
    expect(screen.queryByLabelText('Play the comment')).toBeNull();
    await act(() => jest.advanceTimersByTime(1000));
    await fireEvent.press(screen.getByTestId('gallery-review-record'));

    // Saved on its own range, not the comment that was tapped.
    // (Each comment is labeled on its marker and on its pill.)
    expect(
      screen.getAllByLabelText("Naomi's comment, 0:02 to 0:09"),
    ).toHaveLength(2);
    expect(
      screen.getAllByLabelText("Naomi's comment, 0:01 to 0:08"),
    ).toHaveLength(2);
  });
});
