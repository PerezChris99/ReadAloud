import { useCallback, useEffect, useRef, useState } from "react";
import { assistPassage, expressiveRate, requestReadingAssist, type AssistMode, type AssistProvider, type AssistResult, type BookRecord } from "@readaloud/reader-core";

export function useReadingAssist(book: BookRecord | null, index: number, playing: boolean, settings: {baseUrl: string; token: string}, mode: AssistMode, provider: AssistProvider, automatic: boolean) {
  const passage = book ? assistPassage(book, index) : null;
  const key = passage?.key ?? "";
  const text = passage?.text ?? "";
  const [result, setResult] = useState<{key: string; value: AssistResult} | null>(null);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);
  const lastAuto = useRef(0);
  const autoCount = useRef(0);
  const attempted = useRef("");
  const latest = useRef<{key: string; value: AssistResult} | null>(null);
  const config = useRef({mode, provider, settings});
  config.current = {mode, provider, settings};

  useEffect(() => {
    request.current?.abort();
    request.current = null;
    latest.current = null;
    attempted.current = "";
    setResult(null);
    setBusy(false);
    setStatus("");
    return () => { request.current?.abort(); };
  }, [key, mode, provider, settings.baseUrl, settings.token]);

  const run = useCallback(async () => {
    if (mode === "off" || !key || !text.trim() || request.current || latest.current?.key === key) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setStatus("");
    const timer = setTimeout(() => controller.abort(), 21_000);
    try {
      const value = await requestReadingAssist(settings, text, mode, provider, controller.signal);
      if (!controller.signal.aborted && request.current === controller) {
        const item = {key, value};
        latest.current = item;
        setResult(item);
        setStatus(value.explanation ? "" : "No extra explanation needed for this passage.");
      }
    } catch {
      if (request.current === controller) setStatus("AI unavailable. Original reading continues.");
    } finally {
      clearTimeout(timer);
      if (request.current === controller) {
        request.current = null;
        setBusy(false);
      }
    }
  }, [key, text, mode, provider, settings]);

  useEffect(() => {
    if (!playing || !automatic || mode === "off" || !key || !settings.baseUrl || attempted.current === key ||
        autoCount.current >= 12 || Date.now() - lastAuto.current < 30_000) return;
    attempted.current = key;
    autoCount.current += 1;
    lastAuto.current = Date.now();
    void run();
  }, [playing, automatic, mode, key, settings.baseUrl, run]);

  const getRate = useCallback((currentBook: BookRecord, sentenceIndex: number, baseRate: number) => {
    if (config.current.mode === "off") return baseRate;
    const cached = latest.current;
    const pace = cached?.key === assistPassage(currentBook, sentenceIndex).key ? cached.value.pace : undefined;
    return expressiveRate(currentBook.sentences[sentenceIndex] ?? "", baseRate, pace);
  }, []);

  return {result: result?.key === key && mode !== "off" ? result.value : null, busy, status, run, getRate};
}
