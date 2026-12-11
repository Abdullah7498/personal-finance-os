import type { ConfigContext, ExpoConfig } from 'expo/config';

export default ({ config }: ConfigContext): ExpoConfig => ({
  ...config,
  name: 'Personal Finance OS',
  slug: 'personal-finance-os',
  version: '0.1.0',
  orientation: 'portrait',
  scheme: 'pfos',
  userInterfaceStyle: 'dark',
  backgroundColor: '#000000',
  icon: './assets/images/icon.png',
  ios: {
    bundleIdentifier: 'com.personalfinanceos.app',
    supportsTablet: false,
    userInterfaceStyle: 'dark',
    backgroundColor: '#000000',
  },
  android: {
    package: 'com.personalfinanceos.app',
    userInterfaceStyle: 'dark',
    backgroundColor: '#000000',
    allowBackup: false,
    predictiveBackGestureEnabled: false,
    adaptiveIcon: {
      backgroundColor: '#000000',
      foregroundImage: './assets/images/adaptive-icon-foreground.png',
      monochromeImage: './assets/images/adaptive-icon-monochrome.png',
    },
  },
  plugins: [
    'expo-router',
    [
      'expo-splash-screen',
      {
        backgroundColor: '#000000',
        image: './assets/images/splash-icon.png',
        imageWidth: 96,
      },
    ],
    [
      'expo-font',
      {
        fonts: [
          './node_modules/@expo-google-fonts/mona-sans/400Regular/MonaSans_400Regular.ttf',
          './node_modules/@expo-google-fonts/mona-sans/500Medium/MonaSans_500Medium.ttf',
          './node_modules/@expo-google-fonts/mona-sans/600SemiBold/MonaSans_600SemiBold.ttf',
          './node_modules/@expo-google-fonts/mona-sans/700Bold/MonaSans_700Bold.ttf',
        ],
      },
    ],
    [
      'expo-sqlite',
      {
        useSQLCipher: true,
      },
    ],
    'expo-secure-store',
    './plugins/withAndroidBackupExclusion',
  ],
  experiments: {
    typedRoutes: true,
  },
});
