import React from 'react';
import { render, screen, within } from '@testing-library/react-native';
import type { ChapterPericopeSteps } from '../../../../hooks/useChapterPericopeSteps';
import type { BibleUnit } from '../../../../utils/bibleTabUnits';
import { PericopePages } from './PericopePages';

jest.mock('../../../../services/storage', () => ({
  kvStorage: { getItemSync: jest.fn(), setItemSync: jest.fn() },
}));

const unit = (n: number): BibleUnit => ({
  key: `pericope::${n}`,
  draftingUnit: 'pericope',
  verses: [{ chapterNumber: 14, verseNumber: n }],
  title: `Mark 14:${n}`,
  anchorVerse: n,
  previewText: '',
  bodyVerses: [],
});

function steps(count: number, index: number): ChapterPericopeSteps {
  const units = Array.from({ length: count }, (_, i) => unit(i + 1));
  return {
    units,
    index,
    previous: units[index - 1]?.anchorVerse ?? null,
    next: units[index + 1]?.anchorVerse ?? null,
    current: units[index].anchorVerse,
    go: jest.fn(() => true),
    locked: false,
  };
}

const renderAt = (count: number, index: number) =>
  render(
    <PericopePages
      steps={steps(count, index)}
      script={null}
      hasMoreNotes={false}
    />,
  );

describe('PericopePages', () => {
  it('shows the title and its place in the chapter instead of dots past 12', async () => {
    await renderAt(14, 4);

    const row = within(screen.getByLabelText('Mark 14:5, 5 of 14'));
    expect(row.getByText('Mark 14:5')).toBeTruthy();
    expect(row.getByText('5 of 14')).toBeTruthy();
  });

  it('shows a dot per pericope up to 12', async () => {
    await renderAt(12, 4);

    expect(screen.getByLabelText('Mark 14:5, 5 of 12').children).toHaveLength(
      12,
    );
    expect(screen.queryByText('5 of 12')).toBeNull();
  });
});
