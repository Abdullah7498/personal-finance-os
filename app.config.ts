import type { ConfigContext, ExpoConfig } from 'expo/config';

export default ({ config }: ConfigContext): ExpoConfig => ({
  ...config,
  name: 'Vaultline',
  slug: 'personal-finance-os',
  version: '2.1.7',
  orientation: 'portrait',
  scheme: 'pfos',
  userInterfaceStyle: 'automatic',
  backgroundColor: '#F2F5F4',
  icon: './assets/images/icon.png',
  ios: {
    bundleIdentifier: 'com.personalfinanceos.app',
    supportsTablet: false,
    userInterfaceStyle: 'automatic',
    backgroundColor: '#F2F5F4',
  },
  android: {
    package: 'com.personalfinanceos.app',
    versionCode: 14,
    userInterfaceStyle: 'automatic',
    backgroundColor: '#F6F8FA',
    allowBackup: false,
    predictiveBackGestureEnabled: false,
    softwareKeyboardLayoutMode: 'resize',
    adaptiveIcon: {
      backgroundColor: '#10242D',
      foregroundImage: './assets/images/adaptive-vaultline-foreground.png',
      monochromeImage: './assets/images/adaptive-vaultline-monochrome.png',
    },
  },
  plugins: [
    'expo-router',
    'expo-notifications',
    [
      'expo-speech-recognition',
      {
        microphonePermission: 'Allow Vaultline to use your microphone for voice input.',
        speechRecognitionPermission: 'Allow Vaultline to recognize your voice.',
      },
    ],
    [
      'expo-splash-screen',
      {
        backgroundColor: '#F2F5F4',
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
    [
      'expo-image-picker',
      {
        photosPermission:
          'Vaultline accesses your photos only when you choose a receipt image to attach locally.',
        cameraPermission:
          'Vaultline uses the camera only when you capture a receipt photo for offline storage and on-device OCR.',
      },
    ],
    './plugins/withAndroidBackupExclusion',
    './plugins/withAndroidBalanceWidget',
    './plugins/withAndroidReleaseSigning',
  ],
  experiments: {
    typedRoutes: true,
  },
});
