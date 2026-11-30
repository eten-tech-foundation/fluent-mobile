import React from 'react';
import { StyleSheet, Text } from 'react-native';
import { fireEvent, render, screen } from '@testing-library/react-native';
import { Word, type WordStyle } from './Word';
import { resolveTheme } from '../../theme';
import { ColorModeScope, UiVersionOverride } from '../../theme/useTheme';
import { mockPreferenceStore } from '../../test/mocks/preferenceStore';

jest.mock('../../services/storage', () => ({
  kvStorage: {
    getItemSync: jest.fn(),
    setItemSync: jest.fn(),
  },
}));

describe('Word', () => {
  beforeEach(() => {
    mockPreferenceStore();
  });

  it('opens its note from a Phrase chip, named for TalkBack', async () => {
    const onPress = jest.fn();
    await render(
      <Text>
        <Word
          word="blood"
          variant="phrase"
          onPress={onPress}
          accessibilityLabel="Translation note: my blood"
        />
      </Text>,
    );

    await fireEvent.press(screen.getByLabelText('Translation note: my blood'));
    expect(onPress).toHaveBeenCalled();
  });

  it('reads a phrase once: later words are hidden from TalkBack', async () => {
    await render(
      <Text>
        <Word word="my" variant="phrase" onPress={jest.fn()} testID="w1" />
        <Word
          word="blood"
          variant="phrase"
          onPress={jest.fn()}
          hiddenFromAccessibility
          testID="w2"
        />
      </Text>,
    );

    expect(screen.getByTestId('w1').props.importantForAccessibility).toBe(
      'auto',
    );
    expect(
      screen.getByTestId('w2', { includeHiddenElements: true }).props
        .importantForAccessibility,
    ).toBe('no-hide-descendants');
  });

  it('stays one width whether a joined phrase is focused or at rest', async () => {
    const box = async (variant: 'note' | 'phrase') => {
      await render(
        <Word word="my" variant={variant} joinEnd testID={variant} />,
      );
      const style = StyleSheet.flatten(screen.getByTestId(variant).props.style);
      const edge = (border?: number, padding?: unknown) =>
        (border ?? style.borderWidth ?? 0) +
        Number(padding ?? style.paddingHorizontal ?? 0);
      return {
        start: edge(style.borderLeftWidth, style.paddingLeft),
        end: edge(style.borderRightWidth, style.paddingRight),
      };
    };

    expect(await box('phrase')).toEqual(await box('note'));
  });

  it('goes quiet when dimmed: an unfilled outline, the word unchanged', async () => {
    await render(
      <Text>
        <Word word="cup" variant="note" testID="open" />
        <Word word="cup" variant="phrase" dimmed testID="dimmed" />
      </Text>,
    );
    const open = StyleSheet.flatten(screen.getByTestId('open').props.style);
    const dimmed = StyleSheet.flatten(screen.getByTestId('dimmed').props.style);

    expect(dimmed.backgroundColor).toBeUndefined();
    expect(dimmed.borderColor).not.toBe(open.borderColor);
    expect(dimmed.borderWidth).toBe(open.borderWidth);
  });

  it('is plain text without a press', async () => {
    await render(<Word word="which" variant="plain" testID="w" />);

    expect(screen.getByText('which')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });

  describe('Lead size, for Review', () => {
    const accent = resolveTheme('next', 'accent');
    const renderLead = (variant: WordStyle) =>
      render(
        <UiVersionOverride value="next">
          <ColorModeScope value="accent">
            <Word word="betray" variant={variant} size="lead" testID="w" />
          </ColorModeScope>
        </UiVersionOverride>,
      );
    const box = () => StyleSheet.flatten(screen.getByTestId('w').props.style);
    const text = () =>
      StyleSheet.flatten(screen.getByText('betray').props.style);

    it('reads at type/lead', async () => {
      await renderLead('plain');
      expect(text()).toMatchObject({
        fontSize: accent.type.lead.fontSize,
        lineHeight: accent.type.lead.lineHeight,
        color: accent.roles.fgSecondary,
      });
    });

    it.each([
      ['current', 'accentPrimary', 'fgOnAccent'],
      ['ahead', 'surfaceHighlight', 'fgPrimary'],
      ['marked', 'surfaceSunken', 'fgPrimary'],
    ] as const)('fills %s with its role', async (variant, fill, ink) => {
      await renderLead(variant);
      expect(box().backgroundColor).toBe(accent.roles[fill]);
      expect(text().color).toBe(accent.roles[ink]);
    });

    it('colors Read and Verse without a fill', async () => {
      await renderLead('read');
      expect(box().backgroundColor).toBeUndefined();
      expect(text().color).toBe(accent.roles.fgPrimary);
      await renderLead('verse');
      expect(text().color).toBe(accent.roles.surfaceInverseMuted);
    });

    it('outlines Recording in accent/comment without moving the line', async () => {
      await renderLead('recording');
      expect(box()).toMatchObject({
        borderColor: accent.roles.accentComment,
        borderWidth: accent.stroke[2],
        margin: -accent.stroke[2],
      });
      expect(box().backgroundColor).toBeUndefined();
    });
  });
});
