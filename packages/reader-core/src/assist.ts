import type { BookRecord } from "./types.js";

export type AssistMode = "off" | "natural" | "simple" | "detailed";
export type AssistProvider = "auto" | "gemini" | "groq";
export type AssistPace = "gentle" | "normal" | "lively";
export interface AssistResult { pace: AssistPace; explanation: string; provider: "gemini" | "groq"; }
export const ASSIST_MODES = ["off", "natural", "simple", "detailed"] as const;
export const ASSIST_PROVIDERS = ["auto", "gemini", "groq"] as const;

export function assistPassage(book: BookRecord, index: number): { key: string; text: string } {
  const start = Math.floor(Math.max(0, index) / 6) * 6;
  return { key: book.id + ":" + start, text: Array.from(book.sentences.slice(start, start + 6).join(" ")).slice(0, 3200).join("") };
}

// Always narrate the exact indexed sentence. Pacing is the only AI-controlled
// playback parameter; it remains bounded around the user's chosen speed.
export function expressiveRate(text: string, rate: number, pace?: AssistPace): number {
  const factor = pace === "gentle" ? 0.92 : pace === "lively" ? 1.04
    : text.length > 180 || /[;:]/.test(text) ? 0.95 : 1;
  return Math.max(0.75, Math.min(1.35, rate * factor));
}

export async function requestReadingAssist(settings: { baseUrl: string; token: string }, passage: string, mode: Exclude<AssistMode, "off">, provider: AssistProvider, signal: AbortSignal): Promise<AssistResult> {
  const base = settings.baseUrl.trim().replace(/\/+$/, "");
  let url: URL;
  try { url = new URL(base); } catch { throw new Error("Configure a trusted ReadAloud service URL in Settings."); }
  const loopback = ["localhost", "127.0.0.1", "10.0.2.2", "[::1]"].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash || (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))) {
    throw new Error("Use a trusted HTTPS service URL.");
  }
  const response = await fetch(base + "/v1/reading/assist", {
    method: "POST", redirect: "error", signal,
    headers: { "Content-Type": "application/json", ...(settings.token ? { "X-ReadAloud-Token": settings.token } : {}) },
    body: JSON.stringify({ passage, mode, provider }),
  });
  if (!response.ok) throw new Error("AI assistance unavailable or quota reached. Original reading continues.");
  const raw = await response.text();
  if (raw.length > 16_384) throw new Error("Invalid AI response.");
  const result = JSON.parse(raw) as Partial<AssistResult>;
  if (!["gentle", "normal", "lively"].includes(result.pace ?? "") ||
      !["gemini", "groq"].includes(result.provider ?? "") ||
      typeof result.explanation !== "string" || result.explanation.length > 1600) {
    throw new Error("Invalid AI response.");
  }
  return result as AssistResult;
}
