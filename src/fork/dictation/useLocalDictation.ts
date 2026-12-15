"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { encodeWav, resample } from "./wav";

/* The composer's microphone: record → one WAV → /api/transcribe (local
   whisper.cpp) → text into the field. No live transcript: the phrase is
   recognised once, when the operator stops, which is what a local model
   does best and what keeps the field free of half-heard words. */

export type DictationPhase = "idle" | "starting" | "recording" | "transcribing";
export type DictationError = "denied" | "noMic" | "binary" | "model" | "failed";

/** The upstream composer capped dictation at ten minutes; so does this one. */
export const DICTATION_CAP_MS = 10 * 60_000;
/** Shorter than this is a mis-tap, not a phrase: nothing is sent. */
const MIN_RECORDING_MS = 400;

/* Runs on the audio thread and hands the main thread ~85 ms batches, so a
   busy board can delay the batches but never drop them. */
const TAP_SOURCE = `
class DelegatusDictationTap extends AudioWorkletProcessor {
  constructor() {
    super(); this.buf = new Float32Array(4096); this.n = 0; this.done = false;
    this.port.onmessage = event => {
      if (event.data !== "flush") return;
      this.done = true;
      if (this.n) this.port.postMessage(this.buf.slice(0, this.n));
      this.n = 0;
      this.port.postMessage("flushed");
    };
  }
  process(inputs) {
    if (this.done) return false;
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      for (let i = 0; i < ch.length; i++) {
        this.buf[this.n++] = ch[i];
        if (this.n === this.buf.length) { this.port.postMessage(this.buf); this.buf = new Float32Array(4096); this.n = 0; }
      }
    }
    return true;
  }
}
registerProcessor("delegatus-dictation-tap", DelegatusDictationTap);
`;

interface Recording {
  stream: MediaStream;
  context: AudioContext;
  chunks: Float32Array[];
  startedAt: number;
  tap: AudioWorkletNode;
  stopping?: boolean;
  abortFlush?: () => void;
}

export interface LocalDictation {
  phase: DictationPhase;
  elapsedMs: number;
  /** 0..1, the loudness of the last batch, for the recording meter. */
  level: number;
  error: DictationError | null;
  start: () => Promise<void>;
  stop: () => Promise<void>;
  cancel: () => void;
}

/** `unpolished`: the Haiku pass was asked for but could not run, so the text
    is what whisper heard. */
export type DictatedText = (text: string, meta: { unpolished: boolean }) => void;

export function useLocalDictation({ onText, polish }: { onText: DictatedText; polish: boolean }): LocalDictation {
  const [phase, setPhase] = useState<DictationPhase>("idle");
  const [elapsedMs, setElapsedMs] = useState(0);
  const [level, setLevel] = useState(0);
  const [error, setError] = useState<DictationError | null>(null);
  const recording = useRef<Recording | null>(null);
  const generation = useRef(0);
  const onTextRef = useRef(onText);
  /* Read when the take is sent, so flipping it mid-recording counts. */
  const polishRef = useRef(polish);
  useEffect(() => {
    onTextRef.current = onText;
    polishRef.current = polish;
  });

  const release = useCallback(() => {
    const current = recording.current;
    recording.current = null;
    if (!current) return null;
    current.abortFlush?.();
    current.tap.port.close();
    current.stream.getTracks().forEach((track) => track.stop());
    void current.context.close().catch(() => undefined);
    return current;
  }, []);

  const stop = useCallback(async () => {
    const done = recording.current;
    if (!done || done.stopping) return;
    done.stopping = true;
    const run = generation.current;
    const duration = performance.now() - done.startedAt;
    if (duration < MIN_RECORDING_MS) {
      release();
      setPhase("idle");
      return;
    }
    setPhase("transcribing");
    try {
      done.stream.getTracks().forEach(track => track.stop());
      // FIFO port delivery puts every full/partial batch before the ack.
      // Cancellation rejects this wait; a stalled processor has one bound.
      await new Promise<void>((resolve, reject) => {
        const finish = (error?: Error) => {
          clearTimeout(deadline);
          done.abortFlush = undefined;
          error ? reject(error) : resolve();
        };
        const deadline = setTimeout(() => finish(new Error("audio flush timed out")), 1000);
        done.abortFlush = () => finish(new Error("audio flush cancelled"));
        done.tap.port.onmessage = (event: MessageEvent<Float32Array | string>) => {
          if (event.data === "flushed") finish();
          else if (event.data instanceof Float32Array) done.chunks.push(event.data);
        };
        done.tap.port.postMessage("flush");
      });
      if (run !== generation.current) return;
      if (recording.current === done) release();
      const total = done.chunks.reduce((sum, chunk) => sum + chunk.length, 0);
      const joined = new Float32Array(total);
      let offset = 0;
      for (const chunk of done.chunks) {
        joined.set(chunk, offset);
        offset += chunk.length;
      }
      const wav = encodeWav(resample(joined, done.context.sampleRate));
      const form = new FormData();
      form.set("file", new Blob([new Uint8Array(wav)], { type: "audio/wav" }), "dictation.wav");
      if (polishRef.current) form.set("polish", "1");
      const response = await fetch("/api/transcribe", { method: "POST", body: form });
      const body = (await response.json().catch(() => ({}))) as { text?: unknown; unavailable?: unknown; polished?: unknown };
      if (run !== generation.current) return;
      if (!response.ok) {
        setError(body.unavailable === "model" ? "model" : body.unavailable === "binary" ? "binary" : "failed");
      } else if (typeof body.text === "string" && body.text.trim()) {
        onTextRef.current(body.text.trim(), { unpolished: body.polished === false });
      }
    } catch {
      if (run === generation.current) setError("failed");
    } finally {
      if (recording.current === done) release();
      if (run === generation.current) setPhase("idle");
    }
  }, [release]);

  const cancel = useCallback(() => {
    generation.current++;
    release();
    setPhase("idle");
  }, [release]);

  const start = useCallback(async () => {
    if (recording.current) return;
    const run = ++generation.current;
    setError(null);
    setElapsedMs(0);
    setLevel(0);
    setPhase("starting");
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch (cause) {
      if (run === generation.current) {
        setError(cause instanceof DOMException && (cause.name === "NotAllowedError" || cause.name === "SecurityError") ? "denied" : "noMic");
        setPhase("idle");
      }
      return;
    }
    if (run !== generation.current) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    let context: AudioContext | undefined;
    let tap: AudioWorkletNode;
    const chunks: Float32Array[] = [];
    const take = (batch: Float32Array) => {
      chunks.push(batch);
      let sum = 0;
      for (const value of batch) sum += value * value;
      setLevel(Math.min(1, Math.sqrt(sum / batch.length) * 6));
    };
    try {
      context = new AudioContext();
      const source = context.createMediaStreamSource(stream);
      const url = URL.createObjectURL(new Blob([TAP_SOURCE], { type: "text/javascript" }));
      try {
        await context.audioWorklet.addModule(url);
      } finally {
        URL.revokeObjectURL(url);
      }
      if (run !== generation.current) throw new Error("capture cancelled");
      tap = new AudioWorkletNode(context, "delegatus-dictation-tap", { numberOfOutputs: 1, outputChannelCount: [1] });
      tap.port.onmessage = (event: MessageEvent<Float32Array>) => take(event.data);
      source.connect(tap);
      /* The node only runs while something pulls it; its output is silence. */
      tap.connect(context.destination);
      if (context.state === "suspended") await context.resume();
    } catch {
      stream.getTracks().forEach((track) => track.stop());
      void context?.close().catch(() => undefined);
      if (run === generation.current) {
        setError("failed");
        setPhase("idle");
      }
      return;
    }
    if (run !== generation.current) {
      stream.getTracks().forEach((track) => track.stop());
      void context.close().catch(() => undefined);
      return;
    }
    recording.current = { stream, context, tap, chunks, startedAt: performance.now() };
    setPhase("recording");
    void fetch("/api/transcribe?warm=1", { method: "POST" }).catch(() => undefined);
  }, []);

  /* The timer, and the ten-minute stop. */
  useEffect(() => {
    if (phase !== "recording") return;
    const timer = setInterval(() => {
      const current = recording.current;
      if (!current) return;
      const elapsed = performance.now() - current.startedAt;
      setElapsedMs(elapsed);
      if (elapsed >= DICTATION_CAP_MS) void stop();
    }, 250);
    return () => clearInterval(timer);
  }, [phase, stop]);

  /* A composer that unmounts mid-recording releases the microphone. */
  useEffect(() => () => {
    generation.current++;
    release();
  }, [release]);

  return { phase, elapsedMs, level, error, start, stop, cancel };
}
