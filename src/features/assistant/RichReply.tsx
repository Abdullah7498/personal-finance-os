import React from 'react';
import { Text as NativeText, View } from 'react-native';
import { Text } from '@/ui/primitives';

function inline(text: string) {
  return text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g).map((part, index) =>
    part.startsWith('**') && part.endsWith('**') ? (
      <NativeText key={index} style={{ fontWeight: '700' }}>
        {part.slice(2, -2)}
      </NativeText>
    ) : part.startsWith('`') && part.endsWith('`') ? (
      <NativeText key={index} style={{ fontWeight: '600' }}>
        {part.slice(1, -1)}
      </NativeText>
    ) : (
      part
    ),
  );
}

export function RichReply({ text }: { text: string }) {
  return (
    <View style={{ gap: 6 }}>
      {text.split('\n').map((line, index) => {
        const heading = /^#{1,6}\s+/.test(line);
        const cleaned = line.replace(/^#{1,6}\s+/, '').replace(/^\s*[-*]\s+/, '•  ');
        if (!cleaned.trim()) return null;
        return (
          <Text key={index} selectable style={heading ? { fontWeight: '700' } : undefined}>
            {inline(cleaned)}
          </Text>
        );
      })}
    </View>
  );
}
