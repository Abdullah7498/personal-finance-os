import { useThemedStyles } from '@/ui/theme';
import React, { useEffect, useState } from 'react';
import { Pressable, StyleSheet, Switch, TextInput, View } from 'react-native';
import { useRouter, type Href } from 'expo-router';
import * as Speech from 'expo-speech';
import { ExpoSpeechRecognitionModule, useSpeechRecognitionEvent } from 'expo-speech-recognition';
import { Mic, Volume2, Sparkles, ArrowUp, Square } from 'lucide-react-native';
import { RichReply } from './RichReply';
import { useFinance } from '@/features/finance/FinanceProvider';
import { Button, Surface, Text } from '@/ui/primitives';
import { FeaturePage } from '@/ui/primitives/FeaturePage';
import { colors, radii, spacing } from '@/ui/tokens';
import {
  applyAssistantAction,
  askGroq,
  loadAssistantHistory,
  saveAssistantHistory,
  clearAssistantHistory,
  hasAssistantConsent,
  saveAssistantConsent,
  type ChatMessage,
  type AssistantAction,
} from './groqAssistant';

export function AssistantScreen() {
  const { snapshot } = useFinance();
  return <AssistantForLedger key={snapshot?.ledger.id ?? 'loading'} />;
}

function AssistantForLedger() {
  const styles = useThemedStyles(createStyles);
  const finance = useFinance();
  const { snapshot } = finance;
  const ledgerId = snapshot?.ledger.id;
  const router = useRouter();
  const [loaded, setLoaded] = useState(false);
  const [consent, setConsent] = useState(false);
  const [consentSaved, setConsentSaved] = useState(false);
  const [input, setInput] = useState('');
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [action, setAction] = useState<AssistantAction | null>(null);
  const [busy, setBusy] = useState(false);
  const [streaming, setStreaming] = useState('');
  const [listening, setListening] = useState(false);
  const [urdu, setUrdu] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    if (ledgerId) {
      void Promise.all([loadAssistantHistory(ledgerId), hasAssistantConsent(ledgerId)])
        .then(([history, allowed]) => {
          if (active) {
            setMessages(history);
            setConsent(allowed);
            setConsentSaved(allowed);
            setLoaded(true);
          }
        })
        .catch(() => {
          if (active) {
            setError('Could not load assistant history.');
            setLoaded(true);
          }
        });
    }
    return () => {
      active = false;
      ExpoSpeechRecognitionModule.abort();
      Speech.stop();
    };
  }, [ledgerId]);
  function remember(next: ChatMessage[]) {
    setMessages(next.slice(-20));
    if (ledgerId)
      void saveAssistantHistory(ledgerId, next).catch(() =>
        setError('Could not save chat history on this device.'),
      );
  }
  useSpeechRecognitionEvent('start', () => setListening(true));
  useSpeechRecognitionEvent('end', () => setListening(false));
  useSpeechRecognitionEvent('result', (event) => {
    if (event.results[0]?.transcript) setInput(event.results[0].transcript);
  });
  useSpeechRecognitionEvent('error', (event) => {
    setListening(false);
    if (event.error === 'aborted') return;
    const messages: Record<string, string> = {
      'not-allowed':
        'Microphone or speech permission was denied. Check Vaultline permissions in device settings.',
      'audio-capture': 'The microphone could not be opened. Check whether another app is using it.',
      'no-speech': 'No speech was detected. Tap the microphone and try again.',
      'speech-timeout': 'No speech was detected. Tap the microphone and try again.',
      'language-not-supported': 'This language is unavailable in your device speech service.',
      network: 'The device speech service needs a network connection.',
      'service-not-allowed': 'No usable speech service is enabled on this device.',
    };
    setError(
      messages[event.error] ??
        'Speech recognition failed. Check your device speech service and try again.',
    );
  });

  async function startVoice() {
    setError('');
    if (listening) {
      ExpoSpeechRecognitionModule.stop();
      return;
    }
    try {
      if (!ExpoSpeechRecognitionModule.isRecognitionAvailable()) {
        setError('No speech recognition service is available on this device.');
        return;
      }
      const permission = await ExpoSpeechRecognitionModule.requestPermissionsAsync();
      if (!permission.granted) {
        setError('Microphone permission is required for voice input.');
        return;
      }
      ExpoSpeechRecognitionModule.start({
        lang: urdu ? 'ur-PK' : 'en-US',
        requiresOnDeviceRecognition: false,
        interimResults: true,
      });
    } catch {
      setError('Could not start offline voice input.');
    }
  }

  async function send() {
    const text = input.trim();
    if (!snapshot || !consent || !loaded || !text || busy || !finance.isAuthenticated) return;
    const next: ChatMessage[] = [...messages, { role: 'user', content: text }];
    remember(next);
    setInput('');
    setAction(null);
    setError('');
    setBusy(true);
    try {
      const result = await askGroq(snapshot, next, setStreaming);
      remember([...next, { role: 'assistant', content: result.reply }]);
      setAction(result.action);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not contact Groq.');
    } finally {
      setStreaming('');
      setBusy(false);
    }
  }

  function confirm() {
    if (!action || !snapshot) return;
    try {
      applyAssistantAction(action, snapshot, finance);
      setAction(null);
      setError('');
      remember([...messages, { role: 'assistant', content: 'Saved to your ledger.' }]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save this action.');
    }
  }

  const accountName =
    action && snapshot ? snapshot.accounts[action.account]?.account.name : undefined;
  const categoryName = action && snapshot ? snapshot.categories[action.category]?.name : undefined;

  return (
    <FeaturePage
      title="Money assistant"
      scrollToEndKey={messages}
      footer={
        finance.isAuthenticated && consentSaved ? (
          <View style={styles.composer}>
            <TextInput
              value={input}
              onChangeText={setInput}
              multiline
              maxLength={1500}
              placeholder="Ask about your money"
              placeholderTextColor={colors.text.tertiary}
              style={styles.composerInput}
              accessibilityLabel="Message"
            />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={listening ? 'Stop voice input' : 'Start voice input'}
              onPress={() => void startVoice()}
              style={styles.roundButton}
            >
              {listening ? (
                <Square size={18} color={colors.accent.primary} />
              ) : (
                <Mic size={20} color={colors.accent.primary} />
              )}
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Send message"
              accessibilityState={{ disabled: busy || !input.trim() || !snapshot }}
              disabled={busy || !input.trim() || !snapshot}
              onPress={() => void send()}
              style={[
                styles.roundButton,
                styles.sendButton,
                (!input.trim() || busy) && styles.inactive,
              ]}
            >
              <ArrowUp size={20} color={colors.text.onAccent} />
            </Pressable>
          </View>
        ) : undefined
      }
    >
      {!finance.isAuthenticated ? (
        <Surface radius="md" padding={4} style={styles.group}>
          <Text variant="sectionTitle">Sign in to use the assistant</Text>
          <Text tone="secondary">
            Use your existing Vaultline account to access the shared assistant.
          </Text>
          <Button label="Sign in" onPress={() => router.push('/auth/login' as Href)} />
        </Surface>
      ) : !consentSaved ? (
        <Surface radius="md" padding={4} style={styles.group}>
          <Text variant="sectionTitle">Enable money assistant</Text>
          <Text tone="secondary">
            Your ledger summary and recent messages are sent to Groq when you ask a question. Chat
            history is stored on this device.
          </Text>
          <View style={styles.row}>
            <Switch
              value={consent}
              onValueChange={setConsent}
              accessibilityLabel="Consent to share ledger summary with Groq"
            />
            <Text style={styles.flex} variant="subhead">
              I agree to share this information with Groq.
            </Text>
          </View>
          <Button
            label="Enable assistant"
            disabled={!consent || !loaded}
            onPress={() => {
              if (ledgerId && consent)
                void saveAssistantConsent(ledgerId)
                  .then(() => setConsentSaved(true))
                  .catch(() => setError('Could not save consent.'));
            }}
          />
        </Surface>
      ) : (
        <>
          <View style={styles.row}>
            <View style={styles.flex} />
            <Text variant="caption" tone="secondary">
              Urdu
            </Text>
            <Switch value={urdu} onValueChange={setUrdu} accessibilityLabel="Use Urdu voice" />
            <Button
              label="Clear chat"
              variant="ghost"
              onPress={() => {
                if (busy || !ledgerId) return;
                void clearAssistantHistory(ledgerId)
                  .then(() => {
                    setMessages([]);
                    setAction(null);
                  })
                  .catch(() => setError('Could not clear chat history.'));
              }}
            />
          </View>
          {messages.length === 0 && (
            <Text tone="secondary">
              Ask about your spending, plan a goal, or say “Record a 500 expense from Cash Wallet
              for groceries.”
            </Text>
          )}
          {messages.map((m, i) => (
            <View
              key={i}
              style={[
                styles.bubble,
                m.role === 'user' ? styles.userBubble : styles.assistantBubble,
              ]}
            >
              <View style={styles.row}>
                {m.role === 'assistant' && <Sparkles size={15} color={colors.accent.primary} />}
                <Text variant="caption" tone={m.role === 'user' ? 'onAccent' : 'secondary'}>
                  {m.role === 'user' ? 'You' : 'Vaultline'}
                </Text>
              </View>
              {m.role === 'assistant' ? (
                <RichReply text={m.content} />
              ) : (
                <Text tone="onAccent">{m.content}</Text>
              )}
              {m.role === 'assistant' && (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Read response aloud"
                  onPress={() => {
                    Speech.stop();
                    Speech.speak(m.content, { language: urdu ? 'ur-PK' : 'en-US' });
                  }}
                  style={styles.row}
                >
                  <Volume2 color={colors.accent.primary} size={18} />
                  <Text tone="accent" variant="subhead">
                    Read aloud
                  </Text>
                </Pressable>
              )}
            </View>
          ))}
          {busy && (
            <View style={[styles.bubble, styles.assistantBubble]}>
              <View style={styles.row}>
                <Sparkles size={15} color={colors.accent.primary} />
                <Text variant="caption" tone="secondary">
                  Vaultline
                </Text>
              </View>
              {streaming ? <RichReply text={streaming} /> : <Text tone="secondary">Thinking…</Text>}
            </View>
          )}
          {action && snapshot && (
            <Surface radius="md" padding={4} style={styles.group}>
              <Text variant="sectionTitle">Review proposed change</Text>
              <Text>
                {action.type} · {action.name} · {snapshot.ledger.reportingCurrency} {action.amount}
              </Text>
              {(action.type === 'expense' || action.type === 'reserve') && (
                <Text tone="secondary">Account: {accountName ?? 'Invalid account'}</Text>
              )}
              {action.type === 'expense' && (
                <Text tone="secondary">Category: {categoryName ?? 'Invalid category'}</Text>
              )}
              {action.type === 'budget' && (
                <Text tone="secondary">This replaces your current overall monthly budget.</Text>
              )}
              <Button label="Confirm and save" onPress={confirm} />
              <Button label="Discard" variant="ghost" onPress={() => setAction(null)} />
            </Surface>
          )}
        </>
      )}
      {!!error && <Text tone="danger">{error}</Text>}
    </FeaturePage>
  );
}

function createStyles(_isDark: boolean) {
  return StyleSheet.create({
    group: { gap: spacing[3] },
    bubble: { maxWidth: '92%', padding: spacing[3], borderRadius: radii.md, gap: spacing[2] },
    userBubble: { alignSelf: 'flex-end', backgroundColor: colors.accent.primary },
    assistantBubble: { alignSelf: 'flex-start', backgroundColor: colors.bg.surface1 },
    composer: { flexDirection: 'row', alignItems: 'flex-end', gap: spacing[2] },
    inactive: { opacity: 0.6 },
    composerInput: {
      color: colors.text.primary,
      flex: 1,
      minHeight: 48,
      maxHeight: 112,
      backgroundColor: colors.bg.surface1,
      borderColor: colors.border.hairline,
      borderWidth: 1,
      borderRadius: radii.md,
      textAlignVertical: 'center',
      paddingHorizontal: spacing[3],
      paddingVertical: spacing[2],
    },
    roundButton: {
      width: 44,
      height: 44,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: 24,
      backgroundColor: colors.bg.surface2,
    },
    sendButton: { backgroundColor: colors.accent.primary },
    row: { flexDirection: 'row', alignItems: 'center', gap: spacing[2] },
    flex: { flex: 1 },
    input: {
      minHeight: 48,
      borderWidth: 1,
      borderColor: colors.border.hairline,
      borderRadius: radii.sm,
      paddingHorizontal: spacing[3],
      color: colors.text.primary,
    },
    multiline: { minHeight: 90, paddingTop: spacing[3], textAlignVertical: 'top' },
  });
}
