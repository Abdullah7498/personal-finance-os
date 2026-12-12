import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Dimensions,
  Keyboard,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  StyleSheet,
  TextInput,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ScrollViewProps,
} from 'react-native';

export interface KeyboardAwareScrollViewProps extends ScrollViewProps {
  /** Extra clearance in dp kept between the focused input and the top of the keyboard. */
  readonly extraScrollSpace?: number;
  readonly children: React.ReactNode;
}

/**
 * ScrollView that keeps focused TextInputs visible above the soft keyboard on both
 * Android (including modal/edge-to-edge sheets) and iOS without paid dependencies.
 */
export function KeyboardAwareScrollView({
  extraScrollSpace = 28,
  contentContainerStyle,
  keyboardShouldPersistTaps = 'handled',
  keyboardDismissMode = 'on-drag',
  onScroll,
  scrollEventThrottle = 16,
  children,
  ...rest
}: KeyboardAwareScrollViewProps) {
  const scrollRef = useRef<React.ComponentRef<typeof ScrollView> | null>(null);
  const scrollYRef = useRef(0);
  const [keyboardHeight, setKeyboardHeight] = useState(0);

  const scrollFocusedInputIntoView = useCallback(
    (kbHeight: number) => {
      if (kbHeight <= 0) {
        return;
      }
      const focused = TextInput.State?.currentlyFocusedInput?.() as
        | {
            measureInWindow?: (
              cb: (x: number, y: number, width: number, height: number) => void,
            ) => void;
          }
        | null
        | undefined;
      if (!focused || typeof focused.measureInWindow !== 'function') {
        return;
      }
      focused.measureInWindow((_x, y, _width, height) => {
        if (!Number.isFinite(y) || !Number.isFinite(height)) {
          return;
        }
        const windowHeight = Dimensions.get('window').height;
        const visibleBottom = windowHeight - kbHeight - extraScrollSpace;
        const inputBottom = y + height;
        if (inputBottom > visibleBottom) {
          const delta = inputBottom - visibleBottom;
          const nextY = Math.max(0, scrollYRef.current + delta);
          scrollRef.current?.scrollTo({ y: nextY, animated: true });
        }
      });
    },
    [extraScrollSpace],
  );

  useEffect(() => {
    if (typeof Keyboard?.addListener !== 'function') {
      return;
    }
    const showEvent = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvent = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';

    const showSub = Keyboard.addListener(showEvent, (event) => {
      const nextHeight = event?.endCoordinates?.height ?? 0;
      setKeyboardHeight(nextHeight);
      setTimeout(() => scrollFocusedInputIntoView(nextHeight), 60);
    });
    const hideSub = Keyboard.addListener(hideEvent, () => {
      setKeyboardHeight(0);
    });

    return () => {
      showSub.remove();
      hideSub.remove();
    };
  }, [scrollFocusedInputIntoView]);

  const handleScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      scrollYRef.current = event.nativeEvent.contentOffset.y;
      onScroll?.(event);
    },
    [onScroll],
  );

  const mergedContentStyle = useMemo(() => {
    const flat = StyleSheet.flatten(contentContainerStyle) ?? {};
    const basePaddingBottom = typeof flat.paddingBottom === 'number' ? flat.paddingBottom : 0;
    const androidKeyboardPad =
      Platform.OS === 'android' && keyboardHeight > 0 ? keyboardHeight + extraScrollSpace : 0;
    return [
      contentContainerStyle,
      androidKeyboardPad > 0
        ? { paddingBottom: basePaddingBottom + androidKeyboardPad }
        : undefined,
    ];
  }, [contentContainerStyle, extraScrollSpace, keyboardHeight]);

  const scrollView = (
    <ScrollView
      ref={scrollRef}
      keyboardShouldPersistTaps={keyboardShouldPersistTaps}
      keyboardDismissMode={keyboardDismissMode}
      contentContainerStyle={mergedContentStyle}
      onScroll={handleScroll}
      scrollEventThrottle={scrollEventThrottle}
      {...rest}
    >
      {children}
    </ScrollView>
  );

  if (Platform.OS === 'ios') {
    return (
      <KeyboardAvoidingView style={styles.iosFlex} behavior="padding">
        {scrollView}
      </KeyboardAvoidingView>
    );
  }

  return scrollView;
}

const styles = StyleSheet.create({
  iosFlex: {
    flex: 1,
  },
});
