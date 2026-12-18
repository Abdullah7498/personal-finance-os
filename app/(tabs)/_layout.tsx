import * as Haptics from 'expo-haptics';
import { Tabs, useRouter } from 'expo-router';
import {
  ArrowLeftRight,
  ArrowUpDown,
  Camera,
  Home,
  Plus,
  Receipt,
  Target,
  Wallet,
  X,
} from 'lucide-react-native';
import React, { useState } from 'react';
import { Modal, Pressable, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Text } from '@/ui/primitives';
import { useTheme } from '@/ui/theme';
import { colors, radii, spacing } from '@/ui/tokens';

export default function TabsLayout() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { resolvedTheme } = useTheme();
  void resolvedTheme;
  const [addSheetOpen, setAddSheetOpen] = useState(false);

  const openRoute = (route: '/transaction/new' | '/receipt/scan' | '/transfer/new' | '/goal/new' | '/account/new') => {
    setAddSheetOpen(false);
    router.push(route);
  };

  return (
    <>
      <Tabs
        tabBar={({ state, descriptors }) => {
          const visibleRoutes = state.routes.filter((r) => r.name !== 'analytics');
          const leftRoutes = visibleRoutes.slice(0, 2);
          const rightRoutes = visibleRoutes.slice(2, 4);

          const renderTab = (route: (typeof state.routes)[number]) => {
            const { options } = descriptors[route.key] ?? {};
            const routeIndex = state.routes.findIndex((r) => r.key === route.key);
            const focused = state.index === routeIndex;
            const color = focused ? colors.accent.primary : colors.text.tertiary;
            const label =
              typeof options?.title === 'string' ? options.title : route.name;

            const onPress = () => {
              if (!focused) {
                router.navigate(route.name === 'index' ? '/' : (`/${route.name}` as '/accounts'));
              }
            };

            return (
              <Pressable
                key={route.key}
                accessibilityRole="tab"
                accessibilityState={{ selected: focused }}
                accessibilityLabel={label}
                onPress={onPress}
                style={({ pressed }) => [styles.tabItem, pressed ? styles.tabPressed : undefined]}
              >
                <View
                  style={[
                    styles.tabIconPill,
                    focused ? { backgroundColor: colors.bg.surface3 } : undefined,
                  ]}
                >
                  {options?.tabBarIcon?.({ focused, color, size: 22 })}
                </View>
              </Pressable>
            );
          };

          return (
            <View
              pointerEvents="box-none"
              style={[
                styles.floatingWrap,
                { bottom: Math.max(12, insets.bottom + 4) },
              ]}
            >
              <View
                style={[
                  styles.barContainer,
                  {
                    backgroundColor: colors.bg.surface1,
                    borderColor: colors.border.hairline,
                  },
                ]}
              >
                {leftRoutes.map(renderTab)}

                <View style={styles.centerSlot}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Add new item"
                    onPress={() => {
                      void Haptics.selectionAsync();
                      setAddSheetOpen(true);
                    }}
                    style={({ pressed }) => [
                      styles.addFab,
                      { backgroundColor: colors.accent.primary },
                      pressed
                        ? { backgroundColor: colors.accent.pressed, transform: [{ scale: 0.94 }] }
                        : undefined,
                    ]}
                  >
                    <Plus color={colors.text.onAccent} size={22} strokeWidth={2.4} />
                  </Pressable>
                </View>

                {rightRoutes.map(renderTab)}
              </View>
            </View>
          );
        }}
        screenOptions={{
          headerShown: false,
        }}
      >
        <Tabs.Screen
          name="index"
          options={{
            title: 'Home',
            tabBarIcon: ({ color, size }) => (
              <Home color={color} size={size} strokeWidth={1.9} />
            ),
          }}
        />
        <Tabs.Screen
          name="accounts"
          options={{
            title: 'Accounts',
            tabBarIcon: ({ color, size }) => (
              <Wallet color={color} size={size} strokeWidth={1.9} />
            ),
          }}
        />
        <Tabs.Screen
          name="plan"
          options={{
            title: 'Plan',
            tabBarIcon: ({ color, size }) => (
              <Target color={color} size={size} strokeWidth={1.9} />
            ),
          }}
        />
        <Tabs.Screen
          name="activity"
          options={{
            title: 'Activity',
            tabBarIcon: ({ color, size }) => (
              <ArrowUpDown color={color} size={size} strokeWidth={1.9} />
            ),
          }}
        />
        <Tabs.Screen
          name="analytics"
          options={{
            href: null,
            title: 'Analytics',
          }}
        />
      </Tabs>

      <Modal
        visible={addSheetOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setAddSheetOpen(false)}
      >
        <Pressable
          style={[styles.modalBackdrop, { backgroundColor: colors.scrim.modal }]}
          onPress={() => setAddSheetOpen(false)}
        >
          <Pressable
            style={[
              styles.sheet,
              {
                backgroundColor: colors.bg.surface1,
                borderColor: colors.border.hairline,
                paddingBottom: Math.max(spacing[5], insets.bottom + spacing[3]),
              },
            ]}
            onPress={(e) => e.stopPropagation()}
          >
            <View style={styles.sheetHeader}>
              <Text variant="sectionTitle">Quick Add</Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Close quick add"
                onPress={() => setAddSheetOpen(false)}
                style={styles.closeBtn}
              >
                <X color={colors.text.secondary} size={20} strokeWidth={2} />
              </Pressable>
            </View>

            <View style={styles.sheetGrid}>
              <Pressable
                accessibilityRole="button"
                onPress={() => openRoute('/transaction/new')}
                style={({ pressed }) => [
                  styles.sheetAction,
                  { backgroundColor: colors.bg.surface2 },
                  pressed ? { opacity: 0.75 } : undefined,
                ]}
              >
                <View style={[styles.sheetIconWrap, { backgroundColor: colors.accent.subtle }]}>
                  <Receipt color={colors.accent.primary} size={20} strokeWidth={2} />
                </View>
                <View style={styles.sheetActionText}>
                  <Text variant="bodyMedium">Transaction</Text>
                  <Text variant="caption" tone="secondary">Log an expense or income</Text>
                </View>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                onPress={() => openRoute('/receipt/scan')}
                style={({ pressed }) => [
                  styles.sheetAction,
                  { backgroundColor: colors.bg.surface2 },
                  pressed ? { opacity: 0.75 } : undefined,
                ]}
              >
                <View style={[styles.sheetIconWrap, { backgroundColor: colors.accent.subtle }]}>
                  <Camera color={colors.accent.primary} size={20} strokeWidth={2} />
                </View>
                <View style={styles.sheetActionText}>
                  <Text variant="bodyMedium">Scan Receipt</Text>
                  <Text variant="caption" tone="secondary">Auto-read total, merchant & date</Text>
                </View>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                onPress={() => openRoute('/transfer/new')}
                style={({ pressed }) => [
                  styles.sheetAction,
                  { backgroundColor: colors.bg.surface2 },
                  pressed ? { opacity: 0.75 } : undefined,
                ]}
              >
                <View style={[styles.sheetIconWrap, { backgroundColor: colors.semantic.infoSubtle }]}>
                  <ArrowLeftRight color={colors.semantic.transfer} size={20} strokeWidth={2} />
                </View>
                <View style={styles.sheetActionText}>
                  <Text variant="bodyMedium">Transfer</Text>
                  <Text variant="caption" tone="secondary">Move funds between accounts</Text>
                </View>
              </Pressable>

              <View style={styles.sheetHalfRow}>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => openRoute('/goal/new')}
                  style={({ pressed }) => [
                    styles.sheetHalfAction,
                    { backgroundColor: colors.bg.surface2 },
                    pressed ? { opacity: 0.75 } : undefined,
                  ]}
                >
                  <Target color={colors.accent.primary} size={18} strokeWidth={2} />
                  <Text variant="bodyMedium">New Goal</Text>
                </Pressable>

                <Pressable
                  accessibilityRole="button"
                  onPress={() => openRoute('/account/new')}
                  style={({ pressed }) => [
                    styles.sheetHalfAction,
                    { backgroundColor: colors.bg.surface2 },
                    pressed ? { opacity: 0.75 } : undefined,
                  ]}
                >
                  <Wallet color={colors.accent.primary} size={18} strokeWidth={2} />
                  <Text variant="bodyMedium">New Account</Text>
                </Pressable>
              </View>
            </View>
          </Pressable>
        </Pressable>
      </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  floatingWrap: {
    position: 'absolute',
    left: 18,
    right: 18,
    alignItems: 'center',
  },
  barContainer: {
    width: '100%',
    height: 60,
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: 30,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing[2],
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.28,
    shadowRadius: 16,
    elevation: 12,
  },
  tabItem: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    height: '100%',
  },
  tabIconPill: {
    width: 52,
    height: 42,
    borderRadius: 21,
    alignItems: 'center',
    justifyContent: 'center',
  },
  tabPressed: {
    opacity: 0.7,
  },
  centerSlot: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  addFab: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },
  modalBackdrop: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  sheet: {
    borderTopLeftRadius: radii.lg,
    borderTopRightRadius: radii.lg,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing[4],
    paddingTop: spacing[4],
    gap: spacing[3],
  },
  sheetHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  closeBtn: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sheetGrid: {
    gap: spacing[2],
  },
  sheetAction: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing[3],
    padding: spacing[3],
    borderRadius: radii.md,
  },
  sheetIconWrap: {
    width: 40,
    height: 40,
    borderRadius: radii.sm,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sheetActionText: {
    flex: 1,
    gap: 2,
  },
  sheetHalfRow: {
    flexDirection: 'row',
    gap: spacing[2],
  },
  sheetHalfAction: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing[2],
    paddingVertical: spacing[3],
    borderRadius: radii.md,
  },
});
