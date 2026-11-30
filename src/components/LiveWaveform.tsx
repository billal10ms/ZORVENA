import { useEffect, useRef } from "react";

interface LiveWaveformProps {
  active: boolean;
  muted: boolean;
  partnerSpeaking: boolean;
  analyser: AnalyserNode | null;
  accentColor: string;
}

export function LiveWaveform({
  active,
  muted,
  partnerSpeaking,
  analyser,
  accentColor,
}: LiveWaveformProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let rafId = 0;
    const barCount = 36;
    const freqArray = analyser ? new Uint8Array(analyser.frequencyBinCount) : null;
    const timeArray = analyser ? new Float32Array(analyser.fftSize) : null;

    const draw = (time: number) => {
      const dpr = window.devicePixelRatio || 1;
      const width = canvas.clientWidth;
      const height = canvas.clientHeight;
      if (canvas.width !== width * dpr || canvas.height !== height * dpr) {
        canvas.width = width * dpr;
        canvas.height = height * dpr;
      }

      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, width, height);

      let micRmsBoost = 0;
      if (analyser && freqArray && timeArray && active && !muted) {
        analyser.getByteFrequencyData(freqArray);
        analyser.getFloatTimeDomainData(timeArray);
        let sumSq = 0;
        for (let i = 0; i < timeArray.length; i++) {
          sumSq += timeArray[i] * timeArray[i];
        }
        const rms = Math.sqrt(sumSq / timeArray.length);
        micRmsBoost = Math.min(0.88, rms * 11);
      }

      const gap = 4;
      const totalGap = gap * (barCount - 1);
      const barWidth = Math.max(2, (width - totalGap) / barCount);
      const centerY = height / 2;
      const centerIndex = (barCount - 1) / 2;

      for (let i = 0; i < barCount; i++) {
        let amplitude = 0.08;

        if (!active) {
          amplitude = 0.06;
        } else if (partnerSpeaking) {
          const wave =
            Math.sin(time * 0.009 + i * 0.45) * 0.32 +
            Math.cos(time * 0.014 - i * 0.28) * 0.22;
          amplitude = 0.28 + Math.abs(wave);
        } else if (!muted && freqArray) {
          const binIndex = Math.min(
            freqArray.length - 1,
            Math.floor((i / barCount) * (freqArray.length * 0.65))
          );
          const freqRaw = (freqArray[binIndex] / 255) * 1.15;
          const distFactor = Math.max(0.35, 1 - Math.abs(i - centerIndex) / centerIndex * 0.55);
          const ripple = 0.8 + 0.2 * Math.sin(time * 0.015 + i * 0.6);
          const timeLevel = micRmsBoost * distFactor * ripple;
          amplitude = Math.min(0.95, Math.max(0.08, freqRaw, timeLevel));
        }

        const barHeight = Math.max(4, amplitude * (height - 8));
        const x = i * (barWidth + gap);
        const y = centerY - barHeight / 2;

        ctx.fillStyle = !active
          ? "#CBD5E1"
          : partnerSpeaking
            ? accentColor
            : muted
              ? "#94A3B8"
              : "#0F172A";

        ctx.beginPath();
        ctx.roundRect(x, y, barWidth, barHeight, barWidth / 2);
        ctx.fill();
      }

      ctx.restore();
      if (active) {
        rafId = requestAnimationFrame(draw);
      }
    };

    rafId = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(rafId);
  }, [active, muted, partnerSpeaking, analyser, accentColor]);

  return (
    <canvas
      ref={canvasRef}
      aria-label="Voice activity waveform"
      className="h-12 w-full"
    />
  );
}
