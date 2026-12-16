import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { Icon } from './Icon.tsx';
import type { EditorHandle } from './MarkdownEditor.tsx';

interface Recognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult(event: { results: SpeechRecognitionResultList }): void;
  onerror(event: { error: string }): void;
  onend(): void;
  start(track?: MediaStreamTrack): void;
  stop(): void;
  abort(): void;
}
type Constructor = new () => Recognition;
const browser = window as Window & {
  SpeechRecognition?: Constructor;
  webkitSpeechRecognition?: Constructor;
};

const errors: Record<string, string> = {
  'not-allowed': '请为此网站开启麦克风权限，然后重试。',
  'service-not-allowed': '浏览器未允许使用语音识别服务，请检查浏览器设置。',
  'audio-capture': '无法使用麦克风，请检查设备是否连接或被占用。',
  'no-speech': '未听到语音，请再试一次。',
  'language-not-supported': '此浏览器不支持中文听写，请尝试系统输入法。',
  network: '无法连接浏览器的语音识别服务，请检查网络或使用系统听写。',
};

function microphoneError(error: unknown) {
  return error instanceof DOMException && error.name === 'NotAllowedError'
    ? errors['not-allowed']
    : errors['audio-capture'];
}

function DictationWave({
  stream,
  lastActivity,
}: {
  stream: MediaStream;
  lastActivity: RefObject<number>;
}) {
  const path = useRef<SVGPathElement>(null);
  const gradient = useId();
  useEffect(() => {
    let audio: AudioContext | undefined;
    let analyser: AnalyserNode;
    try {
      audio = new AudioContext();
      analyser = audio.createAnalyser();
      audio.createMediaStreamSource(stream).connect(analyser);
      if (audio.state === 'suspended') void audio.resume();
    } catch {
      // Recognition can continue without the audio meter.
      void audio?.close();
      return;
    }
    const samples = new Float32Array(analyser.fftSize);
    const levels = new Array<number>(30).fill(0.5);
    // Plot the recent microphone level in dB without rerendering the composer.
    const timer = window.setInterval(() => {
      analyser.getFloatTimeDomainData(samples);
      let power = 0;
      for (const sample of samples) power += sample * sample;
      const db = 10 * Math.log10(power / samples.length);
      if (db > -42) lastActivity.current = performance.now();
      levels.shift();
      levels.push(Math.max(0.5, Math.min(10, (db + 55) / 4.5)));
      path.current?.setAttribute(
        'd',
        levels.map((h, i) => `M${4 * i + 2} ${12 - h}V${12 + h}`).join(''),
      );
    }, 50);
    return () => {
      window.clearInterval(timer);
      void audio.close();
    };
  }, [stream, lastActivity]);
  return (
    <svg
      className="dictation-wave"
      viewBox="0 0 120 24"
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={gradient}>
          <stop stopColor="currentColor" stopOpacity="0.28" />
          <stop offset="55%" stopColor="#4098f5" />
          <stop offset="100%" stopColor="currentColor" />
        </linearGradient>
      </defs>
      <path ref={path} stroke={`url(#${gradient})`} strokeWidth="2.5" strokeLinecap="round" />
    </svg>
  );
}

// A new-session dialog and the underlying composer share one microphone.
let recording: Recognition | undefined;

export function useDictation(
  field: RefObject<EditorHandle | null>,
  value: string,
  commit: (text: string) => void,
  disabled: boolean,
) {
  const [preview, setPreview] = useState<string>();
  const [stream, setStream] = useState<MediaStream>();
  const [error, setError] = useState('');
  const lastActivity = useRef(0);
  const controls = useRef<{ stop(): void; cancel(): void } | null>(null);
  const active = preview !== undefined;

  useLayoutEffect(() => {
    setError('');
    return () => controls.current?.cancel();
  }, [disabled, value]);

  useLayoutEffect(() => {
    if (preview && field.current) field.current.scrollToBottom();
  }, [preview, field]);

  async function start() {
    const input = field.current;
    if (!input || disabled) return;
    if (recording) return setError('请先停止另一处的语音输入。');
    if (!window.isSecureContext)
      return setError('请通过 HTTPS 或 localhost 打开页面后再使用语音输入。');
    const Speech = browser.SpeechRecognition ?? browser.webkitSpeechRecognition;
    if (!Speech) return setError('此浏览器不支持语音识别，请尝试 Chrome 或系统听写。');
    let speech: Recognition;
    try {
      speech = new Speech();
    } catch {
      return setError('无法初始化浏览器的语音识别服务。');
    }
    recording = speech;
    speech.lang = 'zh-CN';
    speech.interimResults = true;
    speech.continuous = true;
    setError('');
    setPreview(value);
    let track: MediaStreamTrack | undefined;
    let started = false;
    const release = () => {
      track?.stop();
      setStream(undefined);
    };
    let beforeRun = '';
    let raw = '';
    let transcript = '';
    // Keep inferred punctuation separate from the browser's revisable transcript.
    const pauses = new Map<number, string>();
    function previewText() {
      if (raw.length + pauses.size > 64000) return finish('听写内容超出消息长度限制，请分段输入。');
      let text = '';
      let from = 0;
      for (const [offset, mark] of pauses) {
        text += raw.slice(from, offset) + mark;
        from = offset;
      }
      transcript = text + raw.slice(from);
      setPreview(transcript);
    }
    let stopTimer: number | undefined;
    let restartTimer: number | undefined;
    const pauseTimer = window.setInterval(() => {
      if (!raw || stopTimer !== undefined || /\p{P}$/u.test(raw)) return;
      const quiet = performance.now() - lastActivity.current;
      const previous = pauses.get(raw.length);
      if (quiet < 800 || previous === '。' || (previous && quiet < 2000)) return;
      pauses.set(raw.length, quiet >= 2000 ? '。' : '，');
      previewText();
    }, 100);
    const finish = (message?: string) => {
      if (recording !== speech) return;
      recording = undefined;
      controls.current = null;
      window.clearTimeout(stopTimer);
      window.clearTimeout(restartTimer);
      window.clearInterval(pauseTimer);
      window.removeEventListener('keydown', escape, true);
      document.removeEventListener('visibilitychange', hide);
      release();
      setPreview(undefined);
      if (message !== undefined) {
        setError(message);
        if (started) speech.abort();
        if (!message || !transcript.trim()) return;
      }
      if (!transcript.trim()) {
        setError(errors['no-speech']);
      } else if (field.current === input) {
        commit(transcript);
        requestAnimationFrame(() => {
          if (field.current === input && input.getValue() === transcript) {
            input.setCaret(transcript.length);
          }
        });
      }
    };
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      event.stopPropagation();
      finish('');
    }
    function hide() {
      if (document.hidden) finish('');
    }
    controls.current = {
      cancel: () => finish(''),
      stop() {
        if (stopTimer !== undefined) return;
        if (!started) return finish(transcript ? undefined : '');
        stopTimer = window.setTimeout(() => finish('语音识别未响应，请重试。'), 5000);
        try {
          speech.stop();
          release();
        } catch {
          finish('无法结束听写，请重试。');
        }
      },
    };
    window.addEventListener('keydown', escape, true);
    document.addEventListener('visibilitychange', hide);
    speech.onresult = ({ results }) => {
      if (recording !== speech || !started) return;
      // Each event includes earlier final results and replacements for the interim suffix.
      const next =
        beforeRun +
        Array.from(results, (result) => result[0].transcript)
          .join('')
          .trimEnd();
      if (next === raw) return;
      // A revision invalidates marks in the replaced suffix. Native punctuation wins.
      for (const offset of pauses.keys()) {
        if (!next.startsWith(raw.slice(0, offset)) || /^\s*\p{P}/u.test(next.slice(offset)))
          pauses.delete(offset);
      }
      raw = next;
      lastActivity.current = performance.now();
      previewText();
    };
    speech.onerror = ({ error }) => {
      if (error !== 'no-speech') finish(errors[error] ?? '语音识别失败，请重试。');
    };
    speech.onend = () => {
      if (recording !== speech || !started) return;
      started = false;
      if (stopTimer !== undefined) return finish();
      // Browsers can end a continuous recognition run on silence. Keep the same mic.
      beforeRun = raw;
      restartTimer = window.setTimeout(listen, 150);
    };
    const listen = () => {
      if (recording !== speech) return;
      try {
        started = true;
        if (track) speech.start(track);
        else speech.start();
      } catch (error) {
        started = false;
        finish(microphoneError(error));
      }
    };
    try {
      if (navigator.mediaDevices?.getUserMedia && window.AudioContext) {
        const mic = await navigator.mediaDevices.getUserMedia({ audio: true });
        [track] = mic.getAudioTracks();
        // The user can stop or leave while the permission prompt is open.
        if (recording !== speech) return track.stop();
        setStream(mic);
      }
      listen();
    } catch (error) {
      finish(microphoneError(error));
    }
  }

  return {
    active,
    text: preview ?? value,
    button: disabled ? null : (
      <>
        {stream && <DictationWave stream={stream} lastActivity={lastActivity} />}
        <button
          type="button"
          key="dictation"
          className="send-icon"
          aria-label={active ? '停止语音输入' : '语音输入'}
          aria-pressed={active}
          title={active ? '停止听写并保留文字' : '中文语音输入，浏览器可能使用在线识别服务'}
          onClick={() => (active ? controls.current?.stop() : void start())}
        >
          <Icon name={active ? 'stop' : 'microphone'} size={17} />
        </button>
      </>
    ),
    notice: error ? (
      <div className="dictation-state" role="alert">
        {error}
        <button type="button" className="text-button" onClick={() => setError('')}>
          关闭
        </button>
      </div>
    ) : null,
  };
}
