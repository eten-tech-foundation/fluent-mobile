import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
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
    // Waveform, Word, Note, Take fan, Range Review, Reviewer avatar and
    // Passage notices scope their own Canvas or Accent parts; every other
    // entry is pinned to Hardware.
    expect(galleryEntries.filter(e => !e.pin).map(e => e.id)).toEqual([
      'type',
      'icons',
      'waveform',
      'word',
      'note',
      'take-fan',
      'range-review',
      'reviewer-avatar',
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
