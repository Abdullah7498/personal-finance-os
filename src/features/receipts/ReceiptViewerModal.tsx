import { useThemedStyles } from "@/ui/theme";
import { X } from 'lucide-react-native';
import React from 'react';
import { Image, Modal, Pressable, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { Text } from '@/ui/primitives';
import { colors, layout, radii, spacing } from '@/ui/tokens';

export interface ReceiptViewerModalProps {
  readonly visible: boolean;
  readonly uri: string | null;
  readonly title?: string;
  readonly subtitle?: string | null;
  readonly onClose: () => void;
}

export function ReceiptViewerModal({
  visible,
  uri,
  title = 'Receipt',
  subtitle,
  onClose,
}: ReceiptViewerModalProps) {
  const styles = useThemedStyles(createStyles);
  return (
    <Modal
      visible={visible && Boolean(uri)}
      transparent={false}
      animationType="fade"
      onRequestClose={onClose}
      statusBarTranslucent
    >
      <SafeAreaView style={styles.root} edges={['top', 'bottom']}>
        <View style={styles.header}>
          <View style={styles.titleBlock}>
            <Text variant="sectionTitle" numberOfLines={1}>
              {title}
            </Text>
            {subtitle ? (
              <Text variant="caption" tone="secondary" numberOfLines={1}>
                {subtitle}
              </Text>
            ) : null}
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close receipt viewer"
            onPress={onClose}
            style={({ pressed }) => [styles.closeBtn, pressed ? styles.closeBtnPressed : undefined]}
          >
            <X color={colors.text.primary} size={20} strokeWidth={1.75} />
          </Pressable>
        </View>

        <View style={styles.imageStage}>
          {uri ? (
            <Image
              source={{ uri }}
              style={styles.fullImage}
              resizeMode="contain"
              accessibilityLabel="Full-screen receipt photo"
            />
          ) : null}
        </View>
      </SafeAreaView>
    </Modal>
  );
}

function createStyles(isDark: boolean) {
  void isDark;
  return StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: colors.bg.canvas,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing[4],
    paddingVertical: spacing[3],
    gap: spacing[3],
  },
  titleBlock: {
    flex: 1,
    gap: 2,
  },
  closeBtn: {
    width: layout.minTouchTarget,
    height: layout.minTouchTarget,
    borderRadius: radii.pill,
    backgroundColor: colors.bg.surface1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  closeBtnPressed: {
    backgroundColor: colors.bg.surface3,
  },
  imageStage: {
    flex: 1,
    padding: spacing[3],
    alignItems: 'center',
    justifyContent: 'center',
  },
  fullImage: {
    width: '100%',
    height: '100%',
  },
  });
}
