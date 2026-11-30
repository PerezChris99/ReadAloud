import type { BookRecord } from "./types.js";

export type AssistMode = "off" | "natural" | "simple" | "detailed";
export type AssistProvider = "auto" | "gemini" | "groq";
export type AssistPace = "gentle" | "normal" | "lively";
export interface AssistResult { pace: AssistPace; explanation: string; provider: "gemini" | "groq"; }
export const ASSIST_MODES = ["off", "natural", "simple", "detailed"] as const;
export const ASSIST_PROVIDERS = ["auto", "gemini", "groq"] as const;

const PASSAGE_LIMIT = 3200;

function passageBounds(book: BookRecord, index: number): { start: number; end: number; key: string } {
  const current = Math.max(0, Math.min(book.sentences.length - 1, Number.isFinite(index) ? Math.trunc(index) : 0));
  const start = Math.floor(current / 6) * 6;
  const end = Math.min(start + 6, book.sentences.length);
  let length = Math.max(0, end - start - 1);
  for (let i = start; i < end; i++) length += book.sentences[i]?.length ?? 0;
  // If the group exceeds the cap, focus on the actual sentence instead of
  // silently explaining an earlier sentence that was inside the truncated group.
  return length > PASSAGE_LIMIT
    ? { start: current, end: current + 1, key: book.id + ":sentence:" + current }
    : { start, end, key: book.id + ":group:" + start };
}

export function assistPassageKey(book: BookRecord, index: number): string {
  return passageBounds(book, index).key;
}

export function assistPassage(book: BookRecord, index: number): { key: string; text: string } {
  const { start, end, key } = passageBounds(book, index);
  const text = book.sentences.slice(start, end).map(s => s.slice(0, PASSAGE_LIMIT)).join(" ").slice(0, PASSAGE_LIMIT);
  // Do not split a surrogate pair at the text boundary.
  const last = text.charCodeAt(text.length - 1);
  return { key, text: last >= 0xD800 && last <= 0xDBFF ? text.slice(0, -1) : text };
}

// Always narrate the exact indexed sentence. Pacing is the only AI-controlled
// playback parameter; it remains bounded around the user's chosen speed.
export function expressiveRate(text: string, rate: number, pace?: AssistPace): number {
  const baseline = Number.isFinite(rate) ? rate : 1;
  const factor = pace === "gentle" ? 0.92 : pace === "lively" ? 1.04
    : text.length > 180 || /[;:]/.test(text) ? 0.95 : 1;
  return Math.max(0.75, Math.min(1.35, baseline * factor));
}

export function validateAssistUrl(value: string): string {
  const base = value.trim().replace(/\/+$/, "");
  let url: URL;
  try { url = new URL(base); } catch { throw new Error("Configure a trusted ReadAloud service URL in Settings."); }
  const loopback = ["localhost", "127.0.0.1", "10.0.2.2", "[::1]"].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash || (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))) {
    throw new Error("Use a trusted HTTPS service URL.");
  }
  return base;
}

/** Check configuration without transmitting any document or spending AI quota. */
export async function checkReadingService(settings: { baseUrl: string; token: string }, signal: AbortSignal): Promise<{ gemini: boolean; groq: boolean; neural: boolean }> {
  const base = validateAssistUrl(settings.baseUrl);
  const headers: Record<string, string> = settings.token ? { "X-ReadAloud-Token": settings.token } : {};
  const get = async (path: string): Promise<Record<string, unknown>> => {
    const response = await fetch(base + path, { method: "GET", headers, redirect: "error", signal });
    if (response.status === 401 || response.status === 403) throw new Error("Service access token rejected. Check your credentials.");
    if (!response.ok) throw new Error("ReadAloud service is unavailable or needs an update.");
    const raw = await response.text();
    if (raw.length > 16_384) throw new Error("Unexpected service response.");
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Unexpected service response.");
    return value as Record<string, unknown>;
  };
  const [providers, voices] = await Promise.all([get("/v1/reading/providers"), get("/v1/voices")]);
  if (typeof providers.gemini !== "boolean" || typeof providers.groq !== "boolean" || typeof voices.configured !== "boolean") {
    throw new Error("Unexpected service response. Check the service version.");
  }
  return { gemini: providers.gemini, groq: providers.groq, neural: voices.configured };
}

export async function requestReadingAssist(settings: { baseUrl: string; token: string }, passage: string, mode: Exclude<AssistMode, "off">, provider: AssistProvider, signal: AbortSignal): Promise<AssistResult> {
  const base = validateAssistUrl(settings.baseUrl);
  const response = await fetch(base + "/v1/reading/assist", {
    method: "POST", redirect: "error", signal,
    headers: { "Content-Type": "application/json", ...(settings.token ? { "X-ReadAloud-Token": settings.token } : {}) },
    body: JSON.stringify({ passage, mode, provider }),
  });
  if (!response.ok) throw new Error("AI assistance unavailable or quota reached. Original reading continues.");
  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > 65_536) throw new Error("Invalid AI response.");
  const raw = await response.text();
  if (raw.length > 16_384) throw new Error("Invalid AI response.");
  const result = JSON.parse(raw) as Partial<AssistResult> | null;
  if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error("Invalid AI response.");
  if (!["gentle", "normal", "lively"].includes(result.pace ?? "") ||
      !["gemini", "groq"].includes(result.provider ?? "") ||
      typeof result.explanation !== "string" || result.explanation.length > 1600) {
    throw new Error("Invalid AI response.");
  }
  return result as AssistResult;
}
