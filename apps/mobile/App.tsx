import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator, Alert, FlatList, KeyboardAvoidingView, Platform, Pressable, SafeAreaView,
  ScrollView, StatusBar, StyleSheet, Switch, Text, TextInput, View,
} from "react-native";
import * as DocumentPicker from "expo-document-picker";
import * as Speech from "expo-speech";
import * as Haptics from "expo-haptics";
import { createAudioPlayer, setAudioModeAsync, type AudioPlayer } from "expo-audio";
import { File, Paths } from "expo-file-system";
import * as SecureStore from "expo-secure-store";
import {
  DEFAULT_PREFERENCES, sentenceToPageIndex, type BookRecord, type BookSummary, type ReadingPreferences,
} from "@readaloud/reader-core";
import { indexMobileDocument, requestNeuralSpeech } from "./src/documents";
import type { DocumentApiSettings } from "./src/documents";
import { listBooks, getBook, saveBook, deleteBook, updateReadingPosition } from "./src/storage";
import { colors } from "./src/theme";
import { LEGAL_COPY } from "./src/legal";
import { ASSIST_MODES, ASSIST_PROVIDERS, type AssistMode, type AssistProvider } from "@readaloud/reader-core";
import { useReadingAssist } from "./src/useReadingAssist";
import { useServiceCheck } from "./src/useServiceCheck";

type Screen = "home" | "library" | "reader" | "settings" | "about" | "privacy" | "terms" | "license";
type Voice = { identifier: string; name: string; language: string; quality?: string; gender?: string };

function buildChimeWav(): Uint8Array {
  const sampleRate = 22_050;
  const sampleCount = Math.floor(sampleRate * 0.18);
  const dataBytes = sampleCount * 2;
  const bytes = new Uint8Array(44 + dataBytes);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 0x46464952, true); // RIFF
  view.setUint32(4, 36 + dataBytes, true);
  view.setUint32(8, 0x45564157, true); // WAVE
  view.setUint32(12, 0x20746d66, true); // fmt
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  view.setUint32(36, 0x61746164, true); // data
  view.setUint32(40, dataBytes, true);

  for (let i = 0; i < sampleCount; i += 1) {
    const position = i / sampleRate;
    const frequency = position < 0.085 ? 660 : 880;
    const localPosition = position < 0.085 ? position : position - 0.085;
    const envelope = Math.min(1, localPosition / 0.012) * Math.max(0, 1 - position / 0.18);
    const sample = Math.round(Math.sin(2 * Math.PI * frequency * position) * 1600 * envelope);
    view.setInt16(44 + i * 2, sample, true);
  }
  return bytes;
}

let chimeFile: File | null = null;

function feedback(enabled: boolean): void {
  if (!enabled) return;
  void Haptics.selectionAsync().catch(() => undefined);
  try {
    if (!chimeFile) chimeFile = new File(Paths.cache, "readaloud-ui-chime.wav");
    if (!chimeFile.exists) {
      chimeFile.create({ overwrite: true });
      chimeFile.write(buildChimeWav());
    }
    const player = createAudioPlayer(chimeFile.uri);
    player.volume = 0.12;
    const subscription = player.addListener("playbackStatusUpdate", (status) => {
      if (!status.didJustFinish) return;
      subscription.remove();
      try { player.remove(); } catch { /* a UI sound must never block reading */ }
    });
    player.play();
  } catch {
    // UI audio is best-effort; haptics and reading controls remain usable.
  }
}
function displayFormat(book: BookRecord): string {
  return book.format.toUpperCase() === "IMAGE" ? "OCR scan" : book.format.toUpperCase();
}

export default function App() {
  const [screen, setScreen] = useState<Screen>("home");
  const [books, setBooks] = useState<BookSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedBook, setSelectedBook] = useState<BookRecord | null>(null);
  const [busy, setBusy] = useState(false);
  const [indexProgress, setIndexProgress] = useState(0);
  const [indexLabel, setIndexLabel] = useState("");
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [currentSentence, setCurrentSentence] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [paused, setPaused] = useState(false);
  const [provider, setProvider] = useState<ReadingPreferences["provider"]>(DEFAULT_PREFERENCES.provider);
  const [voice, setVoice] = useState("");
  const [voices, setVoices] = useState<Voice[]>([]);
  const [rate, setRate] = useState(1);
  const [volume, setVolume] = useState(0.8);
  const [soundEffects, setSoundEffects] = useState(true);
  const [captionsEnabled, setCaptionsEnabled] = useState(true);
  const [fontScale, setFontScale] = useState(1);
  const [apiBaseUrl, setApiBaseUrl] = useState("");
  const [apiToken, setApiToken] = useState("");
  const [assistMode, setAssistMode] = useState<AssistMode>("off");
  const [assistProvider, setAssistProvider] = useState<AssistProvider>("auto");
  const [assistAutomatic, setAssistAutomatic] = useState(false);
  const runId = useRef(0);
  const localFallbackRun = useRef<number | null>(null);
  const importInProgress = useRef(false);
  const bookSelectionRun = useRef(0);
  const shouldContinue = useRef(false);
  const playerRef = useRef<AudioPlayer | null>(null);
  const playerSubscriptionRef = useRef<{ remove: () => void } | null>(null);
  const activeNeuralSegmentRef = useRef<{ book: BookRecord; index: number; token: number } | null>(null);
  const cachedAudioRef = useRef<File | null>(null);
  const neuralPrefetchRef = useRef<{ token: number; index: number; promise: Promise<Uint8Array> } | null>(null);
  const selected = selectedBook;
  const activeSentence = selected?.sentences[currentSentence] ?? "";
  const pageIndex = selected ? sentenceToPageIndex(selected.sentences, selected.pagePreviews, currentSentence) : 0;
  const pagePreview = selected?.pagePreviews[pageIndex] ?? "";
  const api: DocumentApiSettings = useMemo(() => ({ baseUrl: apiBaseUrl.trim(), token: apiToken }), [apiBaseUrl, apiToken]);
  const assistance = useReadingAssist(selected, currentSentence, playing && screen !== "settings", api, assistMode, assistProvider, assistAutomatic);
  const assistRate = assistance.getRate;
  const serviceCheck = useServiceCheck(api);

  useEffect(() => {
    void setAudioModeAsync({
      playsInSilentMode: true,
      shouldPlayInBackground: true,
      interruptionMode: "doNotMix",
    }).catch(() => {
      // If the platform rejects the audio session, foreground playback remains available.
    });
    let cancelled = false;
    (async () => {
      try {
        const [items, url, token, savedVoice, savedProvider, savedRate, savedVolume, savedEffects, savedCaptions, savedScale, savedAssistMode, savedAssistProvider, savedAssistAuto] = await Promise.all([
          listBooks(),
          SecureStore.getItemAsync("readaloud.api.url"),
          SecureStore.getItemAsync("readaloud.api.token"),
          SecureStore.getItemAsync("readaloud.voice"),
          SecureStore.getItemAsync("readaloud.provider"),
          SecureStore.getItemAsync("readaloud.rate"),
          SecureStore.getItemAsync("readaloud.volume"),
          SecureStore.getItemAsync("readaloud.soundEffects"),
          SecureStore.getItemAsync("readaloud.captionsEnabled"),
          SecureStore.getItemAsync("readaloud.fontScale"),
          SecureStore.getItemAsync("readaloud.assistMode"),
          SecureStore.getItemAsync("readaloud.assistProvider"),
          SecureStore.getItemAsync("readaloud.assistAutomatic"),
        ]);
        if (cancelled) return;
        // Keep launch lightweight: summaries are enough for Home/Library. Load the
        // potentially large sentence index only after the user opens a book.
        setBooks(items);
        setSelectedId(items[0]?.id ?? null);
        setSelectedBook(null);
        setCurrentSentence(0);
        setApiBaseUrl(url ?? "");
        setApiToken(token ?? "");
        setVoice(savedVoice ?? "");
        setProvider(savedProvider === "neural" ? "neural" : "system");
        const restoredRate = Number(savedRate ?? "1");
        const restoredVolume = Number(savedVolume ?? "0.8");
        const restoredScale = Number(savedScale ?? "1");
        setRate(Number.isFinite(restoredRate) ? Math.max(0.7, Math.min(1.35, restoredRate)) : 1);
        setVolume(Number.isFinite(restoredVolume) ? Math.max(0, Math.min(1, restoredVolume)) : 0.8);
        setSoundEffects(savedEffects !== "false");
        setCaptionsEnabled(savedCaptions !== "false");
        setAssistMode(ASSIST_MODES.includes(savedAssistMode as AssistMode) ? savedAssistMode as AssistMode : "off");
        setAssistProvider(ASSIST_PROVIDERS.includes(savedAssistProvider as AssistProvider) ? savedAssistProvider as AssistProvider : "auto");
        setAssistAutomatic(savedAssistAuto === "true");
        setFontScale(Number.isFinite(restoredScale) ? Math.max(0.9, Math.min(1.3, restoredScale)) : 1);
        const available = await Speech.getAvailableVoicesAsync();
        if (!cancelled) setVoices(available as Voice[]);
      } catch {
        if (!cancelled) setError("The local library could not be opened. Restart the app and try again.");
      }
    })();
    return () => {
      cancelled = true;
      runId.current += 1;
      shouldContinue.current = false;
      activeNeuralSegmentRef.current = null;
      neuralPrefetchRef.current = null;
      void Speech.stop();
      try {
        playerRef.current?.setActiveForLockScreen(false);
        playerSubscriptionRef.current?.remove();
        playerSubscriptionRef.current = null;
        playerRef.current?.pause();
        playerRef.current?.remove();
      } catch { /* native player may already be released */ }
      playerRef.current = null;
      const cached = cachedAudioRef.current;
      cachedAudioRef.current = null;
      if (cached) { try { cached.delete(); } catch { /* cleanup only */ } }
    };
  }, []);

  const stop = useCallback(async (reset = false) => {
    const stoppedRun = ++runId.current;
    shouldContinue.current = false;
    activeNeuralSegmentRef.current = null;
    neuralPrefetchRef.current = null;
    try {
      playerRef.current?.setActiveForLockScreen(false);
      playerSubscriptionRef.current?.remove();
      playerSubscriptionRef.current = null;
      playerRef.current?.pause();
      playerRef.current?.remove();
    } catch { /* ignore already released player */ }
    playerRef.current = null;
    const oldFile = cachedAudioRef.current;
    cachedAudioRef.current = null;
    if (oldFile) { try { oldFile.delete(); } catch { /* cache cleanup must not block controls */ } }
    await Speech.stop().catch(() => undefined);
    if (stoppedRun !== runId.current) return;
    setPlaying(false);
    setPaused(false);
    if (reset) setCurrentSentence(0);
    feedback(soundEffects);
  }, [soundEffects]);

  const playSentence = useCallback(async (book: BookRecord, index: number, token: number): Promise<void> => {
    if (token !== runId.current || !shouldContinue.current) return;
    if (index < 0 || index >= book.sentences.length) {
      setPlaying(false); setPaused(false); shouldContinue.current = false;
      activeNeuralSegmentRef.current = null;
      try {
        playerRef.current?.setActiveForLockScreen(false);
        playerSubscriptionRef.current?.remove();
        playerSubscriptionRef.current = null;
        playerRef.current?.pause();
        playerRef.current?.remove();
      } catch { /* already released */ }
      playerRef.current = null;
      const finishedFile = cachedAudioRef.current;
      cachedAudioRef.current = null;
      if (finishedFile) { try { finishedFile.delete(); } catch { /* cleanup only */ } }
      return;
    }
    const sentence = book.sentences[index] ?? "";
    setCurrentSentence(index);
    setBooks((current) => current.map((item) => item.id === book.id ? { ...item, lastSentenceIndex: index } : item));
    void updateReadingPosition(book.id, index).catch(() => undefined);
    if (token !== runId.current || !shouldContinue.current) return;

    if (provider === "neural" && localFallbackRun.current !== token) {
      try {
      const prefetched = neuralPrefetchRef.current;
      neuralPrefetchRef.current = null;
      const audioBytes = prefetched && prefetched.token === token && prefetched.index === index
        ? await prefetched.promise
        : await requestNeuralSpeech(sentence, voice || "en-US-JennyNeural", assistRate(book, index, rate), volume, api);
      if (token !== runId.current || !shouldContinue.current) return;
      const file = new File(Paths.cache, "readaloud-" + token + "-" + index + ".mp3");
      file.create({ overwrite: true });
      file.write(audioBytes);

      const previousFile = cachedAudioRef.current;
      if (previousFile) { try { previousFile.delete(); } catch { /* replace old chunk when possible */ } }
      cachedAudioRef.current = file;
      activeNeuralSegmentRef.current = { book, index, token };

      let audioPlayer = playerRef.current;
      if (!audioPlayer) {
        audioPlayer = createAudioPlayer(file.uri);
        playerRef.current = audioPlayer;
        audioPlayer.setActiveForLockScreen(true, {
          title: book.title,
          artist: "ReadAloud",
          albumTitle: "Your listening library",
        });
        playerSubscriptionRef.current = audioPlayer.addListener("playbackStatusUpdate", (status) => {
          const segment = activeNeuralSegmentRef.current;
          if (!segment) return;
          const playbackError = "error" in status && typeof status.error === "string" ? status.error : "";
          if (playbackError) {
            activeNeuralSegmentRef.current = null;
            const cached = cachedAudioRef.current;
            cachedAudioRef.current = null;
            if (cached) { try { cached.delete(); } catch { /* cleanup only */ } }
            try {
              playerSubscriptionRef.current?.remove();
              playerRef.current?.setActiveForLockScreen(false);
              playerRef.current?.pause();
              playerRef.current?.remove();
            } catch { /* release best-effort */ }
            playerSubscriptionRef.current = null;
            playerRef.current = null;
            if (shouldContinue.current && segment.token === runId.current) {
              localFallbackRun.current = segment.token;
              setError("Neural audio playback failed. Continuing with the installed device voice.");
              void playSentence(segment.book, segment.index, segment.token).catch(reason => {
                if (segment.token === runId.current) handlePlaybackError(reason);
              });
            } else {
              setPlaying(false);
              setPaused(false);
            }
            return;
          }
          if (!status.didJustFinish) return;
          activeNeuralSegmentRef.current = null;
          const cached = cachedAudioRef.current;
          cachedAudioRef.current = null;
          if (cached) { try { cached.delete(); } catch { /* cleanup only */ } }
          if (shouldContinue.current && segment.token === runId.current) {
            void playSentence(segment.book, segment.index + 1, segment.token).catch(reason => { if (segment.token === runId.current) handlePlaybackError(reason); });
          } else {
            setPlaying(false);
            setPaused(false);
          }
        });
      } else {
        // Reuse the same native player so lock-screen/background playback survives sentence boundaries.
        audioPlayer.updateLockScreenMetadata({
          title: book.title,
          artist: "ReadAloud",
          albumTitle: "Your listening library",
        });
        audioPlayer.replace(file.uri);
      }
      audioPlayer.volume = volume;
      audioPlayer.play();

      // Fetch the next sentence while this segment is audible to reduce network gaps.
      // Playback still validates the run token before consuming prefetched bytes.
      const nextIndex = index + 1;
      if (nextIndex < book.sentences.length && token === runId.current && shouldContinue.current) {
        const promise = requestNeuralSpeech(book.sentences[nextIndex] ?? "", voice || "en-US-JennyNeural", assistRate(book, nextIndex, rate), volume, api);
        neuralPrefetchRef.current = { token, index: nextIndex, promise };
        void promise.catch(() => undefined);
      }
      return;
      } catch {
        if (token !== runId.current || !shouldContinue.current) return;
        localFallbackRun.current = token;
        neuralPrefetchRef.current = null;
        activeNeuralSegmentRef.current = null;
        try { playerSubscriptionRef.current?.remove(); playerRef.current?.setActiveForLockScreen(false); playerRef.current?.pause(); playerRef.current?.remove(); } catch { /* released */ }
        playerSubscriptionRef.current = null;
        playerRef.current = null;
        const staleFile = cachedAudioRef.current;
        cachedAudioRef.current = null;
        if (staleFile) { try { staleFile.delete(); } catch { /* cleanup */ } }
        setError("Neural voice unavailable. Continuing with the installed device voice.");
      }
    }

    await new Promise<void>((resolve, reject) => {
      Speech.speak(sentence, {
        ...(provider === "system" && voice ? { voice } : {}),
        rate: assistRate(book, index, rate),
        volume,
        onDone: () => {
          // Do not chain one unresolved promise per sentence for the lifetime of a long book.
          // Schedule the next utterance and release this sentence's promise immediately.
          if (token === runId.current && shouldContinue.current) {
            void playSentence(book, index + 1, token).catch(reason => { if (token === runId.current) handlePlaybackError(reason); });
          }
          resolve();
        },
        onStopped: resolve,
        onError: (reason) => reject(new Error(typeof reason === "string" ? reason : "System speech failed.")),
      });
    });
  }, [provider, api, voice, rate, volume, assistRate]);

  const handlePlaybackError = (reason: unknown) => {
    shouldContinue.current = false;
    setPlaying(false);
    setPaused(false);
    setError(reason instanceof Error ? reason.message : "Speech playback stopped unexpectedly.");
  };

  const start = useCallback(async (fromIndex?: number) => {
    if (!selected || !selected.sentences.length) return;
    const stopping = stop();
    const token = runId.current;
    await stopping;
    if (token !== runId.current) return;
    localFallbackRun.current = null;
    shouldContinue.current = true;
    setPlaying(true);
    setPaused(false);
    setError("");
    feedback(soundEffects);
    const startAt = fromIndex ?? currentSentence;
    try {
      await playSentence(selected, startAt >= selected.sentences.length ? 0 : startAt, token);
    } catch (reason) {
      if (token === runId.current) handlePlaybackError(reason);
    }
  }, [selected, currentSentence, playSentence, soundEffects, stop]);

  const togglePlay = useCallback(async () => {
    if (!selected) return;
    if (playing && !paused) {
      const stopping = stop();
      const token = runId.current;
      await stopping;
      if (token === runId.current) setPaused(true);
      return;
    }
    await start(currentSentence);
  }, [selected, playing, paused, start, currentSentence, stop]);

  const move = useCallback(async (delta: number) => {
    if (!selected) return;
    const selection = bookSelectionRun.current;
    const stopping = stop();
    const token = runId.current;
    await stopping;
    if (selection !== bookSelectionRun.current || token !== runId.current) return;
    const target = Math.max(0, Math.min(selected.sentences.length - 1, currentSentence + delta));
    setCurrentSentence(target);
    setBooks((current) => current.map((item) => item.id === selected.id ? { ...item, lastSentenceIndex: target } : item));
    await updateReadingPosition(selected.id, target).catch(() => setError("Could not save reading position. Check available storage."));
  }, [selected, currentSentence, stop]);

  async function importDocument(): Promise<void> {
    if (importInProgress.current) return;
    importInProgress.current = true;
    setError("");
    setSuccess("");
    try {
      const result = await DocumentPicker.getDocumentAsync({
        type: "*/*", multiple: false, copyToCacheDirectory: true,
      });
      if (result.canceled) return;
      const asset = result.assets[0];
      if (!asset) return;
      const selection = ++bookSelectionRun.current;
      await stop();
      setBusy(true); setIndexProgress(1); setIndexLabel("Preparing import");
      const book = await indexMobileDocument(asset.uri, asset.name, asset.size ?? 0, api, (progress, label) => {
        setIndexProgress(progress); setIndexLabel(label);
      });
      await saveBook(book);
      const latest = await listBooks();
      setBooks(latest);
      if (selection !== bookSelectionRun.current) return;
      setSelectedId(book.id); setSelectedBook(book); setCurrentSentence(0); setScreen("reader");
      setIndexProgress(100); setIndexLabel("Book ready to read");
      setSuccess("“" + book.title + "” is indexed and ready to read.");
      feedback(soundEffects);
    } catch (reason) {
      setSuccess("");
      setError(reason instanceof Error ? reason.message : "The selected document could not be imported.");
    } finally {
      importInProgress.current = false;
      setBusy(false);
    }
  }

  async function selectBook(book: BookSummary): Promise<void> {
    const selectionRun = ++bookSelectionRun.current;
    await stop();
    if (selectionRun !== bookSelectionRun.current) return;
    setSelectedId(book.id);
    setSelectedBook(null);
    setScreen("reader");
    try {
      const fullBook = await getBook(book.id);
      if (selectionRun !== bookSelectionRun.current) return;
      if (!fullBook) throw new Error("This book is no longer in the local library.");
      setSelectedBook(fullBook);
      setCurrentSentence(fullBook.lastSentenceIndex);
      feedback(soundEffects);
    } catch (reason) {
      if (selectionRun === bookSelectionRun.current) {
        setError(reason instanceof Error ? reason.message : "The selected book could not be opened.");
      }
    }
  }

  async function removeSelected(): Promise<void> {
    if (!selected) return;
    Alert.alert("Remove this book?", "This removes its local reading index, not the original file.", [
      { text: "Cancel", style: "cancel" },
      { text: "Remove", style: "destructive", onPress: () => {
        void (async () => {
          const selection = ++bookSelectionRun.current;
          await stop();
          await deleteBook(selected.id);
          const remaining = await listBooks();
          const firstBook = remaining[0] ? await getBook(remaining[0].id) : null;
          setBooks(remaining);
          if (selection !== bookSelectionRun.current) return;
          setSelectedId(remaining[0]?.id ?? null); setSelectedBook(firstBook);
          setCurrentSentence(firstBook?.lastSentenceIndex ?? 0);
          setScreen("library");
        })().catch(() => setError("Could not remove the book. Try again."));
      } },
    ]);
  }

  async function saveSettings(): Promise<void> {
    try {
      if (apiBaseUrl.trim()) {
        const parsed = new URL(apiBaseUrl.trim());
        if (parsed.username || parsed.password || parsed.search || parsed.hash) throw new Error("Service URL cannot contain credentials, a query or fragment.");
        if (!["http:", "https:"].includes(parsed.protocol)) throw new Error("The service URL must use HTTP or HTTPS.");
        if (parsed.protocol !== "https:" && !["localhost", "127.0.0.1", "10.0.2.2"].includes(parsed.hostname)) {
          throw new Error("Use HTTPS for non-local services.");
        }
      }
      await Promise.all([
        SecureStore.setItemAsync("readaloud.api.url", apiBaseUrl.trim().replace(/\/+$/, "")),
        SecureStore.setItemAsync("readaloud.api.token", apiToken),
        SecureStore.setItemAsync("readaloud.voice", voice),
        SecureStore.setItemAsync("readaloud.provider", provider),
        SecureStore.setItemAsync("readaloud.rate", String(rate)),
        SecureStore.setItemAsync("readaloud.volume", String(volume)),
        SecureStore.setItemAsync("readaloud.soundEffects", String(soundEffects)),
        SecureStore.setItemAsync("readaloud.captionsEnabled", String(captionsEnabled)),
        SecureStore.setItemAsync("readaloud.fontScale", String(fontScale)),
        SecureStore.setItemAsync("readaloud.assistMode", assistMode),
        SecureStore.setItemAsync("readaloud.assistProvider", assistProvider),
        SecureStore.setItemAsync("readaloud.assistAutomatic", String(assistAutomatic)),
      ]);
      await stop();
      setError("");
      setScreen("settings");
      Alert.alert("Settings saved", "Service credentials are stored in the platform secure store.");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Settings could not be saved.");
    }
  }

  const pageText = useMemo(() => pagePreview, [pagePreview]);
  const voiceList = voices.filter((item) => item.language.toLowerCase().startsWith("en")).slice(0, 12);

  const renderHeader = () => (
    <View style={styles.header}>
      <Pressable style={styles.brand} onPress={() => { setScreen("home"); feedback(soundEffects); }}>
        <View style={styles.brandMark}><Text style={styles.brandMarkText}>ra</Text></View>
        <View><Text style={styles.brandName}>readaloud</Text><Text style={styles.brandTag}>LISTEN DEEPLY</Text></View>
      </Pressable>
      <Pressable style={styles.avatarButton} onPress={() => setScreen("settings")}><Text style={styles.avatarText}>☼</Text></Pressable>
    </View>
  );

  const renderTabBar = () => (
    <View style={styles.tabBar}>
      {([{ id: "home", label: "Home", glyph: "⌂" }, { id: "library", label: "Library", glyph: "▤" }, { id: "reader", label: "Player", glyph: "♫" }, { id: "settings", label: "Settings", glyph: "⚙" }] as const).map((tab) => (
        <Pressable key={tab.id} accessibilityRole="tab" accessibilityState={{ selected: screen === tab.id }} style={[styles.tab, screen === tab.id && styles.tabActive]} onPress={() => { if (tab.id === "reader" && !selected) { setScreen("library"); return; } setScreen(tab.id); feedback(soundEffects); }}>
          <Text style={[styles.tabGlyph, screen === tab.id && styles.tabGlyphActive]}>{tab.glyph}</Text><Text style={[styles.tabLabel, screen === tab.id && styles.tabLabelActive]}>{tab.label}</Text>
        </Pressable>
      ))}
    </View>
  );

  const renderBookCard = (book: BookSummary) => (
    <Pressable key={book.id} style={styles.bookCard} onPress={() => void selectBook(book)}>
      <View style={[styles.bookCover, book.format === "epub" ? styles.coverYellow : book.format === "pdf" ? styles.coverBlue : styles.coverSmoke]}>
        <Text style={styles.bookCoverText}>{book.format.toUpperCase().slice(0, 3)}</Text>
      </View>
      <View style={styles.bookInfo}><Text numberOfLines={2} style={styles.bookTitle}>{book.title}</Text><Text style={styles.bookMeta}>{displayFormat(book)} · {book.sentenceCount.toLocaleString()} sentences</Text><View style={styles.smallProgress}><View style={[styles.smallProgressFill, { width: Math.round(((book.lastSentenceIndex + 1) / Math.max(1, book.sentenceCount)) * 100) + "%" }]} /></View><Text style={styles.bookMeta}>{Math.round(((book.lastSentenceIndex + 1) / Math.max(1, book.sentenceCount)) * 100)}% listened</Text></View>
      <Text style={styles.cardArrow}>›</Text>
    </Pressable>
  );

  const renderHome = () => (
    <ScrollView contentContainerStyle={styles.screenContent} showsVerticalScrollIndicator={false}>
      <View style={styles.hero}>
        <View style={styles.heroOrbOne}/><View style={styles.heroOrbTwo}/>
        <Text style={styles.eyebrow}>A LITTLE MORE STORY IN YOUR DAY</Text>
        <Text style={styles.heroTitle}>Turn reading time{"\n"}into listening time.</Text>
        <Text style={styles.heroCopy}>Your books. Your pace. A calmer way to get lost in the words.</Text>
        <Pressable style={styles.primaryButton} onPress={() => void importDocument()} disabled={busy}>
          {busy ? <ActivityIndicator color={colors.ink}/> : <Text style={styles.primaryButtonText}>＋  Import a book</Text>}
        </Pressable>
        <Text style={styles.supported}>PDF · EPUB · Word · Text · HTML · Markdown · Images/OCR</Text>
      </View>
      {busy && <View style={styles.indexCard}><View style={styles.indexRow}><ActivityIndicator color={colors.skyDeep}/><View style={styles.indexCopy}><Text style={styles.indexTitle}>Getting your book ready</Text><Text style={styles.indexSub}>{indexLabel}</Text></View><Text style={styles.indexPercent}>{indexProgress}%</Text></View><View style={styles.progressTrack}><View style={[styles.progressFill, { width: indexProgress + "%" }]}/></View></View>}
      {success ? <Pressable style={styles.successBox} onPress={() => setSuccess("")}><Text style={styles.successText}>{success}  ×</Text></Pressable> : null}
      {error ? <Pressable style={styles.errorBox} onPress={() => setError("")}><Text style={styles.errorText}>{error}  ×</Text></Pressable> : null}
      <View style={styles.sectionHeading}><View><Text style={styles.sectionTitle}>Pick up where you left off</Text><Text style={styles.sectionSub}>Your library stays on this device.</Text></View><Pressable onPress={() => setScreen("library")}><Text style={styles.link}>View library →</Text></Pressable></View>
      {books.slice(0, 2).map(renderBookCard)}
      {books.length === 0 && <View style={styles.emptyCard}><Text style={styles.emptyIcon}>✧</Text><Text style={styles.emptyTitle}>A story is waiting for you.</Text><Text style={styles.emptyCopy}>Import a book to build your private listening library.</Text></View>}
      <View style={styles.featureStrip}><View style={styles.featureIcon}><Text>♫</Text></View><View style={styles.featureText}><Text style={styles.featureTitle}>Made for long-form listening</Text><Text style={styles.featureCopy}>Page previews and captions follow the sentence being read. Choose a system voice or connect an optional neural voice service.</Text></View></View>
      <View style={styles.linksRow}><Pressable onPress={() => setScreen("about")}><Text style={styles.link}>About ReadAloud</Text></Pressable><Pressable onPress={() => setScreen("privacy")}><Text style={styles.link}>Privacy</Text></Pressable><Pressable onPress={() => setScreen("terms")}><Text style={styles.link}>Terms</Text></Pressable><Pressable onPress={() => setScreen("license")}><Text style={styles.link}>License</Text></Pressable></View>
    </ScrollView>
  );

  const renderLibrary = () => (
    <ScrollView contentContainerStyle={styles.screenContent}>
      <View style={styles.pageHeading}><Text style={styles.eyebrow}>YOUR READING SHELF</Text><Text style={styles.screenTitle}>Your library</Text><Text style={styles.pageDescription}>Your indexed books are ready to listen to, even after you leave this screen.</Text></View>
      <Pressable style={styles.importOutline} onPress={() => void importDocument()}><Text style={styles.importOutlineText}>＋  Import document or book</Text></Pressable>
      {busy && <View style={styles.indexCard}><View style={styles.indexRow}><ActivityIndicator color={colors.skyDeep}/><View style={styles.indexCopy}><Text style={styles.indexTitle}>Indexing your document</Text><Text style={styles.indexSub}>{indexLabel}</Text></View><Text style={styles.indexPercent}>{indexProgress}%</Text></View><View style={styles.progressTrack}><View style={[styles.progressFill, { width: indexProgress + "%" }]}/></View></View>}
      {success ? <Pressable style={styles.successBox} onPress={() => setSuccess("")}><Text style={styles.successText}>{success}  ×</Text></Pressable> : null}
      {error ? <Pressable style={styles.errorBox} onPress={() => setError("")}><Text style={styles.errorText}>{error}  ×</Text></Pressable> : null}
      {books.map(renderBookCard)}
      {books.length === 0 && <View style={styles.emptyCard}><Text style={styles.emptyTitle}>Your shelf is still quiet.</Text><Text style={styles.emptyCopy}>Import PDF, EPUB, DOCX, text, HTML, Markdown, RTF or a scanned image.</Text></View>}
    </ScrollView>
  );

  const renderReader = () => !selected ? (
    <View style={styles.screenContent}><Text style={styles.screenTitle}>No book selected</Text><Pressable style={styles.primaryButton} onPress={() => void importDocument()}><Text style={styles.primaryButtonText}>Import a book</Text></Pressable></View>
  ) : (
    <ScrollView contentContainerStyle={styles.screenContent}>
      <View style={styles.readerHeader}><View style={styles.readerTitleArea}><Text style={styles.eyebrow}>NOW READING</Text><Text style={styles.screenTitle}>{selected.title}</Text><Text style={styles.pageDescription}>{displayFormat(selected)} · {selected.totalCharacters.toLocaleString()} characters</Text></View><Pressable onPress={() => void removeSelected()}><Text style={styles.deleteText}>Remove</Text></Pressable></View>
      <View style={styles.paperCard}>
        <View style={styles.paperTopline}><Text style={styles.paperLabel}>PAGE PREVIEW</Text><Text style={styles.paperPage}>PAGE {pageIndex + 1} / {Math.max(1, selected.pagePreviews.length)}</Text></View>
        <View style={styles.paperInner}><Text style={styles.paperBookTitle}>{selected.title}</Text><Text style={[styles.paperText, { fontSize: 14 * fontScale }]} numberOfLines={18}>{pageText}</Text><Text style={styles.paperNumber}>{String(pageIndex + 1).padStart(2, "0")}</Text></View>
      </View>
      <View style={styles.captionCard} accessibilityLiveRegion="polite">
        <Text style={styles.captionLabel}>{captionsEnabled ? "FOLLOW ALONG" : "CAPTIONS OFF"}</Text>
        {captionsEnabled ? <Text style={styles.captionText}>{activeSentence || "Press play to begin listening."}</Text> : <Text style={styles.captionOff}>Enable captions in Settings to follow each sentence.</Text>}
        <View style={styles.captionFooter}><View style={[styles.statusDot, playing && styles.statusDotActive]}/><Text style={styles.captionStatus}>{playing ? "Reading aloud" : paused ? "Paused" : "Ready when you are"}</Text><Text style={styles.captionCount}>{Math.min(currentSentence + 1, selected.sentences.length)} / {selected.sentences.length}</Text></View>
      </View>
      {assistMode !== "off" && <View style={styles.settingsCard}>
         <Text style={styles.formLabel}>READING INTELLIGENCE · {assistMode.toUpperCase()}</Text>
         <Text style={styles.formHint}>Original text is preserved. AI notes are separate and may be inaccurate.</Text>
         <Pressable style={styles.importOutline} disabled={assistance.busy || Boolean(assistance.result)} onPress={() => void assistance.run()}><Text style={styles.importOutlineText}>{assistance.busy ? "Analysing passage…" : assistance.result ? "Passage analysed" : assistMode === "natural" ? "Analyse delivery" : "Explain this passage"}</Text></Pressable>
         {assistance.result?.explanation ? <><Text style={styles.paperText}>{assistance.result.explanation}</Text><Text style={styles.formHint}>AI · {assistance.result.provider}</Text>
         <Pressable style={styles.importOutline} onPress={() => { const note = assistance.result?.explanation; if (note) { void (async () => { const expected = runId.current + 1; await stop(); if (runId.current === expected) Speech.speak(note, { rate, volume }); })(); } }}><Text style={styles.importOutlineText}>Listen to explanation (device voice)</Text></Pressable></> : null}
         {assistance.status ? <Text style={styles.formHint}>{assistance.status}</Text> : null}
       </View>}
      <View style={styles.progressTrack}><View style={[styles.progressFill, { width: (Math.round(((currentSentence + 1) / Math.max(1, selected.sentences.length)) * 100)) + "%" }]}/></View>
      <View style={styles.progressTextRow}><Text style={styles.bookMeta}>{Math.round(((currentSentence + 1) / Math.max(1, selected.sentences.length)) * 100)}% through the book</Text><Text style={styles.bookMeta}>{Math.max(0, selected.sentences.length - currentSentence - 1)} sentences left</Text></View>
      <View style={styles.transport}>
        <Pressable accessibilityLabel="Previous sentence" style={styles.skipButton} onPress={() => void move(-1)} disabled={currentSentence <= 0}><Text style={styles.skipGlyph}>⏮</Text><Text style={styles.skipLabel}>BACK</Text></Pressable>
        <Pressable accessibilityRole="button" accessibilityLabel={playing ? "Pause" : "Play"} style={styles.playButton} onPress={() => void togglePlay()}><Text style={styles.playGlyph}>{playing ? "Ⅱ" : "▶"}</Text></Pressable>
        <Pressable accessibilityLabel="Next sentence" style={styles.skipButton} onPress={() => void move(1)} disabled={currentSentence >= selected.sentences.length - 1}><Text style={styles.skipGlyph}>⏭</Text><Text style={styles.skipLabel}>NEXT</Text></Pressable>
      </View>
      <View style={styles.readerSettingsRow}><Text style={styles.bookMeta}>Voice: {provider === "neural" ? (voice || "Jenny Neural") : (voices.find((item) => item.identifier === voice)?.name || "System voice")}</Text><Pressable onPress={() => setScreen("settings")}><Text style={styles.link}>Adjust settings →</Text></Pressable></View>
      {success ? <Pressable style={styles.successBox} onPress={() => setSuccess("")}><Text style={styles.successText}>{success}  ×</Text></Pressable> : null}
      {error ? <Pressable style={styles.errorBox} onPress={() => setError("")}><Text style={styles.errorText}>{error}  ×</Text></Pressable> : null}
    </ScrollView>
  );

  const renderSettings = () => (
    <ScrollView contentContainerStyle={styles.screenContent} keyboardShouldPersistTaps="handled">
      <View style={styles.pageHeading}><Text style={styles.eyebrow}>MAKE IT YOURS</Text><Text style={styles.screenTitle}>Reader settings</Text><Text style={styles.pageDescription}>Choose the voice, reading pace and interaction style that feels right.</Text></View>
      <View style={styles.settingsCard}>
        <Text style={styles.formLabel}>VOICE SOURCE</Text>
        <View style={styles.segmentRow}><Pressable style={[styles.segment, provider === "system" && styles.segmentActive]} onPress={() => { void stop(); setProvider("system"); setVoice(""); }}><Text style={[styles.segmentText, provider === "system" && styles.segmentTextActive]}>Device voice</Text></Pressable><Pressable style={[styles.segment, provider === "neural" && styles.segmentActive]} onPress={() => { void stop(); setProvider("neural"); setVoice("en-US-JennyNeural"); }}><Text style={[styles.segmentText, provider === "neural" && styles.segmentTextActive]}>Neural voice</Text></Pressable></View>
        {provider === "system" ? <>
          <Text style={styles.formLabel}>INSTALLED ENGLISH VOICES</Text>
          {voiceList.length === 0 ? <Text style={styles.formHint}>Voice availability depends on Android/iOS and installed language packs. The system default remains available.</Text> : voiceList.map((item) => <Pressable key={item.identifier} style={[styles.voiceOption, voice === item.identifier && styles.voiceOptionSelected]} onPress={() => { void stop(); setVoice(item.identifier); }}><View style={styles.voiceAvatar}><Text>{(item.gender || "").toLowerCase().includes("female") ? "♀" : (item.gender || "").toLowerCase().includes("male") ? "♂" : "♫"}</Text></View><View style={styles.voiceInfo}><Text style={styles.voiceName}>{item.name}</Text><Text style={styles.formHint}>{item.language} · {item.quality || "System voice"}</Text></View><Text style={styles.voiceRadio}>{voice === item.identifier ? "●" : "○"}</Text></Pressable>)}
          <Text style={styles.formHint}>Installed system voices vary in naturalness. Neural voices sound more expressive but require your configured service and an internet connection.</Text>
        </> : <>
          <Text style={styles.formLabel}>NEURAL VOICE</Text>
          {([{id:"en-US-JennyNeural",name:"Jenny",detail:"US English · Female"},{id:"en-US-GuyNeural",name:"Guy",detail:"US English · Male"},{id:"en-GB-SoniaNeural",name:"Sonia",detail:"UK English · Female"},{id:"en-GB-RyanNeural",name:"Ryan",detail:"UK English · Male"},{id:"en-IN-NeerjaNeural",name:"Neerja",detail:"Indian English · Female"},{id:"en-IN-PrabhatNeural",name:"Prabhat",detail:"Indian English · Male"}]).map((option) => <Pressable key={option.id} style={[styles.voiceOption, voice === option.id && styles.voiceOptionSelected]} onPress={() => { void stop(); setVoice(option.id); }}><View style={styles.voiceAvatar}><Text>{option.detail.includes("Female") ? "♀" : "♂"}</Text></View><View style={styles.voiceInfo}><Text style={styles.voiceName}>{option.name}</Text><Text style={styles.formHint}>{option.detail}</Text></View><Text style={styles.voiceRadio}>{voice === option.id ? "●" : "○"}</Text></Pressable>)}
          <Text style={styles.formLabel}>READALOUD SERVICE URL</Text><TextInput autoCapitalize="none" autoCorrect={false} keyboardType="url" style={styles.field} value={apiBaseUrl} onChangeText={setApiBaseUrl} placeholder="https://your-service.example"/>
          <Text style={styles.formLabel}>SERVICE ACCESS TOKEN</Text><TextInput autoCapitalize="none" autoCorrect={false} secureTextEntry style={styles.field} value={apiToken} onChangeText={setApiToken} placeholder="Provided by your service administrator"/>
          <Text style={styles.formHint}>Do not enter credentials for a service you do not trust. Sentence text is sent to this server and then to its configured voice provider.</Text>
        </>}
        {provider === "system" && <>
          <Text style={styles.formLabel}>OPTIONAL READALOUD SERVICE URL</Text><TextInput autoCapitalize="none" autoCorrect={false} keyboardType="url" style={styles.field} value={apiBaseUrl} onChangeText={setApiBaseUrl} placeholder="https://your-service.example"/>
          <Text style={styles.formLabel}>SERVICE ACCESS TOKEN</Text><TextInput autoCapitalize="none" autoCorrect={false} secureTextEntry style={styles.field} value={apiToken} onChangeText={setApiToken} placeholder="Provided by your service administrator"/>
        </>}
        <Pressable style={styles.importOutline} disabled={serviceCheck.busy} onPress={() => void serviceCheck.check()}><Text style={styles.importOutlineText}>{serviceCheck.busy ? "Checking service…" : "Check service connection"}</Text></Pressable>
        {serviceCheck.status ? <Text accessibilityLiveRegion="polite" style={styles.formHint}>{serviceCheck.status}</Text> : null}
        <Text style={styles.formLabel}>READING INTELLIGENCE</Text>
        <View style={styles.segmentRow}>{ASSIST_MODES.map(value => <Pressable key={value} accessibilityRole="button" accessibilityState={{selected: assistMode === value}} style={[styles.segment, assistMode === value && styles.segmentActive]} onPress={() => setAssistMode(value)}><Text style={[styles.segmentText, assistMode === value && styles.segmentTextActive]}>{value === "off" ? "Off" : value === "natural" ? "Natural" : value === "simple" ? "Simple" : "Detailed"}</Text></Pressable>)}</View>
        {assistMode !== "off" && <>
          <Text style={styles.formHint}>Natural adjusts pace; Simple explains difficult ideas; Detailed adds context. Requests send only a short passage to the configured service and Gemini or Groq. Free-tier data may be used to improve provider products. Do not enable for confidential books.</Text>
          <View style={styles.segmentRow}>{ASSIST_PROVIDERS.map(value => <Pressable key={value} accessibilityRole="button" accessibilityState={{selected: assistProvider === value}} style={[styles.segment, assistProvider === value && styles.segmentActive]} onPress={() => setAssistProvider(value)}><Text style={[styles.segmentText, assistProvider === value && styles.segmentTextActive]}>{value}</Text></Pressable>)}</View>
          <View style={styles.preferenceToggle}><View style={styles.preferenceCopy}><Text style={styles.preferenceTitle}>Automatic passage assistance</Text><Text style={styles.formHint}>Limited background requests during playback; otherwise tap Explain or Analyse.</Text></View><Switch value={assistAutomatic} onValueChange={setAssistAutomatic} trackColor={{false: colors.line, true: colors.sky}} thumbColor={colors.surface}/></View>
        </>}
        <Text style={styles.formLabel}>READING SPEED · {rate.toFixed(1)}×</Text>
        <View style={styles.segmentRow}>{[0.8,1,1.15,1.3].map((value) => <Pressable key={value} style={[styles.rateOption, rate === value && styles.segmentActive]} onPress={() => setRate(value)}><Text style={[styles.segmentText, rate === value && styles.segmentTextActive]}>{value.toFixed(1)}×</Text></Pressable>)}</View>
        <Text style={styles.formLabel}>VOLUME · {Math.round(volume * 100)}%</Text><View style={styles.segmentRow}>{[0.3,0.55,0.8,1].map((value) => <Pressable key={value} style={[styles.rateOption, volume === value && styles.segmentActive]} onPress={() => setVolume(value)}><Text style={[styles.segmentText, volume === value && styles.segmentTextActive]}>{Math.round(value * 100)}%</Text></Pressable>)}</View>
        <Text style={styles.formLabel}>TEXT SIZE</Text><View style={styles.segmentRow}>{[0.9,1,1.15,1.3].map((value) => <Pressable key={value} style={[styles.rateOption, fontScale === value && styles.segmentActive]} onPress={() => setFontScale(value)}><Text style={[styles.segmentText, fontScale === value && styles.segmentTextActive]}>{value === 0.9 ? "Small" : value === 1 ? "Normal" : value === 1.15 ? "Large" : "XL"}</Text></Pressable>)}</View>
        <View style={styles.preferenceToggle}><View style={styles.preferenceCopy}><Text style={styles.preferenceTitle}>Sentence captions</Text><Text style={styles.formHint}>Show the sentence currently being read.</Text></View><Switch value={captionsEnabled} onValueChange={setCaptionsEnabled} trackColor={{ false: colors.line, true: colors.sky }} thumbColor={colors.surface}/></View>
        <View style={styles.preferenceToggle}><View style={styles.preferenceCopy}><Text style={styles.preferenceTitle}>Sound and haptic feedback</Text><Text style={styles.formHint}>Gentle feedback for player actions.</Text></View><Switch value={soundEffects} onValueChange={setSoundEffects} trackColor={{ false: colors.line, true: colors.sky }} thumbColor={colors.surface}/></View>
        {error ? <Text accessibilityLiveRegion="polite" style={styles.errorText}>{error}</Text> : null}
        <Pressable style={styles.primaryButton} onPress={() => void saveSettings()}><Text style={styles.primaryButtonText}>Save settings securely</Text></Pressable>
      </View>
    </ScrollView>
  );

  const renderStaticPage = (title: string, eyebrow: string, paragraphs: string[]) => (
    <ScrollView contentContainerStyle={styles.screenContent}><View style={styles.pageHeading}><Text style={styles.eyebrow}>{eyebrow}</Text><Text style={styles.screenTitle}>{title}</Text></View><View style={styles.legalCard}>{paragraphs.map((paragraph, index) => <Text key={index} style={styles.legalParagraph}>{paragraph}</Text>)}<Pressable style={styles.importOutline} onPress={() => setScreen("home")}><Text style={styles.importOutlineText}>Back to home</Text></Pressable></View></ScrollView>
  );

  return (
    <SafeAreaView style={styles.safeArea}>
      <StatusBar barStyle="dark-content" backgroundColor={colors.background}/>
      {renderHeader()}
      <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === "ios" ? "padding" : undefined}>
        {screen === "home" && renderHome()}
        {screen === "library" && renderLibrary()}
        {screen === "reader" && renderReader()}
        {screen === "settings" && renderSettings()}
        {screen === "about" && renderStaticPage("About ReadAloud", "THE PROJECT", [...LEGAL_COPY.about.paragraphs])}
        {screen === "privacy" && renderStaticPage("Privacy Notice", "LEGAL · PRIVACY", [...LEGAL_COPY.privacy.paragraphs])}
        {screen === "terms" && renderStaticPage("Terms of Use", "LEGAL · TERMS", [...LEGAL_COPY.terms.paragraphs])}
        {screen === "license" && renderStaticPage("Proprietary License", "LEGAL · ALL RIGHTS RESERVED", [...LEGAL_COPY.license.paragraphs])}
      </KeyboardAvoidingView>
      {renderTabBar()}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: { flex: 1, backgroundColor: colors.background },
  flex: { flex: 1 },
  header: { paddingHorizontal: 20, paddingVertical: 13, flexDirection: "row", alignItems: "center", justifyContent: "space-between", backgroundColor: colors.background },
  brand: { flexDirection: "row", alignItems: "center", gap: 11 },
  brandMark: { width: 42, height: 42, borderRadius: 15, backgroundColor: colors.yellow, alignItems: "center", justifyContent: "center" },
  brandMarkText: { color: colors.ink, fontSize: 21, fontWeight: "500", letterSpacing: -3, marginRight: 3 },
  brandName: { color: colors.ink, fontSize: 19, fontWeight: "500", letterSpacing: -0.7 },
  brandTag: { color: colors.muted, fontSize: 9, fontWeight: "500", letterSpacing: 1.5, marginTop: 1 },
  avatarButton: { width: 37, height: 37, borderRadius: 13, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.line, alignItems: "center", justifyContent: "center" },
  avatarText: { fontSize: 20, color: "#0B1B3D" },
  screenContent: { paddingHorizontal: 18, paddingBottom: 26, gap: 14 },
  hero: { position: "relative", overflow: "hidden", backgroundColor: "#FFFFFF", borderColor: "#E5E7EB", borderWidth: 1, borderRadius: 24, paddingHorizontal: 23, paddingVertical: 26, gap: 13 },
  heroOrbOne: { position: "absolute", width: 190, height: 190, borderRadius: 100, right: -75, top: -83, backgroundColor: "#38BDF855" },
  heroOrbTwo: { position: "absolute", width: 145, height: 145, borderRadius: 80, right: 30, bottom: -105, backgroundColor: "#38BDF855" },
  eyebrow: { color: "#64748B", fontSize: 9, fontWeight: "500", letterSpacing: 1.5 },
  heroTitle: { color: colors.ink, fontSize: 31, lineHeight: 37, fontWeight: "500", letterSpacing: -1.1 },
  heroCopy: { color: colors.secondary, fontSize: 13, lineHeight: 20, maxWidth: 310 },
  primaryButton: { backgroundColor: colors.yellow, paddingHorizontal: 17, paddingVertical: 14, borderRadius: 12, alignItems: "center", justifyContent: "center", alignSelf: "flex-start", minWidth: 165, marginTop: 2 },
  primaryButtonText: { color: colors.ink, fontWeight: "500", fontSize: 12 },
  supported: { fontSize: 9, lineHeight: 15, color: "#64748B" },
  sectionHeading: { flexDirection: "row", alignItems: "flex-end", justifyContent: "space-between", gap: 10, marginTop: 10, marginBottom: 1 },
  sectionTitle: { color: colors.ink, fontSize: 16, fontWeight: "500" },
  sectionSub: { color: colors.muted, fontSize: 10, marginTop: 4 },
  link: { color: colors.skyDeep, fontSize: 11, fontWeight: "500" },
  bookCard: { flexDirection: "row", alignItems: "center", gap: 12, padding: 12, borderRadius: 16, borderWidth: 1, borderColor: colors.line, backgroundColor: colors.surface },
  bookCover: { width: 47, height: 63, borderRadius: 8, alignItems: "center", justifyContent: "center" },
  coverYellow: { backgroundColor: colors.yellowSoft }, coverBlue: { backgroundColor: "#F0F9FF" }, coverSmoke: { backgroundColor: "#E5E7EB" },
  bookCoverText: { fontSize: 11, fontWeight: "500", color: colors.secondary },
  bookInfo: { flex: 1, gap: 4 },
  bookTitle: { color: colors.ink, fontWeight: "500", fontSize: 12, lineHeight: 17 },
  bookMeta: { color: colors.muted, fontSize: 9 },
  smallProgress: { height: 3, backgroundColor: "#E5E7EB", borderRadius: 3, overflow: "hidden", marginTop: 2 },
  smallProgressFill: { height: 3, backgroundColor: colors.skyDeep },
  cardArrow: { color: "#A6B0BA", fontSize: 24, paddingHorizontal: 3 },
  emptyCard: { backgroundColor: colors.surface, borderColor: colors.line, borderWidth: 1, borderRadius: 18, padding: 24, alignItems: "center", gap: 9 },
  emptyIcon: { fontSize: 28, color: "#0B1B3D" }, emptyTitle: { fontWeight: "500", color: colors.ink, fontSize: 14 }, emptyCopy: { fontSize: 11, lineHeight: 17, textAlign: "center", color: colors.secondary },
  featureStrip: { padding: 16, borderRadius: 16, borderWidth: 1, borderColor: "#F0F9FF", backgroundColor: "#F0F9FF", flexDirection: "row", gap: 12, alignItems: "flex-start", marginTop: 4 },
  featureIcon: { width: 37, height: 37, borderRadius: 12, backgroundColor: "#F0F9FF", alignItems: "center", justifyContent: "center" }, featureText: { flex: 1, gap: 5 }, featureTitle: { fontWeight: "500", color: colors.ink, fontSize: 12 }, featureCopy: { fontSize: 10, lineHeight: 16, color: colors.secondary },
  linksRow: { flexDirection: "row", justifyContent: "center", gap: 22, paddingVertical: 10 },
  tabBar: { flexDirection: "row", gap: 4, backgroundColor: colors.surface, borderTopWidth: 1, borderTopColor: colors.line, paddingTop: 7, paddingBottom: Platform.OS === "ios" ? 5 : 8, paddingHorizontal: 10 },
  tab: { flex: 1, alignItems: "center", gap: 2, borderRadius: 12, paddingVertical: 6 }, tabActive: { backgroundColor: colors.yellowSoft }, tabGlyph: { fontSize: 18, color: "#8290A1" }, tabGlyphActive: { color: "#0B1B3D" }, tabLabel: { fontSize: 9, color: colors.muted, fontWeight: "500" }, tabLabelActive: { color: "#0B1B3D", fontWeight: "500" },
  indexCard: { padding: 13, borderRadius: 14, borderWidth: 1, borderColor: "#E5E7EB", backgroundColor: colors.surface, gap: 11 },
  indexRow: { flexDirection: "row", alignItems: "center", gap: 10 }, indexCopy: { flex: 1, gap: 3 }, indexTitle: { color: colors.ink, fontWeight: "500", fontSize: 11 }, indexSub: { color: colors.muted, fontSize: 9 }, indexPercent: { color: "#0B1B3D", fontWeight: "500", fontSize: 11 },
  progressTrack: { height: 5, borderRadius: 5, overflow: "hidden", backgroundColor: "#E5E7EB" }, progressFill: { height: 5, backgroundColor: colors.skyDeep },
  errorBox: { backgroundColor: "#FFF2F2", borderColor: "#EFCFCF", borderWidth: 1, borderRadius: 12, padding: 12 }, errorText: { color: colors.red, fontSize: 11, lineHeight: 17 },
  successBox: { backgroundColor: "#EAF8F0", borderColor: "#C7E8D4", borderWidth: 1, borderRadius: 12, padding: 12 }, successText: { color: colors.green, fontSize: 11, lineHeight: 17 },
  pageHeading: { paddingTop: 8, gap: 8 }, screenTitle: { color: colors.ink, fontSize: 28, lineHeight: 34, letterSpacing: -0.8, fontWeight: "500" }, pageDescription: { color: colors.secondary, fontSize: 11, lineHeight: 17 },
  importOutline: { borderWidth: 1, borderColor: "#F0F9FF", backgroundColor: "#F5F5F7", borderRadius: 12, padding: 14, alignItems: "center" }, importOutlineText: { color: colors.skyDeep, fontSize: 11, fontWeight: "500" },
  readerHeader: { flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between", gap: 12 }, readerTitleArea: { flex: 1, gap: 6 }, deleteText: { color: colors.red, fontSize: 11, fontWeight: "500", paddingTop: 4 },
  paperCard: { backgroundColor: colors.surface, borderRadius: 17, padding: 13, borderWidth: 1, borderColor: colors.line, gap: 12 },
  paperTopline: { flexDirection: "row", justifyContent: "space-between", gap: 8 }, paperLabel: { color: colors.muted, fontSize: 9, fontWeight: "500", letterSpacing: 1.2 }, paperPage: { color: colors.muted, fontSize: 9, fontWeight: "500" },
  paperInner: { backgroundColor: colors.paper, borderWidth: 1, borderColor: "#F5F5F7", padding: 20, minHeight: 260, borderRadius: 8 }, paperBookTitle: { color: "#B0AA9C", fontSize: 9, fontWeight: "500", letterSpacing: 1, paddingBottom: 12, borderBottomWidth: 1, borderBottomColor: "#E5E7EB" }, paperText: { fontFamily: Platform.OS === "ios" ? "Georgia" : "serif", color: "#53524B", lineHeight: 24, marginTop: 15 }, paperNumber: { color: "#B6B0A3", fontSize: 9, textAlign: "right", marginTop: 12 },
  captionCard: { backgroundColor: colors.skySoft, borderColor: "#DCEFF8", borderWidth: 1, borderRadius: 17, padding: 18, gap: 10 }, captionLabel: { color: colors.skyDeep, fontWeight: "500", letterSpacing: 1.3, fontSize: 9 }, captionText: { fontSize: 20, fontWeight: "500", lineHeight: 29, color: "#0B1B3D" }, captionOff: { color: colors.secondary, fontSize: 11, lineHeight: 18 },
  captionFooter: { flexDirection: "row", alignItems: "center", gap: 7, borderTopWidth: 1, borderTopColor: "#D8EBF3", paddingTop: 10 }, statusDot: { width: 6, height: 6, borderRadius: 3, backgroundColor: "#A8B8C3" }, statusDotActive: { backgroundColor: colors.green }, captionStatus: { fontSize: 9, color: colors.secondary, flex: 1 }, captionCount: { color: colors.secondary, fontSize: 9, fontWeight: "500" },
  progressTextRow: { flexDirection: "row", justifyContent: "space-between", marginTop: -6 },
  transport: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 32, paddingVertical: 4 }, skipButton: { alignItems: "center", gap: 4, padding: 5 }, skipGlyph: { color: "#75879A", fontSize: 24 }, skipLabel: { color: colors.muted, fontWeight: "500", fontSize: 8, letterSpacing: 1 }, playButton: { width: 66, height: 66, borderRadius: 33, backgroundColor: colors.yellow, alignItems: "center", justifyContent: "center", shadowColor: colors.yellow, shadowOffset: { width: 0, height: 5 }, shadowOpacity: 0.28, shadowRadius: 11, elevation: 3 }, playGlyph: { fontSize: 25, color: "#0B1B3D", fontWeight: "500" },
  readerSettingsRow: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 8 },
  settingsCard: { backgroundColor: colors.surface, borderColor: colors.line, borderWidth: 1, borderRadius: 18, padding: 16, gap: 11 }, formLabel: { fontSize: 9, color: colors.muted, fontWeight: "500", letterSpacing: 1.1, marginTop: 6 }, segmentRow: { flexDirection: "row", gap: 7 }, segment: { flex: 1, borderWidth: 1, borderColor: colors.line, paddingVertical: 10, borderRadius: 10, alignItems: "center" }, segmentActive: { borderColor: "#38BDF8", backgroundColor: colors.yellowSoft }, segmentText: { color: colors.secondary, fontSize: 10, fontWeight: "500" }, segmentTextActive: { color: "#0B1B3D" }, rateOption: { flex: 1, borderWidth: 1, borderColor: colors.line, paddingVertical: 10, borderRadius: 10, alignItems: "center" },
  voiceOption: { flexDirection: "row", gap: 10, alignItems: "center", borderColor: colors.line, borderWidth: 1, borderRadius: 12, padding: 10 }, voiceOptionSelected: { borderColor: colors.sky, backgroundColor: "#F0F9FF" }, voiceAvatar: { width: 34, height: 34, borderRadius: 12, backgroundColor: colors.skySoft, alignItems: "center", justifyContent: "center" }, voiceInfo: { flex: 1, gap: 3 }, voiceName: { color: colors.ink, fontWeight: "500", fontSize: 11 }, voiceRadio: { color: colors.skyDeep, fontSize: 15 }, formHint: { fontSize: 9, lineHeight: 15, color: colors.muted }, field: { backgroundColor: "#F5F5F7", borderWidth: 1, borderColor: colors.line, borderRadius: 10, padding: 12, fontSize: 12, color: colors.ink },
  preferenceToggle: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 12, borderTopWidth: 1, borderTopColor: "#E5E7EB", paddingTop: 12, marginTop: 2 }, preferenceCopy: { flex: 1, gap: 4 }, preferenceTitle: { color: colors.ink, fontSize: 11, fontWeight: "500" },
  legalCard: { backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.line, borderRadius: 17, padding: 18, gap: 15 }, legalParagraph: { fontSize: 12, lineHeight: 21, color: colors.secondary },
});
