import { theme } from './index';
import {
  NEXT_DEFAULT_COLOR_MODE,
  mapRolesToThemeColors,
  nextColorRoles,
  nextPrimitives,
  nextRadius,
  nextSpace,
  nextTheme,
  nextThemes,
  nextTypeStyles,
  resolveTheme,
} from './next';
import { nextBaseline } from './nextBaseline';
import { nextAvatarColors } from './nextRoles';

function expectIndependentGroups(left: unknown, right: unknown): void {
  if (left === null || typeof left !== 'object') return;
  expect(right).not.toBe(left);
  for (const key of Object.keys(left)) {
    expectIndependentGroups(
      (left as Record<string, unknown>)[key],
      (right as Record<string, unknown>)[key],
    );
  }
}

describe('static theme', () => {
  it('is the Next Hardware theme', () => {
    expect(theme).toBe(nextTheme);
    expect(theme).toBe(nextThemes.hardware);
  });
});

describe('resolveTheme', () => {
  it('defaults to Hardware and returns each mode object', () => {
    expect(resolveTheme()).toBe(nextThemes.hardware);
    expect(resolveTheme('hardware')).toBe(nextThemes.hardware);
    expect(resolveTheme('canvas')).toBe(nextThemes.canvas);
    expect(resolveTheme('accent')).toBe(nextThemes.accent);
    expect(nextTheme).toBe(nextThemes.hardware);
  });
});

describe('nextTheme (Figma Foundations / Hardware)', () => {
  it('does not share identity with the baseline or another mode', () => {
    expect(nextTheme).not.toBe(nextBaseline);
    expect(nextTheme).not.toBe(nextThemes.canvas);
    expect(nextTheme).not.toBe(nextThemes.accent);
  });

  it('defaults Next chrome to Hardware mode', () => {
    expect(NEXT_DEFAULT_COLOR_MODE).toBe('hardware');
  });

  it('maps Hardware roles onto Theme.colors', () => {
    const hardware = nextColorRoles.hardware;
    expect(nextTheme.colors.background).toBe(hardware.bgDefault);
    expect(nextTheme.colors.foreground).toBe(hardware.fgPrimary);
    expect(nextTheme.colors.primary).toBe(hardware.accentPrimary);
    expect(nextTheme.colors.cardBackground).toBe(hardware.surfaceDefault);
    expect(nextTheme.colors.border).toBe(hardware.borderRim);
    expect(nextTheme.colors.recordAccent).toBe(hardware.accentRecord);
  });

  it('uses Foundations spacing and radius on Theme keys', () => {
    expect(nextTheme.spacing.lg).toBe(nextSpace[16]);
    expect(nextTheme.spacing.xxl).toBe(nextSpace[24]);
    expect(nextTheme.radius.md).toBe(nextRadius.md);
    expect(nextTheme.radius.lg).toBe(nextRadius.lg);
    expect(nextTheme.radius.full).toBe(999);
  });

  it('applies Foundations type sizes onto Theme.typography', () => {
    expect(nextTheme.typography.sizes.lg).toBe(nextTypeStyles.title.fontSize);
    expect(nextTheme.typography.sizes.sm).toBe(nextTypeStyles.label.fontSize);
    expect(nextTheme.typography.sizes.xl).toBe(
      nextTypeStyles.overline.fontSize,
    );
    // reading (42) must not alias onto display (record timer)
    expect(nextTheme.typography.sizes.display).toBe(
      nextBaseline.typography.sizes.display,
    );
    expect(nextTypeStyles.reading.fontSize).toBe(42);
  });

  it('re-derives listCard and headerLayout from resolved tokens', () => {
    expect(nextTheme.listCard.backgroundColor).toBe(
      nextTheme.colors.cardBackground,
    );
    expect(nextTheme.listCard.borderColor).toBe(nextTheme.colors.border);
    expect(nextTheme.listCard.paddingHorizontal).toBe(nextTheme.spacing.lg);
    expect(nextTheme.listCard.borderRadius).toBe(nextTheme.radius.sm);
    expect(nextTheme.homeListContent.padding).toBe(nextTheme.spacing.lg);
    expect(nextTheme.headerLayout.paddingHorizontal).toBe(nextTheme.spacing.lg);
    expect(nextTheme.headerLayout.paddingVertical).toBe(nextTheme.spacing.md);
  });

  it('keeps baseline sync and warning colors until redesign defines them', () => {
    expect(nextTheme.colors.syncSynced).toBe(nextBaseline.colors.syncSynced);
    expect(nextTheme.colors.warning).toBe(nextBaseline.colors.warning);
  });

  it('exposes Hardware roles, role-built elevation and Foundations motion', () => {
    const hardware = nextColorRoles.hardware;
    expect(nextTheme.roles).toEqual(hardware);
    expect(nextTheme.elevation.raised).toBe(
      `inset 0px 2px 2px ${hardware.borderHighlight}, inset 0px -2px 1px ${hardware.borderShadow}, 0px 3px 6px ${hardware.shadowCast}`,
    );
    expect(nextTheme.elevation.inset).toContain(hardware.shadowEdge);
    expect(nextTheme.motion).toEqual({
      pressMs: 80,
      releaseMs: 180,
      easeStandard: { x1: 0.2, y1: 0, x2: 0, y2: 1 },
    });
    expect(nextTheme.opacity.disabled).toBe(0.4);
    expect(nextTheme.controlSizes.icon20).toBe(20);
    expect(nextTheme.controlSizes.icon32).toBe(32);
    expect(nextTheme.type.reading).toMatchObject({
      fontSize: 42,
      lineHeight: 52,
      fontWeight: '400',
      includeFontPadding: false,
    });
    expect(nextTheme.type.readingStrong.fontWeight).toBe('700');
    expect(nextTheme.type.title.fontFamily).toBe('PlusJakartaSans');
    expect(nextTheme.type.body.fontFamily).toBe('AtkinsonHyperlegibleNext');
    expect(nextTheme.type.overline).toMatchObject({
      fontFamily: 'PlusJakartaSans',
      fontSize: 20,
      textTransform: 'none',
    });
    expect(nextTheme.type.meta.textTransform).toBe('none');
    // Room for Jakarta's descenders; Figma has 48 and 24.
    expect(nextTheme.type.heading.lineHeight).toBe(54);
    expect(nextTheme.type.overline.lineHeight).toBe(26);
    expect(nextTheme.typeTelugu.reading.lineHeight).toBe(64);
    expect(nextTheme.fontScale.readingMax).toBe(1.3);
    expect(nextTheme.radius.xs).toBe(4);
  });

  it('links every Next family and weight in the expo-font plugin', () => {
    const { plugins = [] } = require('../../app.config').default;
    const [, options] = plugins.find(
      (p: unknown) => Array.isArray(p) && p[0] === 'expo-font',
    );
    const linked = new Set(
      options.android.fonts.flatMap(
        (f: { fontFamily: string; fontDefinitions: { weight: number }[] }) =>
          f.fontDefinitions.map(d => `${f.fontFamily} ${d.weight}`),
      ),
    );
    for (const style of Object.values(nextTheme.type)) {
      expect(linked).toContain(`${style.fontFamily} ${style.fontWeight}`);
    }
  });

  it('keeps the same role keys in every mode so components never branch', () => {
    const hardwareKeys = Object.keys(nextThemes.hardware.roles).sort();
    expect(Object.keys(nextThemes.canvas.roles).sort()).toEqual(hardwareKeys);
    expect(Object.keys(nextThemes.accent.roles).sort()).toEqual(hardwareKeys);
  });

  it('uses the Figma record red per mode', () => {
    expect(nextColorRoles.canvas.accentRecord).toBe(nextPrimitives.red[500]);
    expect(nextColorRoles.hardware.accentRecord).toBe(nextPrimitives.red[600]);
    expect(nextColorRoles.accent.accentRecord).toBe(nextPrimitives.red[300]);
  });

  it("mixes reviewers' faces over Figma's tints, the same in every mode", () => {
    const { cat, blue, bone } = nextPrimitives;
    // Each tint is 35% of its face in bone/50, worked out in OKLab: these are
    // Figma Avatar's tints.
    expect(nextAvatarColors).toEqual({
      colors: [
        { face: cat.green, tint: '#A9C6AE' },
        { face: cat.pink, tint: '#F2BCD0' },
        { face: cat.purple, tint: '#C9B8E8' },
        { face: cat.yellow, tint: '#EDE6B5' },
        { face: cat.orange, tint: '#F5C3A8' },
        { face: blue[500], tint: '#B8CFF3' },
      ],
      ink: bone[950],
      inkOnDark: bone[50],
    });
    for (const mode of ['canvas', 'hardware', 'accent'] as const) {
      expect(resolveTheme(mode).avatar).toEqual(nextAvatarColors);
    }
  });

  it("follows a category hue through the roles to a reviewer's face", () => {
    // Primitives changed underneath reach the faces, tints and ink, so none
    // of them can be a copy.
    try {
      jest.isolateModules(() => {
        jest.doMock('./nextPrimitives', () => ({
          nextPrimitives: {
            ...nextPrimitives,
            bone: { ...nextPrimitives.bone, 950: '#010101' },
            cat: { ...nextPrimitives.cat, green: '#000000', pink: '#FF0033' },
          },
        }));
        const fresh = jest.requireActual<typeof import('./next')>('./next');
        const { avatar } = fresh.resolveTheme('hardware');
        const [green, pink] = avatar.colors;
        expect(green.face).toBe('#000000');
        // 35% black over bone/50.
        expect(green.tint).toBe('#868682');
        // Past sRGB's red, the mix clips to a color that exists.
        expect(pink.tint).toBe('#FFB4AB');
        expect(avatar.ink).toBe('#010101');
      });
    } finally {
      jest.dontMock('./nextPrimitives');
    }
  });

  it('resolves a distinct theme per color mode', () => {
    for (const mode of ['canvas', 'hardware', 'accent'] as const) {
      const resolved = resolveTheme(mode);
      expect(resolved).toBe(nextThemes[mode]);
      expect(resolved.roles).toEqual(nextColorRoles[mode]);
      expect(resolved.colors.background).toBe(nextColorRoles[mode].bgDefault);
      expect(resolved.elevation.raised).toContain(
        nextColorRoles[mode].borderHighlight,
      );
      // fade/reading runs from the mode's clear to its page color.
      expect(resolved.fade.reading).toBe(
        `linear-gradient(to bottom, ${nextColorRoles[mode].bgClear}, ${nextColorRoles[mode].bgDefault})`,
      );
    }
  });

  it('exposes Canvas and Accent role tables for future surfaces', () => {
    expect(nextColorRoles.canvas.bgDefault).toBe(nextPrimitives.black);
    expect(nextColorRoles.accent.bgDefault).toBe(nextPrimitives.blue[700]);
    expect(mapRolesToThemeColors(nextColorRoles.canvas).background).toBe(
      nextPrimitives.black,
    );
  });

  it('keeps Next modes isolated from each other', () => {
    expectIndependentGroups(nextThemes.hardware, nextThemes.canvas);
    expectIndependentGroups(nextThemes.hardware, nextThemes.accent);
    expectIndependentGroups(nextThemes.canvas, nextThemes.accent);
    expectIndependentGroups(nextBaseline, nextTheme);
  });

  it('does not bleed a mode edit into the baseline or another mode', () => {
    const colors = nextThemes.hardware.colors as { primary: string };
    const sizes = nextThemes.hardware.typography.sizes as { lg: number };
    const waveform = nextThemes.hardware.waveform as { barGap: number };
    const originalPrimary = colors.primary;
    const baselinePrimary = nextBaseline.colors.primary;
    const originalSize = sizes.lg;
    const originalGap = waveform.barGap;
    try {
      colors.primary = '#123456';
      sizes.lg = 99;
      waveform.barGap = 11;
      expect(nextBaseline.colors.primary).toBe(baselinePrimary);
      expect(nextBaseline.typography.sizes.lg).toBe(originalSize);
      expect(nextBaseline.waveform.barGap).toBe(originalGap);
      expect(nextThemes.canvas.colors.primary).not.toBe('#123456');
      expect(nextThemes.accent.colors.primary).not.toBe('#123456');
      expect(nextThemes.canvas.typography.sizes.lg).toBe(originalSize);
      expect(nextThemes.canvas.waveform.barGap).toBe(originalGap);
    } finally {
      colors.primary = originalPrimary;
      sizes.lg = originalSize;
      waveform.barGap = originalGap;
    }
  });

  it('resolves Hardware roles from primitives', () => {
    expect(nextColorRoles.hardware.bgDefault).toBe(nextPrimitives.bone[50]);
    expect(nextColorRoles.hardware.accentPrimary).toBe(
      nextPrimitives.blue[700],
    );
    expect(nextColorRoles.hardware.accentRecord).toBe(nextPrimitives.red[600]);
  });
});
