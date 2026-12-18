import { useThemedStyles } from "@/ui/theme";
import { useRouter } from 'expo-router';
import { ChevronLeft, Pencil, Plus } from 'lucide-react-native';
import React, { useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import type { Uuid } from '@/core/ids';
import type { CategoryRecord } from '@/data/repositories';
import { useFinance } from '@/features/finance/FinanceProvider';
import { resolveCategoryIcon, resolveChartColor } from '@/features/finance/formatters';
import { Button, Divider, KeyboardAwareScrollView, Surface, Text } from '@/ui/primitives';
import { colors, layout, radii, spacing, typography } from '@/ui/tokens';

const COLOR_OPTIONS: readonly { readonly token: string; readonly label: string }[] = [
  { token: 'chart.emerald', label: 'Emerald' },
  { token: 'chart.teal', label: 'Teal' },
  { token: 'chart.azure', label: 'Azure' },
  { token: 'chart.iris', label: 'Iris' },
  { token: 'chart.orchid', label: 'Orchid' },
  { token: 'chart.rose', label: 'Rose' },
  { token: 'chart.amber', label: 'Amber' },
];

const ICON_OPTIONS: readonly { readonly key: string; readonly label: string }[] = [
  { key: 'shopping-cart', label: 'Cart' },
  { key: 'utensils', label: 'Dining' },
  { key: 'car', label: 'Travel' },
  { key: 'home', label: 'Home' },
  { key: 'zap', label: 'Bills' },
  { key: 'heart', label: 'Health' },
  { key: 'shopping-bag', label: 'Shop' },
  { key: 'book-open', label: 'Study' },
  { key: 'briefcase', label: 'Work' },
  { key: 'laptop', label: 'Tech' },
  { key: 'circle', label: 'General' },
];

function CategoryGlyph({
  iconKey,
  color,
}: {
  readonly iconKey: string | null | undefined;
  readonly color: string;
}) {
  const Icon = resolveCategoryIcon(iconKey);
  return React.createElement(Icon, { color, size: 17, strokeWidth: 1.8 });
}

export function CategoriesScreen() {
  const styles = useThemedStyles(createStyles);
  const router = useRouter();
  const { status, snapshot, createCategory, updateCategory } = useFinance();

  const [kindTab, setKindTab] = useState<'expense' | 'income'>('expense');
  const [editorMode, setEditorMode] = useState<'create' | 'edit' | null>(null);
  const [editingId, setEditingId] = useState<Uuid | null>(null);
  const [nameInput, setNameInput] = useState('');
  const [selectedColor, setSelectedColor] = useState('chart.azure');
  const [selectedIcon, setSelectedIcon] = useState('circle');
  const [formError, setFormError] = useState<string | null>(null);

  const visibleCategories = useMemo(
    () => (snapshot ? snapshot.categories.filter((c) => c.kind === kindTab) : []),
    [snapshot, kindTab],
  );

  if (status === 'loading' || !snapshot) {
    return (
      <SafeAreaView style={styles.centerState} edges={['top']}>
        <ActivityIndicator size="small" color={colors.accent.primary} />
        <Text variant="subhead" tone="secondary">
          Loading categories
        </Text>
      </SafeAreaView>
    );
  }

  const openCreate = () => {
    setEditorMode('create');
    setEditingId(null);
    setNameInput('');
    setSelectedColor(kindTab === 'income' ? 'chart.emerald' : 'chart.azure');
    setSelectedIcon(kindTab === 'income' ? 'briefcase' : 'shopping-bag');
    setFormError(null);
  };

  const openEdit = (cat: CategoryRecord) => {
    setEditorMode('edit');
    setEditingId(cat.id);
    setNameInput(cat.name);
    setSelectedColor(cat.color ?? 'chart.azure');
    setSelectedIcon(cat.icon ?? 'circle');
    setFormError(null);
  };

  const handleSave = () => {
    setFormError(null);
    const trimmed = nameInput.trim();
    if (trimmed.length === 0) {
      setFormError('Enter a category name.');
      return;
    }

    try {
      if (editorMode === 'edit' && editingId) {
        updateCategory(editingId, {
          name: trimmed,
          color: selectedColor,
          icon: selectedIcon,
        });
      } else {
        createCategory({
          name: trimmed,
          kind: kindTab,
          color: selectedColor,
          icon: selectedIcon,
        });
      }
      setEditorMode(null);
      setEditingId(null);
      setNameInput('');
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Could not save category.');
    }
  };

  return (
    <SafeAreaView style={styles.screen} edges={['top']}>
      {/* Header */}
      <View style={styles.topBar}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Back"
          onPress={() => router.back()}
          style={({ pressed }) => [styles.iconBtn, pressed ? styles.iconBtnPressed : undefined]}
        >
          <ChevronLeft color={colors.text.primary} size={22} strokeWidth={2} />
        </Pressable>
        <Text variant="sectionTitle" style={styles.headerTitle}>
          Categories
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Add custom category"
          onPress={openCreate}
          style={({ pressed }) => [
            styles.addIconBtn,
            pressed ? styles.addIconBtnPressed : undefined,
          ]}
        >
          <Plus color={colors.text.onAccent} size={20} strokeWidth={2.25} />
        </Pressable>
      </View>

      {/* Kind Switcher */}
      <View style={styles.segmentContainer}>
        <View style={styles.segmentTrack}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ selected: kindTab === 'expense' }}
            onPress={() => {
              setKindTab('expense');
              setEditorMode(null);
            }}
            style={[styles.segmentTab, kindTab === 'expense' ? styles.segmentTabActive : undefined]}
          >
            <Text variant="bodyMedium" tone={kindTab === 'expense' ? 'accent' : 'secondary'}>
              Expense
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ selected: kindTab === 'income' }}
            onPress={() => {
              setKindTab('income');
              setEditorMode(null);
            }}
            style={[styles.segmentTab, kindTab === 'income' ? styles.segmentTabActive : undefined]}
          >
            <Text variant="bodyMedium" tone={kindTab === 'income' ? 'accent' : 'secondary'}>
              Income
            </Text>
          </Pressable>
        </View>
      </View>

      <KeyboardAwareScrollView
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
      >
        {editorMode ? (
          <Surface level="surface2" radius="md" padding={5} style={styles.editorCard}>
            <Text variant="sectionTitle">
              {editorMode === 'edit'
                ? 'Edit category'
                : `New ${kindTab === 'expense' ? 'expense' : 'income'} category`}
            </Text>

            <TextInput
              value={nameInput}
              onChangeText={setNameInput}
              maxLength={40}
              placeholder="e.g. Subscriptions, Family gifts"
              placeholderTextColor={colors.text.tertiary}
              selectionColor={colors.accent.primary}
              accessibilityLabel="Category name"
              style={styles.input}
            />

            <View style={styles.pickerGroup}>
              <Text variant="caption" tone="secondary">
                Accent color
              </Text>
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={styles.chipRow}
              >
                {COLOR_OPTIONS.map((c) => {
                  const selected = selectedColor === c.token;
                  const hex = resolveChartColor(c.token);
                  return (
                    <Pressable
                      key={c.token}
                      accessibilityRole="button"
                      onPress={() => setSelectedColor(c.token)}
                      style={[
                        styles.chip,
                        selected ? { borderColor: hex, backgroundColor: colors.bg.surface3 } : null,
                      ]}
                    >
                      <View style={[styles.colorDot, { backgroundColor: hex }]} />
                      <Text variant="caption" tone={selected ? 'primary' : 'secondary'}>
                        {c.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </ScrollView>
            </View>

            <View style={styles.pickerGroup}>
              <Text variant="caption" tone="secondary">
                Icon
              </Text>
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={styles.chipRow}
              >
                {ICON_OPTIONS.map((ic) => {
                  const selected = selectedIcon === ic.key;
                  const tint = selected ? resolveChartColor(selectedColor) : colors.text.secondary;
                  return (
                    <Pressable
                      key={ic.key}
                      accessibilityRole="button"
                      onPress={() => setSelectedIcon(ic.key)}
                      style={[styles.chip, selected ? styles.chipActive : undefined]}
                    >
                      <CategoryGlyph iconKey={ic.key} color={tint} />
                      <Text variant="caption" tone={selected ? 'accent' : 'secondary'}>
                        {ic.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </ScrollView>
            </View>

            {formError ? (
              <Text variant="caption" tone="danger">
                {formError}
              </Text>
            ) : null}

            <View style={styles.editorActions}>
              <Button label="Save category" variant="primary" onPress={handleSave} />
              <Button
                label="Cancel"
                variant="secondary"
                onPress={() => {
                  setEditorMode(null);
                  setEditingId(null);
                }}
              />
            </View>
          </Surface>
        ) : null}

        <Surface level="surface1" radius="md" padding={5} style={styles.listCard}>
          {visibleCategories.map((cat, idx) => {
            const catColor = resolveChartColor(cat.color);
            return (
              <React.Fragment key={cat.id}>
                {idx > 0 ? <Divider /> : null}
                <View style={styles.catRow}>
                  <View style={styles.catLeft}>
                    <View style={styles.catIconBox}>
                      <CategoryGlyph iconKey={cat.icon} color={catColor} />
                    </View>
                    <View style={styles.catCopy}>
                      <Text variant="bodyMedium" numberOfLines={1}>
                        {cat.name}
                      </Text>
                      <Text variant="caption" tone="tertiary">
                        {cat.isSystem ? 'Default category' : 'Custom category'}
                      </Text>
                    </View>
                  </View>

                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Edit ${cat.name}`}
                    onPress={() => openEdit(cat)}
                    style={styles.editBtn}
                  >
                    <Pencil color={colors.text.secondary} size={14} strokeWidth={2} />
                    <Text variant="caption" tone="secondary">
                      Edit
                    </Text>
                  </Pressable>
                </View>
              </React.Fragment>
            );
          })}
        </Surface>

        <Text variant="caption" tone="tertiary" style={styles.footnote}>
          Editing a category updates its display name and color across your ledger while keeping all
          existing transaction links intact.
        </Text>
      </KeyboardAwareScrollView>
    </SafeAreaView>
  );
}

function createStyles(isDark: boolean) {
  void isDark;
  return StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: colors.bg.canvas,
  },
  centerState: {
    flex: 1,
    backgroundColor: colors.bg.canvas,
    alignItems: 'center',
    justifyContent: 'center',
    padding: spacing[6],
    gap: spacing[3],
  },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: layout.screenGutter,
    paddingTop: spacing[2],
    paddingBottom: spacing[3],
  },
  headerTitle: {
    flex: 1,
    textAlign: 'center',
  },
  iconBtn: {
    width: layout.minTouchTarget,
    height: layout.minTouchTarget,
    borderRadius: radii.pill,
    backgroundColor: colors.bg.surface1,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border.hairline,
    alignItems: 'center',
    justifyContent: 'center',
  },
  iconBtnPressed: {
    backgroundColor: colors.bg.surface2,
  },
  addIconBtn: {
    width: layout.minTouchTarget,
    height: layout.minTouchTarget,
    borderRadius: radii.pill,
    backgroundColor: colors.accent.action,
    alignItems: 'center',
    justifyContent: 'center',
  },
  addIconBtnPressed: {
    backgroundColor: colors.accent.actionPressed,
  },
  segmentContainer: {
    paddingHorizontal: layout.screenGutter,
    paddingBottom: spacing[3],
  },
  segmentTrack: {
    flexDirection: 'row',
    backgroundColor: colors.bg.surface1,
    borderRadius: radii.pill,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border.hairline,
    padding: 4,
    gap: 4,
  },
  segmentTab: {
    flex: 1,
    height: 40,
    borderRadius: radii.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  segmentTabActive: {
    backgroundColor: colors.accent.subtle,
  },
  scrollContent: {
    paddingHorizontal: layout.screenGutter,
    paddingBottom: spacing[10],
    gap: spacing[4],
  },
  editorCard: {
    gap: spacing[3] + 2,
  },
  input: {
    ...typography.body,
    color: colors.text.primary,
    backgroundColor: colors.bg.surface1,
    borderRadius: radii.sm,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border.hairline,
    paddingHorizontal: spacing[4],
    paddingVertical: spacing[3],
  },
  pickerGroup: {
    gap: spacing[2],
  },
  chipRow: {
    gap: spacing[2],
  },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing[1] + 2,
    paddingHorizontal: spacing[3],
    paddingVertical: spacing[2],
    borderRadius: radii.pill,
    backgroundColor: colors.bg.surface1,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border.hairline,
  },
  chipActive: {
    backgroundColor: colors.accent.subtle,
    borderColor: colors.accent.primary,
  },
  colorDot: {
    width: 10,
    height: 10,
    borderRadius: radii.pill,
  },
  editorActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing[2],
  },
  listCard: {
    gap: spacing[1],
  },
  catRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: spacing[2] + 2,
    gap: spacing[3],
  },
  catLeft: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing[3],
    minWidth: 0,
  },
  catIconBox: {
    width: 38,
    height: 38,
    borderRadius: radii.sm,
    backgroundColor: colors.bg.surface2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  catCopy: {
    flex: 1,
    gap: 2,
    minWidth: 0,
  },
  editBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing[1],
    paddingHorizontal: spacing[3],
    paddingVertical: spacing[1] + 2,
    borderRadius: radii.pill,
    backgroundColor: colors.bg.surface2,
  },
  footnote: {
    paddingHorizontal: spacing[1],
  },
  });
}
