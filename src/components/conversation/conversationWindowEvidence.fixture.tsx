/**
 * Rendered fixtures for the conversation window's browser driver,
 * `conversationWindow.browser.test.tsx`. Bundled for the browser by
 * `src/components/kanban/buildEvidenceFixture.ts` and served with the
 * production stylesheet by `serveEvidenceFixture`; `?case=` picks the frame,
 * `?lang=` its language, and the browser context's colour scheme its theme.
 *
 * Restored under its name from before the lite fork's removal (707b7474b).
 * The cases that lived here drew surfaces the fork no longer has and are not
 * restored; a conversation-window issue adds its case here rather than in a
 * new fixture (#1761).
 */
import type { ReactElement } from "react";
import { createRoot } from "react-dom/client";

import { ComposerBar } from "@/components/ComposerBar";
import { useComposer } from "@/hooks/useComposer";
import { setLocale, useLocale, type Locale } from "@/lib/i18n";

const params = new URLSearchParams(location.search);

/* Hold only the fixture's synthetic microphone permission result. The real
   hook enters starting and stays there until the canonical driver releases
   it; acquisition then continues through Chromium's fake media device. */
if (params.get("holdMic") === "1") {
  // Freeze only the recording clock; audio processing and browser rendering
  // keep running. A delayed timer observes the same explicitly stepped time.
  let recordingNow = 0;
  Object.defineProperty(performance, "now", { value: () => recordingNow });
  const evidence = window as Window & { advanceRecordingClock?: () => void; evidenceAudioSamples?: number };
  evidence.advanceRecordingClock = () => { recordingNow += 2000; };
  evidence.evidenceAudioSamples = 0;
  const NativeTap = window.AudioWorkletNode;
  window.AudioWorkletNode = class extends NativeTap {
    constructor(context: BaseAudioContext, name: string, options?: AudioWorkletNodeOptions) {
      super(context, name, options);
      this.port.addEventListener("message", event => {
        if (event.data instanceof Float32Array) evidence.evidenceAudioSamples! += event.data.length;
      });
    }
  };
  const acquire = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  const control = window as Window & { releaseEvidenceMicrophone?: (failure?: "denied" | "noMic") => void };
  navigator.mediaDevices.getUserMedia = constraints => new Promise((resolve, reject) => {
    control.releaseEvidenceMicrophone = failure => {
      delete control.releaseEvidenceMicrophone;
      if (failure) reject(new DOMException("Synthetic microphone unavailable", failure === "denied" ? "NotAllowedError" : "NotFoundError"));
      else void acquire(constraints).then(resolve, reject);
    };
  });
}

type ConversationWindowCase = "voice-dictation";

/* The fork's microphone (docs/fork/dictation.md) in the production composer.
   Nothing here stands in for the button, the hook or the request: the driver
   gives Chromium a synthetic microphone and answers `/api/transcribe` from
   its own fixture server, so the take this composer posts is the real WAV the
   hook encodes. The draft is there so the driver can put the caret inside it
   and show where the spoken text lands. A reload restores the untouched draft;
   caret and selection cases use the real field, with no fixture insertion code. */
const VOICE_DRAFT: Record<Locale, string> = {
  en: "Please review the release notes.",
  uk: "Перегляньте нотатки до релізу.",
};
const VOICE_REPLY: Record<Locale, string> = {
  en: "Ready for the next task.",
  uk: "Готовий до наступного завдання.",
};

function VoiceDictationFixture() {
  const { t, locale } = useLocale();
  const composer = useComposer({
    initialText: () => VOICE_DRAFT[locale],
    persistText: () => undefined,
    submit: () => undefined,
    holdInputWhileBusy: false,
  });
  return (
    <div data-evidence-case="voice-dictation" className="flex h-dvh flex-col bg-canvas px-4 py-6 text-primary">
      <div data-evidence-transcript className="my-3 flex min-h-0 flex-1 items-start justify-start">
        <div className="max-w-[75%] whitespace-pre-wrap break-words rounded-surface border border-border px-4 py-2.5">{VOICE_REPLY[locale]}</div>
      </div>
      <ComposerBar
        composer={composer}
        placeholder={t("composer.placeholderSend")}
        textareaAriaLabel={t("composer.sendStructuredAria")}
        imageAriaLabel={t("composer.addAttachments")}
        leftSlot={null}
        sendSlot={{ kind: "send", label: t("composer.sendToAgent") }}
        sendLabelIdle={t("composer.sendToAgent")}
        sendIdleClassName="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-control bg-accent text-canvas"
        showImage
      />
    </div>
  );
}

const CASES: Record<ConversationWindowCase, () => ReactElement> = {
  "voice-dictation": () => <VoiceDictationFixture />,
};

setLocale(params.get("lang") === "uk" ? "uk" : "en");
const root = document.getElementById("root");
const requested = params.get("case") as ConversationWindowCase | null;
const render = requested && Object.hasOwn(CASES, requested) ? CASES[requested] : null;
if (!root) throw new Error("fixture page has no #root");
if (!render) throw new Error(`unknown conversation-window case: ${String(requested)}`);
createRoot(root).render(render());
