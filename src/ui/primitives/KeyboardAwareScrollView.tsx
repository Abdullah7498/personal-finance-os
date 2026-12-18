import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Keyboard,
  KeyboardAvoidingView,
  Platform,
  StyleSheet,
  ScrollView,
  TextInput,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ScrollViewProps,
  type LayoutChangeEvent,
} from 'react-native';

export interface KeyboardAwareScrollViewProps extends ScrollViewProps {
  /** Extra clearance in dp kept between the focused input and the top of the keyboard. */
  readonly extraScrollSpace?: number;
  readonly children: React.ReactNode;
  /** Disable the iOS wrapper when a parent already avoids the keyboard. */
  readonly avoidKeyboard?: boolean;
}

/**
 * ScrollView that keeps focused TextInputs visible above the soft keyboard on both
 * Android (including modal/edge-to-edge sheets) and iOS without paid dependencies.
 */
export const KeyboardAwareScrollView = React.forwardRef<
  React.ComponentRef<typeof ScrollView>,
  KeyboardAwareScrollViewProps
>(function KeyboardAwareScrollView(
  {
    extraScrollSpace = 28,
    contentContainerStyle,
    keyboardShouldPersistTaps = 'handled',
    keyboardDismissMode = 'on-drag',
    avoidKeyboard = true,
    onScroll,
    onLayout,
    onTouchEnd,
    onFocusCapture,
    scrollEventThrottle = 16,
    children,
    ...rest
  },
  forwardedRef,
) {
  const scrollRef = useRef<React.ComponentRef<typeof ScrollView>>(null);
  const scrollYRef = useRef(0);
  const keyboardTop = useRef<number | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [overlap, setOverlap] = useState(0);
  React.useImperativeHandle(forwardedRef, () => scrollRef.current!);

  const revealFocus = useCallback(() => {
    if (keyboardTop.current === null) return;
    const viewport = scrollRef.current?.getNativeScrollRef();
    const focused = TextInput.State?.currentlyFocusedInput?.();
    if (!viewport?.measureInWindow) return;
    viewport.measureInWindow((_x, top, _width, height) => {
      const bottom = top + height;
      const covered = Math.max(0, bottom - (keyboardTop.current ?? bottom));
      if (Platform.OS === 'android') setOverlap(covered);
      if (!focused?.measureInWindow) return;
      focused.measureInWindow((_fx, y, _fw, h) => {
        const visibleBottom = Math.min(bottom, keyboardTop.current ?? bottom) - extraScrollSpace;
        const delta = y + h - visibleBottom;
        if (delta > 0) {
          scrollRef.current?.scrollTo({
            y: Math.max(0, scrollYRef.current + delta),
            animated: true,
          });
        }
      });
    });
  }, [extraScrollSpace]);

  const scheduleReveal = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(revealFocus, 100);
  }, [revealFocus]);

  useEffect(() => {
    const metrics = Keyboard.metrics?.();
    if (metrics) {
      keyboardTop.current = metrics.screenY;
      scheduleReveal();
    }
    const show = Keyboard.addListener(
      Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow',
      (event) => {
        keyboardTop.current = event.endCoordinates.screenY;
        scheduleReveal();
      },
    );
    const hide = Keyboard.addListener(
      Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide',
      () => {
        keyboardTop.current = null;
        setOverlap(0);
        if (timer.current) clearTimeout(timer.current);
      },
    );
    return () => {
      show.remove();
      hide.remove();
      if (timer.current) clearTimeout(timer.current);
    };
  }, [scheduleReveal]);

  const mergedContentStyle = useMemo(() => {
    const padding = StyleSheet.flatten(contentContainerStyle)?.paddingBottom;
    return [
      contentContainerStyle,
      overlap > 0
        ? {
            paddingBottom: overlap + extraScrollSpace + (typeof padding === 'number' ? padding : 0),
          }
        : undefined,
    ];
  }, [contentContainerStyle, overlap, extraScrollSpace]);

  const scrollView = (
    <ScrollView
      {...rest}
      ref={scrollRef}
      keyboardShouldPersistTaps={keyboardShouldPersistTaps}
      keyboardDismissMode={keyboardDismissMode}
      contentContainerStyle={mergedContentStyle}
      onLayout={(event: LayoutChangeEvent) => {
        onLayout?.(event);
        scheduleReveal();
      }}
      onFocusCapture={(event) => {
        onFocusCapture?.(event);
        const metrics = Keyboard.metrics?.();
        if (metrics) keyboardTop.current = metrics.screenY;
        scheduleReveal();
      }}
      onTouchEnd={(event) => {
        onTouchEnd?.(event);
        const metrics = Keyboard.metrics?.();
        if (metrics) keyboardTop.current = metrics.screenY;
        if (keyboardTop.current !== null) scheduleReveal();
      }}
      onScroll={(event: NativeSyntheticEvent<NativeScrollEvent>) => {
        scrollYRef.current = event.nativeEvent.contentOffset.y;
        onScroll?.(event);
      }}
      scrollEventThrottle={scrollEventThrottle}
    >
      {children}
    </ScrollView>
  );

  return Platform.OS === 'ios' && avoidKeyboard ? (
    <KeyboardAvoidingView style={styles.iosFlex} behavior="padding">
      {scrollView}
    </KeyboardAvoidingView>
  ) : (
    scrollView
  );
});

const styles = StyleSheet.create({
  iosFlex: {
    flex: 1,
  },
});
