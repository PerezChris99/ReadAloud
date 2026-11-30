import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { assistPassage, assistPassageKey, expressiveRate, requestReadingAssist, type AssistMode, type AssistProvider, type AssistResult, type BookRecord } from "@readaloud/reader-core";

type Settings = { baseUrl: string; token: string };
type Scope = { key: string; mode: AssistMode; provider: AssistProvider; settings: Settings; automatic: boolean };
type Cached = { scope: Scope; value: AssistResult };

export function useReadingAssist(book: BookRecord | null, index: number, playing: boolean, settings: Settings, mode: AssistMode, provider: AssistProvider, automatic: boolean) {
  const passage = useMemo(() => book && mode !== "off" ? assistPassage(book, index) : null, [book, index, mode]);
  const key = passage?.key ?? "";
  const text = passage?.text ?? "";
  const scope = useMemo(() => ({ key, mode, provider, settings, automatic }), [key, mode, provider, settings, automatic]);
  const active = useRef(scope);
  active.current = scope;
  const [result, setResult] = useState<Cached | null>(null);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);
  const lastAuto = useRef(0);
  const autoCount = useRef(0);
  const attempted = useRef<Scope | null>(null);
  const latest = useRef<Cached | null>(null);

  useEffect(() => {
    request.current?.abort();
    request.current = null;
    latest.current = null;
    attempted.current = null;
    setResult(null);
    setBusy(false);
    setStatus("");
    return () => { request.current?.abort(); };
  }, [scope]);

  const run = useCallback(async () => {
    if (mode === "off" || !key || !text.trim() || request.current || latest.current?.scope === scope || active.current !== scope) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setStatus("");
    const timer = setTimeout(() => controller.abort(), 21_000);
    try {
      const value = await requestReadingAssist(settings, text, mode, provider, controller.signal);
      if (!controller.signal.aborted && request.current === controller && active.current === scope) {
        const item = {scope, value};
        latest.current = item;
        setResult(item);
        setStatus(mode === "natural" ? "Delivery guidance applied to this passage." : value.explanation ? "" : "No extra explanation needed for this passage.");
      }
    } catch {
      if (request.current === controller && active.current === scope) setStatus("AI unavailable. Original reading continues.");
    } finally {
      clearTimeout(timer);
      if (request.current === controller) {
        request.current = null;
        setBusy(false);
      }
    }
  }, [scope, key, text, mode, provider, settings]);

  useEffect(() => {
    if (!playing || !automatic || mode === "off" || !key || !settings.baseUrl || attempted.current === scope ||
        latest.current?.scope === scope || request.current || autoCount.current >= 12 || Date.now() - lastAuto.current < 30_000) return;
    attempted.current = scope;
    autoCount.current += 1;
    lastAuto.current = Date.now();
    void run();
  }, [playing, automatic, mode, key, settings.baseUrl, scope, run]);

  const getRate = useCallback((currentBook: BookRecord, sentenceIndex: number, baseRate: number) => {
    if (active.current.mode === "off") return baseRate;
    const cached = latest.current;
    const current = active.current;
    const pace = cached && cached.scope === current && cached.scope.key === assistPassageKey(currentBook, sentenceIndex) ? cached.value.pace : undefined;
    return expressiveRate(currentBook.sentences[sentenceIndex] ?? "", baseRate, pace);
  }, []);

  return {result: result?.scope === scope && mode !== "off" ? result.value : null, busy, status, run, getRate};
}
