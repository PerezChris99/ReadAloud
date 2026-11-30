import { useEffect, useRef, useState } from "react";
import { checkReadingService } from "@readaloud/reader-core";

export function useServiceCheck(api: { baseUrl: string; token: string }) {
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const active = useRef<AbortController | null>(null);
  useEffect(() => {
    setBusy(false);
    setStatus("");
    return () => { active.current?.abort(); active.current = null; };
  }, [api.baseUrl, api.token]);
  async function check() {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setStatus("");
    const timer = setTimeout(() => controller.abort(), 10_000);
    try {
      const result = await checkReadingService(api, controller.signal);
      if (active.current !== controller) return;
      setStatus("Service reachable. Configured: Gemini " + (result.gemini ? "yes" : "no") + ", Groq " + (result.groq ? "yes" : "no") + ", neural voice " + (result.neural ? "yes" : "no") + ". Live provider calls are not tested.");
    } catch (error) {
      if (active.current === controller) setStatus(controller.signal.aborted ? "Connection timed out. Check your network and service URL." : error instanceof Error ? error.message : "Connection failed.");
    } finally {
      clearTimeout(timer);
      if (active.current === controller) { active.current = null; setBusy(false); }
    }
  }
  return {status, busy, check};
}
