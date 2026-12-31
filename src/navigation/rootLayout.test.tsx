import React from 'react';
import { act, render, waitFor } from '@testing-library/react-native';
import RootLayout from '../routes/_layout';
import { queryClient } from '../services/queryClient';
import { queryKeys } from '../services/queryKeys';
import { emitSyncComplete } from '../services/syncEvents';

type Options = { animation?: string } | undefined;

let mockSegments: string[] = [];
let mockAuth = { isAuthenticated: false, isLoading: true };
const mockScreens: Record<string, Options> = {};
const mockRedirects: string[] = [];

jest.mock('expo-router', () => {
  const Stack = ({ children }: { children: React.ReactNode }) => children;
  Stack.Protected = ({
    guard,
    children,
  }: {
    guard: boolean;
    children: React.ReactNode;
  }) => (guard ? children : null);
  Stack.Screen = ({ name, options }: { name: string; options?: Options }) => {
    mockScreens[name] = options;
    return null;
  };
  return {
    Stack,
    useSegments: () => mockSegments,
    Redirect: ({ href }: { href: string }) => {
      mockRedirects.push(href);
      return null;
    },
    ThemeProvider: ({ children }: { children: React.ReactNode }) => children,
    DefaultTheme: { colors: {} },
  };
});

jest.mock('expo-navigation-bar', () => ({ NavigationBar: () => null }));
jest.mock('react-native-gesture-handler', () => ({
  GestureHandlerRootView: ({ children }: { children: React.ReactNode }) =>
    children,
}));
jest.mock('../services/queryClient', () => {
  const { QueryClient } = jest.requireActual('@tanstack/react-query');
  return { queryClient: new QueryClient() };
});
jest.mock('../app/appStyles', () => ({ appStyles: { appRoot: {} } }));
jest.mock('../theme/useTheme', () => ({
  useTheme: () => ({ colors: { background: '#ffffff' } }),
}));
jest.mock('../config/componentGallery', () => ({
  isComponentGalleryEnabled: () => false,
}));
jest.mock('./AuthSessionProvider', () => ({
  AuthSessionProvider: ({ children }: { children: React.ReactNode }) =>
    children,
  useAuthSession: () => mockAuth,
}));
jest.mock('./E2eDevMenuGuard', () => ({ E2eDevMenuGuard: () => null }));
jest.mock('./useUploadSyncNotificationTap', () => ({
  useUploadSyncNotificationTap: () => undefined,
}));

const NO_ANIMATION = { animation: 'none' };

beforeEach(() => {
  mockSegments = [];
  mockAuth = { isAuthenticated: false, isLoading: true };
  for (const key of Object.keys(mockScreens)) delete mockScreens[key];
  mockRedirects.length = 0;
});

describe('root layout launch entry (#886)', () => {
  it('invalidates Passage on app sync without a Passage screen mounted', async () => {
    const invalidate = jest.spyOn(queryClient, 'invalidateQueries');
    try {
      const view = await render(<RootLayout />);
      await act(() => emitSyncComplete());
      await waitFor(() =>
        expect(invalidate).toHaveBeenCalledWith({
          queryKey: queryKeys.passage.root,
        }),
      );

      await view.unmount();
      await act(() => emitSyncComplete());
      expect(invalidate).toHaveBeenCalledTimes(1);
    } finally {
      invalidate.mockRestore();
    }
  });

  it('enters saved Home from the launch route without a screen transition', async () => {
    const view = await render(<RootLayout />);
    expect(mockScreens['(app)']).toBeUndefined();

    mockAuth = { isAuthenticated: true, isLoading: false };
    await view.rerender(<RootLayout />);
    expect(mockScreens['(app)']).toEqual(NO_ANIMATION);

    mockSegments = ['(app)', '(stack)'];
    await view.rerender(<RootLayout />);
    expect(mockScreens['(app)']).toEqual(NO_ANIMATION);

    await view.rerender(<RootLayout />);
    expect(mockScreens['(app)']).toBeUndefined();
  });

  it('keeps the default transition after the first group has been shown', async () => {
    mockAuth = { isAuthenticated: true, isLoading: false };
    mockSegments = ['(app)', '(stack)'];
    const view = await render(<RootLayout />);

    mockSegments = ['(app)', '(stack)', 'sync'];
    await view.rerender(<RootLayout />);
    expect(mockScreens['(app)']).toBeUndefined();
  });

  it('keeps a signed-out verse-detail link on login', async () => {
    mockAuth = { isAuthenticated: false, isLoading: false };
    mockSegments = ['(app)', '(stack)', 'verse-detail'];
    await render(<RootLayout />);
    expect(mockRedirects).toEqual(['/(auth)/login']);
    expect(mockScreens['(app)']).toBeUndefined();
  });

  it('keeps a signed-out observer link on login', async () => {
    mockAuth = { isAuthenticated: false, isLoading: false };
    mockSegments = ['(app)', '(stack)', 'observer-draft'];
    await render(<RootLayout />);
    expect(mockRedirects).toEqual(['/(auth)/login']);
    expect(mockScreens['(app)']).toBeUndefined();
  });

  it('does not open the app while a protected link is still restoring', async () => {
    mockAuth = { isAuthenticated: true, isLoading: true };
    mockSegments = ['(app)', '(stack)', 'verse-detail'];
    await render(<RootLayout />);
    expect(mockRedirects).toEqual([]);
    expect(mockScreens['(app)']).toBeUndefined();
  });

  it('restores an authenticated session into the app group', async () => {
    mockAuth = { isAuthenticated: true, isLoading: false };
    await render(<RootLayout />);
    expect(mockRedirects).toEqual([]);
    expect(mockScreens['(app)']).toEqual(NO_ANIMATION);
    expect(mockScreens['(auth)']).toBeUndefined();
  });

  it('keeps the default transition into Home after signing in', async () => {
    mockAuth = { isAuthenticated: false, isLoading: false };
    mockSegments = ['(auth)', 'login'];
    const view = await render(<RootLayout />);
    expect(mockScreens['(auth)']).toEqual(NO_ANIMATION);

    await view.rerender(<RootLayout />);
    expect(mockScreens['(auth)']).toBeUndefined();

    mockAuth = { isAuthenticated: true, isLoading: false };
    await view.rerender(<RootLayout />);
    expect(mockRedirects).toEqual(['/(app)/(stack)']);

    mockSegments = ['(app)', '(stack)'];
    await view.rerender(<RootLayout />);
    expect(mockScreens['(app)']).toBeUndefined();
  });
});
